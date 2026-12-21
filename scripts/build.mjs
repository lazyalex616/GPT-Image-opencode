import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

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
console.log(`GPT-Image-opencode ${pkg.version} (${process.platform}-${process.arch})`)

// Distribute the license texts of bundled code alongside the two runtime files.
const notices = []
function licenses(name, dir) {
  for (const nameOnDisk of readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && /^(license|copying|notice|patents|copyright)/i.test(d.name))
    .map((d) => d.name)
    .sort()) {
    notices.push(`${name} / ${nameOnDisk}\n${readFileSync(path.join(dir, nameOnDisk), "utf8")}`)
  }
}
for (const name of ["zod", "xdg-basedir"]) licenses(name, path.join("node_modules", name))
const metadata = JSON.parse(
  execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--manifest-path", "engine/Cargo.toml"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  }),
)
for (const dep of metadata.packages) {
  if (!dep.source) continue
  const dir = path.dirname(dep.manifest_path)
  const name = `${dep.name} ${dep.version}`
  const count = notices.length
  licenses(name, dir)
  if (notices.length === count) notices.push(`${name}\n${dep.license}\n${dep.repository ?? ""}`)
  if (dep.name === "libwebp-sys") licenses("libwebp", path.join(dir, "vendor"))
}
writeFileSync("dist/THIRD-PARTY.txt", notices.join("\n\n"))
