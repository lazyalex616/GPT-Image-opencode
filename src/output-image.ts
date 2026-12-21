import { resolve } from "node:path"
import { type EngineOptions, PREVIEW_EDGE, writeImage } from "./engine"
import type { ImageGenerationDetails } from "./types"

type PixelSize = { width: number; height: number }

// The pixel size is reported because the backend can return an edge 1px off from the requested size.
export function buildSavedMessage(
  savedPath: string,
  requestedPath: string,
  size: PixelSize,
  details?: ImageGenerationDetails,
): string {
  const versionNote =
    savedPath !== requestedPath
      ? ` (the requested path ${requestedPath} already existed; the new image was versioned to avoid overwriting it)`
      : ""
  const fields = []
  if (details?.quality) fields.push(`quality: ${details.quality}`)
  if (details?.outputTokens !== undefined) fields.push(`output_tokens: ${details.outputTokens}`)
  const generationNote = fields.length ? ` (${fields.join(", ")})` : ""
  return `Generated image saved to ${savedPath}${versionNote}. The image is ${size.width}x${size.height} pixels${generationNote}.`
}

// Validate the transport encoding before decoding. Buffer.from by itself
// silently ignores invalid characters in base64 input.
export async function saveGeneratedImage(
  out: string,
  ctxDir: string,
  base64: string | Buffer,
  details?: ImageGenerationDetails,
  settings: EngineOptions & { preview?: boolean } = {},
) {
  const target = resolve(ctxDir, out)
  const bytes = typeof base64 === "string" ? decodePayload(base64, "PNG") : base64
  const image = await writeImage(
    settings,
    ["save", "--out", target, "--preview", settings.preview ? String(PREVIEW_EDGE) : "0"],
    bytes,
  )
  return {
    savedPath: image.path,
    versioned: image.versioned,
    image,
    message: buildSavedMessage(image.path, target, image, details),
  }
}

export function decodePayload(base64: string, format: string) {
  if (
    !base64.length ||
    base64.length > 44_739_244 ||
    base64.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(base64) ||
    base64.slice(0, -2).includes("=") ||
    (base64.at(-2) === "=" && base64.at(-1) !== "=")
  ) {
    throw new Error(`Invalid or oversized base64 ${format}`)
  }
  return Buffer.from(base64, "base64")
}
