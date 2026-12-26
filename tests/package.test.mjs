// Exercises only the release files, using a synthetic proxy and real native processes.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

// Resolve macOS /var links and Windows 8.3 aliases like the host's asynchronous realpath.
const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "gpt-image-package-")))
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
const options = {
  batchStateDir: path.join(base, "initial"),
  baseURL: "https://fake.invalid/v1",
  preview: true,
  maxRedraws: 2,
}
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
  assert.equal(tools.size, 5)
  assert.equal(img.width, 64)
  assert.match(readFileSync(path.join(dir, "THIRD-PARTY.txt"), "utf8"), /libwebp/)
  const v1 = await plugin.server({}, options)
  assert.deepEqual(Object.keys(v1.tool).sort(), [...tools.keys()].sort())
})

test("V1/V2 subscription tools only advertise supported inputs and reject unsupported strict requests before auth", async () => {
  const direct = new Map()
  const config = { batchStateDir: path.join(base, "subscription") }
  let authCalls = 0
  await plugin.setup({
    options: config,
    session: { get: async () => session },
    integration: {
      connection: {
        active: async () => {
          authCalls++
          throw Error("no login")
        },
      },
    },
    tool: { transform: (fn) => fn({ add: (tool) => direct.set(tool.name, tool) }) },
  })
  const v1 = await plugin.server({}, config)
  for (const name of ["gpt_imagegen", "gpt_imagegen_gif", "gpt_image_review", "gpt_image_batch"]) {
    const schema = direct.get(name).input
    assert.doesNotMatch(JSON.stringify(schema), /"(?:model|nativeQuality|nativeSize|size|complexity|svg)"/)
    assert.deepEqual(Object.keys(v1.tool[name].args).sort(), Object.keys(schema.properties).sort())
    if (name !== "gpt_imagegen_gif") assert.match(JSON.stringify(schema), /aspectRatio/)
  }
  assert.ok(tools.get("gpt_imagegen").input.properties.nativeSize)
  const strict = { prompt: "fixture", nativeSize: "512x512", requireNative: true, out: "test.gif" }
  await assert.rejects(direct.get("gpt_imagegen_gif").execute(strict, execution), /No request sent/)
  for (const probe of [{ format: "svg" }, { nativeQuality: "max" }, { model: "gpt-image-2.6-flare" }]) {
    await assert.rejects(
      direct.get("gpt_image_review").execute({ mode: "probe", maxCalls: 1, probe, out: "probe.png" }, execution),
      /No request sent/,
    )
  }
  assert.equal(authCalls, 0)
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
  // Isolate the deliberate shared network cooldown from later fixtures.
  options.batchStateDir = path.join(base, "post-outage")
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
  await assert.rejects(generate({ out: "conflict.webp", output_format: "jpeg" }))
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
  const history = await batch({ batch: "icons", action: "history" })
  const first = history.metadata.rows[0]
  assert.deepEqual([first.requestedModel, first.requestedSize, first.quality], [undefined, "1254x1254", "medium"])
  assert.equal(calls, 1)
})

