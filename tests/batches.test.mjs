// Isolated archive-level checks. The only child provider is the offline Codex fixture.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"

const win = process.platform === "win32"
const ext = win ? ".exe" : ""
const stage =
  process.env.HUB_TEST_DIR ??
  path.resolve("artifacts", `GPT-Image-Hub-${win ? "Windows" : process.platform}-${process.arch}`)
const exe = path.join(stage, `gpt-image-hub${ext}`)
const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "hub-batch-")))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
const mock = path.join(root, `mock${ext}`)
execFileSync("rustc", ["--edition", "2024", "tests/fixtures/hub-codex.rs", "-o", mock], { windowsHide: true })
const sandbox = (dir) => ({
  cwd: dir,
  windowsHide: true,
  env: {
    PATH: process.env.PATH,
    TMP: dir,
    TEMP: dir,
    TMPDIR: dir,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    HOME: dir,
    USERPROFILE: dir,
    CODEX_HOME: dir,
    CODEX_BIN: mock,
    GPT_IMAGE_HUB_API_KEY: "offline",
  },
})
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=="
const gif =
  "R0lGODlhCAAIAIAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgAAACwAAAAACAAIAIAAAAAAaYACDESOYXnLniCSjVVbAAAh+QQJCgAAACwAAAAACAAIAIAAAAABaYACDESOYXnLniCSjVVbAAA7"
