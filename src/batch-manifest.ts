import { z } from "zod"
import { digest, type Progress } from "./batch-store"
import { briefFields } from "./brief"
import { filePath, modelHint, nativeFields } from "./options"
import { deliverySize, type ImageSize, inferSize, sizeHint } from "./size"
import { validationMessage } from "./validation"

// Names are opaque database keys, not path components. Keep them byte-for-byte stable.
const name = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (s) => s.trim() === s && !/[\p{Cc}\p{Zl}\p{Zp}\\/]/u.test(s),
    "Use a nonempty name without leading/trailing whitespace, control characters or path separators",
  )
const revision = z.int().positive()
const output = filePath.regex(/\.(png|webp|jpe?g)$/i)
const format = {
  trim: z.boolean().optional(),
  output_format: z.enum(["png", "jpeg", "webp"]).optional(),
  fit: z.enum(["contain", "cover", "stretch"]).optional(),
  export_quality: z.int().min(1).max(100).optional(),
  maxBytes: z.int().min(1).max(67108864).optional(),
}
const extra = z.strictObject({ out: output, resolution: deliverySize.optional(), ...format })
const defaults = z.strictObject({
  ...format,
  ...briefFields,
  model: modelHint,
  ...nativeFields,
  size: sizeHint.optional(),
  background: z.enum(["opaque", "transparent"]).optional(),
  alpha: z.boolean().optional(),
  images: z.array(filePath).max(5).optional(),
  resolution: deliverySize.optional(),
})
const jobSchema = defaults.extend({
  id: name,
  preset: name.optional(),
  prompt: z
    .string()
    .max(32000)
    .refine((s) => !!s.trim()),
  out: output,
  parent: z
    .strictObject({ id: name, revision })
    .optional()
    .describe("Previously completed revision. Prepended to references."),
  exports: z.array(extra).max(8).optional(),
})
const presets = z
  .record(
    name.refine((n) => !["__proto__", "constructor", "prototype"].includes(n)),
    defaults,
  )
  .refine((v) => Object.keys(v).length <= 100, {
    error: (issue) => `Received ${Object.keys(issue.input as object).length} presets (maximum 100)`,
  })
  .optional()
const manifest = z.strictObject({ defaults: defaults.optional(), presets, jobs: z.array(jobSchema).min(1).max(10000) })
export const schema = z.strictObject({
  batch: name.describe("Stable local batch name. Never include secrets."),
  action: z
    .enum(["run", "history", "restore", "reconcile", "status", "pause", "resume", "cancel", "overview"])
    .optional()
    .describe(
      "Default run. Resume an external manifest or resubmit inline jobs. Use overview for a local PNG contact sheet.",
    ),
  jobs: z.array(jobSchema).min(1).max(100).optional(),
  presets,
  defaults: defaults
    .optional()
    .describe("Settings inherited by inline jobs. For a file put defaults inside the manifest."),
  manifest: filePath
    .regex(/\.json$/i)
    .optional()
    .describe(
      "Local JSON array or {defaults,jobs}, up to 10000 jobs. Requires explicit maxCalls for every invocation.",
    ),
  segmentSize: z.int().min(1).max(100).optional(),
  offset: z
    .int()
    .min(0)
    .max(9999)
    .optional()
    .describe("Starting zero-based index of selected jobs. Use resume to continue automatically."),
  concurrency: z.int().min(1).max(32).optional(),
  startIntervalMs: z
    .int()
    .min(0)
    .max(60000)
    .optional()
    .describe("Minimum time between batch slot launches in milliseconds."),
  maxCalls: z.int().min(0).max(100).optional().describe("Maximum new requests this call. Zero is a dry run."),
  budget: z.int().min(1).max(10000).optional().describe("Cumulative request ceiling for the current plan."),
  localOnly: z.boolean().optional().describe("Reuse and export existing assets without requesting new images."),
  select: z.array(name).min(1).max(100).optional().describe("Target these asset IDs only."),
  rework: name
    .optional()
    .describe("Stable revision label for selected IDs only. Repeating the same label reuses that revision."),
  retryRejected: z.boolean().optional().describe("Explicitly retry confirmed rejections only, never unknown outcomes."),
  id: name.optional(),
  revision: revision.optional(),
  before: revision.optional().describe("For history of a specific ID, show revisions earlier than this number."),
  page: z.int().min(1).max(100000).optional(),
  pageSize: z.int().min(1).max(100).optional(),
  out: filePath
    .regex(/\.png$/i)
    .optional()
    .describe("Restore or overview destination, or user-confirmed PNG for reconciliation."),
  cols: z.int().min(1).max(16).optional(),
})
export type Input = z.infer<typeof schema>
export type Job = z.infer<typeof jobSchema> & { size: ImageSize }
export type Export = z.infer<typeof extra>
type Plan = { jobs: Job[]; progress: Progress; rework?: string; labels: string[] }

