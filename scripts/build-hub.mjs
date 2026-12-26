import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { licensesFor } from "./licenses.mjs"

const windows = process.platform === "win32"
const label = windows ? "Windows" : process.platform
const stage = path.resolve("artifacts", `GPT-Image-Hub-${label}-${process.arch}`)
const run = (program, args) => execFileSync(program, args, { stdio: "inherit", windowsHide: true })
const version = JSON.parse(readFileSync("package.json", "utf8")).version
mkdirSync(stage, { recursive: true })
for (const [folder, name] of [
  ["engine", "gpt-image"],
  ["hub", "gpt-image-hub"],
]) {
  run("cargo", ["build", "--locked", "--release", "--manifest-path", `${folder}/Cargo.toml`])
  const file = name + (windows ? ".exe" : "")
  const source = path.resolve(process.env.CARGO_TARGET_DIR ?? `${folder}/target`, "release", file)
  const bin = path.join(stage, file)
  const actual = execFileSync(source, ["--version"], { encoding: "utf8", windowsHide: true }).trim()
  if (actual !== `${name} ${version}`) throw new Error("Hub version mismatch")
  copyFileSync(source, bin)
  chmodSync(bin, 0o755)
}
if (windows) {
  const dir = path.resolve("artifacts", "hub-desktop-check")
  mkdirSync(dir, { recursive: true })
  const csc = path.join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  const flags = [
    "/nologo",
    "/langversion:5",
    "/codepage:65001",
    "/optimize+",
    "/r:System.Drawing.dll",
    "/r:System.IO.Compression.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Web.Extensions.dll",
  ]
  const preview = path.join(dir, "Preview.exe")
  run(csc, [...flags, "/target:exe", "/define:OFFLINE", `/out:${preview}`, path.resolve("desktop", "GptImageHub.cs")])
  run(preview, [dir])
  run(csc, [
    ...flags,
    "/target:winexe",
    `/win32icon:${path.join(dir, "hub.ico")}`,
    `/out:${path.join(stage, "GPT-Image-Hub-Desktop.exe")}`,
    path.resolve("desktop", "GptImageHub.cs"),
  ])
}
for (const file of ["LICENSE", "NOTICE.md"]) copyFileSync(file, path.join(stage, file))
copyFileSync("hub/README.md", path.join(stage, "README.md"))
writeFileSync(path.join(stage, "THIRD-PARTY.txt"), licensesFor(["engine/Cargo.toml", "hub/Cargo.toml"]))
console.log(stage)
