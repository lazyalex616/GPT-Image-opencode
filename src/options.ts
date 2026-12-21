import * as path from "node:path"
import { z } from "zod"
import type { HostAccess } from "./types"

export const modelHint = z
  .enum(["gpt-image-2", "gpt-image-2.6", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])
  .nullish()
  .describe(
    "Optional request hint. The subscription route may choose another model. Always distinguish the requested and returned names.",
  )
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
  pythonPath: filePath.refine(path.isAbsolute, "pythonPath must be absolute").optional(),
  batchStateDir: filePath.refine(path.isAbsolute).optional(),
  concurrency: z.int().min(1).max(8).default(3),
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
