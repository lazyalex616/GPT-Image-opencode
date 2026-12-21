import { afterEach, beforeEach, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { createBatchTool } from "../../src/batch"
import { digest, openStore } from "../../src/batch-store"
import { createImagegenTool } from "../../src/imagegen"
import { PNG_BASE64, PNG_BUFFER } from "./fixtures"

let root: string
let dir: string
let batchStateDir: string
const batch = "studio"
const size = "1254x1254"
const original = globalThis.fetch
const job = (n: number) => ({ id: `page${n}`, prompt: `TEST_PRIVATE_BRIEF ${n}`, out: `page-${n}.png`, size })
const jobs = (n: number) => Array.from({ length: n }, (_, i) => job(i))

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "gpt-batch-v5-"))
  dir = path.join(root, "project")
  batchStateDir = path.join(root, "state")
  await fs.mkdir(dir)
  dir = await fs.realpath(dir)
  globalThis.fetch = (async (_url): Promise<Response> => {
    throw new Error("Network disabled")
  }) as typeof fetch
})
afterEach(async () => {
  globalThis.fetch = original
  if (process.platform === "win32") Bun.gc(true)
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
})

function real(reply: (body: Record<string, unknown>) => Response) {
  const config = { batchStateDir, baseURL: "https://mock.invalid", concurrency: 32 }
  globalThis.fetch = (async (url, init) => {
    if (!String(url).startsWith("https://mock.invalid/")) throw new Error("unexpected target")
    return reply(JSON.parse(String(init?.body)))
  }) as typeof fetch
  return createBatchTool(
    createImagegenTool(config, async () => {
      throw new Error("no auth")
    }),
    config,
  )
}
const success = () => Response.json({ data: [{ b64_json: PNG_BASE64 }] })
type Result = Awaited<ReturnType<ReturnType<typeof createBatchTool>["execute"]>>
function rows(r: Result) {
  return r.metadata.rows as Array<{
    id: string
    state: string
    revision: number
    out: string
    source: string
    exports: { out: string; reused: boolean }[]
  }>
}

test("pre-submit errors consume no request and a corrected login can retry the same revision", async () => {
  const noAuth = createBatchTool(
    createImagegenTool({}, async () => undefined),
    { batchStateDir },
  )
  const req = { batch, jobs: jobs(2) }
  const refusal = await noAuth.execute(req, dir)
  expect(refusal.metadata.calls).toBe(0)
  expect(rows(refusal).map((r) => r.state)).toEqual(["notSent", "held"])
  expect(rows(await noAuth.execute({ action: "history", batch }, dir))).toHaveLength(0)
  globalThis.fetch = (async (_url) => success()) as typeof fetch
  const recovered = createBatchTool(
    createImagegenTool({}, async () => ({ type: "oauth", access: "dummy" })),
    { batchStateDir },
  )
  const retried = await recovered.execute(req, dir)
  expect(retried.metadata.calls).toBe(2)
  expect(rows(retried).every((r) => r.revision === 1)).toBeTrue()
})
test("history alone recovers a crashed owner without changing live owners", async () => {
  const db = await openStore(digest(JSON.stringify([dir, batch])), { batchStateDir })
  try {
    db.claim(3)
    db.start("page1", "test")
  } finally {
    db.close()
  }
  const r = await real(success).execute({ batch, action: "history" }, dir)
  expect(rows(r)[0].state).toBe("unknown")
})
test("shared throttle honors Retry-After and persists across batch names", async () => {
  const limited = real(() => new Response(null, { status: 429, headers: { "Retry-After": "185" } }))
  const one = await limited.execute({ batch, jobs: jobs(3) }, dir)
  expect(rows(one).map((r) => r.state)).toEqual(["rejected", "held", "held"])
  expect(one.metadata.retryAfterMs as number).toBeGreaterThan(180000)
  const next = await real(success).execute({ batch: "other", jobs: jobs(1) }, dir)
  expect(next.metadata.calls).toBe(0)
  expect(next.metadata.retryAfterMs as number).toBeGreaterThan(180000)
})
test("1003-entry local plans require budgets and support paged segmented progress without persisting prompts", async () => {
  const tool = real(success)
  const manifest = "series.json"
  const file = path.join(dir, manifest)
  await fs.writeFile(file, JSON.stringify({ defaults: { size }, jobs: jobs(1003) }))
  await expect(tool.execute({ batch, manifest }, dir)).rejects.toThrow("maxCalls")
  const result = await tool.execute(
    { batch, manifest, offset: 997, segmentSize: 3, maxCalls: 3, budget: 4, pageSize: 2 },
    dir,
  )
  expect(result.metadata.calls).toBe(3)
  expect(rows(result).map((r) => r.id)).toEqual(["page997", "page998"])
  expect(result.metadata.progress).toMatchObject({ total: 1003, position: 1000, manifest: true, submitted: 3 })
  const next = await tool.execute({ batch, action: "resume", maxCalls: 3 }, dir)
  expect(next.metadata.calls).toBe(1)
  expect(next.metadata.progress).toMatchObject({ position: 1001, state: "pending", submitted: 4 })
  const held = await tool.execute({ batch, action: "resume", maxCalls: 2 }, dir)
  expect(held.metadata.calls).toBe(0)
  const finish = await tool.execute({ batch, action: "resume", maxCalls: 2, budget: 6 }, dir)
  expect(finish.metadata.progress).toMatchObject({ position: 1003, state: "finished", submitted: 6 })
  const status = await tool.execute({ batch, action: "status" }, dir)
  expect(status.metadata.totals).toMatchObject({ done: 6 })
  expect(JSON.stringify(status)).not.toContain(manifest)
  expect((await fs.readFile(path.join(batchStateDir, "batch.sqlite"))).includes("TEST_PRIVATE_BRIEF")).toBeFalse()
  await fs.appendFile(file, " ")
  await expect(tool.execute({ batch, action: "resume", maxCalls: 1 }, dir)).rejects.toThrow("changed")
}, 20_000)

