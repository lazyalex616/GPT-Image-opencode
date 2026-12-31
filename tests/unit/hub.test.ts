import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import type { ToolContext as LegacyContext, PluginInput } from "@opencode-ai/plugin"
import { createHubTool } from "../../src/hub"
import { ImageQueue } from "../../src/queue"
import { server } from "../../src/v1"
import { setup } from "../../src/v2"

let dir: string
// Legitimate macOS output paths often start with /private/var.
const leakedDiagnostic = "HUB_DIAGNOSTIC_MUST_NOT_ESCAPE"
const originalBin = process.env.GPT_IMAGE_HUB_BIN
const job = { prompt: "a paper bird", out: "bird.png" }
const binary = path.resolve("fixture-gpt-image-hub.exe")
beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "hub-bridge-")))
})
afterEach(async () => {
  if (originalBin === undefined) delete process.env.GPT_IMAGE_HUB_BIN
  else process.env.GPT_IMAGE_HUB_BIN = originalBin
  await rm(dir, { recursive: true, force: true })
})

async function adapters() {
  const options = { hubPath: binary, GPT_IMAGE_HUB_BIN: binary, allowApi: true, GPT_IMAGE_HUB_ALLOW_API: "1" }
  const legacy = (await server({} as PluginInput, options)).tool ?? {}
  const tools: Info[] = []
  await setup({
    options,
    session: { get: async () => ({ location: { directory: dir } }) },
    tool: {
      transform: async (edit: (editor: ToolEditor) => void) =>
        edit({ add: (tool: Info) => tools.push(tool) } as unknown as ToolEditor),
    },
  } as unknown as Context)
  return { legacy, tools }
}

test("v1 and v2 ignore project settings and relative binaries, and enforce external directory permissions", async () => {
  for (const setting of [undefined, "project/hub.exe", "//server/share/hub.exe"]) {
    if (!setting) delete process.env.GPT_IMAGE_HUB_BIN
    else process.env.GPT_IMAGE_HUB_BIN = setting
    const { legacy, tools } = await adapters()
    expect(Object.keys(legacy)).toHaveLength(5)
    expect(tools).toHaveLength(5)
    expect(legacy.gpt_image_hub).toBeUndefined()
    expect(tools.some((t) => t.name === "gpt_image_hub")).toBe(false)
  }
  process.env.GPT_IMAGE_HUB_BIN = binary
  const { legacy, tools } = await adapters()
  expect(Object.keys(legacy)).toHaveLength(6)
  expect(tools).toHaveLength(6)
  const external = { ...job, out: "../bird.png" }
  await expect(legacy.gpt_image_hub.execute(external, { directory: dir } as LegacyContext)).rejects.toThrow(
    "host approval",
  )
  const hub = tools.find((t) => t.name === "gpt_image_hub")
  if (!hub) throw new Error("Missing Hub registration")
  await expect(hub.execute(external, {} as ToolContext)).rejects.toThrow("host approval")
})

type Run = NonNullable<Parameters<typeof createHubTool>[1]>
const output = (paid: boolean) => ({
  paid,
  route: paid ? "api" : "subscription",
  format: "png",
  model: paid ? "gpt-image-2.6-sunburst" : null,
  size: null,
  aspectRatio: null,
  quality: null,
  complexity: null,
  background: null,
  frameCount: null,
  frameDurationMs: null,
  outputCompression: null,
  reasons: paid ? ["explicit-api"] : [],
  references: 0,
})
function fixture(run: Run, allow = "1") {
  const env: NodeJS.ProcessEnv = {
    GPT_IMAGE_HUB_BIN: binary,
    GPT_IMAGE_HUB_ALLOW_API: allow,
    GPT_IMAGE_HUB_API_KEY: "dedicated-fixture",
    OPENAI_API_KEY: "never",
    OPENCODE_AUTH_CONTENT: "never",
    NODE_OPTIONS: "never",
    HTTP_PROXY: "never",
    CODEX_HOME: dir,
  }
  const calls = mock(run)
  const hub = createHubTool(new ImageQueue(), calls, (key) => env[key])
  if (!hub) throw new Error("Missing Hub")
  return { hub, calls }
}

