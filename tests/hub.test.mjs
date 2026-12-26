import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { pathToFileURL } from "node:url"

const win = process.platform === "win32"
const suffix = win ? ".exe" : ""
const stage =
  process.env.HUB_TEST_DIR ??
  path.resolve("artifacts", `GPT-Image-Hub-${win ? "Windows" : process.platform}-${process.arch}`)
const exe = path.join(stage, `gpt-image-hub${suffix}`)
const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "hub-验证 ")))
after(() => rmSync(root, { recursive: true, force: true }))
const mock = path.join(root, `mock${suffix}`)
execFileSync("rustc", ["--edition", "2024", "tests/fixtures/hub-codex.rs", "-o", mock], { windowsHide: true })
const env = {
  PATH: process.env.PATH,
  TMP: root,
  TEMP: root,
  TMPDIR: root,
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  USERPROFILE: root,
  HOME: root,
  CODEX_HOME: root,
  CODEX_BIN: mock,
  GPT_IMAGE_HUB_API_KEY: "not-a-project-key",
  OPENAI_API_KEY: "offline",
}
function call(args, job, bin = exe) {
  return spawnSync(bin, args, {
    cwd: root,
    env,
    encoding: "utf8",
    windowsHide: true,
    input: JSON.stringify(job),
    timeout: 20000,
  })
}
function ok(args, job, bin) {
  const r = call(args, job, bin)
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}
const base = {
  prompt: "纸灯笼",
  out: "作品.gif",
  frame_count: 2,
  frame_duration_ms: 100,
  images: ["reference-path.png"],
}
const gif =
  "R0lGODlhCAAIAIAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgAAACwAAAAACAAIAIAAAAAAaYACDESOYXnLniCSjVVbAAAh+QQJCgAAACwAAAAACAAIAIAAAAABaYACDESOYXnLniCSjVVbAAA7"
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=="
writeFileSync(path.join(root, "reference-path.png"), Buffer.from(png, "base64"))
function events(result) {
  const turn = { threadId: "t", turnId: "n" }
  const item = { id: "i", type: "imageGeneration" }
  return [
    { method: "item/started", params: { ...turn, item } },
    { method: "item/completed", params: { ...turn, item: { ...item, status: "completed", result } } },
    { method: "turn/completed", params: { threadId: "t", turn: { id: "n", status: "completed" } } },
  ]
    .map((v) => JSON.stringify(v))
    .join("\n")
}
const file = path.join(root, "events.jsonl")
writeFileSync(file, events(gif))

