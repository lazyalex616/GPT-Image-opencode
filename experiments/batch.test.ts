import { expect, test } from "bun:test"
import { type Job, type Receipt, runBatch } from "./batch"

const jobs = (count: number): Job[] => Array.from({ length: count }, (_, i) => ({ id: String(i), revision: "v1" }))
const done = (id: string) => ({ kind: "done", asset: `asset-${id}` }) as const

test("a single pilot precedes a rolling window, with results always in page order", async () => {
  const active = new Set<string>()
  const requests: string[] = []
  const releases = new Map<string, () => void>()
  const result = runBatch(
    jobs(5),
    async ({ id }) => {
      active.add(id)
      requests.push(id)
      await new Promise<void>((resolve) => releases.set(id, resolve))
      active.delete(id)
      return done(id)
    },
    { concurrency: 2, startIntervalMs: 0 },
  )
  const finish = async (id: string) => {
    releases.get(id)?.()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  expect(requests).toEqual(["0"])
  await finish("0")
  expect([...active]).toEqual(["1", "2"])
  await finish("2")
  expect([...active]).toEqual(["1", "3"])
  await finish("3")
  expect([...active]).toEqual(["1", "4"])
  await finish("4")
  await finish("1")
  const rows = await result
  expect(rows.map((r) => r.asset)).toEqual(jobs(5).map((j) => done(j.id).asset))
  expect(requests).toEqual(jobs(5).map((j) => j.id))
})

test("one failed or ambiguous pilot holds all later images", async () => {
  const rows = await runBatch(jobs(5), async () => {
    throw new Error("lost response")
  })
  expect(rows.map((r) => r.state)).toEqual(["unknown", "held", "held", "held", "held"])
  expect(rows.map((r) => r.attempts)).toEqual([1, 0, 0, 0, 0])
})

test("explicit refusal obeys the largest shared cooldown and the attempt limit", async () => {
  let now = 0
  const starts: number[] = []
  const rows = await runBatch(
    jobs(4),
    async ({ id }, attempt) => {
      starts.push(now)
      if (id === "1" && attempt === 1) return { kind: "limited", retryAfterMs: 3000 }
      if (id === "2") return { kind: "limited", retryAfterMs: 5000 }
      return done(id)
    },
    {
      startIntervalMs: 0,
      concurrency: 2,
      maxAttempts: 2,
      clock: {
        now: () => now,
        async wait(ms) {
          const deadline = now + ms
          await Promise.resolve()
          now = Math.max(now, deadline)
        },
      },
    },
  )
  expect(starts).toEqual([0, 0, 0, 5000, 5000, 10000])
  expect(rows.map((r) => r.state)).toEqual(["done", "done", "rejected", "done"])
  expect(rows.map((r) => r.attempts)).toEqual([1, 2, 2, 1])
})

test("a provider hold stops dispatch while already-submitted jobs settle", async () => {
  const rows = await runBatch(jobs(5), async ({ id }) => (id === "1" ? { kind: "hold" } : done(id)), {
    concurrency: 2,
    startIntervalMs: 0,
  })
  expect(rows.map((r) => r.state)).toEqual(["done", "held", "done", "held", "held"])
  expect(rows.map((r) => r.attempts)).toEqual([1, 1, 1, 0, 0])
})

test("after cancellation only the items that were never submitted can resume", async () => {
  const controller = new AbortController()
  const rows = await runBatch(
    jobs(4),
    async ({ id }, _, signal) => {
      if (id === "1") controller.abort()
      signal.throwIfAborted()
      return done(id)
    },
    { signal: controller.signal, startIntervalMs: 0, maxAttempts: 3 },
  )
  expect(rows.map((r) => r.state)).toEqual(["done", "unknown", "cancelled", "cancelled"])
  const requests: string[] = []
  const after = await runBatch(
    jobs(4),
    async ({ id }) => {
      requests.push(id)
      return done(id)
    },
    { resume: { receipts: rows, verify: (asset) => asset === "asset-0" }, startIntervalMs: 0 },
  )
  expect(requests).toEqual(["2", "3"])
  expect(after.map((r) => r.state)).toEqual(["done", "unknown", "done", "done"])
})

test("reconcile incomplete journal entries and stale files without automatic resubmission", async () => {
  const entries = jobs(5)
  const requests: string[] = []
  const receipts: Receipt[] = [
    { ...entries[0], attempts: 1, state: "done", asset: "missing" },
    { ...entries[1], attempts: 1, state: "running" },
    { ...entries[2], attempts: 1, state: "rejected" },
    { ...entries[3], attempts: 1, state: "rejected" },
    { ...entries[4], attempts: 1, state: "unknown" },
  ]
  const rows = await runBatch(
    entries,
    async ({ id }) => {
      requests.push(id)
      return done(id)
    },
    { resume: { receipts, verify: () => false, retryRejected: new Set(["2", "4"]) }, maxAttempts: 2 },
  )
  expect(requests).toEqual(["2"])
  expect(rows.map((r) => r.state)).toEqual(["unknown", "unknown", "done", "rejected", "unknown"])
})

test("before submitting each job the caller can persist an intent and fail closed", async () => {
  const events: string[] = []
  await expect(
    runBatch(
      jobs(3),
      async ({ id }) => {
        events.push(`send ${id}`)
        return done(id)
      },
      {
        startIntervalMs: 0,
        checkpoint(row) {
          events.push(`${row.state} ${row.id}`)
          if (row.id === "1") throw new Error("disk full")
        },
      },
    ),
  ).rejects.toThrow("disk full")
  expect(events).toEqual(["running 0", "send 0", "done 0", "running 1"])
})

test("invalid plans fail before submitting any work", async () => {
  const entries = jobs(2)
  const send = async () => done("dummy")
  await expect(runBatch([...entries, entries[0]], send)).rejects.toThrow("Duplicate")
  await expect(runBatch(entries, send, { concurrency: 0 })).rejects.toThrow("integer")
  const old: Receipt = { ...entries[0], revision: "old", attempts: 1, state: "running" }
  await expect(runBatch(entries, send, { resume: { receipts: [old], verify: () => true } })).rejects.toThrow("Changed")
})

test("the pool reserves launch times across all workers", async () => {
  let now = 0
  const starts: number[] = []
  const rows = await runBatch(
    jobs(165),
    async ({ id }) => {
      starts.push(now)
      return done(id)
    },
    {
      concurrency: 8,
      startIntervalMs: 100,
      clock: {
        now: () => now,
        async wait(ms) {
          now += ms
        },
      },
    },
  )
  expect(rows).toHaveLength(165)
  expect(starts).toHaveLength(165)
  expect(starts.slice(1).every((t, i) => t - starts[i] >= 100)).toBeTrue()
})

test("compare a rolling pool with fixed groups on the same synthetic schedule", async () => {
  // After one pilot, each group of eight has seven 45s jobs and one 120s job.
  // Seven fixed workers would each wait 120s per group, for three rounds.
  const fixedSeconds = 45 + 3 * 120
  const active = new Set<{ at: number; finish: () => void }>()
  let now = 0
  let peak = 0
  let finished = 0
  const count = 1 + 56 * 3
  const result = runBatch(
    jobs(count),
    async ({ id }) => {
      const seconds = id !== "0" && Number(id) % 8 === 0 ? 120 : 45
      await new Promise<void>((finish) => active.add({ at: now + seconds, finish }))
      return done(id)
    },
    { concurrency: 56, startIntervalMs: 0 },
  )
  while (finished < count) {
    expect(active.size).toBeGreaterThan(0)
    peak = Math.max(peak, active.size)
    now = Math.min(...[...active].map((task) => task.at))
    for (const task of active) {
      if (task.at !== now) continue
      active.delete(task)
      task.finish()
      finished++
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  expect((await result).every((r) => r.state === "done")).toBeTrue()
  expect(peak).toBe(56)
  expect(now).toBeLessThan(fixedSeconds)
  expect(now).toBe(300)
})

test("resume honors cooldown from the previous run before launching any queued job", async () => {
  const entries = jobs(2)
  let now = 25
  const starts: number[] = []
  const receipts: Receipt[] = [{ ...entries[0], attempts: 1, state: "cancelled", retryAt: 4025 }]
  const result = await runBatch(
    entries,
    async ({ id }) => {
      starts.push(now)
      return done(id)
    },
    {
      maxAttempts: 2,
      resume: { receipts, verify: () => false },
      clock: {
        now: () => now,
        async wait(ms) {
          now += ms
        },
      },
    },
  )
  expect(starts).toEqual([4025, 4275])
  expect(result.map((r) => r.attempts)).toEqual([2, 1])
})

test("cancelling the shared wait lets pending jobs exit before the cooldown ends", async () => {
  const controller = new AbortController()
  const result = await runBatch(jobs(4), async () => ({ kind: "limited", retryAfterMs: 5000 }), {
    maxAttempts: 2,
    signal: controller.signal,
    clock: {
      now: () => 0,
      async wait(_, signal) {
        controller.abort()
        signal.throwIfAborted()
      },
    },
  })
  expect(result.every((r) => r.state === "cancelled")).toBeTrue()
  expect(result[0].retryAt).toBe(5000)
  expect(result.map((r) => r.attempts)).toEqual([1, 0, 0, 0])
})
