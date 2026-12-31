import { constants } from "node:fs"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import type { HostAccess } from "./types"

export function outputFormat(file: string) {
  const extension = path.extname(file).slice(1).toLowerCase()
  return extension === "jpg" ? "jpeg" : extension
}

function localPath(input: string): void {
  // Avoid UNC/device paths, NTFS alternate streams and URLs. Also reject control
  // characters so a file name cannot create spurious lines in a tool result.
  const tail = process.platform === "win32" ? input.replace(/^[A-Za-z]:[\\/]/, "") : input
  if (
    !input.trim() ||
    /^(?:[\\/]{2}|[A-Za-z]+:\/\/)/.test(input) ||
    /[\p{Cc}]/u.test(input) ||
    (process.platform === "win32" &&
      (tail.includes(":") || /(?:^|[\\/])(?:con|prn|nul|aux|com[1-9]|lpt[1-9])(?:\.|$|[\\/])/i.test(tail)))
  ) {
    throw new Error("Expected a local file path")
  }
}

// Resolve through the nearest existing parent. Never interpret a dangling link
// as a new directory or authorize only the lexical name of a symlink.
async function canonicalTarget(absolute: string): Promise<{ target: string; ancestor: string }> {
  let current = absolute
  for (;;) {
    try {
      await fs.lstat(current)
      break
    } catch (error) {
      const parent = path.dirname(current)
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || current === parent) throw error
      current = parent
    }
  }
  const ancestor = await fs.realpath(current)
  const target = path.resolve(ancestor, path.relative(current, absolute))
  localPath(target)
  return { target, ancestor }
}

export async function resolveFile(
  input: string,
  directory: string,
  usage: "read" | "write",
  host: HostAccess,
): Promise<string> {
  localPath(input)
  const root = await fs.realpath(directory)
  const absolute = path.resolve(directory, input)
  const { target, ancestor } = await canonicalTarget(usage === "write" ? path.dirname(absolute) : absolute)
  const result = usage === "write" ? path.join(target, path.basename(absolute)) : target
  const relative = path.relative(root, result)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    if (!host.external) throw new Error("External image paths require host approval")
    await host.external(path.dirname(result))
  }
  if (usage === "write") {
    if (!(await fs.stat(ancestor)).isDirectory()) throw new Error("Image output parent must be a directory")
    await fs.access(ancestor, constants.W_OK)
    const current = await fs.lstat(result).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    if (current && !current.isFile()) throw new Error("Output exists and is not a regular file")
  } else if (!(await fs.stat(result)).isFile()) {
    throw new Error("A regular input file is required")
  }
  return result
}

// A user prompt, a network request or earlier items in the batch can take a
// long time. Revalidate canonical paths just before using them again.
export async function recheckFile(canonical: string, directory: string, usage: "read" | "write") {
  const error = new Error(
    usage === "read" ? "Image input changed during processing" : "Image output changed during processing",
  )
  const checked = await resolveFile(canonical, directory, usage, {
    external: async (dir) => {
      if (dir !== path.dirname(canonical)) throw error
    },
  })
  if (checked !== canonical) throw error
}
