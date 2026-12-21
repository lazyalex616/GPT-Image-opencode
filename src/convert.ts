import * as path from "node:path"
import { z } from "zod"
import { PREVIEW_EDGE, writeImage } from "./engine"
import { filePath, parseOptions, wantsPreview } from "./options"
import { recheckFile, resolveFile } from "./paths"
import { ImageQueue } from "./queue"
import type { Asset, Attachment, HostAccess } from "./types"

const schema = z.object({
  inputs: z.array(filePath).min(1).max(16).describe("Local PNG, JPEG or WebP images, in order."),
  outDir: filePath.describe("Local destination directory. Existing files are preserved."),
  format: z.enum(["png", "jpeg", "webp"]),
  size: z
    .string()
    .regex(/^[1-9]\d{0,4}x[1-9]\d{0,4}$/)
    .refine((s) => {
      const [w, h] = s.split("x").map(Number)
      return w <= 16383 && h <= 16383 && w * h <= 16777216
    }, "Size must fit 16383 pixels per edge and 16 megapixels")
    .nullish()
    .describe("Exact local size, e.g. 1280x720. Use either size or preset."),
  centerAlpha: z.boolean().optional().describe("Center visible pixels on the original canvas. Exclusive with trim."),
  trim: z.boolean().optional().describe("Trim transparent margins before resizing."),
  preset: z.enum(["avatar", "thumbnail", "wallpaper", "phone", "poster", "square", "4k"]).nullish(),
  fit: z
    .enum(["cover", "contain", "stretch"])
    .nullish()
    .describe("cover center crops, contain pads, stretch distorts."),
  background: z
    .string()
    .regex(/^(?:transparent|#[\da-fA-F]{6})$/)
    .nullish(),
  quality: z.int().min(1).max(100).nullish(),
  maxBytes: z.int().min(1).max(67108864).nullish().describe("Maximum output file size in bytes."),
})

export function createConvertTool(
  options?: Record<string, unknown>,
  queue = new ImageQueue(options?.concurrency as number | undefined),
) {
  return {
    description:
      "Convert, resize, crop or compress up to 16 local images. No generation or network calls. A thumbnail of the first converted image can be sent to the active vision model.",
    schema,
    async execute(input: unknown, directory: string, signal?: AbortSignal, host: HostAccess = {}) {
      signal?.throwIfAborted()
      const settings = parseOptions(options)
      if (!settings.convert) throw new Error("Local conversion disabled")
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
      const args = parsed.data
      if (args.size && args.preset) throw new Error("Choose size or preset, not both")
      if (args.format === "jpeg" && args.background === "transparent")
        throw new Error("JPEG cannot retain transparency")
      return queue.run(signal, async () => {
        const flags = ["--format", args.format]
        if (args.centerAlpha && args.trim) throw new Error("Choose trim or centerAlpha")
        if (args.centerAlpha) flags.push("--center-alpha")
        if (args.trim) flags.push("--trim")
        for (const key of ["size", "preset", "fit", "background", "quality", "maxBytes"] as const) {
          const value = args[key]
          if (value != null) flags.push(key === "maxBytes" ? "--max-bytes" : `--${key}`, String(value))
        }
        // Resolve the entire batch before writing. Permission denials must be
        // propagated to the host, never converted into partial tool successes.
        const batch: Array<{ file: string; out: string }> = []
        for (const from of args.inputs) {
          const file = await resolveFile(from, directory, "read", host)
          const target = path.join(args.outDir, `${path.parse(file).name}.${args.format}`)
          const out = await resolveFile(target, directory, "write", host)
          batch.push({ file, out })
        }
        const assets: Asset[] = []
        const previews: Attachment[] = []
        const failed: string[] = []
        for (const { file, out } of batch) {
          signal?.throwIfAborted()
          const edge = !assets.length && wantsPreview(settings.preview, host) ? PREVIEW_EDGE : 0
          try {
            await recheckFile(file, directory, "read")
            await recheckFile(out, directory, "write")
            const { preview, ...asset } = await writeImage({ enginePath: settings.enginePath, signal }, [
              "convert",
              "--input",
              file,
              "--out",
              out,
              ...flags,
              "--preview",
              String(edge),
            ])
            assets.push(asset)
            if (preview) previews.push({ name: "converted.png", base64: preview })
          } catch (error) {
            signal?.throwIfAborted()
            if (batch.length === 1) throw error
            failed.push(file)
          }
        }
        const message = [
          `Converted ${assets.length}/${batch.length} locally.${previews.length ? " Thumbnail of first successful output attached." : ""}`,
          ...assets.map(
            (a) => `${a.path} (${a.width}x${a.height}, ${a.bytes} bytes, transparent pixels: ${a.transparent})`,
          ),
          ...failed.map((file) => `Failed: ${file}. Check source, output limits and available space.`),
        ].join("\n")
        if (!assets.length) throw new Error(message)
        return { message, previews, assets, failed }
      })
    },
  }
}