test("shared defaults, per-job exports and local-only retries reuse original and derivative receipts", async () => {
  const tool = real(success)
  const first = { ...job(1), out: "big.webp", exports: [{ out: "tiny.jpg", resolution: "30x30" }] }
  const second = { ...job(2), out: "another.jpg", resolution: "40x40", output_format: "jpeg" }
  const plan = {
    batch,
    defaults: { style: "watercolor", resolution: "50x50", output_format: "webp" },
    jobs: [first, second],
  }
  const initial = await tool.execute(plan, dir)
  expect(initial.metadata.calls).toBe(2)
  expect(rows(initial).every((r) => r.state === "done")).toBeTrue()
  expect(rows(initial)[0].source).toEndWith("-source.png")
  expect(rows(initial)[0].exports).toHaveLength(2)
  expect(rows(initial)[1].out).toEndWith(".jpg")
  const same = await tool.execute(plan, dir)
  expect(same.metadata.calls).toBe(0)
  expect(rows(same)[0].exports.every((e) => e.reused)).toBeTrue()
  const changed = await tool.execute(
    { ...plan, localOnly: true, defaults: { ...plan.defaults, resolution: "60x60" } },
    dir,
  )
  expect(changed.metadata.calls).toBe(0)
  expect(rows(changed)[0].exports.map((e) => e.reused)).toEqual([false, true])
  const failed = await tool.execute({ ...plan, jobs: [{ ...first, maxBytes: 1 }] }, dir)
  expect(rows(failed)[0].state).toBe("exportPending")
  expect(failed.metadata.calls).toBe(0)
  expect((await tool.execute({ ...plan, localOnly: true }, dir)).metadata.calls).toBe(0)
}, 20000)

