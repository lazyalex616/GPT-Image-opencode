import { afterEach, beforeEach, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { z } from "zod"
import { createBatchTool } from "../../src/batch"
import { digest, openStore } from "../../src/batch-store"
import { createImagegenTool } from "../../src/imagegen"
import { saveGeneratedImage } from "../../src/output-image"
import { PNG_BASE64, PNG_BUFFER } from "./fixtures"

let root: string
let dir: string
let batchStateDir: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "gpt-batch-"))
  dir = path.join(root, "project")
  batchStateDir = path.join(root, "state")
  await fs.mkdir(dir)
  dir = await fs.realpath(dir)
})
afterEach(async () => {
  // Bun's node:sqlite adapter releases the Windows file after statement finalization.
  if (process.platform === "win32") Bun.gc(true)
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
})
const make = (i: number) => ({ id: `item${i}`, prompt: `private text ${i}`, out: `asset${i}.png`, size: "1254x1254" })
const jobs = (n: number) => Array.from({ length: n }, (_, i) => make(i))
const rows = (r: { metadata: Record<string, unknown> }) =>
  r.metadata.rows as { state: string; id: string; revision: number; out: string; parent?: unknown }[]
function fake(onCall?: (prompt: string, images: string[], signal?: AbortSignal) => Promise<void>, concurrency = 3) {
  const imagegen = createImagegenTool({}, async () => {
    throw new Error("Network prohibited")
  })
  imagegen.execute = async (input, directory, signal, host) => {
    // This stub consumes only the common fields of current and legacy jobs.
    const args = imagegen.schema.strip().parse(input)
    for (const file of args.images ?? []) host?.verifyInput?.(file, await fs.readFile(file))
    host?.beforeSubmit?.()
    await onCall?.(args.prompt, args.images ?? [], signal)
    const out = await saveGeneratedImage(args.out, directory, PNG_BASE64)
    return { ...out, attempts: [{ ...out.image, issues: [] }], previews: [] }
  }
  return createBatchTool(imagegen, { batchStateDir, concurrency })
}

test("rejects extension-only batch destinations before starting the first image", async () => {
  let calls = 0
  const tool = fake(async () => {
    calls++
  })
  for (const invalid of [{ out: ".gif" }, { out: "assets/.webp" }, { exports: [{ out: ".jpg" }] }]) {
    await expect(tool.execute({ batch: "bad-path", jobs: [make(0), { ...make(1), ...invalid }] }, dir)).rejects.toThrow(
      "out",
    )
  }
  expect(calls).toBe(0)
})

