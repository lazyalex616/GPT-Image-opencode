// Isolated archive-level checks. The only child provider is the offline Codex fixture.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"

const win = process.platform === "win32"
const ext = win ? ".exe" : ""
const stage =
  process.env.HUB_TEST_DIR ??
  path.resolve("artifacts", `GPT-Image-Hub-${win ? "Windows" : process.platform}-${process.arch}`)
const exe = path.join(stage, `gpt-image-hub${ext}`)
const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "hub-batch-")))
after(() => rmSync(root, { recursive: true, force: true }))
const mock = path.join(root, `mock${ext}`)
execFileSync("rustc", ["--edition", "2024", "tests/fixtures/hub-codex.rs", "-o", mock], { windowsHide: true })
const env = {
  PATH: process.env.PATH,
  TMP: root,
  TEMP: root,
  TMPDIR: root,
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  HOME: root,
  USERPROFILE: root,
  CODEX_HOME: root,
  CODEX_BIN: mock,
  GPT_IMAGE_HUB_API_KEY: "offline",
}
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=="
const gif =
  "R0lGODlhCAAIAIAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgAAACwAAAAACAAIAIAAAAAAaYACDESOYXnLniCSjVVbAAAh+QQJCgAAACwAAAAACAAIAIAAAAABaYACDESOYXnLniCSjVVbAAA7"