export function batchValidation(error: z.ZodError, input: unknown) {
  const issue = error.issues[0]
  const index = issue.path[0] === "jobs" ? issue.path[1] : undefined
  const list = (input as { jobs?: unknown } | null)?.jobs
  const id = typeof index === "number" && Array.isArray(list) ? list[index]?.id : undefined
  const label = typeof id === "string" && name.safeParse(id).success ? `Job ${id}. ` : ""
  return label + validationMessage(error, input)
}

function parseManifest(source: { file: string; data: Buffer }) {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(source.data)
  } catch {
    throw new Error(`Manifest ${source.file} contains invalid UTF-8. Save the JSON file as UTF-8.`)
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    // JSON.parse can echo private excerpts in the runtime-dependent message.
    const at = error instanceof Error ? /\bposition (\d+)\b/.exec(error.message)?.[1] : undefined
    throw new Error(`Manifest ${source.file} contains invalid JSON${at ? ` at offset ${at}` : ""}.`)
  }
  const input = Array.isArray(json) ? { jobs: json } : json
  const result = manifest.safeParse(input)
  if (!result.success)
    throw new Error(`Manifest ${source.file} failed field validation. ${batchValidation(result.error, input)}`)
  return result.data
}

export function segment(args: Input, previous: Progress | undefined, source?: { file: string; data: Buffer }): Plan {
  const resume = args.action === "resume"
  const saved: Pick<Input, "segmentSize" | "select" | "rework"> = resume && previous ? JSON.parse(previous.config) : {}
  if (resume && !previous) throw new Error("No previous plan. Use run first.")
  if (resume && (args.offset != null || args.select || args.rework))
    throw new Error("Use run to change offset or selection")
  const select = args.select ?? saved.select
  const rework = args.rework ?? saved.rework
  if (rework && !select) throw new Error("Rework requires an explicit selection")
  const segmentSize = args.segmentSize ?? saved.segmentSize ?? 100
  const config = JSON.stringify({ segmentSize, select, rework })
  let input = { jobs: args.jobs, defaults: args.defaults, presets: args.presets }
  if (source) {
    if (args.jobs || args.defaults || args.presets || args.maxCalls == null)
      throw new Error("File plans require maxCalls and no inline jobs or defaults")
    const data = parseManifest(source)
    input = { jobs: data.jobs, defaults: data.defaults, presets: data.presets }
  }
  if (!input.jobs?.length) throw new Error("Provide 1–100 jobs or a local manifest")
  const prefix = source ? `Manifest ${source.file} ` : ""
  const positions = new Map<string, number>()
  for (const [i, j] of input.jobs.entries()) {
    if (j.preset && !Object.hasOwn(input.presets ?? {}, j.preset))
      throw new Error(`${prefix}jobs[${i}].preset (${j.id}): undefined batch preset`)
    if (positions.has(j.id))
      throw new Error(
        `${prefix}jobs[${i}].id (${j.id}) duplicates jobs[${positions.get(j.id)}].id. Provide distinct job IDs.`,
      )
    positions.set(j.id, i)
  }
  const ids = select && new Set(select)
  const all = ids ? input.jobs.filter((j) => ids.has(j.id)) : input.jobs
  if (!all.length || (select && all.length !== select.length)) throw new Error("Missing or duplicate selected IDs")
  const total = all.length
  const file = source?.file ?? ""
  const sha = digest(JSON.stringify([file, source ? digest(source.data) : input, select, rework]))
  const same = previous?.sha === sha
  if (resume && !same) throw new Error("Manifest changed. Review it and use run for a new plan.")
  const position = resume ? (previous?.position ?? 0) : (args.offset ?? 0)
  if (!resume && position >= total) throw new Error("Offset exceeds selected jobs")
  const labels: string[] = []
  const jobs = all.slice(position, position + segmentSize).map((job) => {
    const label = `${prefix}jobs[${positions.get(job.id)}] (${job.id})`
    labels.push(label)
    const preset = job.preset ? input.presets?.[job.preset] : undefined
    const inherited = { ...input.defaults, ...preset }
    if (preset?.alpha != null && preset.background == null) delete inherited.background
    if (preset?.background != null && preset.alpha == null) delete inherited.alpha
    const merged = { ...inherited, ...job }
    if (job.alpha != null && job.background == null) delete merged.background
    if (job.background != null && job.alpha == null) delete merged.alpha
    merged.size ??= inferSize(merged.nativeSize ?? merged.resolution)
    if (!merged.size)
      throw new Error(
        `${label}.size is missing. Provide size, nativeSize or resolution in this job, preset or defaults.`,
      )
    if (merged.requireNative && merged.resolution && merged.resolution !== (merged.nativeSize ?? merged.size))
      throw new Error(`${label}.resolution conflicts with requireNative`)
    return { ...merged, size: merged.size }
  })
  const submitted = same ? previous.submitted : 0
  const budget = args.budget ?? (same ? previous.budget : 10000)
  return { jobs, labels, rework, progress: { file, sha, config, total, position, submitted, budget, state: "running" } }
}
