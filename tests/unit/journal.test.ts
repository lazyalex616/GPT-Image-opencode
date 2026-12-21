import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { hash, type Journal, type JournalOptions, journal } from "../../src/journal"
import { nativeRequest } from "../../src/native"
import { parseOptions } from "../../src/options"
import { ImageQueue } from "../../src/queue"
import { createReviewTool } from "../../src/review"
import { PNG_BASE64, PNG_BUFFER } from "./fixtures"

let root: string, project: string, other: string, dbFile: string
let cfg: ReturnType<typeof parseOptions>
const opened: Journal[] = []
const originalFetch = globalThis.fetch
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "journal-test-"))
  project = join(root, "project")
  other = join(root, "other")
  await fs.mkdir(project)
  await fs.mkdir(other)
  cfg = parseOptions({
    batchStateDir: join(root, "state"),
    baseURL: "https://mock.invalid",
    concurrency: 1,
    deduplicate: true,
  })
  dbFile = join(root, "state", "requests.sqlite")
})
afterEach(async () => {
  globalThis.fetch = originalFetch
  for (const db of opened.splice(0)) db.close()
  if (process.platform === "win32") Bun.gc(true)
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
})

async function open(dir = project, options: JournalOptions = cfg) {
  const db = await journal(options, dir)
  opened.push(db)
  return db
}

// Only disposable test workers are launched. The worker exits itself after
// publishing its marker or timing out. No process is ever sent a stop signal.
function worker(body: string) {
  const entry = new URL("../../src/journal.ts", import.meta.url).href
  const code = [
    `import {journal} from ${JSON.stringify(entry)}`,
    `const dir=${JSON.stringify(project)}`,
    `const options=${JSON.stringify({ batchStateDir: cfg.batchStateDir, baseURL: cfg.baseURL, concurrency: 4 })}`,
    "const next=async()=>{const log=await journal(options,dir);await log.reserve('still','normal',{},undefined,AbortSignal.timeout(4000));return log}",
    body,
  ].join("\n")
  const child = spawn(process.execPath, ["-e", code], {
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let error = ""
  child.stderr.on("data", (chunk) => {
    error += String(chunk)
  })
  return new Promise<number>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code) => {
      if (code === null) reject(new Error("worker did not exit normally"))
      else if (error && code !== 0 && code !== 17) reject(new Error(error))
      else resolve(code)
    })
  })
}

test("a separate Bun process observes the smallest active concurrency cap and preserves a live reservation", async () => {
  const owner = await open()
  await owner.reserve("still", "interactive", {}, undefined)
  const child = worker("const db=await next();db.finish(db.id,{width:8});db.close()")
  try {
    for (let i = 0; i < 100 && !owner.status().counts.waiting; i++) await Bun.sleep(20)
    owner.reap()
    expect(owner.status().counts).toMatchObject({ reserved: 1, waiting: 1 })
  } finally {
    owner.finish(owner.id, { width: 12 })
    expect(await child).toBe(0)
  }
  expect(owner.status().counts).toEqual({ saved: 2 })
}, 10000)

test("dead owners yield distinct never-sent, uncertain and byte-recoverable outcomes", async () => {
  const code = await worker(
    [
      "const a=await next()",
      "const b=await next();b.submitted()",
      "const c=await next();c.submitted();c.stage(Buffer.from('interrupted'),{})",
      "process.exit(17)",
    ].join("\n"),
  )
  expect(code).toBe(17)
  const recover = await open()
  expect(recover.status().counts).toEqual({ not_sent: 1, unknown: 1, recoverable: 1 })
  const rows = recover.history(5)
  const id = String(rows.find((row) => row.state === "recoverable")?.id)
  expect(() => recover.take(String(rows.find((row) => row.state === "unknown")?.id))).toThrow()
  expect(recover.take(id).toString()).toBe("interrupted")
  expect(() => recover.take(id)).toThrow()
  recover.finish(id, { width: 10 })
  expect(recover.status().counts.saved).toBe(1)
  const verify = new DatabaseSync(dbFile)
  try {
    expect(verify.prepare("SELECT count(*) AS n FROM pending").get()?.n).toBe(0)
  } finally {
    verify.close()
  }
}, 10000)