test("schema supports 100 jobs and execution verifies all permissions before the pilot", async () => {
  const tool = fake()
  expect(z.toJSONSchema(tool.schema, { io: "input" }).type).toBe("object")
  const current = jobs(100).map(({ size: _size, ...job }) => ({ ...job, aspectRatio: "1:1" }))
  expect(tool.schema.safeParse({ batch: "one", jobs: current }).success).toBeTrue()
  expect(tool.schema.safeParse({ batch: "one", jobs: [...current, current[0]] }).success).toBeFalse()
  expect(tool.schema.safeParse({ batch: "one", jobs: current.slice(0, 2), concurrency: 33 }).success).toBeFalse()
  await expect(tool.execute({ batch: "one", jobs: [make(0), make(0)] }, dir)).rejects.toThrow("distinct")
  await expect(tool.execute({ batch: "one", jobs: [make(0), { ...make(1), out: "../bad.png" }] }, dir)).rejects.toThrow(
    "approval",
  )
  await expect(
    tool.execute({ batch: "one", jobs: [make(0), { ...make(1), images: ["missing.png"] }] }, dir),
  ).rejects.toThrow()
  expect(await fs.readdir(dir)).toHaveLength(0)
  const dry = await tool.execute({ batch: "one", jobs: jobs(60), maxCalls: 0 }, dir)
  expect(rows(dry).every((r) => r.state === "held")).toBeTrue()
  expect(dry.metadata.calls).toBe(0)
})
test("rolled completion order preserves stable IDs, request budget and collision-safe outputs", async () => {
  let active = 0
  let peak = 0
  let passed = false
  const starts: string[] = []
  const tool = fake(async (prompt) => {
    starts.push(prompt)
    if (!passed && starts.length !== 1) throw new Error("premature")
    peak = Math.max(++active, peak)
    await wait(prompt.endsWith("1") ? 40 : 5)
    active--
    passed = true
  })
  const plan = { batch: "批量", jobs: jobs(8).map((j) => ({ ...j, out: "same.png" })) }
  const part = await tool.execute({ ...plan, maxCalls: 5, concurrency: 8 }, dir)
  expect(part.metadata.calls).toBe(5)
  expect(peak).toBe(3)
  expect(rows(part).map((r) => r.id)).toEqual(plan.jobs.map((j) => j.id))
  expect(rows(part).filter((r) => r.state === "done")).toHaveLength(5)
  const resumed = await fake().execute(plan, dir)
  expect(resumed.metadata.calls).toBe(3)
  expect(rows(resumed).filter((r) => r.state === "reused")).toHaveLength(5)
  expect((await fs.readdir(dir)).length).toBe(8)
  expect((await tool.execute(plan, dir)).metadata.calls).toBe(0)
})
test("history, parent edits, independent branches and restoration never store raw prompts", async () => {
  const requests: string[][] = []
  const tool = fake(async (_, images) => {
    requests.push(images)
  })
  const p = { batch: "art", jobs: [make(0)] }
  const a = await tool.execute(p, dir)
  const parent = { id: "item0", revision: 1 }
  const b = await tool.execute({ batch: "art", jobs: [{ ...make(0), prompt: "private correction", parent }] }, dir)
  const c = await tool.execute({ batch: "art", jobs: [{ ...make(1), parent, images: [rows(b)[0].out] }] }, dir)
  expect(rows(b)[0].revision).toBe(2)
  expect(rows(c)[0].revision).toBe(1)
  expect(requests).toEqual([[], [rows(a)[0].out], [rows(a)[0].out, rows(b)[0].out]])
  const history = await tool.execute({ batch: "art", action: "history" }, dir)
  expect(rows(history)).toHaveLength(3)
  expect(rows(history)[0].parent).toEqual(parent)
  // macOS resolves temporary directories under /private/var. Check the
  // entire canary prompts, including the edit, independently of file paths.
  const database = await fs.readFile(path.join(batchStateDir, "batch.sqlite"))
  for (const prompt of [make(0).prompt, "private correction", make(1).prompt]) {
    expect(JSON.stringify(history)).not.toContain(prompt)
    expect(database.includes(prompt)).toBeFalse()
  }
  expect(rows(await tool.execute({ batch: "art", action: "history", id: "item0", before: 2 }, dir))).toHaveLength(1)
  const r = await tool.execute({ batch: "art", action: "restore", ...parent, out: make(0).out }, dir)
  expect(rows(r)[0].out).not.toBe(rows(a)[0].out)
  expect(await fs.readFile(rows(r)[0].out)).toEqual(PNG_BUFFER)
  expect(r.metadata.calls).toBe(0)
  expect((await tool.execute(p, dir)).metadata.calls).toBe(0)
  expect(
    (await tool.execute({ batch: "art", jobs: [{ ...make(0), model: "gpt-image-2.6" }] }, dir)).metadata.calls,
  ).toBe(1)
})
test("cancellation in flight and ambiguous transport failures are never auto-replayed", async () => {
  const controller = new AbortController()
  const tool = fake(async (_, __, signal) => {
    controller.abort()
    signal?.throwIfAborted()
  })
  const p = { batch: "stop", jobs: jobs(3) }
  const first = await tool.execute(p, dir, controller.signal)
  expect(rows(first).map((r) => r.state)).toEqual(["unknown", "cancelled", "cancelled"])
  const next = await fake().execute({ ...p, retryRejected: true }, dir)
  expect(next.metadata.calls).toBe(2)
  expect(rows(next).map((r) => r.state)).toEqual(["unknown", "done", "done"])
  await fs.writeFile(path.join(dir, "found.png"), PNG_BUFFER)
  const recovered = await fake().execute(
    { batch: "stop", action: "reconcile", id: "item0", revision: 1, out: "found.png" },
    dir,
  )
  expect(recovered.metadata.calls).toBe(0)
  expect(rows(await fake().execute(p, dir)).every((r) => r.state === "reused")).toBeTrue()
})
test("crash recovery treats an uncommitted network outcome as unknown", async () => {
  const scope = digest(JSON.stringify([dir, "crash"]))
  const db = await openStore(scope, { batchStateDir })
  try {
    db.claim(3)
    db.start(
      "item0",
      digest(JSON.stringify(["direct", "gpt-image-2", make(0).prompt, "1254x1254", "opaque", null, null, []])),
    )
  } finally {
    db.close()
  }
  const result = await fake().execute({ batch: "crash", jobs: jobs(1) }, dir)
  expect(result.metadata.calls).toBe(0)
  expect(rows(result)[0].state).toBe("unknown")
})
test("only confirmed refusals allow explicit retry. Rate limits hold other batches", async () => {
  const p = { batch: "retry", jobs: jobs(1) }
  const rejected = fake(async () => {
    throw new Error("codex images request failed: 400. test")
  })
  expect(rows(await rejected.execute(p, dir))[0].state).toBe("rejected")
  expect((await fake().execute(p, dir)).metadata.calls).toBe(0)
  expect((await fake().execute({ ...p, retryRejected: true }, dir)).metadata.calls).toBe(1)
  const limited = fake(async () => {
    throw new Error("codex images request failed: 429. test")
  })
  const result = await limited.execute({ batch: "limit", jobs: jobs(3) }, dir)
  expect(rows(result).map((r) => r.state)).toEqual(["rejected", "held", "held"])
  expect((await fake().execute({ batch: "next", jobs: jobs(1) }, dir)).metadata.calls).toBe(0)
})
test("a changed asset cannot be reused or promoted as an edit target", async () => {
  const p = { batch: "change", jobs: jobs(1) }
  const saved = await fake().execute(p, dir)
  await fs.writeFile(rows(saved)[0].out, "corrupt")
  expect(rows(await fake().execute(p, dir))[0].state).toBe("unverified")
  const parent = { id: "item0", revision: 1 }
  await expect(fake().execute({ batch: "change", jobs: [{ ...make(1), parent }] }, dir)).rejects.toThrow("changed")
  await expect(fake().execute({ batch: "change", action: "restore", ...parent, out: "y.png" }, dir)).rejects.toThrow(
    "changed",
  )
})
test("a second session cannot race the same plan and history remains readable", async () => {
  let release!: () => void
  let enter!: () => void
  const block = new Promise<void>((r) => {
    release = r
  })
  const started = new Promise<void>((r) => {
    enter = r
  })
  const p = { batch: "hold", jobs: jobs(1) }
  const launch = fake(async () => {
    enter()
    await block
  }).execute(p, dir)
  try {
    await started
    await expect(fake().execute(p, dir)).rejects.toThrow("already running")
    const history = await fake().execute({ action: "history", batch: "hold" }, dir)
    expect(rows(history)[0].state).toBe("running")
  } finally {
    release()
    await launch
  }
})
test("separate batches share a bounded window across independent instances", async () => {
  let active = 0
  let peak = 0
  const run = async () => {
    peak = Math.max(++active, peak)
    await wait(30)
    active--
  }
  // Both workers own temporary handles until they finish. A slow Windows runner
  // can take longer than the default five seconds to launch ten native saves.
  const results = await Promise.allSettled(
    ["a", "b"].map((batch) => fake(run, 2).execute({ batch, jobs: jobs(5) }, dir)),
  )
  for (const result of results) {
    if (result.status === "rejected") throw result.reason
    expect(result.value.metadata.calls).toBe(5)
  }
  expect(peak).toBe(2)
}, 30000)
test("large offline batch with the actual generation tool and mocked transport uses exactly 60 requests", async () => {
  const original = globalThis.fetch
  let calls = 0
  const options = { batchStateDir, concurrency: 8, baseURL: "https://example.invalid" }
  const real = createImagegenTool(options, async () => {
    throw new Error("Unexpected auth")
  })
  const tool = createBatchTool(real, options)
  const args = { batch: "large", jobs: jobs(60), concurrency: 8 }
  try {
    globalThis.fetch = (async (url) => {
      if (String(url) !== "https://example.invalid/images/generations") throw new Error("Unexpected target")
      calls++
      return Response.json({ data: [{ b64_json: PNG_BASE64 }] })
    }) as typeof fetch
    const result = await tool.execute(args, dir)
    expect(calls).toBe(60)
    expect(rows(result).every((r) => r.state === "done")).toBeTrue()
    expect(new Set(rows(result).map((r) => r.out)).size).toBe(60)
    expect((await tool.execute(args, dir)).metadata.calls).toBe(0)
    expect(calls).toBe(60)
  } finally {
    globalThis.fetch = original
  }
}, 30000)

test("a queued edit cannot send different bytes after approval", async () => {
  const ref = path.join(dir, "approved.png")
  await fs.writeFile(ref, PNG_BUFFER)
  let calls = 0
  const tool = fake(async () => {
    calls++
    await fs.writeFile(ref, "changed")
  })
  const result = await tool.execute({ batch: "changed", jobs: [make(0), { ...make(1), images: [ref] }] }, dir)
  expect(calls).toBe(1)
  expect(rows(result)[1].state).toBe("rejected")
  expect(result.message).toContain("reference changed")
})

test("history is isolated by project and redacts external paths", async () => {
  const tool = fake()
  const target = path.join(root, "external")
  await fs.mkdir(target)
  let asked = 0
  const batch = "shared"
  const asset = { ...make(0), out: path.join(target, "external-file.png") }
  await tool.execute({ batch, jobs: [asset] }, dir, undefined, {
    external: async () => {
      asked++
    },
  })
  expect(asked).toBe(1)
  const history = await tool.execute({ batch, action: "history" }, dir)
  expect(history.message).not.toContain(root)
  expect(rows(history)[0].out).toBe("[external PNG]")
  expect(rows(await tool.execute({ batch, action: "history" }, target))).toEqual([])
})
