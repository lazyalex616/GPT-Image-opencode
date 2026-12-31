import { execFile } from "node:child_process"
import * as path from "node:path"
import { z } from "zod"
import { filePath, outputPath, stillExtensions } from "./options"
import { outputFormat, recheckFile, resolveFile } from "./paths"
import { checkOutputSpace, type ImageQueue } from "./queue"
import { aspectRatio, dimensions } from "./size"
import type { HostAccess } from "./types"
import { characters, validationMessage } from "./validation"

const model = z.enum([
  "auto",
  "gpt-image-2",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
])
const schema = z.strictObject({
  action: z.enum(["plan", "generate"]).default("plan"),
  mode: z.enum(["subscription", "api", "auto"]).default("subscription"),
  allowApi: z.boolean().default(false).describe("Only set true for a single explicitly authorized paid generation."),
  prompt: z.string().refine((s) => !!s.trim() && characters(s) <= 32000, "Use 1 to 32000 characters."),
  out: outputPath(...stillExtensions, "gif", "svg").describe(
    "Use .png or .gif, or .jpg, .jpeg, .webp or .svg via paid API. Existing files are preserved.",
  ),
  images: z.array(filePath).max(5).optional().describe("Local reference files in order."),
  referenceRoles: z
    .array(z.string().trim().min(1))
    .max(5)
    .optional()
    .describe("One role per reference, in the same order."),
  exactText: z.array(z.string().min(1)).optional().describe("Literal lines to include. Check spelling in the result."),
  mask: filePath.optional().describe("Local PNG mask for a paid edit. Transparent pixels indicate the edit region."),
  verifySize: dimensions.optional().describe("Check native pixels without selecting a paid route."),
  verifyModel: model.optional().describe("Verify only if the image tool reports the model."),
  model: model.optional(),
  size: z
    .union([dimensions, z.literal("auto")])
    .optional()
    .describe("Exact API dimensions in pixels. Exclusive with aspectRatio."),
  aspectRatio,
  quality: z.enum(["auto", "low", "medium", "high", "xhigh", "max"]).optional(),
  complexity: z.enum(["auto", "low", "medium", "high"]).optional(),
  background: z.enum(["auto", "opaque", "transparent"]).optional(),
  frame_count: z.int().min(2).max(16).optional(),
  frame_duration_ms: z.int().min(20).max(2000).multipleOf(10).optional(),
  output_compression: z.int().min(0).max(100).optional(),
})

// Strip everything except the documented fields. Never forward raw stdout,
// provider diagnostics or untrusted free-form strings to the host.
const route = z.object({
  route: z.enum(["subscription", "api"]),
  paid: z.boolean(),
  format: z.enum(["png", "jpeg", "webp", "gif", "svg"]),
})
const plan = route.extend({
  model: model.nullable(),
  verifySize: dimensions.nullish(),
  verifyModel: model.nullish(),
  masked: z.boolean().optional(),
  budgetAllows: z.boolean().optional(),
  estimatedCents: z.int().nonnegative().nullish(),
  size: dimensions.nullable(),
  aspectRatio: aspectRatio.nullable(),
  quality: schema.shape.quality.nullable(),
  complexity: schema.shape.complexity.nullable(),
  background: schema.shape.background.nullable(),
  frameCount: schema.shape.frame_count.nullable(),
  frameDurationMs: schema.shape.frame_duration_ms.nullable(),
  outputCompression: schema.shape.output_compression.nullable(),
  reasons: z.array(z.enum(["model", "size", "quality", "complexity", "format", "explicit-api", "mask"])).max(7),
  references: z.int().min(0).max(5),
})
const receipt = route.extend({
  path: z.string(),
  bytes: z.int().positive(),
  width: z.int().nonnegative().nullable(),
  height: z.int().nonnegative().nullable(),
  transparent: z.boolean().nullable(),
  alpha: z.boolean().nullish(),
  native: z.boolean().optional(),
  loopPlays: z.int().nonnegative().nullish(),
  estimatedCents: z.int().nonnegative().nullish(),
  frames: z.int().positive().nullable(),
  durationMs: z.int().nonnegative().nullable(),
  frameDelaysMs: z.array(z.int().nonnegative()).max(240).nullish(),
  reported: z
    .object({
      model: z
        .string()
        .max(80)
        .regex(/^gpt-image-\d[a-z0-9.-]*$/)
        .optional(),
      size: dimensions.optional(),
      quality: schema.shape.quality,
      complexity: schema.shape.complexity,
      background: schema.shape.background,
      output_format: route.shape.format.optional(),
      output_compression: schema.shape.output_compression,
      usage: z
        .object({
          input_tokens: z.int().nonnegative().optional(),
          output_tokens: z.int().nonnegative().optional(),
        })
        .optional(),
    })
    .optional()
    .catch(undefined),
  satisfied: z.boolean(),
  unconfirmed: z
    .array(
      z.enum([
        "size",
        "aspectRatio",
        "background",
        "timing",
        "model",
        "quality",
        "complexity",
        "output_compression",
        "loop",
        "emptyCanvas",
      ]),
    )
    .max(8),
})

type Invocation = { binary: string; args: string[]; env: NodeJS.ProcessEnv; stdin: string; signal?: AbortSignal }

