import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { PNG_BASE64, PNG_BUFFER } from "../tests/unit/fixtures"

// The V2 host and provider are simulated. Both clients use the actual release
// engine. No login, provider, running agent or shared credentials are required.
test("a V2 plugin result can pass to an isolated CLI client without another generation", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "shared-engine-")))
  const project = join(root, "project")
  const client = join(root, "second client")
  const enginePath = resolve("dist", process.platform === "win32" ? "gpt-image.exe" : "gpt-image")
  const original = globalThis.fetch
  let calls = 0
  try {
    await mkdir(project)
    await mkdir(client)
    globalThis.fetch = (async (url: string, options: RequestInit) => {
      calls++
      expect(url).toBe("https://fixture.invalid/v1/images/generations")
      expect(new Headers(options.headers).has("authorization")).toBe(false)
      return Response.json({ data: [{ b64_json: PNG_BASE64 }] })
    }) as unknown as typeof fetch
    const plugin = (await import(pathToFileURL(resolve("dist/index.js")).href)).default
    const execution = { sessionID: "offline", signal: new AbortController().signal }
    type Tool = {
      name: string
      execute(args: object, context: typeof execution): Promise<{ metadata: { out: string } }>
    }
    const tools = new Map<string, Tool>()
    await plugin.setup({
      options: {
        enginePath,
        batchStateDir: join(root, "state"),
        baseURL: "https://fixture.invalid/v1",
        preview: false,
      },
      session: { get: async () => ({ location: { directory: project } }) },
      tool: {
        transform: (fn: (editor: { add(tool: Tool): void }) => void) =>
          fn({ add: (tool) => tools.set(tool.name, tool) }),
      },
    })
    const tool = tools.get("gpt_imagegen")
    if (!tool) throw new Error("Missing V2 image tool")
    const generate = (out: string) => tool.execute({ out, prompt: "fixture", size: "1254x1254" }, execution)
    await expect(generate(join(client, "foreign.png"))).rejects.toThrow("approval")
    expect(calls).toBe(0)
    const { metadata } = await generate("source.png")
    const bytes = await readFile(metadata.out)
    expect(bytes).toEqual(PNG_BUFFER)

    // Give the second client only the selected bytes on stdin. It receives
    // neither a project path nor access to the first client's journal via flags.
    const result = execFileSync(enginePath, ["convert", "--input", "-", "--out", "copy.webp", "--size", "16x16"], {
      input: bytes,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      cwd: client,
      windowsHide: true,
      encoding: "utf8",
    })
    expect(JSON.parse(result)).toMatchObject({ format: "webp", width: 16, height: 16, transparent: true })
    expect((await readFile(join(client, "copy.webp"))).toString("ascii", 8, 12)).toBe("WEBP")
    expect(await readdir(client)).toEqual(["copy.webp"])
    expect(await readdir(project)).toEqual(["source.png"])
    expect(await readFile(metadata.out)).toEqual(bytes)
    expect(calls).toBe(1)
  } finally {
    globalThis.fetch = original
    if (process.platform === "win32") Bun.gc(true)
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