test("duplicate submissions are project-scoped, released on completion and cancelled waits do not dispatch", async () => {
  const owner = await open()
  const waiter = await open()
  const duplicate = await open()
  const fp = hash("brief")
  await owner.reserve("edit", "normal", {}, fp)
  await expect(duplicate.reserve("edit", "interactive", {}, fp)).rejects.toThrow("Duplicate")
  const abort = new AbortController()
  const blocked = waiter.reserve("edit", "normal", {}, undefined, abort.signal)
  expect(owner.status().counts.waiting).toBe(1)
  abort.abort()
  await expect(blocked).rejects.toThrow()
  waiter.set("not_sent")
  owner.finish(owner.id, { width: 8 })
  await duplicate.reserve("edit", "normal", {}, fp, AbortSignal.timeout(2000))
  expect(owner.status().counts).toEqual({ reserved: 1, saved: 1, not_sent: 1 })
})

test("native deduplication is independent of output names and aborting a queued job releases its place", async () => {
  let sends = 0
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  globalThis.fetch = (async (url) => {
    expect(String(url)).toBe("https://mock.invalid/images/generations")
    sends++
    arrived.resolve()
    await release.promise
    return Response.json({ data: [{ b64_json: PNG_BASE64 }] })
  }) as typeof fetch
  const request = (out: string, prompt: string, signal?: AbortSignal) =>
    nativeRequest(
      cfg,
      async () => undefined,
      {
        prompt,
        size: "1254x1254",
        images: [],
        background: "transparent",
      },
      signal,
      {},
      project,
      join(project, out),
      async (bytes) => ({ width: 1, height: 1, format: "png", transparent: true, bytes: bytes.length }),
    )
  const first = request("a.png", "brief")
  try {
    await Promise.race([arrived.promise, first])
    await expect(request("b.png", "brief", AbortSignal.timeout(2000))).rejects.toThrow("Duplicate")
    const db = await open()
    const cancel = new AbortController()
    const waiting = request("c.png", "different brief", cancel.signal)
    for (let i = 0; i < 100 && !db.status().counts.waiting; i++) await Bun.sleep(10)
    expect(db.status().counts).toMatchObject({ submitted: 1, waiting: 1 })
    cancel.abort()
    await expect(waiting).rejects.toThrow()
    expect(db.status().counts).toEqual({ not_sent: 1, submitted: 1 })
    expect(sends).toBe(1)
  } finally {
    release.resolve()
    await first
  }
  await request("d.png", "brief", AbortSignal.timeout(2000))
  expect(sends).toBe(2)
})

test("a route-wide hold cannot be shortened and also stops an already reserved request", async () => {
  const one = await open()
  const two = await open(other, { ...cfg, baseURL: "https://mock.invalid/" })
  const isolated = await open(other, { ...cfg, baseURL: "https://another.invalid" })
  await one.reserve("still", "interactive", {}, undefined)
  const resetAt = Date.now() + 30000
  two.cooldown(resetAt, "quota")
  one.cooldown(resetAt - 5000, "rate_limit")
  expect(one.hold()).toMatchObject({ resetAt, cause: "quota" })
  expect(() => one.submitted()).toThrow("No request sent")
  await expect(two.reserve("still", "normal", {}, undefined)).rejects.toMatchObject({
    outcome: "not_sent",
    kind: "quota",
    resetAt,
  })
  await isolated.reserve("still", "normal", {}, undefined)
  expect(isolated.status().counts).toEqual({ reserved: 1 })
})

async function pending() {
  const first = await open()
  await first.reserve("still", "interactive", {}, undefined)
  first.submitted()
  first.stage(PNG_BUFFER, { requestedSize: "1024x1024" })
  first.set("recoverable")
  return first.id
}

test("pending bytes are isolated by project and route through claim, release and completion", async () => {
  const id = await pending()
  const owner = await open()
  const strangers = [await open(other), await open(project, { ...cfg, baseURL: "https://another.invalid" })]
  for (const stranger of strangers) {
    expect(() => stranger.take(id)).toThrow()
    expect(() => stranger.finish(id, { width: 12 })).toThrow()
  }
  expect(owner.take(id)).toEqual(PNG_BUFFER)
  for (const stranger of strangers) stranger.releaseRecovery(id)
  expect(owner.status().counts.recovering).toBe(1)
  owner.releaseRecovery(id)
  expect(owner.take(id)).toEqual(PNG_BUFFER)
})

test("new journals release media pages after commit without losing the receipt", async () => {
  const writer = await open()
  await writer.reserve("still", "normal", {}, undefined)
  writer.submitted()
  writer.stage(Buffer.alloc(2 * 1024 * 1024, 41), {})
  const before = (await fs.stat(dbFile)).size
  writer.finish(writer.id, { width: 64 })
  expect((await fs.stat(dbFile)).size).toBeLessThan(before / 2)
  expect(writer.status().counts.saved).toBe(1)
})

