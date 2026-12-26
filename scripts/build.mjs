import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { licensesFor } from "./licenses.mjs"

const pkg = JSON.parse(readFileSync("package.json", "utf8"))
const exe = process.platform === "win32" ? "gpt-image.exe" : "gpt-image"
execFileSync("cargo", ["build", "--locked", "--release", "--manifest-path", "engine/Cargo.toml"], {
  stdio: "inherit",
  windowsHide: true,
})
const targetDir = process.env.CARGO_TARGET_DIR ?? "engine/target"
const src = path.resolve(targetDir, "release", exe)
if (execFileSync(src, ["--version"], { encoding: "utf8", windowsHide: true }).trim() !== `gpt-image ${pkg.version}`) {
  throw new Error("Engine and package versions differ")
}
mkdirSync("dist", { recursive: true })
copyFileSync(src, path.join("dist", exe))
chmodSync(path.join("dist", exe), 0o755)
copyFileSync("python/sprite_gif.py", "dist/sprite_gif.py")
const build = await Bun.build({
  entrypoints: ["./src/index.ts"],
  outdir: "./dist",
  format: "esm",
  target: "node",
  packages: "bundle",
  define: {
    __GPT_IMAGE_SUMS__: JSON.stringify(
      Object.fromEntries(
        [exe, "sprite_gif.py"].map((file) => [
          file,
          createHash("sha256")
            .update(readFileSync(path.join("dist", file)))
            .digest("hex"),
        ]),
      ),
    ),
  },
  minify: false,
})
if (!build.success) throw new AggregateError(build.logs, "Plugin build failed")
console.log(`GPT-Image Hub ${pkg.version} (${process.platform}-${process.arch})`)

// Distribute the license texts of bundled code alongside the two runtime files.
writeFileSync("dist/THIRD-PARTY.txt", licensesFor(["engine/Cargo.toml"], ["zod", "xdg-basedir"]))
