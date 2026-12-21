// Exercises only the release files, using a synthetic proxy and real native processes.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const base = mkdtempSync(path.join(os.tmpdir(), "gpt-image-package-"))
const dir = path.join(base, "插件 tests")
cpSync("dist", dir, { recursive: true })
writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }))
const plugin = (await import(pathToFileURL(path.join(dir, "index.js")).href)).default
const engine = path.join(dir, process.platform === "win32" ? "gpt-image.exe" : "gpt-image")
const execute = (...args) => JSON.parse(execFileSync(engine, args, { encoding: "utf8", windowsHide: true }))
const img = execute(
  "convert",
  "--input",
  "assets/sticker.png",
  "--out",
  path.join(base, "sample.png"),
  "--size",
  "64x64",
)
const bytes = readFileSync(img.path)
const fixture = bytes.toString("base64")
const options = { baseURL: "https://fake.invalid/v1", preview: true, maxRedraws: 2 }
const session = { location: { directory: base } }
const tools = new Map()
const execution = { sessionID: "offline", signal: new AbortController().signal }
const request = { prompt: "paper lantern", out: "images/灯笼.png", size: "1254x1254" }
await plugin.setup({
  options,
  session: { get: async () => session },
  tool: { transform: (fn) => fn({ add: (tool) => tools.set(tool.name, tool) }) },
})
const generate = (overrides) => tools.get("gpt_imagegen").execute({ ...request, ...overrides }, execution)
const reply = (data) => Response.json({ data: [{ b64_json: data }], quality: "medium" })
const saved = () => readdirSync(path.join(base, "images"))

test("standalone release has no host dependency or credential requirement", async () => {
  assert.equal(plugin.id, "gpt-image-opencode")
  assert.equal(tools.size, 4)
  assert.equal(img.width, 64)
  assert.match(readFileSync(path.join(dir, "THIRD-PARTY.txt"), "utf8"), /libwebp/)
  const v1 = await plugin.server({}, options)
  assert.deepEqual(Object.keys(v1.tool).sort(), [...tools.keys()].sort())
})

test("twenty simultaneous same-name tool calls leave twenty intact outputs", async () => {
  let calls = 0
  globalThis.fetch = async (url, opt) => {
    calls++
    assert.equal(url, "https://fake.invalid/v1/images/generations")
    assert.equal(opt.headers.Authorization, undefined)
    return reply(fixture)
  }
  const results = await Promise.all(Array.from({ length: 20 }, () => generate({})))
  assert.equal(calls, 20)
  assert.equal(saved().length, 20)
  assert.equal(new Set(results.map((r) => r.metadata.out)).size, 20)
  assert.equal(results.filter((r) => r.metadata.versioned).length, 19)
  for (const r of results) {
    assert.deepEqual(readFileSync(r.metadata.out), bytes)
    assert.equal(r.content[1].type, "file")
    assert.equal(r.metadata.attempts.length, 1)
    assert.equal(r.metadata.attempts[0].width, 64)
  }
})

test("edit, review text and two comparisons, strict redraw budget", async () => {
  let count = 0
  globalThis.fetch = async (url, opt) => {
    count++
    assert.equal(url, "https://fake.invalid/v1/images/edits")
    assert.equal(JSON.parse(opt.body).images.length, 2)
    return reply(fixture)
  }
  const r = await generate({ images: ["sample.png", "sample.png"], review: true, checkText: ["春天"], redraws: 2 })
  assert.equal(r.metadata.attempts.length, 3)
  assert.equal(count, 3)
  assert.equal(r.content.filter((c) => c.type === "file").length, 3)
  assert.match(r.content[0].text, /春天/)
  assert.ok(r.metadata.attempts.every((a) => a.issues.length > 0))
})

test("bad payloads and uncertain requests never leave a file or cause a retry", async () => {
  const before = saved()
  for (const bad of [Buffer.alloc(3), Buffer.alloc(25, 42), bytes.subarray(0, 24), bytes.subarray(0, -6), null]) {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (!bad) throw new Error("lost after sending")
      return reply(bad.toString("base64"))
    }
    await assert.rejects(generate({ redraws: 2 }))
    assert.equal(calls, 1)
    assert.deepEqual(saved(), before)
  }
})

test("offline transcoding works at exact sizes, without network or overwrites", async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    throw new Error("unexpected fetch")
  }
  for (const format of ["jpeg", "webp", "png"]) {
    const r = await tools.get("gpt_image_convert").execute(
      {
        inputs: ["sample.png", "sample.png"],
        outDir: "新目录",
        format,
        size: "320x180",
        fit: "contain",
        maxBytes: 100000,
      },
      execution,
    )
    assert.equal(r.metadata.assets.length, 2)
    assert.equal(r.metadata.assets[1].versioned, true)
    for (const a of r.metadata.assets) {
      const meta = execute("inspect", "--input", a.path)
      assert.deepEqual([meta.width, meta.height, meta.format], [320, 180, format])
      assert.ok(meta.bytes <= 100000)
    }
  }
  assert.equal(calls, 0)
})

const gif64 =
  "R0lGODlhCAAIAIAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgAAACwAAAAACAAIAIAAAAAAaYACDESOYXnLniCSjVVbAAAh+QQJCgAAACwAAAAACAAIAIAAAAABaYACDESOYXnLniCSjVVbAAA7"
