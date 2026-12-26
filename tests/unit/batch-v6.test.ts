import { afterEach, beforeEach, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createAnimationTool } from "../../src/animation"
import { createBatchTool } from "../../src/batch"
import { digest, openStore } from "../../src/batch-store"
import { createImagegenTool } from "../../src/imagegen"
import { ImageQueue } from "../../src/queue"
import { PNG_BASE64, PNG_BUFFER } from "./fixtures"

let root: string, dir: string, batchStateDir: string
const original = globalThis.fetch
const url = "https://mock.invalid"
const batch = "issues"
const strict = (n: number) => ({
  id: `art-${n}`,
  size: "1672x941",
  nativeSize: "3840x2160",
  requireNative: true,
  prompt: `PRIVATE TEXT ${n}`,
  out: `a${n}.png`,
})
const ordinary = (n: number) => ({
  id: `normal-${n}`,
  size: "1254x1254",
  prompt: `PRIVATE TEXT ${n}`,
  out: `normal${n}.png`,
})
const animated = (n: number) => ({
  id: `loop-${n}`,
  out: `loop${n}.gif`,
  prompt: `PRIVATE TEXT ${n}`,
  frame_count: 2,
  frame_duration_ms: 100,
})
// Same two-frame fixture as the packaged animation test.
const gif64 =
  "R0lGODlhCAAIAIAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgAAACwAAAAACAAIAIAAAAAAaYACDESOYXnLniCSjVVbAAAh+QQJCgAAACwAAAAACAAIAIAAAAABaYACDESOYXnLniCSjVVbAAA7"
const replies = (body: Record<string, unknown>) =>
  Response.json({ data: [{ b64_json: body.output_format === "gif" ? gif64 : PNG_BASE64 }] })
const requests: Record<string, unknown>[] = []
const priorities: string[] = []
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "gpt-batch6-"))
  dir = path.join(root, "job")
  await fs.mkdir(dir)
  dir = await fs.realpath(dir)
  batchStateDir = path.join(root, "journal")
  requests.length = priorities.length = 0
})
afterEach(async () => {
  globalThis.fetch = original
  if (process.platform === "win32") Bun.gc(true)
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
})
function create(reply = replies) {
  globalThis.fetch = (async (endpoint, init) => {
    if (!String(endpoint).startsWith(`${url}/`)) throw new Error("offline fixture only")
    const body = JSON.parse(String(init?.body))
    requests.push(body)
    return reply(body)
  }) as typeof fetch
  const options = { baseURL: url, batchStateDir }
  const auth = async () => {
    throw new Error("auth disabled")
  }
  const queue = new ImageQueue()
  const image = createImagegenTool(options, auth, queue)
  const execute = image.execute
  image.execute = (input, directory, signal, host) => {
    priorities.push(host?.priority ?? "")
    return execute(input, directory, signal, host)
  }
  return createBatchTool(image, options, undefined, createAnimationTool(options, auth, queue))
}

type Result = Awaited<ReturnType<ReturnType<typeof createBatchTool>["execute"]>>
const rows = (r: Result) =>
  r.metadata.rows as {
    id: string
    state: string
    reason?: string
    review?: boolean
    frames?: number
    durationMs?: number
    revision: number
    out: string
    format?: string
    failureKind?: string
  }[]