test("strict native request preserves actual source, skips local resize and does not chase the model label", async () => {
  let calls = 0
  globalThis.fetch = async (_url, opt) => {
    calls++
    const body = JSON.parse(opt.body)
    assert.deepEqual([body.size, body.quality, body.model], ["3840x2160", "high", "gpt-image-2.6-sunburst"])
    assert.match(body.prompt, /3840x2160/)
    assert.doesNotMatch(body.prompt, /1254/)
    return Response.json({ data: [{ b64_json: fixture }], quality: "medium", model: "gpt-image-2-codex" })
  }
  const native = {
    nativeSize: "3840x2160",
    nativeQuality: "high",
    model: "gpt-image-2.6-sunburst",
    requireNative: true,
    redraws: 2,
    out: "wanted.webp",
    output_format: "webp",
  }
  const r = await generate(native)
  assertJson(r.metadata)
  assert.equal(r.metadata.nativeSatisfied, false)
  assert.equal(r.metadata.exported, undefined)
  assert.equal(path.basename(r.metadata.out), "wanted-source.png")
  assert.equal(realpathSync.native(r.metadata.out), realpathSync.native(path.join(base, "wanted-source.png")))
  assert.deepEqual(readFileSync(r.metadata.out), bytes)
  const a = r.metadata.attempts[0]
  assert.deepEqual(
    [a.requestedSize, a.requestedQuality, a.width, a.reportedModel, a.quality],
    ["3840x2160", "high", 64, "gpt-image-2-codex", "medium"],
  )
  assert.match(r.content[0].text, /requirement unmet/)
  for (const nativeSize of ["1x1", "3856x2160", "3840x2176", "3840x720", "2000x2001"])
    await assert.rejects(generate({ ...native, nativeSize }))
  await assert.rejects(generate({ ...native, resolution: "2048x2048" }))
  assert.equal(calls, 1)
})

test("reference roles and background removal use one edit and check the actual pixels", async () => {
  let calls = 0
  globalThis.fetch = async (url, opt) => {
    calls++
    assert.ok(url.endsWith("/edits"))
    const body = JSON.parse(opt.body)
    assert.equal(body.background, "transparent")
    for (const part of [
      "delicate hair",
      "shadow",
      "Image 1: product",
      "watercolor",
      "tangerine",
      "logo",
      "avoid reflections",
    ])
      assert.ok(body.prompt.includes(part))
    return reply(fixture)
  }
  const edit = {
    images: ["sample.png"],
    referenceRoles: ["product"],
    cutout: "shadow",
    style: "watercolor",
    palette: ["tangerine"],
    character: "logo",
    avoid: ["avoid reflections"],
  }
  await generate(edit)
  for (const args of [
    { referenceRoles: [] },
    { alpha: false },
    { images: [], referenceRoles: [] },
    { background: "opaque" },
  ])
    await assert.rejects(generate({ ...edit, ...args }))
  assert.equal(calls, 1)
})

test("offline still and GIF review keeps contact previews out of metadata", async () => {
  globalThis.fetch = async () => {
    throw new Error("no networking")
  }
  const review = (input) => tools.get("gpt_image_review").execute(input, execution)
  const r = await review({ inputs: ["sample.png", "sample.png"], checkText: ["春天"], out: "compare.png" })
  assertJson(r.metadata)
  assert.equal(r.metadata.assets[1].duplicateOf, 1)
  assert.match(r.metadata.assets[0].diagnostics.fingerprint, /^[a-f0-9]{16}$/)
  assert.match(r.content[0].text, /春天/)
  assert.equal(r.content[1].mime, "image/png")
  assert.equal(r.metadata.contact.preview, undefined)
  assert.equal(execute("inspect", "--input", r.metadata.contact.path).width, 512)
  writeFileSync(path.join(base, "review.gif"), Buffer.from(gif64, "base64"))
  const gif = await review({ mode: "gif", inputs: ["review.gif"] })
  assert.equal(gif.metadata.gif.frames, 2)
  assert.equal(gif.metadata.gif.preview, undefined)
  assert.equal(gif.content[1].mime, "image/png")
  options.preview = false
  try {
    const r = await review({ inputs: ["sample.png"] })
    assert.equal(typeof r.content, "string")
    const a = await animate({ inputs: ["sample.png", "sample.png"], out: "silent.gif" })
    assert.equal(typeof a.content, "string")
  } finally {
    options.preview = true
  }
})