test("existing non-vacuum databases keep their original mode and contents", async () => {
  await fs.mkdir(join(root, "state"))
  const db = new DatabaseSync(dbFile)
  try {
    db.exec("PRAGMA auto_vacuum=NONE;CREATE TABLE sentinel(value INTEGER);INSERT INTO sentinel VALUES(42)")
    const log = await open()
    await log.reserve("still", "normal", {}, undefined)
    log.submitted()
    log.stage(PNG_BUFFER, {})
    log.finish(log.id, { width: 1 })
    expect(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(0)
    expect(db.prepare("SELECT value FROM sentinel").get()?.value).toBe(42)
  } finally {
    db.close()
  }
})

test("invalid recovery bytes roll back a claim without exposing the content", async () => {
  const id = await pending()
  const reader = await open()
  const mutate = new DatabaseSync(dbFile)
  try {
    mutate.prepare("UPDATE pending SET content=? WHERE id=?").run(Buffer.from("corrupt"), id)
  } finally {
    mutate.close()
  }
  expect(() => reader.take(id)).toThrow("integrity")
  expect(reader.status().counts).toEqual({ recoverable: 1 })
  if (process.platform !== "win32") {
    expect((await fs.stat(join(root, "state"))).mode & 0o077).toBe(0)
    expect((await fs.stat(dbFile)).mode & 0o077).toBe(0)
  }
})

test("a real cross-process crash during recovery returns the same bytes to the next owner", async () => {
  const id = await pending()
  const code = await worker(
    ["const reader=await journal(options,dir)", `reader.take(${JSON.stringify(id)})`, "process.exit(17)"].join("\n"),
  )
  expect(code).toBe(17)
  const reader = await open()
  expect(reader.status().counts).toEqual({ recoverable: 1 })
  expect(reader.take(id)).toEqual(PNG_BUFFER)
}, 10000)

test("a single HTTP 429 holds other project submissions without charging another call", async () => {
  const prompt = "unique private text"
  let calls = 0
  globalThis.fetch = (async (url) => {
    expect(String(url)).toBe("https://mock.invalid/images/generations")
    calls++
    return Response.json(
      { error: { message: "private service data" } },
      { status: 429, headers: { "Retry-After": "60" } },
    )
  }) as typeof fetch
  const generate = (dir: string) =>
    nativeRequest(
      cfg,
      async () => undefined,
      { prompt, size: "1254x1254", images: [], background: "opaque" },
      undefined,
      {},
      dir,
      join(dir, "image.png"),
      async () => {
        throw new Error("unexpected image save")
      },
    )
  await expect(generate(project)).rejects.toMatchObject({ kind: "rate_limit", outcome: "rejected" })
  await expect(generate(other)).rejects.toMatchObject({ kind: "rate_limit", outcome: "not_sent" })
  expect(calls).toBe(1)
  const history = await open()
  expect(history.status().counts).toEqual({ rejected: 1 })
  expect(history.hold()?.resetAt).toBeGreaterThan(Date.now())
  expect(JSON.stringify(history.history(5))).not.toContain("private")
})

test("a failed save can be recovered only after output checks, without a second request", async () => {
  let calls = 0
  globalThis.fetch = (async (url) => {
    expect(String(url)).toBe("https://mock.invalid/images/generations")
    calls++
    return Response.json({ data: [{ b64_json: PNG_BASE64 }] })
  }) as typeof fetch
  await expect(
    nativeRequest(
      cfg,
      async () => undefined,
      { prompt: "private brief", size: "1254x1254", images: [], background: "transparent" },
      undefined,
      {},
      project,
      join(project, "first.png"),
      async () => {
        throw new Error("write failed")
      },
    ),
  ).rejects.toThrow("receiptId")
  const status = await open()
  const id = status.history(1)[0].id
  const review = createReviewTool(cfg, new ImageQueue(1))
  const recover = (out: string) => review.execute({ mode: "recover", receiptId: id, out }, project)
  await expect(recover(join(other, "out.png"))).rejects.toThrow("approval")
  await expect(recover("wrong.gif")).rejects.toThrow("extension")
  expect(status.status().counts.recoverable).toBe(1)
  await recover("verified.png")
  expect(await fs.readFile(join(project, "verified.png"))).toEqual(PNG_BUFFER)
  await expect(recover("again.png")).rejects.toThrow("recoverable")
  expect(calls).toBe(1)
  expect(status.status().counts).toEqual({ saved: 1 })
  expect((await fs.readFile(dbFile)).includes("private brief")).toBe(false)
})