function invoke({ binary, args, env, stdin, signal }: Invocation) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      {
        windowsHide: true,
        shell: false,
        cwd: path.dirname(binary),
        env,
        signal,
        encoding: "utf8",
        timeout: args[0] === "plan" ? 15000 : 300000,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => (error ? reject(new Error("Hub process failed")) : resolve(stdout)),
    )
    child.stdin?.on("error", () => {
      child.kill()
      reject(new Error("Hub input failed"))
    })
    child.stdin?.end(stdin)
  })
}

function expectedPath(out: string, saved: string) {
  if (saved === out) return true
  const { dir, name, ext } = path.parse(out)
  if (dir !== path.dirname(saved)) return false
  const match = /-v([1-9]\d{0,2})$/.exec(path.parse(saved).name)
  return !!match && Number(match[1]) >= 2 && saved === path.join(dir, name + match[0] + ext)
}

// Deliberately no plugin options. Only the host process can opt into this tool,
// select the executable or enable billed jobs.
export function createHubTool(queue: ImageQueue, run = invoke, getenv = (name: string) => process.env[name]) {
  const binary = getenv("GPT_IMAGE_HUB_BIN")
  if (
    !binary ||
    !path.isAbsolute(binary) ||
    /^(?:[\\/]{2})|[\p{Cc}]/u.test(binary) ||
    (process.platform === "win32" && !/^[a-z]:[\\/][^:]+\.exe$/i.test(binary))
  )
    return
  const allowPaid = getenv("GPT_IMAGE_HUB_ALLOW_API") === "1"
  return {
    description:
      "Plan a GPT-Image Hub job locally (default), or generate once with action=generate. Default subscription uses the local Codex login. Explicit mode=auto may select paid API for model, exact size, quality, complexity or format. Review the plan before paid generation. Never pass credentials.",
    schema,
    async execute(input: unknown, directory: string, signal?: AbortSignal, host: HostAccess = {}) {
      signal?.throwIfAborted()
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error(validationMessage(parsed.error, input))
      const { action, allowApi, ...job } = parsed.data
      job.out = await resolveFile(job.out, directory, "write", host)
      if (job.images) {
        for (const [i, file] of job.images.entries()) job.images[i] = await resolveFile(file, directory, "read", host)
      }
      if (job.mask) job.mask = await resolveFile(job.mask, directory, "read", host)
      const stdin = JSON.stringify({ ...job, agent: "opencode" })
      if (Buffer.byteLength(stdin) > 1024 * 1024) throw new Error("Hub job exceeds 1 MiB.")
      const call = async <T>(command: "plan" | "generate", result: z.ZodType<T>, paid = false): Promise<T> => {
        signal?.throwIfAborted()
        const env: NodeJS.ProcessEnv = Object.create(null)
        const names = ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"]
        if (command === "generate" && !paid)
          names.push(
            "PATH",
            "PATHEXT",
            "ComSpec",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "HOME",
            "HOMEDRIVE",
            "HOMEPATH",
            "LANG",
            "LC_ALL",
            "XDG_RUNTIME_DIR",
            "CODEX_HOME",
            "CODEX_BIN",
          )
        const args = [command, "--stdin"]
        if (paid) {
          args.push("--allow-api")
          names.push("GPT_IMAGE_HUB_API_KEY", "USERPROFILE", "HOME")
        }
        for (const name of names) {
          const value = getenv(name)
          if (value !== undefined) env[name] = value
        }
        try {
          const stdout = await run({ binary, args, env, stdin, signal })
          return result.parse(JSON.parse(stdout))
        } catch {
          signal?.throwIfAborted()
          throw new Error(
            command === "plan"
              ? "Hub plan failed. Check the Hub installation, mode, format and job fields. No request sent."
              : "Hub generation failed or returned an invalid receipt. Check output before retrying.",
          )
        }
      }
      return queue.run(
        signal,
        async () => {
          const p = await call("plan", plan)
          if (p.format !== outputFormat(job.out))
            throw new Error("Hub plan format does not match out. No request sent.")
          if (p.paid !== (p.route === "api") || (job.mode !== "auto" && job.mode !== p.route)) {
            throw new Error("Invalid Hub route. No request sent.")
          }
          if (action === "plan") return { message: JSON.stringify(p), metadata: p, previews: [] }
          if (p.paid && !(allowPaid && allowApi)) {
            throw new Error(
              "Paid Hub generation requires GPT_IMAGE_HUB_ALLOW_API=1 and explicit allowApi=true. No request sent.",
            )
          }
          if (p.budgetAllows === false) throw new Error("Hub budget blocks this job. No request sent.")
          if (job.mask) await recheckFile(job.mask, directory, "read")
          await checkOutputSpace(job.out)
          for (const file of job.images ?? []) await recheckFile(file, directory, "read")
          await recheckFile(job.out, directory, "write")
          const r = await call("generate", receipt, p.paid)
          if (r.route !== p.route || r.paid !== p.paid || r.format !== p.format || !expectedPath(job.out, r.path)) {
            throw new Error("Unexpected Hub receipt. Check output before retrying.")
          }
          await recheckFile(r.path, directory, "read")
          return { message: JSON.stringify(r), metadata: r, previews: [] }
        },
        host.priority,
      )
    },
  }
}
