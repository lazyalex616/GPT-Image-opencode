import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { invoke } from "../../src/engine"
import {
  checkOutputSpace,
  decodeStatus,
  effectiveConcurrency,
  ImageQueue,
  type Priority,
  resourceStatus,
  withDecodeSlot,
} from "../../src/queue"

const GiB = 1024 ** 3
const low = { freeBytes: GiB / 2, totalBytes: 4 * GiB }
const mid = { freeBytes: 2 * GiB, totalBytes: 8 * GiB }
const high = { freeBytes: 10 * GiB, totalBytes: 16 * GiB }

describe("independent network and decode queues", () => {
  test("memory pressure reduces defaults but preserves explicit fan-out", () => {
    expect([low, mid, high].map((m) => effectiveConcurrency({}, m))).toEqual([1, 2, 3])
    expect([low, mid, high].map((m) => resourceStatus({}, m).decodeConcurrency)).toEqual([1, 2, 4])
    expect(effectiveConcurrency({ profile: "eco" }, high)).toBe(1)
    expect(effectiveConcurrency({ profile: "performance" }, high)).toBe(8)
    expect(effectiveConcurrency({ profile: "adaptive" }, high)).toBe(32)
    expect(effectiveConcurrency({ concurrency: 32 }, low)).toBe(32)
  })

  test("a bounded priority boost cannot starve background jobs", async () => {
    const queue = new ImageQueue(1)
    const hold = Promise.withResolvers<void>()
    const first = queue.run(undefined, () => hold.promise)
    const started: string[] = []
    const run = (priority: Priority, index: number) =>
      queue.run(undefined, async () => started.push(priority + index), priority)
    const jobs = [run("background", 0), run("normal", 1), ...Array.from({ length: 7 }, (_, i) => run("interactive", i))]
    expect(queue.status().byPriority).toEqual({ background: 1, normal: 1, interactive: 7 })
    hold.resolve()
    await Promise.all([first, ...jobs])
    expect(started).toEqual([
      "interactive0",
      "interactive1",
      "interactive2",
      "interactive3",
      "background0",
      "normal1",
      "interactive4",
      "interactive5",
      "interactive6",
    ])
    expect(queue.status()).toMatchObject({ active: 0, waiting: 0, limit: 1 })
  })

  test("32 remote jobs share a smaller decoder pool and release cancelled waiters", async () => {
    const remote = new ImageQueue(32)
    const hold = Promise.withResolvers<void>()
    const jobs = Array.from({ length: 32 }, () =>
      remote.run(undefined, () => withDecodeSlot(undefined, () => hold.promise)),
    )
    await Promise.resolve()
    expect(remote.status().active).toBe(32)
    const { active, waiting, limit } = decodeStatus()
    expect(active).toBe(limit)
    expect(waiting).toBe(32 - limit)
    const abort = new AbortController()
    const cancelled = withDecodeSlot(abort.signal, async () => {
      throw new Error("started cancelled work")
    })
    abort.abort(new Error("cancelled before decode"))
    await expect(cancelled).rejects.toThrow("cancelled before decode")
    expect(decodeStatus().waiting).toBe(waiting)
    hold.resolve()
    await Promise.all(jobs)
    expect(decodeStatus()).toMatchObject({ active: 0, waiting: 0 })
  })

  test("disk exhaustion during publication returns a useful error without forwarding stderr", async () => {
    await expect(
      invoke({ enginePath: process.execPath }, ["-e", "console.error('sensitive');process.exit(73)"]),
    ).rejects.toMatchObject({
      code: "ENOSPC",
      message: "Insufficient disk space for image output. Free space before retrying.",
    })
  })

  test("disk preflight works on nonexistent subdirectories and discloses no path", async () => {
    const missing = join(tmpdir(), crypto.randomUUID(), "nested")
    const file = join(missing, "private-output.png")
    await checkOutputSpace(file, 1)
    await expect(checkOutputSpace(file, Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({
      code: "ENOSPC",
      message: "Insufficient disk space for image output. Free space before retrying.",
    })
    await expect(checkOutputSpace(file, -1)).rejects.toThrow("Invalid output space requirement")
    expect(existsSync(missing)).toBe(false)
  })
})
