import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

export function licensesFor(manifests, js = []) {
  const notices = []
  function licenses(name, dir) {
    for (const nameOnDisk of readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /^(license|copying|notice|patents|copyright)/i.test(d.name))
      .map((d) => d.name)
      .sort()) {
      notices.push(`${name} / ${nameOnDisk}\n${readFileSync(path.join(dir, nameOnDisk), "utf8")}`)
    }
  }
  for (const name of js) licenses(name, path.join("node_modules", name))
  for (const manifest of manifests) {
    const metadata = JSON.parse(
      execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--manifest-path", manifest], {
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
  }
  return [...new Set(notices)].join("\n\n")
}