test("strict native mismatch blocks derivative exports on the first run and reuse", async () => {
  const tool = real(success)
  const req = { batch, jobs: [{ ...job(0), nativeSize: "3840x2160", requireNative: true, out: "delivery.webp" }] }
  const r = await tool.execute(req, dir)
  expect(r.message).toContain("native requirement unmet")
  expect((await fs.readdir(dir)).every((f) => f.endsWith(".png"))).toBeTrue()
  const again = await tool.execute(req, dir)
  expect(again.metadata.calls).toBe(0)
  expect(again.message).toContain("native requirement unmet")
})
test("manually recovered PNGs do not imply verified native quality", async () => {
  const tool = real(() => {
    throw new Error("response lost")
  })
  const request = { batch, jobs: [{ ...job(0), nativeQuality: "high", requireNative: true, out: "export.webp" }] }
  const result = await tool.execute(request, dir)
  expect(rows(result)[0].state).toBe("unknown")
  await fs.writeFile(path.join(dir, "found.png"), PNG_BUFFER)
  await tool.execute({ batch, action: "reconcile", id: "page0", revision: 1, out: "found.png" }, dir)
  const reused = await tool.execute(request, dir)
  expect(reused.metadata.calls).toBe(0)
  expect(reused.message).toContain("native requirement unmet")
  expect(await fs.readdir(dir)).toEqual(["found.png"])
})
test("selective rework preserves other assets and overview uses explicit order without generation", async () => {
  const tool = real(success)
  const req = { batch, jobs: jobs(3) }
  await tool.execute(req, dir)
  const selected = { ...req, select: ["page1"], rework: "color-v2" }
  const changed = await tool.execute(selected, dir)
  expect(rows(changed)[0].revision).toBe(2)
  expect((await tool.execute(selected, dir)).metadata.calls).toBe(0)
  const result = await tool.execute(
    { batch, action: "overview", select: ["page2", "page1"], out: "overview.png" },
    dir,
    undefined,
    { vision: true },
  )
  expect(result.metadata.calls).toBe(0)
  expect(result.previews).toHaveLength(1)
  expect(rows(result).map((r) => r.id)).toEqual(["page2", "page1"])
  expect(rows(result)[1].revision).toBe(2)
  expect(result.message).toContain("identical to page2")
  expect((await fs.readFile(path.join(dir, "overview.png"))).subarray(0, 8)).toEqual(PNG_BUFFER.subarray(0, 8))
})
test("style and reference roles participate in the generation fingerprint", async () => {
  const prompts: string[] = []
  const tool = real((body) => {
    prompts.push(String(body.prompt))
    return success()
  })
  await fs.writeFile(path.join(dir, "ref.png"), PNG_BUFFER)
  const req = {
    batch,
    defaults: {
      style: "watercolor",
      character: "tree",
      palette: ["navy"],
      avoid: ["text"],
      images: ["ref.png"],
      referenceRoles: ["lighting"],
    },
    jobs: jobs(1),
  }
  await tool.execute(req, dir)
  expect(prompts[0]).toContain("Image 1: lighting")
  expect(prompts[0]).toContain("Recurring subject: tree")
  const changed = await tool.execute({ ...req, defaults: { ...req.defaults, style: "pastel" } }, dir)
  expect(changed.metadata.calls).toBe(1)
  expect(rows(changed)[0].revision).toBe(2)
})

for (const control of ["pause", "cancel"] as const)
  test(`a second session can ${control} a live batch`, async () => {
    const image = createImagegenTool({}, async () => undefined)
    let release!: () => void
    let enter!: () => void
    const block = new Promise<void>((r) => {
      release = r
    })
    const entered = new Promise<void>((r) => {
      enter = r
    })
    image.execute = async (_, __, signal, host) => {
      host?.beforeSubmit?.()
      enter()
      await Promise.race([
        block,
        new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true })),
      ])
      signal?.throwIfAborted()
      const file = path.join(dir, "page-0.png")
      await fs.writeFile(file, PNG_BUFFER)
      return {
        message: "ok",
        savedPath: file,
        versioned: false,
        previews: [],
        attempts: [
          {
            path: file,
            format: "png",
            width: 1,
            height: 1,
            bytes: PNG_BUFFER.length,
            versioned: false,
            alpha: true,
            transparent: true,
            issues: [],
          },
        ],
      }
    }
    const tool = createBatchTool(image, { batchStateDir })
    const req = { batch, jobs: jobs(2) }
    const running = tool.execute(req, dir)
    try {
      await entered
      await real(success).execute({ batch, action: control }, dir)
      if (control === "pause") release()
      const r = await running
      expect(r.metadata.calls).toBe(1)
      expect(rows(r)[0].state).toBe(control === "pause" ? "done" : "unknown")
      expect(r.metadata.progress).toMatchObject({ state: control === "pause" ? "paused" : "cancelled", position: 1 })
      const result = await real(success).execute({ ...req, action: "resume" }, dir)
      expect(result.metadata.calls).toBe(1)
      expect(rows(result)[0].id).toBe("page1")
    } finally {
      release()
      await running
    }
  })