test("APNG, sequence and sheet work with the bundled Rust executable and no network", async () => {
  const inputs = ["sample.png", "sample.png", "sample.png"]
  for (const [format, out] of [
    ["apng", "a.apng"],
    ["sheet", "sheet.png"],
    ["sequence", "film"],
  ]) {
    const r = await animate({ format, out, inputs, once: true, frame_ms: "50,150,100" })
    assertJson(r.metadata)
    assert.equal(r.metadata.route, "rust")
    assert.equal(r.metadata.durationMs, 300)
    assert.equal(r.metadata.format, format)
    assert.equal(r.metadata.preview, undefined)
    assert.equal(r.content[1].mime, "image/png")
    assert.ok(r.metadata.motion.duplicates.length > 0)
    if (format === "sequence") assert.ok(readdirSync(r.metadata.path).includes("timeline.json"))
  }
  for (const fields of [
    { once: true, loop: 0 },
    { autoGrid: true },
    { playback: "reverse", engine: "rust" },
    { format: "mp4", out: "v.mp4", loop: 1 },
    { ffmpegPath: "/tmp/untrusted" },
  ])
    await assert.rejects(animate({ inputs, out: "invalid.gif", ...fields }))
})

test("configured Python exports videos only with an explicit trusted encoder", async () => {
  if (!process.env.GPT_IMAGE_TEST_PYTHON) return
  options.pythonPath = process.env.GPT_IMAGE_TEST_PYTHON
  const inputs = ["sample.png", "sample.png", "sample.png"]
  await assert.rejects(animate({ inputs, out: "missing.mp4" }), /ffmpegPath/)
  const a = await animate({ inputs, out: "return.apng", frame_ms: "100", playback: "pingpong", once: true })
  assert.equal(a.metadata.route, "python")
  assert.equal(a.metadata.preview, undefined)
  assert.equal(a.content[1].mime, "image/png")
  if (!process.env.GPT_IMAGE_TEST_FFMPEG) return
  options.ffmpegPath = process.env.GPT_IMAGE_TEST_FFMPEG
  for (const format of ["mp4", "webm"]) {
    const r = await animate({ inputs, out: `return.${format}`, frame_ms: "100" })
    assertJson(r.metadata)
    assert.equal(r.metadata.frames, 3)
    assert.equal(r.metadata.format, format)
  }
})

test("native acceptance requires the decoded source and confirmed server fields", async () => {
  const source = execute(
    "convert",
    "--input",
    img.path,
    "--out",
    path.join(base, "synthetic.png"),
    "--size",
    "1024x1024",
    "--background",
    "#ffffff",
  )
  const data = readFileSync(source.path).toString("base64")
  let count = 0
  globalThis.fetch = async () =>
    Response.json({
      data: [{ b64_json: data }],
      quality: "high",
      model: ++count === 1 ? "gpt-image-2.6-flare" : undefined,
    })
  const input = {
    model: "gpt-image-2.6-flare",
    nativeQuality: "high",
    nativeSize: "1024x1024",
    requireNative: true,
    output_format: "webp",
    out: "confirmed.webp",
  }
  const ok = await generate(input)
  assert.equal(ok.metadata.nativeSatisfied, true)
  assert.equal(ok.metadata.exported.format, "webp")
  const absent = await generate(input)
  assert.equal(absent.metadata.nativeSatisfied, false)
  assert.equal(absent.metadata.exported, undefined)
  assert.equal(count, 2)
})

test("transparent trim and centering are local and mutually exclusive", async () => {
  globalThis.fetch = async () => {
    throw new Error("unexpected fetch")
  }
  const convert = (fields) =>
    tools
      .get("gpt_image_convert")
      .execute({ inputs: ["sample.png"], outDir: "crop", format: "png", ...fields }, execution)
  const r = await convert({ trim: true })
  assert.ok(r.metadata.assets[0].width <= 64)
  const centered = await convert({ centerAlpha: true })
  assert.equal(centered.metadata.assets[0].width, 64)
  await assert.rejects(convert({ centerAlpha: true, trim: true }))
})

