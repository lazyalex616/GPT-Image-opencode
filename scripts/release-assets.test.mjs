import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { aggregate, expected } from "./release-assets.mjs"

test("Only a complete set of 12 installers and 12 portable archives is publishable", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hub-release-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, "artifacts")
  const out = path.join(root, "out")
  const version = "1.1.0"
  const run = () => aggregate(source, out, version)
  mkdirSync(source)
  assert.throws(run, /platform/)
  for (const [dir, files] of Object.entries(expected(version))) {
    mkdirSync(path.join(source, dir))
    for (const file of files) writeFileSync(path.join(source, dir, file), "hello")
  }
  const target = path.join(source, "native-linux-arm64", "gpt-image-hub-1.1.0-linux-arm64.AppImage")
  rmSync(target)
  assert.throws(run, /native-linux-arm64/)
  writeFileSync(target, "")
  assert.throws(run, /AppImage/)
  writeFileSync(target, "hello")
  assert.throws(() => aggregate(source, out, "2.0.0"), /Unexpected files/)
  run()
  const sums = readFileSync(path.join(out, "SHA256SUMS"), "utf8").trim().split("\n")
  assert.equal(sums.length, 24)
  assert.equal(sums.filter((x) => /\.(exe|msi|dmg|deb|rpm|AppImage)$/.test(x)).length, 12)
  for (const line of sums)
    assert.match(line, /^2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824 {2}gpt-image-/)
})