test("a deliberately raised limit ramps up only after the pilot and remains bounded", async () => {
  const image = createImagegenTool({}, async () => undefined)
  const file = path.join(dir, "static-fixture.png")
  await fs.writeFile(file, PNG_BUFFER)
  let active = 0
  let peak = 0
  let completed = 0
  const launch: number[] = []
  // Let each entire window start before releasing it. Disk speed and the
  // event loop cannot change the simulated service latency or peak.
  let gate = Promise.withResolvers<void>()
  image.execute = async (_, __, ___, host) => {
    host?.beforeSubmit?.()
    peak = Math.max(peak, ++active)
    launch.push(completed)
    const pending = gate.promise
    if ([1, 4, 10, 22, 46, 78, 100].includes(launch.length)) {
      gate.resolve()
      gate = Promise.withResolvers<void>()
    }
    await pending
    active--
    completed++
    return {
      message: "ok",
      savedPath: file,
      versioned: false,
      previews: [],
      attempts: [
        {
          path: file,
          format: "png",
          width: 1,
          height: 1,
          bytes: PNG_BUFFER.length,
          versioned: false,
          alpha: true,
          transparent: true,
          issues: [],
        },
      ],
    }
  }
  const tool = createBatchTool(image, { batchStateDir, concurrency: 32 }, () => 100)
  const r = await tool.execute({ batch, jobs: jobs(100), concurrency: 32 }, dir)
  expect(r.metadata.calls).toBe(100)
  expect(launch.slice(0, 4)).toEqual([0, 1, 1, 1])
  expect(peak).toBe(32)
  expect(r.metadata.scheduling).toMatchObject({ peak: 32, slowdowns: 0 })
  expect(r.message.length).toBeLessThan(16500)
  expect(JSON.stringify(r)).not.toContain("TEST_PRIVATE_BRIEF")
}, 60000)
test("shared named presets layer references and style with local trimming and override support", async () => {
  const bodies: Record<string, unknown>[] = []
  const tool = real((body) => {
    bodies.push(body)
    return success()
  })
  await fs.writeFile(path.join(dir, "ref.png"), PNG_BUFFER)
  const req = {
    batch,
    defaults: { style: "pastel", size },
    presets: {
      card: { style: "ink", images: ["ref.png"], referenceRoles: ["character"], cutout: "subject", trim: true },
    },
    jobs: [
      { id: "featured", prompt: "hat", out: "hat.png", preset: "card" },
      { id: "side", prompt: "shoe", out: "shoe.png", preset: "card", style: "sketch" },
    ],
  }
  const manifest = "presets.json"
  await fs.writeFile(
    path.join(dir, manifest),
    JSON.stringify({ defaults: req.defaults, presets: req.presets, jobs: req.jobs }),
  )
  const result = await tool.execute({ batch, manifest, maxCalls: 2 }, dir)
  expect(rows(result).every((r) => r.state === "done")).toBeTrue()
  expect(bodies[0].prompt).toContain("Style: ink")
  expect(bodies[1].prompt).toContain("Style: sketch")
  expect(bodies[0].background).toBe("transparent")
  expect(bodies[0]).not.toHaveProperty("trim")
  expect((await tool.execute(req, dir)).metadata.calls).toBe(0)
  await expect(tool.execute({ ...req, presets: {} }, dir)).rejects.toThrow("preset")
  await expect(tool.execute({ ...req, jobs: [{ ...job(0), cutout: "subject" }] }, dir)).rejects.toThrow("reference")
  await expect(tool.execute({ ...req, jobs: [{ ...job(0), preset: "card", alpha: false }] }, dir)).rejects.toThrow(
    "transparent",
  )
})
test("a valid short Retry-After overrides the fallback wait", async () => {
  const tool = real(() => new Response(null, { status: 429, headers: { "Retry-After": "15" } }))
  const reply = await tool.execute({ batch, jobs: jobs(4) }, dir)
  expect(reply.metadata.calls).toBe(1)
  expect(reply.metadata.retryAfterMs as number).toBeGreaterThan(0)
  expect(reply.metadata.retryAfterMs as number).toBeLessThanOrEqual(15000)
})
test("a latency spike slows new dispatches without resubmitting", async () => {
  const image = createImagegenTool({}, async () => undefined)
  const file = path.join(dir, "static.png")
  await fs.writeFile(file, PNG_BUFFER)
  let n = 0
  let now = 0
  image.execute = async (_, __, ___, host) => {
    host?.beforeSubmit?.()
    now += ++n === 2 ? 750 : 100
    host?.afterResponse?.()
    // A slow disk would hide the second request’s latency spike if included.
    now += 3000
    return {
      message: "ok",
      savedPath: file,
      versioned: false,
      previews: [],
      attempts: [
        {
          path: file,
          format: "png",
          width: 1,
          height: 1,
          bytes: PNG_BUFFER.length,
          versioned: false,
          alpha: true,
          transparent: true,
          issues: [],
        },
      ],
    }
  }
  const r = await createBatchTool(image, { batchStateDir }, () => now).execute({ batch, jobs: jobs(2) }, dir)
  expect(r.metadata.calls).toBe(2)
  expect(r.metadata.scheduling).toMatchObject({ slowdowns: 1 })
})