writeFileSync(path.join(root, "sample.png"), Buffer.from(png, "base64"))
function fixture(result) {
  const turn = { threadId: "t", turnId: "n" }
  const item = { id: "i", type: "imageGeneration" }
  writeFileSync(
    path.join(root, "events.jsonl"),
    [
      { method: "item/started", params: { ...turn, item } },
      { method: "item/completed", params: { ...turn, item: { ...item, status: "completed", result } } },
      { method: "turn/completed", params: { threadId: "t", turn: { id: "n", status: "completed" } } },
    ]
      .map((v) => JSON.stringify(v))
      .join("\n"),
  )
}
fixture(gif)
function run(input, success = true) {
  const result = spawnSync(exe, input ? ["batch", "--stdin"] : ["tasks"], {
    cwd: root,
    env,
    encoding: "utf8",
    windowsHide: true,
    input: JSON.stringify(input),
    timeout: 30000,
  })
  assert.equal(result.status, success ? 0 : 1, result.stderr)
  assert.doesNotMatch(result.stderr + result.stdout, /纸灯笼|sensitive|data:image\//)
  return success ? JSON.parse(result.stdout) : null
}
const job = (out) => ({
  out: `${out}.gif`,
  prompt: "sensitive 纸灯笼",
  frame_count: 2,
  frame_duration_ms: 100,
  images: ["sample.png"],
})
const manifest = (id) => ({ id, jobs: ["a", "b", "c"].map((item) => ({ id: item, job: job(id + item) })) })

test("dry run, subscription and payment gates are checked before execution", () => {
  const m = manifest("plan")
  assert.equal(run({ ...m, action: "plan", concurrency: 32 }).subscription, 3)
  for (const invalid of [
    { concurrency: 33 },
    { id: "../invalid" },
    { jobs: [m.jobs[0], m.jobs[0]] },
    { allowApi: true },
  ]) {
    run({ ...m, ...invalid }, false)
  }
  m.jobs[1].job.mode = "api"
  assert.equal(run({ ...m, action: "plan" }).paid, 1)
  run({ ...m, maxPaidRequests: 1 }, false)
  assert.deepEqual(run().tasks, [])
})

test("output collision checks respect Linux paths and Windows aliases", () => {
  const m = {
    id: "case",
    action: "plan",
    jobs: [
      { id: "x", job: job("Cover") },
      { id: "y", job: job("Cover") },
    ],
  }
  run(m, false)
  m.jobs[1].job = job("cover")
  if (win) run(m, false)
  if (process.platform === "linux") assert.equal(run(m).total, 2)
})

test("review groups, agent handoff and explicit single revisions never replay siblings", () => {
  const m = { ...manifest("review"), reviewEvery: 2 }
  const first = run(m)
  assert.equal(first.state, "review")
  assert.equal(first.review, 2)
  assert.equal(first.items[0].receipt.native, true)
  assert.equal(first.items[0].receipt.frames, 2)
  assert.equal(first.attempts, 2)
  const approve = { id: m.id, action: "approve", item: "a", revision: 1 }
  run({ ...approve, revision: 2 }, false)
  run(approve)
  assert.equal(run(m).attempts, 2)
  run({ ...approve, item: "b" })
  m.jobs[0].job.agent = "codex"
  const done = run({ ...m, action: "resume" })
  assert.equal(done.review, 1)
  assert.equal(done.attempts, 3)
  assert.equal(run({ ...approve, item: "c" }).state, "completed")
  assert.equal(run(m).attempts, 3)
  const next = { ...m.jobs[0].job, prompt: "new 纸灯笼" }
  const redo = { ...approve, action: "revise", job: next }
  run({ ...redo, job: { ...next, out: m.jobs[1].job.out } }, false)
  assert.equal(run(m).attempts, 3)
  const changed = run(redo)
  assert.equal(changed.attempts, 4)
  assert.equal(changed.items[0].history.length, 1)
  assert.match(changed.items[0].receipt.path, /-v2\.gif$/)
  run(redo, false)
  run(m, false)
  m.jobs[0].job = next
  run({ ...approve, revision: 2 })
  assert.equal(run(m).attempts, 4)
})

test("transactional request limits and terminal cancellation", () => {
  const m = { ...manifest("limit"), maxTotalRequests: 1 }
  const limited = run(m)
  assert.equal(limited.state, "limited")
  assert.equal(limited.attempts, 1)
  assert.equal(limited.items[0].state, "completed")
  const id = m.id
  run({ id, action: "revise", item: "a", revision: 1, job: m.jobs[0].job }, false)
  assert.equal(run({ id, action: "status" }).items[0].revision, 1)
  assert.equal(run({ id, action: "pause" }).state, "paused")
  assert.equal(run({ ...m, maxTotalRequests: 3 }).attempts, 1)
  const resumed = run({ ...m, action: "resume", maxTotalRequests: 2 })
  assert.equal(resumed.state, "limited")
  assert.equal(resumed.completed, 2)
  assert.equal(resumed.attempts, 2)
  assert.equal(run({ id, action: "cancel" }).state, "cancelled")
  run({ ...m, action: "resume" }, false)
  assert.equal(run({ id, action: "status" }).attempts, 2)
})

test("malformed provider bytes and modified outputs require a deliberate decision", () => {
  const m = { ...manifest("uncertain"), concurrency: 1, preflightRetries: 2 }
  fixture("R0lGODlhAAAA")
  try {
    assert.equal(run(m).state, "uncertain")
  } finally {
    fixture(gif)
  }
  assert.equal(run({ ...m, action: "resume" }).attempts, 1)
  const revised = run({ id: m.id, action: "revise", item: "a", revision: 1, job: m.jobs[0].job })
  assert.equal(revised.attempts, 2)
  const done = run(m)
  assert.equal(done.state, "completed")
  writeFileSync(done.items[1].receipt.path, "changed")
  assert.equal(run(m).state, "uncertain")
  assert.equal(run(m).attempts, 4)
})

test("unmet native requirements enter review and journals exclude prompts and media", () => {
  const input = { id: "timing", jobs: [{ id: "a", job: { ...job("timing"), frame_duration_ms: 150 } }] }
  const result = run(input)
  assert.equal(result.review, 1)
  assert.equal(result.items[0].receipt.satisfied, false)
  assert.equal(run().tasks.find((t) => t.id === "timing").state, "review")
  const dir = path.join(root, ".local", "share", "gpt-image-hub", "batches")
  for (const name of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
    assert.doesNotMatch(readFileSync(path.join(dir, name), "utf8"), /纸灯笼|sensitive|sample\.png|R0lGODlh|iVBORw0KGgo/)
  }
})
