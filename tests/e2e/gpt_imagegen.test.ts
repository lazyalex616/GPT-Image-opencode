// Opt in with npm run test:e2e. Reuses the selected OpenCode account and consumes image quota.
import { expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const root = path.resolve(import.meta.dir, "../..")
const exe = path.join(root, "dist", process.platform === "win32" ? "gpt-image.exe" : "gpt-image")
const model = process.env.OPENCODE_MODEL
const manual = process.env.npm_lifecycle_event === "test:e2e" && !!model
const limit = 360000
const cli = process.env.OPENCODE_BIN ?? "opencode"

function run(dir: string, config: string, prompt: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cli, ["run", "--archived", "--standalone", "--model", String(model), prompt], {
      cwd: dir,
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
      env: {
        ...process.env,
        PWD: dir,
        XDG_CONFIG_HOME: config,
        OPENCODE_CONFIG_DIR: path.join(config, "opencode"),
        OPENCODE_CONFIG: undefined,
        OPENCODE_CONFIG_CONTENT: undefined,
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      },
      timeout: limit,
    })
    child.once("error", reject)
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`OpenCode exited with ${code}`))))
  })
}

function inspect(file: string) {
  return JSON.parse(execFileSync(exe, ["inspect", "--input", file], { encoding: "utf8", windowsHide: true }))
}

test.skipIf(!manual)(
  "real V2 generation, reference comparison, versioning and two local WebP exports",
  async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "gpt-image-e2e-"))
    const config = path.join(base, "cfg")
    const dir = path.join(base, "work")
    await mkdir(dir)
    await mkdir(path.join(config, "opencode"), { recursive: true })
    await writeFile(
      path.join(config, "opencode/opencode.jsonc"),
      JSON.stringify({
        plugins: [
          { package: pathToFileURL(path.join(root, "dist")).href, options: { preview: true, timeoutMs: 300000 } },
        ],
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "gpt_imagegen", resource: "*", effect: "allow" },
          { action: "gpt_image_convert", resource: "*", effect: "allow" },
        ],
      }),
    )
    console.log("Review the generated images and the agent's comparison in", dir)
    const source = path.join(dir, "teapot.png")
    await run(
      dir,
      config,
      'Use gpt_imagegen once. Generate a single teal teapot sticker with an orange spout and the word TEA, aspectRatio 1:1, out teapot.png, background transparent, checkText ["TEA"]. Describe the spout direction and actual lettering from the thumbnail. No other tools or retries.',
    )
    const bytes = await readFile(source)
    expect(inspect(source).transparent).toBe(true)
    await run(
      dir,
      config,
      'Use gpt_imagegen once with images ["teapot.png"], out teapot.png (intentional), aspectRatio 1:1, background transparent, review true, checkText ["茶"]. Replace TEA with one black Chinese character 茶. Compare both thumbnails. Use gpt_image_convert once with inputs ["teapot.png","teapot-v2.png"], outDir exports, format webp, size 320x180, fit contain, maxBytes 80000. No other tools or retries.',
    )
    expect((await readFile(source)).equals(bytes)).toBe(true)
    expect(inspect(path.join(dir, "teapot-v2.png")).transparent).toBe(true)
    for (const file of ["teapot.webp", "teapot-v2.webp"]) {
      const image = inspect(path.join(dir, "exports", file))
      expect([image.width, image.height, image.format]).toEqual([320, 180, "webp"])
      expect(image.bytes).toBeLessThanOrEqual(80000)
    }
  },
  limit * 2 + 15000,
)
