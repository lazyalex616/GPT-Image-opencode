import path from "node:path"
import type { Export, Job } from "./batch-manifest"
import { digest, type Store } from "./batch-store"
import { type EngineOptions, writeImage } from "./engine"
import { recheckFile, resolveFile } from "./paths"
import type { HostAccess } from "./types"

type Delivery = { out: string; flags: string[]; primary: boolean }
export type Outputs = { source: string; list: Delivery[] }

export async function destinations(job: Job, background: string, root: string, host: HostAccess): Promise<Outputs> {
  const main = await resolveFile(job.out, root, "write", host)
  const list: Delivery[] = []
  let source = main
  const requests: (Export | Job)[] = [job, ...(job.exports ?? [])]
  for (const [i, request] of requests.entries()) {
    const out = i === 0 ? main : await resolveFile(request.out, root, "write", host)
    const suffix = path.extname(out).toLowerCase().slice(1)
    const format = suffix === "jpg" ? "jpeg" : suffix
    if (request.output_format && request.output_format !== format)
      throw new Error("Delivery extension does not match output_format")
    if (format === "jpeg" && background === "transparent") throw new Error("JPEG cannot preserve transparency")
    if (request.fit && !request.resolution) throw new Error("A fit requires exact resolution")
    if (!i && format === "png" && !request.resolution && !request.export_quality && !request.maxBytes && !request.trim)
      continue
    if (!i) source = await resolveFile(`${main.slice(0, -path.extname(main).length)}-source.png`, root, "write", host)
    const flags = [
      "convert",
      "--input",
      "-",
      "--out",
      out,
      "--format",
      format,
      "--background",
      background === "transparent" ? "transparent" : "#ffffff",
      "--preview",
      "0",
    ]
    if (request.resolution) flags.push("--size", request.resolution, "--fit", request.fit ?? "contain")
    if (request.export_quality) flags.push("--quality", String(request.export_quality))
    if (request.maxBytes) flags.push("--max-bytes", String(request.maxBytes))
    if (request.trim) flags.push("--trim")
    list.push({ out, flags, primary: i === 0 })
  }
  return { source, list }
}

type DeliveryContext = {
  store: Store
  directory: string
  engine: EngineOptions
  read: (file: string, directory: string, limit: number) => Promise<Buffer>
}
export async function deliver(outputs: Outputs, data: Buffer, sourceHash: string, c: DeliveryContext) {
  const result: { out: string; primary: boolean; reused: boolean }[] = []
  for (const { out, flags, primary } of outputs.list) {
    c.engine.signal?.throwIfAborted()
    const tag = digest(JSON.stringify([sourceHash, flags]))
    const existing = c.store.delivery(tag)
    if (existing && path.dirname(existing.file) === path.dirname(out)) {
      try {
        const bytes = await c.read(existing.file, c.directory, 64 * 1024 * 1024)
        if (digest(bytes) === existing.sha) {
          result.push({ out: existing.file, primary, reused: true })
          continue
        }
      } catch {
        c.engine.signal?.throwIfAborted()
      }
    }
    await recheckFile(out, c.directory, "write")
    const asset = await writeImage(c.engine, flags, data)
    const bytes = await c.read(asset.path, c.directory, 64 * 1024 * 1024)
    c.store.delivered(tag, asset.path, digest(bytes))
    result.push({ out: asset.path, primary, reused: false })
  }
  return result
}