test("subscription restores legacy receipts, holds pending strict work and keeps aspect ratios distinct", async () => {
  const legacy = strict(0)
  const file = path.join(dir, legacy.out)
  await fs.writeFile(file, PNG_BUFFER)
  const db = await openStore(digest(JSON.stringify([dir, batch])), { batchStateDir })
  try {
    db.claim(3)
    const key = digest(
      JSON.stringify([
        "direct",
        "gpt-image-2",
        legacy.prompt,
        legacy.size,
        "opaque",
        null,
        null,
        [],
        { nativeSize: legacy.nativeSize, requireNative: true },
      ]),
    )
    db.complete(db.start(legacy.id, key), file, digest(PNG_BUFFER), 1, 1, false)
  } finally {
    db.close()
  }
  const config = { batchStateDir }
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    requests.push(body)
    return replies(body)
  }) as typeof fetch
  const tool = createBatchTool(
    createImagegenTool(config, async () => ({ type: "oauth", access: "offline" })),
    config,
  )
  const job = { id: "ratio", out: "new.png", prompt: "test", aspectRatio: "4:5" }
  const manifest = "old.json"
  await fs.writeFile(path.join(dir, manifest), JSON.stringify([legacy, strict(1), job]))
  const result = await tool.execute({ batch, manifest, maxCalls: 3 }, dir)
  expect(rows(result).map((r) => r.state)).toEqual(["reused", "held", "done"])
  expect(rows(result)[1].reason).toContain("Subscriptions cannot")
  expect(requests).toEqual([{ background: "opaque", prompt: "test Use a 4:5 aspect ratio." }])
  expect((await tool.execute({ batch, manifest, maxCalls: 3 }, dir)).metadata.calls).toBe(0)
  expect((await tool.execute({ batch, jobs: [{ ...job, aspectRatio: "16:9" }] }, dir)).metadata.calls).toBe(1)
  expect(requests[1].prompt).toContain("16:9")
  const plain = { id: job.id, prompt: job.prompt, out: job.out }
  const run = async (overrides: Record<string, string>) =>
    (await tool.execute({ batch, jobs: [{ ...plain, ...overrides }] }, dir)).metadata.calls
  expect(await run({ size: "1672x941" })).toBe(0)
  expect(await run({ aspectRatio: "32:18" })).toBe(0)
  expect(await run({ aspectRatio: "7:3" })).toBe(1)
  expect(await run({ aspectRatio: "21:9" })).toBe(0)
  expect(await run({})).toBe(1)
  expect(await run({ aspectRatio: "auto" })).toBe(0)
  expect(requests[3].prompt).toBe("test")
  const inherited = {
    batch,
    defaults: { size: "1254x1254" },
    presets: { wide: { aspectRatio: "16:9" } },
    jobs: [{ ...plain, preset: "wide" }],
  }
  expect((await tool.execute(inherited, dir)).metadata.calls).toBe(0)
  expect(
    (await tool.execute({ ...inherited, jobs: [{ ...plain, preset: "wide", aspectRatio: "4:5" }] }, dir)).metadata
      .calls,
  ).toBe(0)
  expect(
    (await tool.execute({ ...inherited, jobs: [{ ...plain, preset: "wide", size: "1672x941" }] }, dir)).metadata.calls,
  ).toBe(0)
})
test("strict groups fail independently and policy-held work cannot steal the remaining budget", async () => {
  const other = (n: number) => ({ ...strict(n), nativeQuality: "high" })
  const req = { batch, jobs: [strict(1), strict(2), other(3), other(4), ordinary(5), ordinary(6)], maxCalls: 4 }
  const first = await create().execute(req, dir)
  expect(first.metadata.calls).toBe(4)
  expect(rows(first).map((r) => r.state)).toEqual(["done", "held", "done", "held", "done", "done"])
  expect(rows(first)[0].review).toBeTrue()
  expect(first.metadata.scheduling).toMatchObject({ pilots: 3, heldGroups: 2 })
  expect(first.metadata.progress).toMatchObject({ state: "review" })
  expect((await create().execute({ ...req, action: "resume" }, dir)).metadata.calls).toBe(0)
  const repeated = await create().execute(req, dir)
  expect(rows(repeated)[1].state).toBe("held")
  expect(requests.length).toBe(4)
  expect(JSON.stringify(first)).not.toContain("PRIVATE TEXT")
})
test("a held capability survives a process boundary and segment with no pilot in scope", async () => {
  const manifest = "plan.json"
  await fs.writeFile(path.join(dir, manifest), JSON.stringify([strict(1), strict(2), ordinary(3)]))
  const first = await create().execute({ batch, manifest, maxCalls: 1, segmentSize: 1 }, dir)
  expect(first.metadata.calls).toBe(1)
  const second = await create().execute({ batch, action: "resume", segmentSize: 2, maxCalls: 2 }, dir)
  expect(rows(second).map((r) => r.state)).toEqual(["held", "done"])
  expect(second.metadata.calls).toBe(1)
  expect(requests.length).toBe(2)
})
test("an acceptance-only change reuses the original bytes and revalidates before another job", async () => {
  const soft = { ...strict(1), requireNative: false }
  await create().execute({ batch, jobs: [soft] }, dir)
  const check = await create().execute({ batch, jobs: [strict(1), strict(2)] }, dir)
  expect(rows(check).map((r) => r.state)).toEqual(["reused", "held"])
  expect(check.metadata.calls).toBe(0)
  const allowed = await create().execute({ batch, jobs: [{ ...soft, out: "photo.webp" }] }, dir)
  expect(rows(allowed)[0].out).toEndWith("photo.webp")
  expect(requests.length).toBe(1)
})
test("old true and false receipt keys still match the policy-independent request", async () => {
  const db = await openStore(digest(JSON.stringify([dir, batch])), { batchStateDir })
  try {
    db.claim(3)
    for (const n of [0, 1]) {
      const job = strict(n)
      const fp = digest(
        JSON.stringify([
          url,
          "gpt-image-2",
          job.prompt,
          job.size,
          "opaque",
          null,
          null,
          [],
          { nativeSize: job.nativeSize, requireNative: !!n },
        ]),
      )
      const point = db.start(job.id, fp)
      const file = path.join(dir, job.out)
      await fs.writeFile(file, PNG_BUFFER)
      db.complete(point, file, digest(PNG_BUFFER), 1, 1, false)
    }
  } finally {
    db.close()
  }
  const result = await create().execute(
    { batch, jobs: [strict(0), { ...strict(1), requireNative: false }, strict(2)] },
    dir,
  )
  expect(rows(result).map((r) => r.state)).toEqual(["reused", "reused", "held"])
  expect(rows(result)[0].review).toBeTrue()
  expect(requests).toHaveLength(0)
})
test("duplicate policies and advisory progress do not affect durable send accounting", async () => {
  const jobs = [ordinary(0), { ...ordinary(1), prompt: ordinary(0).prompt }, ordinary(2)]
  const tool = create()
  await expect(tool.execute({ batch, jobs, duplicatePolicy: "reject" }, dir)).rejects.toThrow("Duplicate")
  expect(requests.length).toBe(0)
  const notices: string[] = []
  const changed = await tool.execute({ batch, jobs, duplicatePolicy: "skip", priority: "normal" }, dir, undefined, {
    onProgress: (text) => {
      notices.push(text)
      throw new Error("optional UI unavailable")
    },
  })
  expect(rows(changed).map((r) => r.state)).toEqual(["done", "duplicate", "done"])
  expect(priorities).toEqual(["normal", "normal"])
  expect(notices.join(" ")).not.toContain("PRIVATE TEXT")
  expect(notices.join(" ")).toContain("ETA")
  const rest = await tool.execute({ batch, jobs }, dir)
  expect(rest.metadata.calls).toBe(1)
  expect(priorities.at(-1)).toBe("background")
})
test("a GIF round trip preserves native bytes, duration, frame count and separation from stills", async () => {
  const tool = create()
  const req = { batch, jobs: [{ ...animated(1), motion: "gentle clockwise loop", text: ["A"] }, ordinary(2)] }
  const r = await tool.execute(req, dir)
  expect(r.metadata.calls).toBe(2)
  expect(rows(r)[0]).toMatchObject({ format: "gif", frames: 2, durationMs: 200 })
  expect(requests[0].output_format).toBe("gif")
  expect(requests[0].prompt).toContain("gentle clockwise loop")
  const action = { batch, id: "loop-1", revision: 1 }
  const history = await tool.execute({ ...action, action: "history" }, dir)
  expect(rows(history)[0]).toMatchObject({ frames: 2, durationMs: 200 })
  expect((await tool.execute(req, dir)).metadata.calls).toBe(0)
  const restore = await tool.execute({ ...action, action: "restore", out: "loop1.gif" }, dir)
  expect(rows(restore)[0].out).toEndWith("-v2.gif")
  expect(await fs.readFile(rows(restore)[0].out)).toEqual(Buffer.from(gif64, "base64"))
  await expect(tool.execute({ ...action, action: "restore", out: "wrong.png" }, dir)).rejects.toThrow("type")
  const overview = await tool.execute({ batch, action: "overview", out: "sheet.png" }, dir)
  expect(rows(overview).map((r) => r.id)).toEqual(["normal-2"])
  expect(requests).toHaveLength(2)
})
test("a GIF timing mismatch stops its group while another native GIF pilot is accepted", async () => {
  const bad = (n: number) => ({ ...animated(n), frame_count: 3, requireNative: true })
  const good = (n: number) => ({ ...animated(n), requireNative: true })
  const input = { batch, jobs: [bad(1), bad(2), good(3), good(4)] }
  const result = await create().execute(input, dir)
  expect(rows(result).map((r) => r.state)).toEqual(["done", "held", "done", "done"])
  expect(rows(result)[0].review).toBeTrue()
  expect((await create().execute(input, dir)).metadata.calls).toBe(0)
  expect(requests.length).toBe(3)
})
test("an invalid GIF response is ambiguous and may only be reconciled with a valid GIF", async () => {
  const tool = create(() => Response.json({ data: [{ b64_json: PNG_BASE64 }] }))
  const jobs = [animated(1)]
  const result = await tool.execute({ batch, jobs }, dir)
  expect(rows(result)[0].state).toBe("unknown")
  await tool.execute({ batch, jobs, retryRejected: true }, dir)
  expect(requests).toHaveLength(1)
  const req = { batch, action: "reconcile", id: "loop-1", revision: 1 }
  await expect(tool.execute({ ...req, out: "wrong.png" }, dir)).rejects.toThrow("type")
  await fs.writeFile(path.join(dir, "recovered.gif"), Buffer.from(gif64, "base64"))
  await tool.execute({ ...req, out: "recovered.gif" }, dir)
  expect((await create().execute({ batch, jobs }, dir)).metadata.calls).toBe(0)
})
test("duplicate skip persists between manifest segments and strict approval cannot replay lost attempts", async () => {
  const manifest = "duplicates.json"
  const first = ordinary(1)
  await fs.writeFile(path.join(dir, manifest), JSON.stringify([first, { ...ordinary(2), prompt: first.prompt }]))
  const req = { batch, manifest, segmentSize: 1, maxCalls: 1, duplicatePolicy: "skip" }
  await create().execute(req, dir)
  const second = await create().execute({ batch, action: "resume", maxCalls: 1 }, dir)
  expect(rows(second)[0].state).toBe("duplicate")
  expect(requests.length).toBe(1)
})
test("unknown submissions remain blocked even after changing requireNative and enabling explicit retry", async () => {
  const tool = create(() => {
    throw new Error("PRIVATE TEXT")
  })
  const first = await tool.execute({ batch, jobs: [strict(1)] }, dir)
  expect(rows(first)[0].state).toBe("unknown")
  const reply = await create().execute(
    { batch, jobs: [{ ...strict(1), requireNative: false }], retryRejected: true },
    dir,
  )
  expect(rows(reply)[0].state).toBe("unknown")
  expect(requests).toHaveLength(1)
  expect(JSON.stringify(reply)).not.toContain("PRIVATE TEXT")
})
test("a known refusal blocks its strict siblings without stopping an independent group", async () => {
  const tool = create((body) => (body.size === "3840x2160" ? new Response(null, { status: 400 }) : replies(body)))
  const jobs = [strict(1), strict(2), ordinary(3)]
  const declined = await tool.execute({ batch, jobs }, dir)
  expect(rows(declined).map((r) => r.state)).toEqual(["rejected", "held", "done"])
  expect(rows(declined)[0].failureKind).toBe("invalid_request")
  expect((await create().execute({ batch, jobs }, dir)).metadata.calls).toBe(0)
  const retry = await create().execute({ batch, jobs, retryRejected: true }, dir)
  expect(retry.metadata.calls).toBe(1)
  expect(rows(retry)[0].revision).toBe(1)
  expect(rows(retry)[1].state).toBe("held")
})
test("model and generation IDs remain private and a changed brief creates a new source", async () => {
  const tool = create(() =>
    Response.json({
      request_id: "req_1234567812345678",
      generation_id: "gen_1234567812345678",
      model: "gpt-image-2.6",
      data: [{ b64_json: PNG_BASE64 }],
    }),
  )
  const jobs = [{ ...ordinary(1), preserve: ["typography"], text: ["Label"], changes: ["Move the logo"] }]
  const first = await tool.execute({ batch, jobs }, dir)
  expect(JSON.stringify(first)).not.toContain("1234567812345678")
  expect(requests[0].prompt).toContain("typography")
  expect(requests[0].prompt).toContain("Label")
  const changed = await tool.execute({ batch, jobs: [{ ...jobs[0], text: ["Second label"] }] }, dir)
  expect(rows(changed)[0].revision).toBe(2)
  expect(JSON.stringify(await tool.execute({ batch, action: "history" }, dir))).not.toContain("1234567812345678")
})
test("auto review gates the series once, then pauses each segment for explicit decisions", async () => {
  const input = { batch, jobs: [ordinary(1), ordinary(2), ordinary(3)], autoReview: true, maxTotalRequests: 3 }
  const tool = create()
  const first = await tool.execute(input, dir)
  expect(first.metadata.calls).toBe(1)
  expect(first.metadata.progress).toMatchObject({ state: "awaiting_review", position: 1 })
  expect((await tool.execute({ ...input, action: "resume" }, dir)).metadata.calls).toBe(0)
  const pending = await tool.execute({ action: "review", batch }, dir)
  expect(rows(pending).map((r) => r.id)).toEqual(["normal-1"])
  await tool.execute({ action: "review", batch, id: "normal-1", revision: 1, decision: "accept" }, dir)
  expect((await tool.execute({ ...input, action: "resume" }, dir)).metadata.calls).toBe(2)
  expect(rows(await tool.execute({ batch, action: "review" }, dir)).length).toBe(2)
  expect(requests.length).toBe(3)
})
test("an authorized correction uses the PNG as a reference once and preserves original and budget", async () => {
  const tool = create()
  const input = { batch, jobs: [ordinary(1), ordinary(2)], autoReview: true, maxCorrections: 1, maxTotalRequests: 2 }
  await tool.execute(input, dir)
  const req = {
    action: "review",
    batch,
    decision: "revise",
    feedback: "move right",
    id: "normal-1",
    revision: 1,
    maxCalls: 1,
  }
  await expect(tool.execute({ ...req, maxCalls: 2 }, dir)).rejects.toThrow("maxCalls")
  const edited = await tool.execute(req, dir)
  expect(edited.metadata.calls).toBe(1)
  expect(rows(edited)[0].revision).toBe(2)
  expect(requests[1].images).toHaveLength(1)
  expect(await fs.readFile(path.join(dir, "normal1.png"))).toEqual(PNG_BUFFER)
  await expect(tool.execute({ ...req, revision: 2 }, dir)).rejects.toThrow("budget")
  await tool.execute({ ...req, revision: 2, decision: "accept" }, dir)
  expect((await tool.execute({ ...input, action: "resume" }, dir)).metadata.calls).toBe(0)
  expect(requests).toHaveLength(2)
})
test("an explicitly reviewed GIF correction uses sampled references", async () => {
  const tool = create()
  await tool.execute({ batch, jobs: [animated(1)], autoReview: true, maxCorrections: 1 }, dir)
  const edited = await tool.execute(
    { action: "review", batch, id: "loop-1", revision: 1, decision: "revise", feedback: "rotate", maxCalls: 1 },
    dir,
  )
  expect(edited.metadata.calls).toBe(1)
  expect(requests[1].images).toHaveLength(2)
  expect(rows(edited)[0]).toMatchObject({ sampledReferences: 2 })
  expect(rows(edited)[0].out).toEndWith("-v2.gif")
})

test("one failed native pilot holds the other 99 jobs even after reopening the batch", async () => {
  const args = {
    batch,
    jobs: Array.from({ length: 100 }, (_, index) => strict(index + 1)),
    pageSize: 100,
    concurrency: 32,
  }
  const result = await create().execute(args, dir)
  expect(result.metadata.calls).toBe(1)
  expect(rows(result).filter((r) => r.state === "held")).toHaveLength(99)
  expect((await create().execute(args, dir)).metadata.calls).toBe(0)
  expect(requests).toHaveLength(1)
}, 20000)
