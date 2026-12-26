// Collect only the installers from this native Tauri build. The existing Hub
// and OpenCode archives in artifacts/ are separate deliverables.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const { platform, arch } = process
assert.ok(["win32", "darwin", "linux"].includes(platform) && ["x64", "arm64"].includes(arch))
const signed = process.env.DESKTOP_SIGNED === "true"
const version = JSON.parse(readFileSync("package.json", "utf8")).version
assert.match(version, /^\d+\.\d+\.\d+$/)
assert.equal(JSON.parse(readFileSync("desktop/app/package.json", "utf8")).version, version)
const release = path.resolve("desktop/app/src-tauri/target/release")
const output = path.resolve("artifacts", `gpt-image-hub-${version}-${platform}-${arch}`)
const cpu = arch === "arm64" ? "aarch64" : "x86_64"

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 120_000 }).trim()
}

// Don't search recursively. The AppImage tools directory contains installers
// for linuxdeploy itself.
function installer(folder, ext) {
  const dir = path.join(release, "bundle", folder)
  const files = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(ext))
  assert.equal(files.length, 1, `Expected a single ${ext} in ${dir}`)
  const file = path.join(dir, files[0].name)
  assert.ok(statSync(file).size > 65536, `Truncated installer: ${file}`)
  return file
}

function header(file, length, pos = 0) {
  const buf = Buffer.alloc(length)
  const fd = openSync(file, "r")
  try {
    assert.equal(readSync(fd, buf, 0, length, pos), length)
    return buf
  } finally {
    closeSync(fd)
  }
}

function binary(file) {
  if (platform === "darwin") {
    run("lipo", [file, "-verify_arch", arch === "arm64" ? "arm64" : "x86_64"])
  } else if (platform === "win32") {
    const dos = header(file, 64)
    assert.equal(dos.toString("ascii", 0, 2), "MZ")
    const pe = header(file, 6, dos.readUInt32LE(60))
    assert.equal(pe.readUInt32LE(), 0x4550)
    assert.equal(pe.readUInt16LE(4), arch === "arm64" ? 0xaa64 : 0x8664, file)
  } else {
    const elf = header(file, 20)
    assert.equal(elf.subarray(0, 6).toString("hex"), "7f454c460201")
    assert.equal(elf.readUInt16LE(18), arch === "arm64" ? 183 : 62, file)
  }
}

function checkTools(dir) {
  const ext = platform === "win32" ? ".exe" : ""
  for (const name of ["gpt-image-hub", "gpt-image"]) {
    const file = path.join(dir, name + ext)
    binary(file)
    assert.equal(run(file, ["--version"]), `${name} ${version}`)
  }
}

function windows() {
  binary(path.join(release, "gpt-image-hub-desktop.exe"))
  checkTools(release)
  const setup = installer("nsis", "-setup.exe")
  const msi = installer("msi", ".msi")
  // NSIS can use a 32-bit installer stub even for a native ARM64 payload.
  assert.equal(header(setup, 2).toString("ascii"), "MZ")
  assert.equal(header(msi, 8).toString("hex"), "d0cf11e0a1b11ae1")
  if (signed) {
    for (const file of [setup, msi]) {
      const signature = execFileSync(
        "pwsh",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-AuthenticodeSignature -LiteralPath $env:INSTALLER).Status.ToString()",
        ],
        {
          env: { ...process.env, INSTALLER: file },
          encoding: "utf8",
          windowsHide: true,
        },
      )
      assert.equal(signature.trim(), "Valid", file)
    }
  }
  return [setup, msi]
}

function macos(work) {
  const dmg = installer("dmg", ".dmg")
  const mount = path.join(work, "volume")
  mkdirSync(mount)
  run("hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg])
  try {
    const apps = readdirSync(mount).filter((name) => name.endsWith(".app"))
    assert.equal(apps.length, 1)
    const app = path.join(mount, apps[0])
    const plist = path.join(app, "Contents/Info.plist")
    const get = (key) => run("plutil", ["-extract", key, "raw", "-o", "-", plist])
    assert.equal(get("CFBundleShortVersionString"), version)
    const bin = path.join(app, "Contents/MacOS")
    binary(path.join(bin, get("CFBundleExecutable")))
    checkTools(bin)
    if (signed) run("codesign", ["--verify", "--deep", "--strict", app])
  } finally {
    run("hdiutil", ["detach", mount])
  }
  return [dmg]
}

function linux(work) {
  const deb = installer("deb", ".deb")
  const rpm = installer("rpm", ".rpm")
  const image = installer("appimage", ".AppImage")
  assert.equal(run("dpkg-deb", ["-f", deb, "Architecture"]), arch === "arm64" ? "arm64" : "amd64")
  assert.equal(run("dpkg-deb", ["-f", deb, "Version"]), version)
  assert.equal(run("rpm", ["-qp", "--qf", "%{ARCH} %{VERSION}", rpm]), `${cpu} ${version}`)
  run("dpkg-deb", ["-x", deb, "deb"], work)
  const rpmDir = path.join(work, "rpm")
  mkdirSync(rpmDir)
  // Check the package digest separately, then let libarchive read the RPM
  // directly. No partial-pipe exits when cpio reaches the archive trailer.
  run("rpm", ["--checksig", "--nosignature", rpm])
  run("bsdtar", ["-xf", rpm, "-C", rpmDir])
  binary(image)
  const env = { ...process.env }
  delete env.APPIMAGE_EXTRACT_AND_RUN
  execFileSync(image, ["--appimage-extract"], {
    cwd: work,
    env,
    stdio: ["ignore", "ignore", "inherit"],
    timeout: 120_000,
  })
  for (const pkg of ["deb", "rpm", "squashfs-root"]) {
    const bin = path.join(work, pkg, "usr/bin")
    binary(path.join(bin, "gpt-image-hub-desktop"))
    checkTools(bin)
  }
  return [deb, rpm, image]
}

const work = mkdtempSync(path.join(tmpdir(), "gpt-image-verify-"))
try {
  const files = { win32: windows, darwin: macos, linux }[platform](work)
  mkdirSync(path.dirname(output), { recursive: true })
  for (const file of files) {
    const target = output + (file.endsWith("-setup.exe") ? "-setup.exe" : path.extname(file))
    copyFileSync(file, target)
    console.log("Verified", path.basename(target))
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