test("default is one unprivileged, local plan with canonical paths and no credentials", async () => {
  const { hub, calls } = fixture(async () =>
    JSON.stringify({ ...output(false), references: 1, extra: leakedDiagnostic }),
  )
  await writeFile(path.join(dir, "ref.png"), "placeholder")
  const result = await hub.execute({ ...job, images: ["ref.png"], size: "auto", aspectRatio: "auto" }, dir)
  expect(calls).toHaveBeenCalledTimes(1)
  const [{ stdin, args, env }] = calls.mock.calls[0]
  expect(args).toEqual(["plan", "--stdin"])
  expect(env).toEqual({})
  expect(JSON.parse(stdin)).toEqual({
    agent: "opencode",
    ...job,
    size: "auto",
    aspectRatio: "auto",
    mode: "subscription",
    out: path.join(dir, job.out),
    images: [path.join(dir, "ref.png")],
  })
  expect(JSON.stringify(result)).not.toContain(leakedDiagnostic)
  expect(result.metadata).toMatchObject({ route: "subscription", paid: false })
})

test.each([
  { setting: "0", allowApi: true },
  { setting: "true", allowApi: true },
  { setting: "1", allowApi: false },
  { setting: "1", allowApi: "omitted" },
])("API setting $setting and request $allowApi stop before generation", async ({ setting, allowApi }) => {
  const { hub, calls } = fixture(async () => JSON.stringify(output(true)), setting)
  const request = { ...job, mode: "auto", action: "generate", ...(allowApi === "omitted" ? {} : { allowApi }) }
  await expect(hub.execute(request, dir)).rejects.toThrow("requires")
  expect(calls).toHaveBeenCalledTimes(1)
  expect(calls.mock.calls[0][0].env).toEqual({})
})

test.each([{ paid: true }, { paid: false }])(
  "paid=$paid passes only the selected route's environment and accepts versioned outputs",
  async ({ paid }) => {
    const saved = path.join(dir, "bird-v2.png")
    const { hub, calls } = fixture(async ({ args }) => {
      if (args[0] === "plan") return JSON.stringify(output(paid))
      await writeFile(saved, "ok")
      return JSON.stringify({
        ...output(paid),
        path: saved,
        bytes: 2,
        width: 1,
        height: 1,
        transparent: false,
        frames: null,
        durationMs: null,
        frameDelaysMs: null,
        satisfied: false,
        unconfirmed: ["quality"],
        reported: { debug: leakedDiagnostic, usage: { input_tokens: 23, output_tokens: 40, debug: leakedDiagnostic } },
      })
    })
    const result = await hub.execute({ ...job, action: "generate", mode: paid ? "api" : "auto", allowApi: true }, dir)
    expect(calls).toHaveBeenCalledTimes(2)
    const [plan, generate] = calls.mock.calls.map(([v]) => v)
    expect(plan.env).toEqual({})
    expect(generate.stdin).toBe(plan.stdin)
    expect(generate.stdin).not.toContain("allowApi")
    expect(generate.args).toEqual(paid ? ["generate", "--stdin", "--allow-api"] : ["generate", "--stdin"])
    expect(generate.env).toEqual(paid ? { GPT_IMAGE_HUB_API_KEY: "dedicated-fixture" } : { CODEX_HOME: dir })
    expect(JSON.stringify(result)).not.toContain(leakedDiagnostic)
    expect(result.metadata).toMatchObject({
      path: saved,
      satisfied: false,
      unconfirmed: ["quality"],
      frameDelaysMs: null,
      reported: { usage: { input_tokens: 23, output_tokens: 40 } },
    })
  },
)

