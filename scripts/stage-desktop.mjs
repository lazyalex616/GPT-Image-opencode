// Stage the exact native tools that passed the archive tests, without rebuilding the core in Tauri.
import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { licensesFor } from "./licenses.mjs"

const { arch, platform } = process
const windows = platform === "win32"
const native = `${platform}-${arch}`
const target = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (\S+)/m)?.[1]
const cpu = { arm64: "aarch64", x64: "x86_64" }[arch]
const os = { win32: "pc-windows-msvc", darwin: "apple-darwin", linux: "unknown-linux-gnu" }[platform]
if (!cpu || !os || target !== `${cpu}-${os}` || (process.argv[2] && process.argv[2] !== native))
  throw new Error(`Expected native runner for ${process.argv[2]}, got ${native} / ${target}`)

const app = "desktop/app"
const root = path.join(app, "src-tauri")
const version = JSON.parse(readFileSync("package.json", "utf8")).version
if (JSON.parse(readFileSync(`${app}/package.json`, "utf8")).version !== version)
  throw new Error("Desktop version differs from Hub")
const stage = path.join("artifacts", `GPT-Image-Hub-${windows ? "Windows" : platform}-${arch}`)
for (const dir of ["binaries", "notices"]) mkdirSync(path.join(root, dir), { recursive: true })
for (const tool of ["gpt-image-hub", "gpt-image"]) {
  const ext = windows ? ".exe" : ""
  const src = path.resolve(stage, tool + ext)
  const actual = execFileSync(src, ["--version"], { encoding: "utf8", windowsHide: true }).trim()
  if (actual !== `${tool} ${version}`) throw new Error(`Unexpected tool: ${actual}`)
  const dest = path.join(root, "binaries", `${tool}-${target}${ext}`)
  copyFileSync(src, dest)
  chmodSync(dest, 0o755)
}
for (const file of ["LICENSE", "NOTICE.md", "THIRD-PARTY.txt"])
  copyFileSync(path.join(stage, file), path.join(root, "notices", file))
const frontend = ["react", "react-dom", "scheduler", "@tauri-apps/api", "lucide-react"].map((name) => {
  const dir = path.join(app, "node_modules", name)
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))
  return `${name} ${pkg.version}\n${readFileSync(path.join(dir, name === "@tauri-apps/api" ? "LICENSE-MIT" : "LICENSE"), "utf8")}`
})
const notices = [licensesFor([`${root}/Cargo.toml`]), ...frontend]
writeFileSync(path.join(root, "notices", "DESKTOP-LICENSES.txt"), notices.join("\n\n"))
console.log(`Staged ${version} tools for ${target}`)