test("portable files, notices and Windows launcher", () => {
  for (const name of [
    `gpt-image${suffix}`,
    `gpt-image-hub${suffix}`,
    "README.md",
    "LICENSE",
    "NOTICE.md",
    ...(win ? ["GPT-Image-Hub-Desktop.exe"] : []),
  ])
    assert.ok(existsSync(path.join(stage, name)))
  const notices = readFileSync(path.join(stage, "THIRD-PARTY.txt"), "utf8")
  assert.match(notices, /libwebp/)
  assert.match(notices, /ureq/)
})
test("offline plans, no billing from input or account fallback", () => {
  const args = ["plan", "--stdin"]
  assert.equal(ok(args, base).route, "subscription")
  const paid = { mode: "auto", prompt: "private-input", size: "3840x2160", out: "elsewhere/file.webp" }
  assert.equal(ok(args, paid).paid, true)
  for (const job of [
    paid,
    { ...paid, allowApi: true },
    { ...paid, mode: "subscription" },
    { ...paid, model: "private-input" },
  ]) {
    const r = call(["generate", "--stdin"], job)
    assert.equal(r.status, 1)
    assert.doesNotMatch(r.stderr + r.stdout, /private-input|not-a-project-key/)
  }
  assert.equal(existsSync(path.join(root, "elsewhere")), false)
  writeFileSync(path.join(root, "job.json"), `\ufeff${JSON.stringify(paid)}`)
  assert.equal(ok(["plan", "--file", "job.json"]).model, "gpt-image-2.6-sunburst")
  assert.equal(call(["key", "set", "--stdin"], "invalid").status, 1)
})
test("skill install, collision and managed registry", () => {
  const location = ok(["skill", "install", "--target", "shared"]).path
  assert.equal(
    readFileSync(path.join(location, "SKILL.md"), "utf8"),
    readFileSync("skills/gpt-image-hub/SKILL.md", "utf8"),
  )
  const bin = path.join(location, "bin", `gpt-image-hub${suffix}`)
  assert.ok(existsSync(path.join(location, "bin", "THIRD-PARTY.txt")))
  assert.equal(call(["skill", "install", "--target", "shared"]).status, 1)
  const managed = path.join(root, "managed", "skill-registry")
  mkdirSync(managed, { recursive: true })
  writeFileSync(path.join(managed, "registry.json"), "{}")
  assert.equal(call(["skill", "export", "--dir", "managed"]).status, 1)
  const out = ok(["generate", "--stdin"], base, bin)
  assert.deepEqual(out.frameDelaysMs, [100, 100])
  assert.equal(out.satisfied, true)
  assert.deepEqual(readFileSync(out.path), Buffer.from(gif, "base64"))
  const v2 = ok(["generate", "--stdin"], { ...base, frame_duration_ms: 150 }, bin)
  assert.match(v2.path, /-v2\.gif$/)
  assert.deepEqual(v2.unconfirmed, ["timing"])
  assert.equal(v2.satisfied, false)
})
test("malformed outputs have no public destination", () => {
  writeFileSync(file, events("R0lGODlhAAAA"))
  try {
    const result = call(["generate", "--stdin"], { ...base, out: "invalid.gif" })
    assert.equal(result.status, 1)
    assert.equal(existsSync(path.join(root, "invalid.gif")), false)
  } finally {
    writeFileSync(file, events(gif))
  }
})
test("production Windows UI uses the same paid plan and subscription pipes", { skip: !win }, () => {
  const csc = path.join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  for (const f of ["GPT-Image-Hub-Desktop.exe", "gpt-image-hub.exe", "gpt-image.exe"])
    copyFileSync(path.join(stage, f), path.join(root, f))
  const harness = path.join(root, "DesktopInterop.exe")
  execFileSync(
    csc,
    [
      "/nologo",
      "/langversion:5",
      "/codepage:65001",
      "/r:System.Web.Extensions.dll",
      `/out:${harness}`,
      path.resolve("tests/fixtures/hub-desktop.cs"),
    ],
    { windowsHide: true },
  )
  execFileSync(harness, [], { env, cwd: root, windowsHide: true, timeout: 20000 })
  assert.deepEqual(readFileSync(path.join(root, "窗口.gif")), Buffer.from(gif, "base64"))
})
test("packaged OpenCode V2 to Rust Hub and back through real pipes", async () => {
  const plugin = (await import(pathToFileURL(path.resolve("dist/index.js")).href)).default
  process.env.GPT_IMAGE_HUB_BIN = exe
  process.env.CODEX_BIN = mock
  process.env.CODEX_HOME = root
  delete process.env.GPT_IMAGE_HUB_ALLOW_API
  const tools = new Map()
  await plugin.setup({
    options: {},
    session: { get: async () => ({ location: { directory: root } }) },
    tool: { transform: (fn) => fn({ add: (t) => tools.set(t.name, t) }) },
  })
  assert.equal(tools.size, 6)
  const tool = tools.get("gpt_image_hub")
  const session = { sessionID: "offline", signal: new AbortController().signal }
  const plan = await tool.execute({ prompt: "paper", out: "draft.webp", mode: "auto" }, session)
  assert.equal(plan.metadata.route, "api")
  const result = await tool.execute({ ...base, out: "bridge.gif", action: "generate" }, session)
  assert.equal(result.metadata.satisfied, true)
  assert.deepEqual(result.metadata.frameDelaysMs, [100, 100])
  assert.equal(result.metadata.paid, false)
  assert.deepEqual(readFileSync(result.metadata.path), Buffer.from(gif, "base64"))
})