writeFileSync(path.join(root, "sample.png"), Buffer.from(png, "base64"))
function fixture(result, dir = root) {
  const turn = { threadId: "t", turnId: "n" }
  const item = { id: "i", type: "imageGeneration" }
  writeFileSync(
    path.join(dir, "events.jsonl"),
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
function run(input, expected = true, dir = root) {
  const result = spawnSync(exe, input ? ["batch", "--stdin"] : ["tasks"], {
    ...sandbox(dir),
    encoding: "utf8",
    input: JSON.stringify(input),
    timeout: 30000,
  })
  assert.equal(result.status, expected === true ? 0 : 1, result.stderr)
  assert.doesNotMatch(result.stderr + result.stdout, /纸灯笼|sensitive|data:image\//)
  if (expected instanceof RegExp) assert.match(result.stderr, expected)
  return expected === true ? JSON.parse(result.stdout) : null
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

test("a later directory output stops the whole batch before any request or budget charge", () => {
  const dir = mkdtempSync(path.join(root, "bad-out-"))
  fixture(gif, dir)
  writeFileSync(path.join(dir, "sample.png"), Buffer.from(png, "base64"))
  writeFileSync(path.join(dir, "turns"), "")
  const m = manifest("invalidPath")
  m.jobs[1].job.out = "folder.gif/"
  run(m, false, dir)
  assert.equal(readFileSync(path.join(dir, "turns"), "utf8"), "")
  assert.deepEqual(run(undefined, true, dir).tasks, [])
  assert.equal(existsSync(path.join(dir, m.jobs[0].job.out)), false)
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
  m.jobs[0].job.agent = "cursor"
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

test("disabled and unknown agents never dispatch a batch or consume its budget", () => {
  const m = manifest("unsupported")
  for (const agent of ["codex", "chatgpt"]) {
    m.jobs[1].job.agent = agent
    run(m, agent === "codex" ? /agent is disabled/ : /Unknown agent/)
    assert.equal(
      run().tasks.some((t) => t.id === m.id),
      false,
    )
  }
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

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const original = Buffer.from(gif, "base64")
const reference = Buffer.from(png, "base64")
const userFiles = new Map([
  ["sample.png", reference],
  [".gih-abc123", Buffer.alloc(0)],
  ["reference-0.png", Buffer.from("unrelated user file")],
])

// HOME, TMP, the output directory and CODEX_HOME all live in this sandbox.
// Check before recovery so startup cleanup cannot conceal a leaked reference.
function leftovers(dir) {
  for (const [name, bytes] of userFiles) {
    assert.ok(readFileSync(path.join(dir, name)).equals(bytes), `Unexpected change to ${name}`)
  }
  const leaked = []
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    const name = path.relative(dir, file)
    if (userFiles.has(name)) continue
    if (/^(reference-|\.gih-)/.test(entry.name)) {
      leaked.push(name)
    } else if (statSync(file, { throwIfNoEntry: false })?.size >= reference.length) {
      const bytes = readFileSync(file)
      if (bytes.includes(reference) || bytes.includes(png)) leaked.push(name)
    }
  }
  return leaked
}

// Wait for evidence of a specific checkpoint, never a guessed time to kill.
async function waitFor(file, child, ready = () => true) {
  const deadline = Date.now() + 15000
  while (!existsSync(file) || !ready()) {
    if (child) {
      assert.equal(child.exitCode, null, `Process exited before ${path.basename(file)}`)
      assert.equal(child.signalCode, null)
    }
    assert.ok(Date.now() < deadline, `Timed out waiting for ${path.basename(file)}`)
    await sleep(10)
  }
}

async function crash(phase) {
  const dir = mkdtempSync(path.join(root, "crash-"))
  const file = (name) => path.join(dir, name)
  const cli = (input, expected) => run(input, expected, dir)
  const m = { ...manifest("crash"), concurrency: 1, preflightRetries: 2, maxTotalRequests: 2 }
  for (const entry of m.jobs) entry.job.prompt += ` fixture-${entry.id}.`
  const before = phase === "before"
  if (before) m.jobs = m.jobs.slice(0, 1)
  const status = () => cli({ id: m.id, action: "status" })
  const counts = file(".local/share/gpt-image-hub/usage.json")
  const savedCount = () => {
    const { subscription, api } = JSON.parse(readFileSync(counts, "utf8"))
    assert.equal(api, 0)
    return subscription
  }
  const base = file(`.local/share/gpt-image-hub/batches/${sha256(m.id)}`)
  const journal = () => JSON.parse(readFileSync(`${base}.json`, "utf8"))
  const turns = () => readFileSync(file("turns"), "utf8")
  const outputs = () =>
    readdirSync(dir)
      .filter((name) => name.endsWith(".gif"))
      .sort()
  fixture(gif, dir)
  for (const [name, bytes] of userFiles) writeFileSync(file(name), bytes)
  writeFileSync(file("turns"), "")
  writeFileSync(file("pause"), phase)

  const options = { ...sandbox(dir), stdio: ["pipe", "ignore", "inherit"] }
  const runner = spawn(exe, ["batch", "--stdin"], options)
  const exited = once(runner, "exit")
  let holder
  try {
    runner.stdin.end(JSON.stringify(m))
    await waitFor(file("ready"), runner)
    const live = status()
    assert.equal(live.state, "running")
    assert.equal(live.inFlight, before ? 0 : 1)
    assert.equal(live.attempts, before ? 0 : 2)
    assert.equal(turns(), before ? "" : "ab")
    cli(m, /already has an active runner/)
    const liveFiles = leftovers(dir)
    if (phase === "published") {
      // Hold only the journal transaction while Codex replies. The output can
      // appear, but the runner cannot commit its receipt before we kill it.
      holder = spawn(mock, ["hold-lock", `${base}.lock`], options)
      await waitFor(file("locked"), holder)
      await waitFor(counts, runner, () => savedCount() === 2)
      assert.deepEqual(readFileSync(file("crashb.gif")), original)
    }
    assert.equal(runner.kill("SIGKILL"), true)
    const [code, signal] = await exited
    assert.ok(signal === "SIGKILL" || (win && Number.isInteger(code) && code !== 0))
    if (!holder) await waitFor(file("eof"))
    assert.deepEqual({ live: liveFiles, killed: leftovers(dir) }, { live: [], killed: [] })
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL")
    await exited
    if (holder && holder.exitCode === null && holder.signalCode === null) {
      holder.stdin.end()
      assert.equal((await once(holder, "exit"))[0], 0)
    }
  }
  return { m, cli, status, journal, turns, outputs, file, savedCount, dir }
}

function verifyReceipt(item, file) {
  assert.equal(item.state, "completed")
  assert.equal(item.receipt.path, file)
  assert.equal(item.receipt.sha256, sha256(original))
  assert.deepEqual(readFileSync(file), original)
}

test("CLI crash before submission leaves the item queued and consumes no requests", async () => {
  const { m, cli, status, journal, turns, outputs, file, savedCount, dir } = await crash("before")
  assert.equal(journal().items[0].state, "queued")
  const recovered = status()
  assert.equal(recovered.state, "queued")
  assert.equal(recovered.attempts, 0)
  assert.equal(recovered.paidAttempts, 0)
  assert.equal(turns(), "")
  assert.deepEqual(outputs(), [])
  const resume = { ...m, action: "resume", maxTotalRequests: 1 }
  verifyReceipt(cli(resume).items[0], file("crasha.gif"))
  assert.equal(cli(resume).attempts, 1)
  assert.equal(turns(), "a")
  assert.equal(savedCount(), 1)
  assert.deepEqual(outputs(), ["crasha.gif"])
  assert.deepEqual(leftovers(dir), [])
})

for (const phase of ["submitted", "published"]) {
  test(`CLI crash with a ${phase} item preserves files and requires an explicit revision`, async () => {
    const { m, cli, status, journal, turns, outputs, file, savedCount, dir } = await crash(phase)
    const published = phase === "published"
    const saved = published ? ["crasha.gif", "crashb.gif"] : ["crasha.gif"]
    assert.deepEqual(outputs(), saved)
    assert.equal(savedCount(), saved.length)
    const snapshot = () =>
      saved.map((name) => {
        const { ino, mtimeNs } = statSync(file(name), { bigint: true })
        assert.deepEqual(readFileSync(file(name)), original)
        return { ino, mtimeNs }
      })
    const prior = snapshot()
    assert.equal(journal().items[1].state, "submitted")
    const resume = { ...m, action: "resume" }
    const revise = { id: m.id, action: "revise", item: "b", revision: 1, job: m.jobs[1].job }
    for (const result of [status(), cli(m), cli(resume)]) {
      assert.equal(result.state, "uncertain")
      assert.equal(result.reason, "interrupted")
      assert.equal(result.inFlight, 0)
      assert.equal(result.attempts, 2)
      assert.equal(result.paidAttempts, 0)
      assert.deepEqual(
        result.items.map((item) => item.state),
        ["completed", "uncertain", "queued"],
      )
      verifyReceipt(result.items[0], file("crasha.gif"))
      assert.equal(result.items[1].receipt, null)
    }
    assert.equal(journal().items[1].state, "uncertain")
    cli(revise, /No request budget remains/)
    assert.equal(status().items[1].revision, 1)
    const raised = cli({ ...resume, maxTotalRequests: 3 })
    assert.equal(raised.attempts, 2)
    assert.equal(raised.state, "uncertain")
    assert.equal(turns(), "ab")
    assert.deepEqual(outputs(), saved)

    const revised = cli(revise)
    assert.equal(revised.attempts, 3)
    assert.equal(revised.items[1].revision, 2)
    assert.deepEqual(revised.items[1].history, [{ revision: 1, state: "uncertain", receipt: null }])
    const target = published ? "crashb-v2.gif" : "crashb.gif"
    verifyReceipt(revised.items[1], file(target))
    assert.equal(cli({ ...resume, maxTotalRequests: 3 }).state, "limited")
    assert.equal(turns(), "abb")
    const done = cli({ ...resume, maxTotalRequests: 4 })
    assert.equal(done.state, "completed")
    assert.equal(done.paidAttempts, 0)
    verifyReceipt(done.items[2], file("crashc.gif"))
    assert.equal(cli({ ...resume, maxTotalRequests: 5 }).attempts, 4)
    assert.equal(turns(), "abbc")
    // Usage counts saved images, including a published GIF without a receipt.
    assert.equal(savedCount(), saved.length + 2)
    assert.deepEqual(outputs(), [...saved, target, "crashc.gif"].sort())
    assert.deepEqual(snapshot(), prior)
    assert.deepEqual(leftovers(dir), [])
  })
}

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
