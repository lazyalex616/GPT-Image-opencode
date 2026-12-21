import type { BigIntStatsFs } from "node:fs"
import { statfs } from "node:fs/promises"
import { freemem, totalmem } from "node:os"
import { dirname, resolve } from "node:path"

export type ResourceProfile = "eco" | "balanced" | "performance" | "adaptive"
export type Priority = "interactive" | "normal" | "background"
type Resources = { concurrency?: number; profile?: ResourceProfile }
type Memory = { freeBytes: number; totalBytes: number }
const GiB = 1024 ** 3

// Explicit remote concurrency always wins. Local pixel buffers have a separate
// limit so a 32-way batch cannot also start 32 native decoders at once.
export function resourceStatus(
  options: Resources = {},
  memory: Memory = { freeBytes: freemem(), totalBytes: totalmem() },
) {
  const profile = options.profile ?? "balanced"
  const { freeBytes, totalBytes } = memory
  const tight = freeBytes < GiB || totalBytes <= 4 * GiB
  const modest = freeBytes < 3 * GiB || totalBytes <= 8 * GiB
  const defaults = {
    eco: 1,
    balanced: tight ? 1 : modest ? 2 : 3,
    performance: 8,
    adaptive: tight ? 1 : modest ? 4 : 32,
  }
  const concurrency = options.concurrency ?? defaults[profile]
  const decodeConcurrency = tight ? 1 : modest ? 2 : 4
  return { profile, concurrency, decodeConcurrency, freeBytes, totalBytes }
}

export function effectiveConcurrency(options: Resources = {}, memory?: Memory) {
  return resourceStatus(options, memory).concurrency
}

export function storageFullError() {
  return Object.assign(new Error("Insufficient disk space for image output. Free space before retrying."), {
    code: "ENOSPC",
  })
}

// The final write is authoritative. Nested output directories may not exist
// yet, and some network filesystems cannot report free space at all.
export async function checkOutputSpace(file: string, requiredBytes = 32 * 1024 * 1024): Promise<void> {
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0) throw new Error("Invalid output space requirement")
  let dir = dirname(resolve(file))
  while (true) {
    let stats: BigIntStatsFs
    try {
      stats = await statfs(dir, { bigint: true })
    } catch (error) {
      const parent = dirname(dir)
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === dir) return
      dir = parent
      continue
    }
    if (stats.blocks > 0n && stats.bsize > 0n && stats.bavail * stats.bsize < BigInt(requiredBytes))
      throw storageFullError()
    return
  }
}

const MAX_WAITING = 96
const MAX_BYPASSES = 4
const rank: Record<Priority, number> = { interactive: 2, normal: 1, background: 0 }
type Waiter = { priority: Priority; start: () => void; bypasses: number }

export class ImageQueue {
  private active = 0
  private readonly waiting = new Set<Waiter>()

  constructor(
    private readonly limit = 3,
    private readonly overflow = "Image queue is full. No request was sent.",
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 32)
      throw new Error("concurrency must be an integer from 1 to 32")
  }

  status() {
    const byPriority = { interactive: 0, normal: 0, background: 0 }
    for (const job of this.waiting) byPriority[job.priority]++
    return { active: this.active, waiting: this.waiting.size, limit: this.limit, byPriority }
  }

  private async acquire(signal: AbortSignal | undefined, priority: Priority) {
    signal?.throwIfAborted()
    if (this.active < this.limit) {
      this.active++
      return
    }
    if (this.waiting.size >= MAX_WAITING) throw new Error(this.overflow)
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.waiting.delete(job)
        reject(signal?.reason)
      }
      const job: Waiter = {
        priority,
        bypasses: 0,
        start: () => {
          this.waiting.delete(job)
          signal?.removeEventListener("abort", cancel)
          resolve()
        },
      }
      this.waiting.add(job)
      signal?.addEventListener("abort", cancel, { once: true })
    })
  }

  private release() {
    // FIFO for ties. Limit bypasses even under continuous interactive traffic.
    let next: Waiter | undefined
    for (const job of this.waiting) {
      if (job.bypasses >= MAX_BYPASSES) {
        next = job
        break
      }
      if (!next || rank[job.priority] > rank[next.priority]) next = job
    }
    if (!next) {
      this.active--
      return
    }
    for (const job of this.waiting) {
      if (job === next) break
      job.bypasses++
    }
    next.start()
  }

  async run<T>(signal: AbortSignal | undefined, work: () => Promise<T>, priority: Priority = "normal"): Promise<T> {
    await this.acquire(signal, priority)
    try {
      signal?.throwIfAborted()
      return await work()
    } finally {
      this.release()
    }
  }
}

// Shared by generation, conversion, review and animation within this module.
// Recheck available memory between bursts, never interrupt active operations.
const decoderOverflow = "Local image queue is full. Check your outputs before retrying."
let decoders = new ImageQueue(resourceStatus().decodeConcurrency, decoderOverflow)

export function decodeStatus() {
  return decoders.status()
}

export function withDecodeSlot<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
  priority: Priority = "normal",
) {
  const current = decoders.status()
  if (current.active === 0) {
    const limit = resourceStatus().decodeConcurrency
    if (limit !== current.limit) decoders = new ImageQueue(limit, decoderOverflow)
  }
  return decoders.run(signal, work, priority)
}