test("a 527-character shared style survives both OpenCode adapters and three unchanged jobs", async () => {
  const style = `${"画".repeat(526)}🎨`
  const json = tools.get("gpt_image_batch").input.properties.defaults.properties.style
  assert.ok(json.anyOf[0].maxLength >= 527)
  const v1 = await plugin.server({}, options)
  assert.equal(v1.tool.gpt_imagegen.args.style.safeParse(style).success, true)
  const a = {
    batch: "landscape 01",
    concurrency: 3,
    budget: 3,
    maxCalls: 3,
    defaults: { style, size: "1672 × 941" },
    jobs: [1016, 905, 991].map((n, i) => ({
      id: `第 ${i + 1} 张`,
      prompt: "图".repeat(n),
      out: `set/${i}.png`,
    })),
  }
  const wire = []
  globalThis.fetch = async (_, init) => {
    wire.push(JSON.parse(init.body))
    return reply(fixture)
  }
  const run = () => tools.get("gpt_image_batch").execute(a, execution)
  const r = await run()
  assert.equal(r.metadata.counts.done, 3)
  assert.equal(wire.length, 3)
  for (const j of a.jobs)
    assert.ok(wire.some((body) => body.prompt.startsWith(`${j.prompt}\nStyle: ${style} Generate the image`)))
  assert.equal((await run()).metadata.counts.reused, 3)
  assert.equal(wire.length, 3)
})

test("long multilingual fields share one budget with no truncation, including native GIFs", async () => {
  const brief = {
    style: "🐳".repeat(8001),
    character: "杏".repeat(8001),
    palette: ["青".repeat(1001)],
    avoid: ["红".repeat(2001)],
    referenceRoles: ["样".repeat(4001)],
    images: ["sample.png"],
  }
  let calls = 0
  globalThis.fetch = async (_, init) => {
    const b = JSON.parse(init.body)
    for (const s of [brief.style, brief.character, ...brief.avoid, ...brief.palette, ...brief.referenceRoles])
      assert.ok(b.prompt.includes(s))
    calls++
    return reply(b.output_format === "gif" ? gif64 : fixture)
  }
  await generate({ ...brief, checkText: ["字".repeat(1300)] })
  await animate({ ...brief, prompt: "sea", out: "long.gif" })
  const excessive = { ...brief, style: "private-brief".repeat(1600) }
  for (const call of [generate(excessive), animate({ ...excessive, prompt: "sea", out: "over.gif" })]) {
    await assert.rejects(
      call,
      (e) => /maximum 32000/.test(e.message) && /style/.test(e.message) && !e.message.includes("private-brief"),
    )
  }
  assert.equal(calls, 2)
})

test("at the combined limit the wire prompt is exact, including Unicode, and retries stay bounded", async () => {
  const style = "🌿".repeat(31991)
  let calls = 0
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(init.body)
    calls++
    assert.equal(body.prompt, `A\nStyle: ${style}`)
    assert.equal(body.size, "1254x1254")
    return reply(fixture)
  }
  const r = await generate({ prompt: "A", style, redraws: 2 })
  assert.match(r.content[0].text, /Redraw skipped/)
  await assert.rejects(generate({ prompt: "AB", style }), /32001 characters.*maximum 32000/)
  await assert.rejects(generate({ style: "雪".repeat(32001) }), /32001 characters, maximum 32000/)
  assert.equal(calls, 1)
})

test("filename and dimensions are sufficient for exact exports and ordinary green-screen descriptions", async () => {
  const wire = []
  globalThis.fetch = async (_, init) => {
    wire.push(JSON.parse(init.body))
    return reply(fixture)
  }
  const r = await generate({
    prompt: "photograph a green screen in a studio",
    size: undefined,
    resolution: " 320 X 180 ",
    out: "wide.webp",
  })
  assert.match(wire[0].prompt, /16:9/)
  assert.deepEqual(
    [r.metadata.exported.width, r.metadata.exported.height, r.metadata.exported.format],
    [320, 180, "webp"],
  )
  await generate({ prompt: "no chroma key", size: undefined, nativeSize: "1024×1024", out: "inferred.JPG" })
  assert.equal(wire[1].size, "1024x1024")
  await assert.rejects(generate({ size: "2000×2000" }))
  await assert.rejects(generate({ resolution: "32 0x180" }))
  await assert.rejects(generate({ out: "bad.jpg", alpha: true }))
  assert.equal(wire.length, 2)
})

