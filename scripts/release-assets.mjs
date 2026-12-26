import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

export function expected(version) {
  assert.match(version, /^\d+\.\d+\.\d+$/)
  const matrix = {}
  for (const arch of ["arm64", "x64"]) {
    for (const [os, suffixes] of Object.entries({
      win32: [".zip", "-setup.exe", ".msi"],
      darwin: [".tar.gz", ".dmg"],
      linux: [".tar.gz", ".AppImage", ".deb", ".rpm"],
    })) {
      const target = `${os}-${arch}`
      matrix[`native-${target}`] = [
        ...suffixes.map((ext) => `gpt-image-hub-${version}-${target}${ext}`),
        `gpt-image-opencode-${version}-${target}.tar.gz`,
      ]
    }
  }
  return matrix
}

export function aggregate(source, output, version) {
  const matrix = expected(version)
  assert.deepEqual(readdirSync(source).sort(), Object.keys(matrix).sort(), "Missing or unexpected platform")
  const files = []
  for (const [platform, names] of Object.entries(matrix)) {
    const dir = path.join(source, platform)
    assert.ok(lstatSync(dir).isDirectory())
    assert.deepEqual(readdirSync(dir).sort(), names.sort(), `Unexpected files for ${platform}`)
    for (const name of names) {
      const src = path.join(dir, name)
      const info = lstatSync(src)
      assert.ok(info.isFile() && info.size > 0, name)
      files.push({ src, name })
    }
  }
  mkdirSync(output)
  const hashes = files.map(({ src, name }) => {
    const dest = path.join(output, name)
    copyFileSync(src, dest)
    return `${createHash("sha256").update(readFileSync(dest)).digest("hex")}  ${name}`
  })
  writeFileSync(path.join(output, "SHA256SUMS"), `${hashes.sort().join("\n")}\n`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  aggregate("packages", "release", JSON.parse(readFileSync("package.json", "utf8")).version)
