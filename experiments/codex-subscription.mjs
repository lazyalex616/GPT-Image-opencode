// Research harness. Never imported by the plugin. No auth file or bearer token access.
import { execFileSync, spawn } from "node:child_process"
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

const mode = process.argv[2]
if (
  !["status", "login-preview", "png", "gif"].includes(mode) ||
  (["png", "gif"].includes(mode) && process.argv[3] !== "--one-turn")
) {
  console.error("Use status | login-preview | png --one-turn | gif --one-turn")
  process.exit(2)
}
const work = await mkdtemp(path.join(tmpdir(), "hub-codex-"))
const home = mode === "login-preview" ? work : process.env.CODEX_HOME || path.join(homedir(), ".codex")
const env = { CODEX_HOME: home }
for (const [key, value] of Object.entries(process.env)) {
  if (
    /^(Path|PATHEXT|SystemRoot|windir|ComSpec|LOCALAPPDATA|APPDATA|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|TEMP|TMP|LANG|LC_ALL|XDG_RUNTIME_DIR|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE)$/i.test(
      key,
    )
  )
    env[key] = value
}
const args = [
  "app-server",
  "--stdio",
  "--forced-login-method",
  "chatgpt",
  "--enable",
  "image_generation",
  ...["hooks", "shell_tool", "plugins", "memories", "multi_agent", "multi_agent_v2", "unified_exec"].flatMap((k) => [
    "--disable",
    k,
  ]),
  "-c",
  'web_search="disabled"',
  "-c",
  "mcp_servers={}",
  "-c",
  "project_doc_max_bytes=0",
]
if (mode === "gif") args.push("--enable", "image_generation_animation")
if (mode === "login-preview") args.push("-c", 'cli_auth_credentials_store="file"')
const codex = process.env.CODEX_BIN || "codex"
const engine = path.resolve("dist", process.platform === "win32" ? "gpt-image.exe" : "gpt-image")
if (mode === "png" || mode === "gif") await stat(engine)
const child = spawn(codex, args, { env, cwd: work, stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
let next = 0,
  stage = "startup",
  sent = false,
  timedOut = false
const deadline = setTimeout(() => {
  timedOut = true
  child.kill()
}, 240000)
const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`)
child.stdin.on("error", () => child.kill())
child.on("error", () => child.stdout.destroy())
async function receive() {
  const { done, value } = await lines.next()
  if (done) throw Error("Closed channel")
  const event = JSON.parse(value)
  if (event.method && event.id != null) {
    send({ id: event.id, error: { code: -32601, message: "Client requests disabled" } })
    throw Error("Unexpected approval")
  }
  return event
}
async function rpc(method, params) {
  stage = method
  const id = ++next
  send({ method, id, params })
  for (;;) {
    const event = await receive()
    if (event.id !== id) continue
    if (event.error) {
      const blocked = method === "account/login/start" && /os error (10013|10048|98|48)\b/i.test(event.error.message)
      if (!blocked) console.error(JSON.stringify({ stage, code: event.error.code }))
      throw Object.assign(Error("RPC rejected"), { blocked })
    }
    return event.result
  }
}

async function verify(item) {
  stage = "verify"
  if (!item || item.failure || item.status !== "completed") throw Error("Incomplete")
  let bytes
  if (item.savedPath) {
    const base = await realpath(path.join(home, "generated_images"))
    const file = await realpath(item.savedPath)
    const relative = path.relative(base, file)
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw Error("Unexpected location")
    const entry = await stat(file)
    if (!entry.isFile() || entry.size > 32 * 1024 * 1024) throw Error("Invalid artifact")
    bytes = await readFile(file)
  } else if (item.result && item.result.length < 45 * 1024 * 1024) bytes = Buffer.from(item.result, "base64")
  if (!bytes?.length || bytes.length > 32 * 1024 * 1024) throw Error("Invalid artifact length")
  const out = path.join(work, `sample.${mode}`)
  const cmd = mode === "gif" ? "save-gif" : "save"
  const report = JSON.parse(
    execFileSync(engine, [cmd, "--out", out], {
      input: bytes,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      cwd: work,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      timeout: 20000,
    }),
  )
  const { width, height, format, frames, durationMs, transparent } = report
  if (!bytes.equals(await readFile(out)) || format !== mode) throw Error("Invalid original")
  console.log(JSON.stringify({ format, width, height, transparent, frames, durationMs, unchanged: true, out }))
  if (mode === "gif" ? frames !== 4 || durationMs !== 600 : !transparent) throw Error("Source mismatch")
}

async function run() {
  await rpc("initialize", { clientInfo: { name: "gpt_image_hub_research", title: "GPT-Image Hub", version: "0.1" } })
  send({ method: "initialized" })
  const { account } = await rpc("account/read", { refreshToken: false })
  console.log(JSON.stringify({ chatgpt: account?.type === "chatgpt" }))
  if (mode === "login-preview") {
    if (account) throw Error("Expected empty identity")
    const flow = await rpc("account/login/start", { type: "chatgpt" }).catch((err) => {
      if (!err.blocked) throw err
      console.log("Loopback is unavailable. Checking Codex device authorization.")
      return rpc("account/login/start", { type: "chatgptDeviceCode" })
    })
    const result = await rpc("account/login/cancel", { loginId: flow.loginId })
    const canceled = result.status === "canceled"
    if (flow.type === "chatgptDeviceCode") {
      const host = new URL(flow.verificationUrl).origin
      const official = ["https://auth.openai.com", "https://openai.com", "https://chatgpt.com"].includes(host)
      const issued = !!flow.userCode
      console.log(JSON.stringify({ device: true, official, issued, canceled }))
      if (!official || !issued || !canceled) throw Error("Unexpected device flow")
    } else {
      const url = new URL(flow.authUrl)
      const official = url.origin === "https://auth.openai.com"
      const callback = new URL(url.searchParams.get("redirect_uri"))
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname)
      const pkce = url.searchParams.get("code_challenge_method") === "S256"
      console.log(JSON.stringify({ official, local, pkce, canceled }))
      if (!official || !local || !pkce || !canceled) throw Error("Unexpected sign-in flow")
    }
    return
  }
  if (account?.type !== "chatgpt") throw Error("ChatGPT sign-in required")
  if (mode === "status") return
  const session = await rpc("thread/start", {
    modelProvider: "openai",
    cwd: work,
    ephemeral: true,
    approvalPolicy: "never",
    sandbox: "read-only",
    config: { mcp_servers: {}, web_search: "disabled" },
    developerInstructions:
      "This is an isolated image tool test. Use only the built-in image generation tool exactly once. Do not run commands, use plugins, read files or retry. Stop if unavailable.",
  })
  if (session.modelProvider !== "openai") throw Error("Unexpected route")
  const threadId = session.thread.id
  const text =
    mode === "gif"
      ? "Generate one native animated looping GIF with the image tool's gif option, frame_count 4, frame_duration_ms 150. A simple bright yellow rubber ball bouncing over a teal floor. Fixed camera, no text. No local animation. If gif is unavailable stop."
      : "Generate one PNG with transparent background using the built-in image generation tool. A tiny orange folded paper sailboat, blue flag, isolated icon, centered, no text. No shadows."
  sent = true
  const { turn } = await rpc("turn/start", { threadId, input: [{ type: "text", text }] })
  stage = "events"
  let image,
    count = 0
  for (;;) {
    const { method, params: p } = await receive()
    if (p?.threadId !== threadId) continue
    if (method === "item/started" && p.turnId === turn.id && p.item.type === "imageGeneration") {
      if (++count > 1) {
        send({ id: ++next, method: "turn/interrupt", params: { threadId, turnId: turn.id } })
        throw Error("Multiple generations")
      }
      console.log("Image tool started")
    }
    if (method === "item/completed" && p.turnId === turn.id && p.item.type === "imageGeneration") {
      if (image) throw Error("Multiple images")
      image = p.item
      console.log(
        JSON.stringify({
          complete: image.status === "completed",
          saved: !!image.savedPath,
          inline: !!image.result,
          fileRef: !!image.fileId,
        }),
      )
    }
    if (method === "turn/completed" && p.turn.id === turn.id) {
      console.log(JSON.stringify({ turnCompleted: p.turn.status === "completed", imageCalls: count }))
      if (p.turn.status !== "completed" || count !== 1) throw Error("No single image")
      return verify(image)
    }
  }
}
try {
  await run()
} catch {
  console.error(JSON.stringify({ failedAt: stage, timedOut, sent, retry: false }))
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  const done = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) resolve()
    else child.once("close", resolve)
  })
  child.stdin.end()
  const grace = setTimeout(() => child.kill(), 2000)
  await done
  clearTimeout(grace)
  if (mode === "status" || mode === "login-preview") {
    await rm(work, { recursive: true, force: true, maxRetries: 3 })
  }
}
