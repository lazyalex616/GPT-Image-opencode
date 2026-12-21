import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { requestCodexImage } from "./codex"
import { checkEngine, invoke } from "./engine"
import { readReferenceImages } from "./input-image"
import { filePath, modelHint, parseOptions } from "./options"
import { decodePayload } from "./output-image"
import { recheckFile, resolveFile } from "./paths"
import type { ImageQueue } from "./queue"
import type { HostAccess, LoadOpenAIAuth } from "./types"

const bounded = (min: number, max: number) => z.int().min(min).max(max).optional()
const schema = z
  .object({
    out: filePath.regex(/\.(gif|webp)$/i).describe("Save as .gif, or .webp for local high frame rates."),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(32000)
      .optional()
      .describe("Native animated GIF. Describe movement and loop. Omit when using local frame sources."),
    model: modelHint,
    images: z.array(filePath).max(5).optional().describe("Native only. Static reference images."),
    frame_count: bounded(2, 16).describe("Native GIF frame count. Default 9."),
    frame_duration_ms: bounded(20, 2000).describe("Native GIF delay for each frame in milliseconds. Default 200."),
    sheet: filePath.optional().describe("Local grid image. Set cols and rows."),
    cols: bounded(1, 12),
    rows: bounded(1, 12),
    inputs: z.array(filePath).min(2).max(240).optional().describe("Local still images, in order."),
    sourceGif: filePath.optional().describe("Local GIF for re-timing or interpolation. Requires the Python extension."),
    engine: z
      .enum(["rust", "python"])
      .optional()
      .describe("Local only. Defaults to Rust except for sourceGif or interpolation."),
    fps: bounded(1, 60).describe("Local output target. Prefer WebP above 50 fps. GIF delays are quantized."),
    interpolate: bounded(2, 8).describe(
      "Optional local optical-flow multiplier. Requires Python, NumPy, OpenCV and fps. Generated intermediate frames are estimates.",
    ),
    frame_ms: z
      .string()
      .regex(/^\d+(,\d+)*$/)
      .max(1600)
      .optional()
      .describe("Local delay(s) in ms, e.g. 100 or 100,200,100. Exclusive with fps."),
    frames: z
      .string()
      .max(1600)
      .regex(/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/)
      .optional()
      .describe("Local 1-based range/order, e.g. 1-9 or 1,2,3,2."),
    loop: bounded(0, 65534),
    width: bounded(16, 2048),
    inset: bounded(0, 40),
    key: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    tolerance: bounded(0, 255),
  })
  .strict()
type Args = z.infer<typeof schema>
const report = z
  .object({
    path: z.string().refine(path.isAbsolute),
    format: z.enum(["gif", "webp"]),
    versioned: z.boolean(),
    width: z.int().positive(),
    height: z.int().positive(),
    bytes: z.int().positive(),
    frames: z.int().min(2).max(240),
    durationMs: z.int().positive(),
    fps: z.number().positive(),
    warnings: z.array(z.string().max(500)).max(256),
    sourceFrames: z.int().optional(),
    interpolatedFrames: z.int().optional(),
  })
  .passthrough()
