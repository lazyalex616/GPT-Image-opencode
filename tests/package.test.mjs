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
  assert.equal(tools.size, 2)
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