test("review allows long instructions, while bounding the combined checklist", async () => {
  const review = (args) => tools.get("gpt_image_review").execute({ inputs: ["sample.png"], ...args }, execution)
  const criteria = Array(16).fill("形".repeat(501))
  const reviewResult = await review({ criteria, checkText: Array(15).fill("灯".repeat(512)) })
  assert.match(reviewResult.content[0].text, /形形形/)
  await assert.rejects(review({ criteria: [...criteria, "色".repeat(177)] }), /8193 review characters.*8192/)
})

test("a 240-frame sheet can be read back with padded frame IDs and mixed punctuation", async () => {
  const inputs = Array(240).fill("sample.png")
  const grid = await animate({ inputs, out: "grid240.png", format: "sheet", width: 16 })
  assert.deepEqual([grid.metadata.sheetCols, grid.metadata.sheetRows], [16, 15])
  const r = await animate({
    sheet: grid.metadata.path,
    cols: 16,
    rows: 15,
    frames: " 0001 - 0002， 0240 ",
    frame_ms: " 040, 050， 060 ",
    format: "apng",
    out: "grid-back.png",
  })
  assert.deepEqual([r.metadata.frames, r.metadata.durationMs], [3, 150])
  await assert.rejects(animate({ sheet: grid.metadata.path, cols: 17, rows: 16, frames: "1,2", out: "bad.gif" }), /256/)
  if (process.env.GPT_IMAGE_TEST_PYTHON) {
    options.pythonPath = process.env.GPT_IMAGE_TEST_PYTHON
    const flow = await animate({
      inputs: inputs.slice(0, 2),
      inset: 2,
      width: 32,
      centerAlpha: true,
      interpolate: 6,
      fps: 60,
      out: "resized-flow.webp",
    })
    assert.deepEqual([flow.metadata.width, flow.metadata.height, flow.metadata.frames], [32, 32, 12])
  }
})

const diagnose = (args) => tools.get("gpt_image_review").execute(args, execution)

test("health validates the bundled files and capabilities are offline until explicitly probed", async () => {
  options.batchStateDir = path.join(base, "test-doctor")
  let calls = 0
  globalThis.fetch = async (_url, opt) => {
    calls++
    const body = JSON.parse(opt.body)
    assert.equal(body.size, "3840x2160")
    assert.equal(body.quality, "max")
    return Response.json({
      model: "gpt-image-2-codex",
      quality: "medium",
      data: [{ b64_json: fixture, generation_id: "gen_one", encrypted_edit_state: "secret-only" }],
    })
  }
  const health = await diagnose({ mode: "health" })
  assert.equal(health.metadata.engine.status, "matched")
  assert.equal(health.metadata.engine.integrity.extension, "matched")
  assert.equal(health.metadata.engine.integrity.rust, "matched")
  const probe = {
    mode: "probe",
    probe: { model: "gpt-image-2.6-sunburst", nativeQuality: "max", nativeSize: "3840x2160" },
    out: "probe-test.png",
  }
  await assert.rejects(diagnose(probe), /maxCalls/)
  assert.equal((await diagnose({ mode: "capabilities" })).metadata.observed.saved, 0)
  assert.equal(calls, 0)
  const r = await diagnose({ ...probe, maxCalls: 1 })
  assert.equal(r.metadata.nativeSatisfied, false)
  assert.equal(r.metadata.attempts[0].generationId, "gen_one")
  const facts = await diagnose({ mode: "capabilities" })
  assert.equal(facts.metadata.observed.saved, 1)
  assert.equal(facts.metadata.recent[0].verification.size, "mismatch")
  assert.equal(facts.metadata.recent[0].verification.model, "mismatch")
  assert.equal(facts.metadata.recent[0].actual.size, "64x64")
  assert.doesNotMatch(JSON.stringify([facts, r]), /secret-only/)
  assert.equal(calls, 1)
})

