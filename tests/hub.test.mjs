import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
test("plans preserve supported formats and reject directory-shaped output before a turn", () => {
  for (const [suffix, format] of [
    ["PNG", "png"],
    ["GiF", "gif"],
    ["JPG", "jpeg"],
    ["jpeg", "jpeg"],
    ["WebP", "webp"],
    ["SVG", "svg"],
  ]) {
    const plan = ok(["plan", "--stdin"], { mode: "auto", prompt: "cat", out: `cat.${suffix}` })
    assert.equal(plan.format, format)
    assert.equal(plan.paid, !["gif", "png"].includes(format))
  }
  const turns = path.join(root, "turns")
  writeFileSync(turns, "")
  mkdirSync(path.join(root, "folder.gif"))
  try {
    for (const out of ["", "   ", "\t", ".", "assets/", "cat.txt", ".gif", "folder.gif", "new.gif/", "new.gif/."]) {
      for (const command of ["plan", "generate"]) {
        assert.equal(call([command, "--stdin"], { ...base, out }).status, 1, `${command} ${out}`)
      }
    }
    assert.equal(readFileSync(turns, "utf8"), "")
    assert.equal(existsSync(path.join(root, "new.gif")), false)
    assert.equal(existsSync(path.join(root, "folder-v2.gif")), false)
  } finally {
    rmSync(turns)
  }
})
test("skill install, collision and managed registry", () => {
  for (const client of [".codex", ".chatgpt"]) {
    assert.equal(call(["skill", "export", "--dir", path.join(root, client, "skills")]).status, 1)
    assert.equal(existsSync(path.join(root, client)), false)
  }
  const config = path.join(root, ".codex", "config.toml")
  mkdirSync(path.dirname(config))
  const settings = '# existing\n[[skills.config]]\npath = "other/SKILL.md"\nenabled = true\n'
  writeFileSync(config, settings)
  const location = ok(["skill", "install", "--target", "shared"]).path
  const updated = readFileSync(config, "utf8")
  assert.ok(updated.startsWith(settings))
  assert.ok(updated.endsWith(`path = ${JSON.stringify(path.join(location, "SKILL.md"))}\nenabled = false\n`))
  assert.equal((updated.match(/enabled = false/g) || []).length, 1)
  assert.equal(
    readFileSync(path.join(location, "SKILL.md"), "utf8"),
    readFileSync("skills/gpt-image-hub/SKILL.md", "utf8"),
  )
  const bin = path.join(location, "bin", `gpt-image-hub${suffix}`)
  assert.ok(existsSync(path.join(location, "bin", "THIRD-PARTY.txt")))
  assert.equal(call(["skill", "install", "--target", "shared"]).status, 1)
  assert.equal(readFileSync(config, "utf8"), updated)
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
test("verification-only fields never route to paid generation, and settings cannot grant consent", () => {
  const settings = ok(["settings"])
  assert.equal(settings.mode, "subscription")
  const replace = (v) => ok(["settings", "--stdin"], { ...settings, ...v })
  assert.equal(call(["settings", "--stdin"], { ...settings, allowApi: true }).status, 1)
  try {
    replace({ mode: "auto", unitCents: 50, budgetCents: 10 })
    const p = ok(["plan", "--stdin"], { prompt: "poster", out: "x.png", size: "3840x2160" })
    assert.equal(p.paid, true)
    assert.equal(p.estimatedCents, 50)
    assert.equal(p.budgetAllows, false)
    const check = ok(["generate", "--stdin"], {
      ...base,
      agent: "opencode",
      referenceRoles: ["character"],
      exactText: ["一"],
      verifyModel: "gpt-image-2.6-flare",
      verifySize: "3840x2160",
    })
    assert.equal(check.paid, false)
    assert.equal(check.native, true)
    assert.equal(check.loopPlays, 0)
    assert.deepEqual(check.unconfirmed, ["size", "model"])
    assert.equal(call(["plan", "--stdin"], { ...base, referenceRoles: ["style", "extra"] }).status, 1)
    assert.equal(call(["plan", "--stdin"], { ...base, mask: "mask.png" }).status, 1)
  } finally {
    replace({})
  }
})
test("a valid PNG cannot be published as a GIF", () => {
  writeFileSync(file, events(png))
  try {
    assert.equal(call(["generate", "--stdin"], { ...base, out: "mismatch.GIF" }).status, 1)
    assert.equal(existsSync(path.join(root, "mismatch.GIF")), false)
  } finally {
    writeFileSync(file, events(gif))
  }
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
test("Windows manager scans and exports a portable ZIP without generating images", { skip: !win }, () => {
  const csc = path.join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  for (const f of [
    "GPT-Image-Hub-Desktop.exe",
    "gpt-image-hub.exe",
    "gpt-image.exe",
    "LICENSE",
    "NOTICE.md",
    "THIRD-PARTY.txt",
  ])
    copyFileSync(path.join(stage, f), path.join(root, f))
  const harness = path.join(root, "DesktopInterop.exe")
  execFileSync(
    csc,
    [
      "/nologo",
      "/langversion:5",
      "/codepage:65001",
      "/r:System.Web.Extensions.dll",
      "/r:System.IO.Compression.dll",
      `/out:${harness}`,
      path.resolve("tests/fixtures/hub-desktop.cs"),
    ],
    { windowsHide: true },
  )
  execFileSync(harness, [], { env, cwd: root, windowsHide: true, timeout: 20000 })
  assert.equal(existsSync(path.join(root, "窗口.gif")), false)
})
test("manager deploys one shared runtime, preserves existing user files and counts only saved images", () => {
  const profile = path.join(root, "deployment")
  const bindir = path.join(profile, "command")
  mkdirSync(bindir, { recursive: true })
  for (const cmd of [
    "opencode",
    "claude",
    "cursor",
    "qwen",
    "workbuddy",
    "codex",
    "chatgpt",
    "agy",
    "dst",
    "cbc",
    "kimi-code",
    "qoderclicn",
    "muse",
    "doubao-work",
  ])
    copyFileSync(mock, path.join(bindir, cmd + suffix))
  const grok = path.join(profile, ".grok", "bin")
  mkdirSync(grok, { recursive: true })
  copyFileSync(mock, path.join(grok, `grok${suffix}`))
  const codexHome = path.join(profile, ".codex")
  mkdirSync(codexHome)
  writeFileSync(path.join(codexHome, "events.jsonl"), events(gif))
  const config = path.join(codexHome, "config.toml")
  const existingConfig = '# unrelated\n[history]\npersistence = "save-all"\n'
  writeFileSync(config, existingConfig)
  mkdirSync(path.join(profile, ".lingma"))
  const subenv = {
    ...env,
    HOME: profile,
    USERPROFILE: profile,
    CODEX_HOME: codexHome,
    PATH: bindir,
    COMPUTERNAME: "desk",
  }
  const run = (args, input, { expected = 0, ...options } = {}) => {
    const r = spawnSync(exe, args, {
      env: subenv,
      encoding: "utf8",
      cwd: root,
      input: JSON.stringify(input),
      windowsHide: true,
      timeout: 15000,
      ...options,
    })
    assert.equal(r.status, expected, r.stderr)
    return expected === 0 ? JSON.parse(r.stdout) : null
  }
  const scan = () => run(["agents", "scan"]).targets
  const row = (id) => scan().find((r) => r.id === id)
  const deploy = (...targets) => run(["agents", "deploy", "--stdin"], { targets }).results
  const manage = (id, operation, expected = 0) => run(["agents", "manage", "--stdin"], { id, operation }, { expected })
  const store = path.join(profile, ".local/share/gpt-image-hub")
  const shared = path.join(profile, ".agents/skills/gpt-image-hub")
  const blocked = path.join(profile, ".qwen/skills/gpt-image-hub")
  const reg = path.join(profile, ".agents/skills/skill-registry/registry.json")
  mkdirSync(path.dirname(reg), { recursive: true })
  mkdirSync(blocked, { recursive: true })
  writeFileSync(path.join(blocked, "SKILL.md"), "owned by user")
  writeFileSync(
    reg,
    JSON.stringify({
      version: 1,
      fleets: { opencode: ["desk", "other"], codex: ["desk"] },
      skills: [{ name: "existing" }],
    }),
  )
  const before = scan()
  assert.equal(before.find((x) => x.id === "qwen").canInstall, false)
  assert.equal(before.find((x) => x.id === "workbuddy").canInstall, false)
  const initial = readFileSync(reg, "utf8")
  const codex = before.find(({ id }) => id === "codex")
  assert.equal(codex.installed, false)
  assert.equal(codex.enabled, false)
  assert.equal(codex.canManage, true)
  assert.equal(new Set(before.map((r) => r.id)).size, before.length)
  for (const id of ["grok", "antigravity-cli", "deepseek", "codebuddy", "kimi-code-cli", "qoder-cn", "muse"]) {
    assert.equal(before.find((r) => r.id === id).channel, "cli", id)
  }
  const lingma = before.find((r) => r.id === "lingma")
  assert.equal(lingma.channel, "config")
  assert.equal(lingma.executable, null)
  assert.equal(lingma.callable, false)
  for (const id of ["doubao", "workbuddy"]) {
    assert.equal(before.find((r) => r.id === id).canManage, false)
    manage(id, "install", 1)
  }
  manage("chatgpt", "install", 1)
  manage("codex", "unknown", 1)
  for (const excluded of ["chatgpt", "other-unknown"]) {
    assert.ok(!before.some((r) => r.id === excluded))
    for (const action of ["deploy", "repair"]) {
      for (const targets of [[excluded], ["opencode", excluded]]) {
        run(["agents", action, "--stdin"], { targets }, { expected: 1 })
      }
    }
  }
  assert.equal(readFileSync(reg, "utf8"), initial)
  assert.equal(existsSync(shared), false)
  assert.equal(existsSync(store), false)
  assert.equal(call(["agents", "deploy", "--stdin"], { targets: ["../../bad"] }).status, 1)
  assert.equal(call(["agents", "deploy", "--stdin"], { targets: ["opencode"], directory: "other" }).status, 1)
  const request = ["opencode", "claude", "cursor", "grok"]
  assert.deepEqual(
    deploy(...request, "qwen").map((r) => r.success),
    [true, true, true, true, false],
  )
  assert.ok(deploy(...request).every((r) => r.success))
  assert.equal(readFileSync(path.join(blocked, "SKILL.md"), "utf8"), "owned by user")
  assert.equal(realpathSync.native(shared), realpathSync.native(path.join(profile, ".claude/skills/gpt-image-hub")))
  assert.equal(existsSync(path.join(shared, "bin")), false)
  assert.equal(existsSync(path.join(profile, ".codex/skills/gpt-image-hub")), false)
  const registry = JSON.parse(readFileSync(reg, "utf8"))
  assert.equal(registry.skills.length, 2)
  assert.deepEqual(registry.skills[0].machines, ["desk"])
  assert.equal(registry.skills[0].class, "opencode-only")
  assert.deepEqual(registry.skills[0].clients, ["opencode"])
  assert.deepEqual(registry.skills[1], { name: "existing" })
  const after = scan()
  assert.ok(request.every((id) => after.find((r) => r.id === id).installed))
  assert.ok(!after.some((r) => r.id === "chatgpt"))
  assert.equal(after.find((r) => r.id === "codex").enabled, false)
  assert.equal(after.find((r) => r.id === "deepseek").installed, false)
  assert.equal(after.find((r) => r.id === "antigravity-cli").installed, false)
  const active = readFileSync(path.join(store, "active.txt"), "utf8")
  assert.match(active, /^[a-f0-9]{64}$/)
  assert.deepEqual(readdirSync(path.join(store, "runtime")), [active])
  const bin = path.join(store, "runtime", active, `gpt-image-hub${suffix}`)
  const result = spawnSync(bin, ["generate", "--stdin"], {
    env: subenv,
    encoding: "utf8",
    cwd: root,
    input: JSON.stringify({ ...base, out: "managed.gif" }),
    windowsHide: true,
    timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).usageRecorded, true)
  const q = run(["quota"], undefined, { env: { ...subenv, CODEX_BIN: path.join(profile, "missing") } })
  assert.equal(q.image.available, false)
  for (const [key, value] of Object.entries({
    available: true,
    total: 1,
    subscription: 1,
    today: 1,
    api: 0,
    week: 1,
    month: 1,
  }))
    assert.equal(q.local[key], value)
  assert.equal(q.local.agents.cli, 1)
  assert.equal(q.local.observedSubscription.gif, 1)
  assert.doesNotMatch(
    readFileSync(path.join(store, "usage.json"), "utf8"),
    /纸灯笼|managed.gif|profile|prompt|api_key/i,
  )
  const privateGuide = path.join(codexHome, "skills/gpt-image-hub/SKILL.md")
  const plan = (agent, expected = 0) =>
    run(["plan", "--stdin"], { ...base, agent, out: "managed-plan.gif" }, { expected })
  plan("codex", 1)
  plan("chatgpt", 1)
  assert.equal(manage("codex", "install").success, true)
  assert.equal(readFileSync(privateGuide, "utf8"), readFileSync(path.join(shared, "SKILL.md"), "utf8"))
  assert.equal(row("codex").enabled, true)
  plan("codex")
  manage("codex", "disable")
  assert.equal(existsSync(privateGuide), false)
  assert.equal(row("codex").enabled, false)
  assert.equal(row("codex").installed, true)
  plan("codex", 1)
  assert.equal(deploy("codex")[0].success, true)
  assert.equal(row("codex").enabled, false)
  manage("codex", "enable")
  assert.equal(existsSync(privateGuide), true)
  manage("codex", "uninstall")
  assert.equal(row("codex").installed, false)
  assert.equal(existsSync(privateGuide), false)
  assert.equal(readFileSync(config, "utf8"), existingConfig)
  assert.deepEqual(JSON.parse(readFileSync(reg, "utf8")), registry)

  assert.ok(deploy("codebuddy", "antigravity-cli", "deepseek").every((r) => r.success))
  const buddy = path.join(profile, ".codebuddy/skills/gpt-image-hub")
  assert.equal(realpathSync.native(buddy), realpathSync.native(shared))
  manage("codebuddy", "disable")
  assert.equal(existsSync(buddy), false)
  manage("codebuddy", "enable")
  assert.equal(existsSync(buddy), true)
  manage("codebuddy", "uninstall")
  assert.equal(existsSync(buddy), false)
  manage("deepseek", "disable")
  plan("deepseek", 1)
  run(["generate", "--stdin"], { ...base, agent: "deepseek", out: "disabled.gif" }, { expected: 1 })
  assert.equal(existsSync(path.join(root, "disabled.gif")), false)
  const batch = {
    id: "access",
    action: "plan",
    jobs: [{ id: "first", job: { ...base, agent: "deepseek", out: "batch.gif" } }],
  }
  run(["batch", "--stdin"], batch, { expected: 1 })
  plan("opencode")
  plan("antigravity-cli")
  assert.equal(row("opencode").enabled, true)
  manage("deepseek", "enable")
  run(["batch", "--stdin"], batch)
  manage("deepseek", "uninstall")
  plan("deepseek", 1)
  assert.equal(row("deepseek").installed, false)
  assert.equal(row("antigravity-cli").enabled, true)
  assert.equal(readFileSync(path.join(store, "active.txt"), "utf8"), active)
  assert.equal(existsSync(shared), true)
  writeFileSync(path.join(shared, "SKILL.md"), "user edit")
  assert.equal(deploy("opencode")[0].success, false)
  assert.equal(readFileSync(path.join(shared, "SKILL.md"), "utf8"), "user edit")
})
test("desktop managers share preferences, preserve job settings and migrate language", () => {
  const profile = mkdtempSync(path.join(root, "desktop settings "))
  const local = { ...env, HOME: profile, USERPROFILE: profile, XDG_CONFIG_HOME: path.join(profile, ".config") }
  function invoke(args, input) {
    return spawnSync(exe, args, { env: local, encoding: "utf8", windowsHide: true, input: JSON.stringify(input) })
  }
  function run(args, input) {
    const r = invoke(args, input)
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  const read = ["desktop", "preferences"]
  const save = ["desktop", "save", "--stdin"]
  const initial = { language: "system", theme: "system", autoStart: false, silent: false, autoUpdate: true }
  assert.deepEqual(run(read), { ...initial, initialized: false, canApplyUpdate: win })
  const image = { ...run(["settings"]), language: "zh", concurrency: 6, maxPaid: 0 }
  run(["settings", "--stdin"], image)
  assert.equal(run(read).language, "zh")
  const change = { ...initial, language: "en", theme: "dark", autoUpdate: false }
  const saved = run(save, { ...change, silent: true })
  assert.deepEqual(saved, { ...change, initialized: true, canApplyUpdate: win })
  assert.deepEqual(run(["settings"]), { ...image, language: "en" })
  for (const patch of [{ theme: "unknown" }, { autoUpdate: "yes" }, { executable: "other" }]) {
    assert.notEqual(invoke(save, { ...change, ...patch }).status, 0)
    assert.deepEqual(run(read), saved)
  }
})

test("packaged OpenCode V2 to Rust Hub and back through real pipes", async () => {
  const plugin = (await import(pathToFileURL(path.resolve("dist/index.js")).href)).default
  process.env.GPT_IMAGE_HUB_BIN = exe
  process.env.CODEX_BIN = mock
  process.env.CODEX_HOME = root
  process.env.USERPROFILE = root
  process.env.HOME = root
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
