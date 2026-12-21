import * as fs from "node:fs/promises"
import { type EngineOptions, PREVIEW_EDGE, runEngine } from "./engine"
import { recheckFile, resolveFile } from "./paths"
import type { Attachment, HostAccess } from "./types"

const LIMIT_ONE = 12 * 1024 * 1024
const LIMIT_ALL = 24 * 1024 * 1024

async function readLimited(file: string, remaining: number, signal?: AbortSignal): Promise<Buffer> {
  const handle = await fs.open(file, "r")
  try {
    const info = await handle.stat()
    if (!info.isFile() || !info.size || info.size > LIMIT_ONE || info.size > remaining) {
      throw new Error("Expected a nonempty reference image, up to 12 MiB each and 24 MiB in total")
    }
    // Bound the actual read even if the file grows after stat.
    const bytes = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset)
      if (!bytesRead) throw new Error("Reference image changed while being read")
      offset += bytesRead
    }
    return bytes
  } finally {
    await handle.close()
  }
}

export async function readReferenceImages(
  paths: string[] | null | undefined,
  directory: string,
  settings: EngineOptions = {},
  host: HostAccess = {},
  comparisons?: Attachment[],
  onInspect?: (info: { width: number; height: number; transparent: boolean; format: string }) => void,
): Promise<string[]> {
  if (paths && paths.length > 5) throw new Error("At most 5 reference images are supported")
  const images: string[] = []
  let remaining = LIMIT_ALL
  // Decode before sending any image. Take the MIME and optional review thumbnail
  // from exactly the same bytes the remote endpoint will receive.
  for (const input of paths ?? []) {
    settings.signal?.throwIfAborted()
    const file = await resolveFile(input, directory, "read", host)
    await recheckFile(file, directory, "read")
    const bytes = await readLimited(file, remaining, settings.signal)
    host.verifyInput?.(file, bytes)
    remaining -= bytes.length
    const compare = comparisons && images.length < 2
    const result = await runEngine(
      settings,
      ["inspect", "--input", "-", "--preview", compare ? String(PREVIEW_EDGE) : "0"],
      bytes,
    )
    onInspect?.(result)
    if (compare && result.preview)
      comparisons.push({ name: `reference-${images.length + 1}.png`, base64: result.preview })
    images.push(`data:image/${result.format};base64,${bytes.toString("base64")}`)
  }
  return images
}