test.each([{ format: "gif" }, { format: "webp" }])(
  "preserves $format timing and compression uncertainty",
  async ({ format }) => {
    const gif = format === "gif"
    const out = `asset.${format}`
    const requested = gif ? { frame_count: 2, frame_duration_ms: 150 } : { output_compression: 42 }
    const actual = gif
      ? { frameDelaysMs: [100, 200], unconfirmed: ["timing"] }
      : { frameDelaysMs: null, unconfirmed: ["output_compression"] }
    const { hub } = fixture(async ({ args }) => {
      const plan = { ...output(!gif), format }
      if (args[0] === "plan") return JSON.stringify(plan)
      const saved = path.join(dir, out)
      await writeFile(saved, "ok")
      return JSON.stringify({
        ...plan,
        path: saved,
        bytes: 2,
        width: 1,
        height: 1,
        transparent: false,
        frames: gif ? 2 : null,
        durationMs: gif ? 300 : null,
        satisfied: false,
        ...actual,
      })
    })
    const result = await hub.execute(
      { ...job, out, action: "generate", mode: "auto", allowApi: true, ...requested },
      dir,
    )
    expect(result.metadata).toMatchObject({ ...actual, satisfied: false })
  },
)

test("rejects injected options, external inputs and cancellation without invoking the Hub", async () => {
  const { hub, calls } = fixture(async () => "unexpected")
  await expect(hub.execute({ ...job, hubPath: binary }, dir)).rejects.toThrow("Unrecognized field")
  await expect(hub.execute({ ...job, images: ["../external.png"] }, dir)).rejects.toThrow("host approval")
  await expect(hub.execute(job, dir, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled")
  expect(calls).not.toHaveBeenCalled()
})

test("rejects invalid output paths before normalization or invoking the Hub", async () => {
  const { hub, calls } = fixture(async () => "unexpected")
  for (const out of ["", " ", ".", "assets/", "bird.png/", "bird.png/.", ".png", "assets/.gif", "bird.bmp"]) {
    await expect(hub.execute({ ...job, out, action: "generate" }, dir)).rejects.toThrow("out")
  }
  expect(calls).not.toHaveBeenCalled()
})

test("accepts a .JPG plan as jpeg but rejects a mismatched format before generation", async () => {
  const { hub, calls } = fixture(async () => JSON.stringify({ ...output(true), format: "jpeg" }))
  await hub.execute({ ...job, out: "bird.JPG", mode: "api" }, dir)
  await expect(hub.execute({ ...job, mode: "api", action: "generate", allowApi: true }, dir)).rejects.toThrow("format")
  expect(calls.mock.calls.map(([call]) => call.args[0])).toEqual(["plan", "plan"])
})

test("rechecks output after planning before a paid generation", async () => {
  const { hub, calls } = fixture(async () => {
    await mkdir(path.join(dir, job.out))
    return JSON.stringify(output(true))
  })
  await expect(hub.execute({ ...job, mode: "api", action: "generate", allowApi: true }, dir)).rejects.toThrow(
    "regular file",
  )
  expect(calls).toHaveBeenCalledTimes(1)
})

test("redacts child diagnostics, malformed stdout, route mismatches and unexpected output paths", async () => {
  for (const run of [
    async () => {
      throw new Error("private")
    },
    async () => "private",
    async () => JSON.stringify({ ...output(false), model: "private" }),
  ]) {
    const { hub } = fixture(run)
    await expect(hub.execute(job, dir)).rejects.toThrow(/^Hub plan failed\.[^.]+\.\sNo request sent\.$/)
  }
  const bad = fixture(async () => JSON.stringify(output(true)))
  await expect(bad.hub.execute({ ...job, action: "generate", allowApi: true }, dir)).rejects.toThrow(
    "Invalid Hub route",
  )
  expect(bad.calls).toHaveBeenCalledTimes(1)
  const { hub, calls } = fixture(async ({ args }) =>
    JSON.stringify(
      args[0] === "plan"
        ? output(false)
        : {
            ...output(false),
            path: path.join(dir, "private.png"),
            bytes: 1,
            width: 1,
            height: 1,
            transparent: false,
            frames: null,
            durationMs: null,
            satisfied: true,
            unconfirmed: [],
          },
    ),
  )
  await expect(hub.execute({ ...job, action: "generate" }, dir)).rejects.toThrow("Unexpected Hub receipt")
  expect(calls).toHaveBeenCalledTimes(2)
})
