// Offline v0.4 prototype. Transport and storage belong to the caller.
import { setTimeout as sleep } from "node:timers/promises"

export type Job = Readonly<{ id: string; revision: string }>
export type Receipt = Job &
  Readonly<{
    attempts: number
    state: "queued" | "running" | "done" | "rejected" | "unknown" | "held" | "cancelled"
    asset?: string
    retryAt?: number
  }>

// "limited" must mean the provider explicitly declined the job before accepting work.
// Transport exceptions, lost replies and failures after acceptance are always unknown.
type Outcome =
  | { kind: "done"; asset: string }
  | { kind: "limited"; retryAfterMs: number }
  | { kind: "rejected" | "unknown" | "hold" }

type Clock = {
  now(): number
  wait(ms: number, signal: AbortSignal): Promise<void>
}

const realClock: Clock = {
  now: Date.now,
  async wait(ms, signal) {
    await sleep(ms, undefined, { signal })
  },
}

type Options = {
  concurrency?: number
  maxAttempts?: number
  startIntervalMs?: number
  signal?: AbortSignal
  clock?: Clock
  // Synchronous write-ahead sink. Persist the latest receipt per job, never the prompt.
  checkpoint?: (receipt: Receipt) => undefined
  resume?: {
    receipts: readonly Receipt[]
    verify: (asset: string, job: Job) => boolean
    retryRejected?: ReadonlySet<string>
  }
}

function integer(n: number, min: number, max: number) {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Expected integer in [${min}, ${max}]`)
  return n
}

function prepare(jobs: readonly Job[], resume: Options["resume"], maxAttempts: number): Receipt[] {
  integer(jobs.length, 1, 1000)
  const ids = new Set(jobs.map((j) => j.id))
  const previous = new Map<string, Receipt>()
  for (const row of resume?.receipts ?? []) {
    if (previous.has(row.id) || !ids.has(row.id)) throw new Error("Duplicate or unrelated receipt")
    integer(row.attempts, 0, 3)
    if (row.retryAt !== undefined) integer(row.retryAt, 0, Number.MAX_SAFE_INTEGER)
    previous.set(row.id, row)
  }
  if (ids.size !== jobs.length) throw new Error("Duplicate job")
  return jobs.map(({ id, revision }): Receipt => {
    if (!id.trim() || !revision.trim()) throw new Error("Empty job ID or revision")
    const old = previous.get(id)
    if (!old) return { id, revision, attempts: 0, state: "queued" }
    if (old.revision !== revision) throw new Error("Changed job requires a new revision and fresh plan")
    const { attempts, retryAt } = old
    const base = { id, revision, attempts, retryAt }
    switch (old.state) {
      case "done":
        if (!old.asset || !resume?.verify(old.asset, { id, revision })) return { ...base, state: "unknown" }
        return { ...base, state: "done", asset: old.asset }
      case "running":
      case "unknown":
        return { ...base, state: "unknown" }
      case "rejected":
        if (!resume?.retryRejected?.has(id)) return { ...base, state: "rejected" }
        break
      case "held":
      case "cancelled":
      case "queued":
        break
      default:
        throw new Error("Unknown checkpoint state")
    }
    return { ...base, state: attempts >= maxAttempts ? "rejected" : "queued" }
  })
}

// One process, a pilot followed by a rolling pool. Slots refill as each request settles.
// A batch has just one route. No fallback account, model or provider.
export async function runBatch(
  jobs: readonly Job[],
  submit: (job: Job, attempt: number, signal: AbortSignal) => Promise<Outcome>,
  options: Options = {},
): Promise<Receipt[]> {
  // The upper bound is for simulation. Deployments must share a route-wide gate.
  const concurrency = integer(options.concurrency ?? 3, 1, 64)
  const maxAttempts = integer(options.maxAttempts ?? 1, 1, 3)
  const interval = integer(options.startIntervalMs ?? 250, 0, 60_000)
  const rows = prepare(jobs, options.resume, maxAttempts)
  const pending = rows.flatMap((row, i) => (row.state === "queued" ? [i] : []))
  const clock = options.clock ?? realClock
  const hold = new AbortController()
  const signal = options.signal ?? new AbortController().signal
  const stop = AbortSignal.any([signal, hold.signal])
  let nextStart = Math.max(...rows.map((r) => r.retryAt ?? 0))

  function record(i: number, receipt: Receipt) {
    rows[i] = Object.freeze(receipt)
    options.checkpoint?.(rows[i])
  }

  async function worker(pilot: boolean) {
    try {
      while (pending.length && !stop.aborted) {
        const wait = nextStart - clock.now()
        if (wait > 0) {
          try {
            await clock.wait(wait, stop)
          } catch (error) {
            if (!stop.aborted) throw error
          }
          continue // Concurrent workers can extend the shared cooldown.
        }
        const i = pending.shift()
        if (i === undefined) return
        const { id, revision, attempts } = rows[i]
        const tag = { id, revision, attempts: attempts + 1 }
        const prior = rows[i]
        record(i, { ...tag, state: "running" })
        if (stop.aborted) {
          record(i, { ...prior, state: "cancelled" })
          return
        }
        nextStart = clock.now() + interval
        let result: Outcome
        try {
          result = await submit({ id, revision }, tag.attempts, signal)
        } catch {
          result = { kind: "unknown" }
        }

        if (result.kind === "limited") {
          const cooldown = integer(result.retryAfterMs, 0, 86_400_000)
          const retryAt = clock.now() + Math.max(cooldown, 1000 * 2 ** attempts)
          nextStart = Math.max(nextStart, retryAt)
          if (tag.attempts < maxAttempts) {
            record(i, { ...tag, state: "queued", retryAt })
            pending.unshift(i)
            continue
          }
          record(i, { ...tag, state: "rejected", retryAt })
        } else if (result.kind === "done" && result.asset) {
          record(i, { ...tag, state: "done", asset: result.asset })
        } else if (result.kind === "hold") {
          record(i, { ...tag, state: "held" })
          hold.abort()
        } else {
          record(i, { ...tag, state: result.kind === "rejected" ? "rejected" : "unknown" })
        }
        if (pilot) {
          if (rows[i].state !== "done") hold.abort()
          return
        }
      }
    } catch (error) {
      hold.abort()
      throw error
    }
  }

  if (!rows.some((r) => r.state === "done")) await worker(true)
  const workers = Array.from({ length: Math.min(concurrency, pending.length) }, () => worker(false))
  const results = await Promise.allSettled(workers)
  for (const result of results) if (result.status === "rejected") throw result.reason
  for (const i of pending) record(i, { ...rows[i], state: signal.aborted ? "cancelled" : "held" })
  return rows
}