type EngineReport = z.infer<typeof report>
const pythonScript = fileURLToPath(new URL("./sprite_gif.py", import.meta.url))
const localKeys = [
  "sheet",
  "inputs",
  "sourceGif",
  "engine",
  "frame_ms",
  "frames",
  "cols",
  "rows",
  "interpolate",
  "key",
  "fps",
  "width",
  "loop",
  "inset",
  "tolerance",
] as const
function validate(a: Args) {
  if ([a.prompt, a.sheet, a.inputs, a.sourceGif].filter(Boolean).length !== 1)
    throw new Error("Choose one source: prompt, sheet, inputs or sourceGif")
  if (a.prompt) {
    if (!/\.gif$/i.test(a.out) || localKeys.some((k) => a[k] != null))
      throw new Error(
        "Native generation requires .gif, frame_count and/or frame_duration_ms. Use a second local conversion for custom timing.",
      )
    return
  }
  if (a.images || a.frame_count || a.frame_duration_ms || a.model)
    throw new Error("Model and generation parameters require a native prompt")
  if (a.sheet ? !a.cols || !a.rows : a.cols || a.rows || a.inset)
    throw new Error("Use cols, rows and optional inset with a sheet")
  if (a.fps && a.frame_ms) throw new Error("Choose fps or frame_ms")
  if (a.interpolate && !a.fps) throw new Error("Choose fps when interpolating")
  if ((a.interpolate || a.sourceGif) && a.engine === "rust")
    throw new Error("Optical flow and sourceGif require Python")
  if (a.tolerance != null && !a.key) throw new Error("Color tolerance requires a key")
}
function decodeReport(raw: string, out: string): EngineReport {
  let asset: EngineReport
  try {
    asset = report.parse(JSON.parse(raw))
  } catch {
    throw new Error("Invalid animation receipt. Check the destination before retrying.")
  }
  if (path.dirname(asset.path) !== path.dirname(out) || path.extname(out).toLowerCase() !== `.${asset.format}`)
    throw new Error("Animation output path or format mismatch")
  return asset
}
export function createAnimationTool(
  options: Record<string, unknown> | undefined,
  auth: LoadOpenAIAuth,
  queue: ImageQueue,
) {
  return {
    description:
      "Create an animation. For a native GIF use only prompt, optional images, frame_count (2 to 16) and frame_duration_ms (20 to 2000), out .gif. For offline animation supply one sheet grid, inputs or sourceGif. Use WebP for 60 fps playback. Preserve files and disclose actual timing and interpolated frames. No automatic fallback.",
    schema,
    async execute(input: unknown, directory: string, signal?: AbortSignal, host: HostAccess = {}) {
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
      const a = parsed.data
      validate(a)
      const cfg = parseOptions(options)
      return queue.run(signal, async () => {
        const out = await resolveFile(a.out, directory, "write", host)
        const engine = { enginePath: cfg.enginePath, signal }
        let asset: EngineReport
        let provenance: string
        let requestedModel: string | undefined
        let reportedModel: string | undefined
        let route: string
        if (a.prompt) {
          route = "native"
          await checkEngine(engine)
          const images = await readReferenceImages(a.images, directory, engine, host)
          const gif = { frame_count: a.frame_count ?? 9, frame_duration_ms: a.frame_duration_ms ?? 200 }
          requestedModel = a.model ?? "gpt-image-2"
          const response = await requestCodexImage(
            cfg,
            auth,
            { prompt: a.prompt, model: requestedModel, images, background: "opaque", size: "1254x1254", gif },
            signal,
          )
          reportedModel = response.reportedModel
          const bytes = decodePayload(response.base64, "GIF")
          if (!/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii")))
            throw new Error("The provider returned no native GIF. No PNG was renamed or automatically resubmitted.")
          await recheckFile(out, directory, "write")
          asset = decodeReport(await invoke(engine, ["save-gif", "--out", out], bytes), out)
          if (asset.frames !== gif.frame_count || asset.durationMs !== gif.frame_count * gif.frame_duration_ms)
            asset.warnings.push("Provider timing or frame count differs from the request.")
          provenance = `Native GIF. Requested model ${requestedModel}, server label ${reportedModel ?? "unreported"}. The label cannot prove a different version.`
        } else {
          const python = a.engine === "python" || !!a.interpolate || !!a.sourceGif
          route = python ? "python" : "rust"
          if (python && !cfg.pythonPath)
            throw new Error(
              "Configure pythonPath to an isolated interpreter with Pillow. Optical flow also needs NumPy and OpenCV.",
            )
          const payload: Record<string, unknown> = { out }
          for (const key of localKeys)
            if (a[key] != null && !["engine", "sheet", "sourceGif", "inputs"].includes(key)) payload[key] = a[key]
          const files: string[] = []
          async function local(p: string) {
            const resolved = await resolveFile(p, directory, "read", host)
            files.push(resolved)
            return resolved
          }
          if (a.sheet) payload.sheet = await local(a.sheet)
          if (a.sourceGif) payload.sourceGif = await local(a.sourceGif)
          if (a.inputs) {
            const inputs = []
            for (const p of a.inputs) inputs.push(await local(p))
            payload.inputs = inputs
          }
          for (const file of files) await recheckFile(file, directory, "read")
          await recheckFile(out, directory, "write")
          const cmd = python ? ["-I", "-B", "-X", "utf8", pythonScript] : ["animate"]
          const data = await invoke(
            engine,
            cmd,
            Buffer.from(JSON.stringify(payload)),
            python ? cfg.pythonPath : undefined,
          )
          asset = decodeReport(data, out)
          provenance = `Local ${route}. No generation request.`
          if (a.interpolate)
            provenance += ` ${asset.sourceFrames} source frames, ${asset.interpolatedFrames} estimated in-between frames. Inspect motion for artifacts.`
        }
        const message = [
          provenance,
          `Saved ${asset.path}. ${asset.width}x${asset.height}, ${asset.frames} frames, ${asset.durationMs} ms, ${asset.fps.toFixed(2)} encoded fps, ${asset.bytes} bytes.`,
          ...asset.warnings,
        ].join(" ")
        return {
          message,
          metadata: {
            ...asset,
            out: asset.path,
            route,
            ...(requestedModel ? { requestedModel } : {}),
            ...(reportedModel ? { reportedModel } : {}),
          },
        }
      })
    },
  }
}
