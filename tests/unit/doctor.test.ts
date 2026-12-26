import { afterEach, beforeEach, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { doctor, verifyInstall } from "../../src/doctor"
import { hash, journal } from "../../src/journal"
import { parseOptions } from "../../src/options"
import { ImageQueue } from "../../src/queue"
import "./fixtures"

let project: string
let cfg: ReturnType<typeof parseOptions>
const queue = new ImageQueue(1)

beforeEach(async () => {
  project = await fs.mkdtemp(join(tmpdir(), "private-doctor-"))
  cfg = parseOptions({ batchStateDir: join(project, "private-state"), profile: "eco" })
})
afterEach(async () => {
  if (process.platform === "win32") Bun.gc(true)
  await fs.rm(project, { recursive: true, force: true, maxRetries: 3 })
})

test("local health matches the packaged engine, checks disk thresholds and never emits paths", async () => {
  const report = await doctor(
    "health",
    { ...cfg, pythonPath: process.execPath, ffmpegPath: join(project, "missing") },
    project,
    queue,
  )
  expect(report.previews).toEqual([])
  expect(report.metadata).toMatchObject({
    engine: { version: "1.0.0", status: "matched" },
    resources: { concurrency: 1, profile: "eco" },
    login: "not_checked",
    disk: { project: { requiredMiB: 32 }, storage: { requiredMiB: 68 } },
    optional: { python: "accessible", ffmpeg: "unavailable" },
  })
  expect(report.message).not.toContain("private-")
  expect(JSON.parse(report.message)).toEqual(JSON.parse(JSON.stringify(report.metadata)))
})

test("health only checks the direct login when requested, isolating credentials and failures", async () => {
  let calls = 0
  const auth = async () => {
    calls++
    return { type: "oauth" as const, access: "secret-token", accountId: "sensitive-account" }
  }
  const opts = { ...cfg, enginePath: join(project, "absent") }
  const health = await doctor("health", opts, project, queue, undefined, auth)
  expect(health.metadata).toMatchObject({ engine: { status: "unavailable" }, login: "configured" })
  expect(JSON.stringify(health)).not.toMatch(/secret|sensitive|private-/)
  const proxy = await doctor(
    "health",
    { ...opts, baseURL: "https://private-proxy.invalid" },
    project,
    queue,
    undefined,
    auth,
  )
  expect(proxy.metadata.login).toBe("proxy")
  expect(proxy.message).not.toContain("private-")
  const failed = await doctor("health", opts, project, queue, undefined, async () => {
    throw new Error("secret")
  })
  expect(failed.metadata.login).toBe("unavailable")
  expect(failed.message).not.toContain("secret")
  const empty = await doctor("capabilities", cfg, project, queue, undefined, auth)
  expect(empty.metadata.recent).toEqual([])
  expect(empty.message).not.toContain("gpt-image-2-codex")
  expect(calls).toBe(1)
})

async function save(kind: string, measurements: Record<string, unknown>) {
  const log = await journal(cfg, project)
  try {
    await log.reserve(kind, "normal", {}, undefined)
    log.submitted()
    log.finish(log.id, measurements)
    return log.id
  } finally {
    log.close()
  }
}

test("capabilities distinguish local measurements, requested hints and unverified labels", async () => {
  await save("still", {
    requestedSize: "3840x2160",
    requestedQuality: "max",
    requestedModel: "gpt-image-2.6",
    reportedModel: "gpt-image-2-codex",
    width: 1672,
    height: 941,
    requestedFormat: "svg",
    format: "png",
    prompt: "private-prompt",
    requestId: "req_private",
    path: "private-path",
  })
  await save("edit", {
    requestedSize: "3840x2160",
    reportedSize: "1280x720",
    width: 3840,
    height: 2160,
    requestedModel: "gpt-image-2.6",
    reportedModel: "gpt-image-2.6",
    requestedBackground: "transparent",
    transparent: true,
  })
  const id = await save("gif", {
    requestedSize: "512x512",
    width: 440,
    height: 440,
    requestedFrames: 4,
    frames: 4,
    requestedDurationMs: 560,
    durationMs: 560,
    requestedFormat: "gif",
    format: "gif",
    reportedModel: "private-value",
  })
  const report = await doctor("capabilities", cfg, project, queue)
  expect(JSON.stringify(report)).not.toContain("private")
  expect(report.metadata.observed).toMatchObject({
    saved: 3,
    modelLabels: ["gpt-image-2-codex"],
    formats: ["gif", "png"],
  })
  expect(report.metadata.parameters).toMatchObject({
    aspectRatio: expect.stringContaining("W:H"),
    gif: { frame_count: [2, 16] },
  })
  expect(JSON.stringify(report.metadata.parameters)).not.toMatch(/nativeSize|nativeQuality|"model"|"complexity"|"svg"/)
  expect(report.metadata.recent).toMatchObject([
    {
      receiptId: id,
      kind: "gif",
      verification: { size: "mismatch", format: "verified", durationMs: "verified", frames: "verified" },
    },
    { reported: { conflict: true }, verification: { size: "verified", model: "unconfirmed", background: "verified" } },
    {
      requested: { model: "gpt-image-2.6" },
      reported: { model: "gpt-image-2-codex" },
      actual: { size: "1672x941" },
      verification: { model: "mismatch", size: "mismatch", format: "mismatch", quality: "unconfirmed" },
    },
  ])
})

test("history includes uncertain attempts, respects project and route and does not expose raw errors", async () => {
  const id = await save("still", { format: "png" })
  const log = await journal(cfg, project)
  try {
    await log.reserve("edit", "normal", { requestedSize: "3840x2160" }, undefined)
    log.set("unknown", "secret-error")
  } finally {
    log.close()
  }
  const result = await doctor("history", cfg, project, queue, undefined, undefined, 1)
  expect(result.metadata.history).toMatchObject([{ state: "unknown", verification: { size: "unconfirmed" } }])
  expect(result.message).not.toContain("secret")
  expect((await doctor("capabilities", cfg, project, queue, undefined, undefined, 1)).metadata.recent).toMatchObject([
    { receiptId: id },
  ])
  expect(
    (await doctor("history", { ...cfg, baseURL: "https://proxy.invalid" }, project, queue)).metadata.history,
  ).toEqual([])
  expect((await doctor("history", cfg, join(project, "private-state"), queue)).metadata.history).toEqual([])
  await expect(doctor("history", cfg, project, queue, undefined, undefined, 0)).rejects.toThrow("History limit")
})

test("embedded hashes detect changed or missing files without executing them", async () => {
  const binary = process.platform === "win32" ? "gpt-image.exe" : "gpt-image"
  const sums = { [binary]: hash("native"), "sprite_gif.py": hash("animation") }
  expect(await verifyInstall(project, undefined)).toEqual({ rust: "not_bundled", extension: "not_bundled" })
  await fs.writeFile(join(project, binary), "native")
  await fs.writeFile(join(project, "sprite_gif.py"), "animation")
  expect(await verifyInstall(project, sums)).toEqual({ rust: "matched", extension: "matched" })
  await fs.writeFile(join(project, binary), "modified")
  await fs.rename(join(project, "sprite_gif.py"), join(project, "other.py"))
  expect(await verifyInstall(project, sums)).toEqual({ rust: "mismatch", extension: "unavailable" })
})

test("recoverable IDs and local reset times remain visible outside the current history window", async () => {
  const log = await journal(cfg, project)
  try {
    await log.reserve("still", "interactive", {}, undefined)
    log.submitted()
    log.stage(Buffer.from("pending"), {})
    log.set("recoverable")
    await save("still", { format: "png" })
    const resetAt = Date.now() + 60000
    log.cooldown(resetAt, "quota")
    const report = await doctor("history", cfg, project, queue, undefined, undefined, 1)
    expect(report.metadata.history).toMatchObject([{ state: "saved" }])
    expect(report.metadata.journal).toMatchObject({
      recoverableIds: [log.id],
      hold: {
        resetAt,
        resetLocal: new Date(resetAt).toLocaleString("en-CA", { timeZoneName: "short" }),
        resetBeijing: new Date(resetAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }),
      },
    })
  } finally {
    log.close()
  }
})

test("pre-cancelled health does not create a journal or load credentials", async () => {
  const signal = AbortSignal.abort(new Error("cancelled"))
  await expect(doctor("health", cfg, project, queue, signal)).rejects.toThrow("cancelled")
  expect(await fs.readdir(project)).toEqual([])
})
