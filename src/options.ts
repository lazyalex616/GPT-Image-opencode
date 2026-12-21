import * as path from "node:path"
import { z } from "zod"
import type { HostAccess } from "./types"

export const modelHint = z
  .enum(["gpt-image-2", "gpt-image-2.6", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])
  .nullish()
  .describe(
    "Optional request hint. The subscription route may choose another model. Always distinguish the requested and returned names.",
  )
export const nativeFields = {
  nativeSize: z
    .string()
    .regex(/^[1-9]\d{0,3}x[1-9]\d{0,3}$/)
    .refine((value) => {
      const [w, h] = value.split("x").map(Number)
      return (
        w % 16 === 0 &&
        h % 16 === 0 &&
        Math.max(w, h) <= 3840 &&
        Math.max(w, h) <= 3 * Math.min(w, h) &&
        w * h >= 655360 &&
        w * h <= 8294400
      )
    }, "Use multiples of 16, up to 3840 per edge, 655360-8294400 pixels and aspect ratio up to 3:1")
    .optional()
    .describe(
      "Request native generation dimensions, e.g. 3840x2160. Subscription support varies. Overrides the size hint.",
    ),
  nativeQuality: z
    .enum(["low", "medium", "high"])
    .optional()
    .describe("Quality requested from the server. Verify the returned quality."),
  requireNative: z
    .boolean()
    .optional()
    .describe("Preserve the source but skip local delivery and redraws on an unmet or unconfirmed native request."),
}
export const filePath = z.string().min(1).max(4096)

const optionsSchema = z.object({
  baseURL: z
    .url({ protocol: /^https?$/ })
    .refine((value) => {
      const url = new URL(value)
      return !url.search && !url.hash && !url.username && !url.password
    }, "baseURL must not have a query or a fragment or embedded credentials")
    .optional(),
  enginePath: filePath.refine(path.isAbsolute, "enginePath must be absolute").optional(),
  ffmpegPath: filePath.refine(path.isAbsolute, "ffmpegPath must be absolute").optional(),
  pythonPath: filePath.refine(path.isAbsolute, "pythonPath must be absolute").optional(),
  batchStateDir: filePath.refine(path.isAbsolute).optional(),
  concurrency: z.int().min(1).max(32).default(3),
  preview: z.boolean().optional(),
  maxRedraws: z.int().min(0).max(2).default(0),
  timeoutMs: z.int().min(1000).max(600000).default(180000),
  convert: z.boolean().default(true),
})

export function parseOptions(options?: Record<string, unknown>) {
  const parsed = optionsSchema.safeParse(options ?? {})
  if (!parsed.success) throw new Error(`invalid gpt-image-opencode options: ${z.prettifyError(parsed.error)}`)
  return parsed.data
}

export function wantsPreview(option: boolean | undefined, host: HostAccess): boolean {
  return host.vision !== false && (option ?? host.vision ?? false)
}