test("late file collision is recoverable without another submission or overwrite", async () => {
  options.batchStateDir = path.join(base, "test-recovery")
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    writeFileSync(path.join(base, "lost-parent"), "collision")
    return reply(fixture)
  }
  await assert.rejects(generate({ out: "lost-parent/cat.png" }), /recover/)
  const history = await diagnose({ mode: "history" })
  const receiptId = history.metadata.history[0].receiptId
  assert.equal(history.metadata.history[0].state, "recoverable")
  assert.deepEqual(history.metadata.journal.recoverableIds, [receiptId])
  await assert.rejects(diagnose({ mode: "recover", receiptId, out: "bad.gif" }), /extension/)
  const saved = await diagnose({ mode: "recover", receiptId, out: "sample.png" })
  assert.notEqual(saved.metadata.out, path.join(base, "sample.png"))
  assert.deepEqual(readFileSync(saved.metadata.out), bytes)
  assert.equal((await diagnose({ mode: "history" })).metadata.history[0].state, "saved")
  await assert.rejects(diagnose({ mode: "recover", receiptId, out: "again.png" }), /recoverable/)
  assert.equal(calls, 1)
})

test("429 on a still blocks both native GIF and batch on this connection", async () => {
  options.batchStateDir = path.join(base, "test-throttle")
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ error: { limit_id: "imagegen_premium", resets_in_seconds: 120 } }, { status: 429 })
  }
  await assert.rejects(generate({}), /quota/)
  await assert.rejects(animate({ out: "hold.gif", prompt: "dots" }), /hold/)
  const r = await tools
    .get("gpt_image_batch")
    .execute({ batch: "throttle", jobs: [{ ...request, id: "one" }] }, execution)
  assert.equal(r.metadata.calls, 0)
  const history = await diagnose({ mode: "history" })
  assert.equal(history.metadata.journal.hold.cause, "quota")
  assert.ok(history.metadata.journal.hold.resetBeijing)
  assert.equal(calls, 1)
})

test("visual guides and native fields are distinct. Source transparency is inherited", async () => {
  options.batchStateDir = path.join(base, "test-guides")
  const sent = []
  globalThis.fetch = async (_url, opt) => {
    sent.push(JSON.parse(opt.body))
    return reply(fixture)
  }
  const req = { images: ["sample.png"], mask: "sample.png", text: ["你好！"], preserve: ["猫"], changes: ["加一个字"] }
  await assert.rejects(generate({ ...req, markup: "sample.png" }), /either/)
  await assert.rejects(generate({ ...req, out: "fail.jpg" }), /JPEG/)
  await generate(req)
  await generate({ ...req, guideMode: "native" })
  assert.equal(sent.length, 2)
  assert.equal(sent[0].background, "transparent")
  assert.equal(sent[0].images.length, 2)
  assert.ok(!sent[0].mask)
  assert.match(sent[0].prompt, /你好！/)
  assert.equal(sent[1].images.length, 1)
  assert.ok(sent[1].mask.image_url.endsWith(fixture))
})

test("GIF continuation uses sampled stills and checks timing and actual transparent pixels", async () => {
  options.batchStateDir = path.join(base, "test-samples")
  let body
  globalThis.fetch = async (_url, opt) => {
    body = JSON.parse(opt.body)
    return reply(gif64)
  }
  const r = await animate({
    editGif: "native.gif",
    prompt: "blue star",
    motion: "spin",
    out: "revisit.gif",
    frame_count: 2,
    frame_duration_ms: 100,
    nativeSize: "512x512",
    background: "transparent",
    requireNative: true,
  })
  assert.equal(r.metadata.nativeSatisfied, false)
  assert.equal(r.metadata.sampledReferences, 2)
  assert.equal(typeof r.metadata.transparent, "boolean")
  assert.equal(r.metadata.durationMs, 200)
  assert.equal(body.images.length, 2)
  assert.ok(body.images.every((img) => img.image_url.startsWith("data:image/png;base64,")))
  assert.match(body.prompt, /spin/)
})