const animate = (input) => tools.get("gpt_imagegen_gif").execute(input, execution)
function assertJson(value) {
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, "Tool metadata must survive OpenCode serialization")
}
test("native generation and editing preserve GIF bytes and model distinction", async () => {
  let calls = 0
  globalThis.fetch = async (url, opt) => {
    const body = JSON.parse(opt.body)
    assert.equal(body.output_format, "gif")
    assert.equal(body.frame_count, 2)
    assert.equal(body.frame_duration_ms, 100)
    assert.equal(body.model, "gpt-image-2.6-sunburst")
    assert.equal(body.size, "auto")
    assert.equal(url.endsWith("/edits"), calls === 1)
    calls++
    return Response.json({ data: [{ b64_json: gif64 }], model: "gpt-image-2-codex" })
  }
  const data = {
    out: "native.gif",
    prompt: "orange ball on blue",
    model: "gpt-image-2.6-sunburst",
    frame_count: 2,
    frame_duration_ms: 100,
  }
  for (const images of [[], ["sample.png"]]) {
    const res = await animate({ ...data, images })
    assertJson(res.metadata)
    assert.equal(res.metadata.route, "native")
    assert.equal(res.metadata.reportedModel, "gpt-image-2-codex")
    assert.equal(res.metadata.frames, 2)
    assert.equal(res.metadata.durationMs, 200)
    assert.equal(readFileSync(res.metadata.out).toString("base64"), gif64)
  }
  assert.equal(calls, 2)
})

test("never pass a PNG or partial GIF off as an animation and never fall back automatically", async () => {
  let calls = 0
  globalThis.fetch = async () => reply(++calls === 1 ? fixture : gif64.slice(0, -4))
  for (const _ of [1, 2]) await assert.rejects(animate({ prompt: "ball", out: "broken.gif" }))
  assert.ok(!readdirSync(base).includes("broken.gif"))
  for (const fields of [
    { fps: 60 },
    { frame_count: 17 },
    { frame_duration_ms: 10 },
    { out: "video.webp" },
    { sourceGif: "native.gif" },
  ]) {
    await assert.rejects(animate({ prompt: "ball", out: "broken.gif", ...fields }))
  }
  assert.equal(calls, 2)
})
test("legacy sheets, local high frame rates and Python flow return valid metadata", async () => {
  globalThis.fetch = async () => {
    throw new Error("unexpected network request")
  }
  for (const format of ["gif", "webp"]) {
    const r = await animate({ out: `local.${format}`, sheet: "sample.png", cols: 10, rows: 6, width: 32, fps: 60 })
    assertJson(r.metadata)
    assert.deepEqual([r.metadata.frames, r.metadata.durationMs, r.metadata.fps], [60, 1000, 60])
    if (format === "gif") assert.ok(r.metadata.warnings.length > 0)
  }
  await assert.rejects(animate({ sheet: "sample.png", cols: 1, rows: 2, out: "bad.gif", fps: 61 }))
  if (process.env.GPT_IMAGE_TEST_PYTHON) {
    options.pythonPath = process.env.GPT_IMAGE_TEST_PYTHON
    const result = await animate({
      out: "python-flow.webp",
      sourceGif: "native.gif",
      fps: 60,
      interpolate: 6,
      width: 32,
    })
    assertJson(result.metadata)
    assert.deepEqual(
      [result.metadata.sourceFrames, result.metadata.interpolatedFrames, result.metadata.frames],
      [2, 10, 12],
    )
  }
})

test("static deliveries honor target format, pixels and preserved source bytes", async () => {
  let calls = 0
  globalThis.fetch = async (_url, opt) => {
    const body = JSON.parse(opt.body)
    calls++
    if (calls < 3) assert.equal(body.background, "transparent")
    return reply(fixture)
  }
  for (const format of ["png", "webp", "jpeg"]) {
    const out = `exact.${format}`
    const r = await generate({
      out,
      alpha: format !== "jpeg",
      output_format: format,
      resolution: "320x180",
      fit: "contain",
      maxBytes: 100000,
    })
    const original = r.metadata.attempts[0].path
    assert.notEqual(r.metadata.out, original)
    assert.deepEqual(readFileSync(original), bytes)
    const final = execute("inspect", "--input", r.metadata.out)
    assert.deepEqual([final.width, final.height, final.format], [320, 180, format])
    assert.equal(final.transparent, format !== "jpeg")
    assertJson(r.metadata)
  }
  await assert.rejects(generate({ out: "no.jpeg", output_format: "jpeg", alpha: true }))
  await assert.rejects(generate({ out: "no.png", alpha: true, background: "opaque" }))
  await assert.rejects(generate({ out: "no.png", resolution: "99999x65535" }))
  await assert.rejects(generate({ prompt: "sticker for chroma key", out: "no.png" }))
  assert.equal(calls, 3)
})
test("published V2 bundle supports batch completion and local reuse", async () => {
  options.batchStateDir = path.join(base, "ledger")
  const batch = (input) => tools.get("gpt_image_batch").execute(input, execution)
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return reply(fixture)
  }
  const req = { batch: "icons", jobs: [{ ...request, id: "first", out: "review.png" }] }
  const r = await batch(req)
  assertJson(r.metadata)
  assert.equal(r.metadata.rows[0].state, "done")
  const reuse = await batch(req)
  assert.equal(reuse.metadata.rows[0].state, "reused")
  assert.equal(calls, 1)
})
