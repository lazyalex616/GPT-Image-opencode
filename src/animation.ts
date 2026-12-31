import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { applyBrief, briefFields, PROMPT_LIMIT } from "./brief"
import { checkEngine, invoke, PREVIEW_EDGE } from "./engine"
import { readReferenceImages } from "./input-image"
import { nativeRequest } from "./native"
import {
  filePath,
  hasProxyHints,
  modelHint,
  nativeFields,
  parseOptions,
  proxyHints,
  unsupportedHints,
  wantsPreview,
} from "./options"

import { recheckFile, resolveFile } from "./paths"
import type { ImageQueue } from "./queue"
import type { HostAccess, LoadOpenAIAuth } from "./types"
import { validationMessage } from "./validation"

const normalizeList = (value: string) => value.replace(/\s+/g, "").replaceAll("，", ",")
const bounded = (min: number, max: number) => z.int().min(min).max(max).optional()
const formats = z.enum(["gif", "webp", "apng", "sequence", "sheet", "mp4", "webm"])
const schema = z
  .object({
    ...z.object(briefFields).omit({ cutout: true }).shape,
    out: filePath.describe("Native .gif. For local sequence choose an unused directory, for sheet choose .png."),
    format: formats.optional(),
    centerAlpha: z
      .boolean()
      .optional()
      .describe("Center each frame by visible pixels. Avoid for intentional translations."),
    autoGrid: z.boolean().optional().describe("Detect separated cells in a local sheet. Omit cols and rows."),
    once: z.boolean().optional(),
    sheetCols: bounded(1, 16),
    speed: z.number().min(0.1).max(10).optional(),
    playback: z.enum(["forward", "reverse", "pingpong"]).optional(),
    stabilize: z.boolean().optional(),
    preserveDuration: z.boolean().optional().describe("With sourceGif and fps keep the original duration by default."),
    maxBytes: bounded(1, 67108864),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(PROMPT_LIMIT)
      .optional()
      .describe("Native animated GIF. Describe movement and loop. Omit when using local frame sources."),
    ...nativeFields,
    nativeSize: z
      .string()
      .regex(/^[1-9][0-9]{1,3}x[1-9][0-9]{1,3}$/)
      .refine((v) => v.split("x").every((d) => Number(d) >= 16 && Number(d) <= 2048), "GIF edges must be 16–2048")
      .optional(),
    background: z.enum(["transparent", "opaque"]).optional(),
    complexity: z.enum(["low", "medium", "high"]).optional(),
    editGif: filePath
      .optional()
      .describe(
        "Sample first, middle and final stills from a GIF as references for a new native generation. Not full-frame editing.",
      ),
    model: modelHint,
    images: z.array(filePath).max(5).optional().describe("Native only. Static reference images."),
    frame_count: bounded(2, 16).describe("Native GIF frame count. Default 9."),
    frame_duration_ms: bounded(20, 2000).describe("Native GIF delay for each frame in milliseconds. Default 200."),
    sheet: filePath.optional().describe("Local grid image. Set cols and rows."),
    cols: bounded(1, 240),
    rows: bounded(1, 240),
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
      .max(4096)
      .regex(/^\s*\d+(?:\s*[,，]\s*\d+)*\s*$/, "Use comma-separated millisecond values")
      .overwrite(normalizeList)
      .optional()
      .describe("Local delay(s) in ms, e.g. 100 or 100,200,100. Exclusive with fps."),
    frames: z
      .string()
      .max(4096)
      .regex(/^\s*\d+(?:\s*-\s*\d+)?(?:\s*[,，]\s*\d+(?:\s*-\s*\d+)?)*\s*$/, "Use a list of frame numbers or ranges")
      .overwrite(normalizeList)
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
const subscriptionSchema = schema.omit(proxyHints)
type Args = z.infer<typeof schema>
const report = z
  .object({
    path: z.string().refine(path.isAbsolute),
    format: formats,
    preview: z
      .string()
      .max(384 * 1024)
      .nullish(),
    motion: z
      .object({
        duplicates: z.array(z.int()),
        missing: z.array(z.int()),
        jumps: z.array(z.int()),
        loopSeam: z.boolean(),
      })
      .optional(),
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
  "format",
  "centerAlpha",
  "autoGrid",
  "once",
  "sheetCols",
  "speed",
  "playback",
  "stabilize",
  "preserveDuration",
  "maxBytes",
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
type Format = z.infer<typeof formats>
function accepts(out: string, format: Format) {
  if (format === "sequence") return true
  if (/[\\/]$/.test(out)) return false
  const ext = path.extname(out).toLowerCase()
  return (
    (format === "sheet" && ext === ".png") ||
    (format === "apng" && ext === ".png") ||
    (format !== "sheet" && ext === `.${format}`)
  )
}
function needsPython(a: Args, format: Format) {
  return !!(
    a.sourceGif ||
    a.interpolate ||
    a.playback ||
    a.speed ||
    a.stabilize ||
    a.maxBytes ||
    format === "mp4" ||
    format === "webm"
  )
}
function validate(a: Args, format: Format) {
  if ([a.prompt, a.sheet, a.inputs, a.sourceGif].filter(Boolean).length !== 1)
    throw new Error("Choose one source: prompt, sheet, inputs or sourceGif")
  if (a.prompt) {
    if (a.editGif && (a.images?.length || a.referenceRoles))
      throw new Error("Use editGif or explicit still images, not both")
    if (a.referenceRoles && a.referenceRoles.length !== (a.images?.length ?? 0))
      throw new Error("Provide one reference role per image")
    if (format !== "gif" || !accepts(a.out, format) || localKeys.some((k) => k !== "format" && a[k] != null))
      throw new Error(
        "Native generation requires .gif, frame_count and/or frame_duration_ms. Use a second local conversion for custom timing.",
      )
    return
  }
  if (
    a.images ||
    a.frame_count ||
    a.frame_duration_ms ||
    a.model ||
    a.requireNative != null ||
    a.nativeSize ||
    a.nativeQuality ||
    a.background ||
    a.complexity ||
    a.editGif ||
    Object.keys(briefFields).some((k) => a[k as keyof Args] != null)
  )
    throw new Error("Model and generation parameters require a native prompt")
  if (!accepts(a.out, format)) throw new Error("Animation output path or format mismatch")
  if ((format === "mp4" || format === "webm") && a.loop != null) throw new Error("Video does not support loop counts")
  if (a.once && a.loop != null) throw new Error("Choose once or loop")
  if (a.sheetCols && format !== "sheet") throw new Error("sheetCols requires sheet output")
  if (a.preserveDuration != null && !(a.sourceGif && a.fps))
    throw new Error("preserveDuration requires sourceGif and fps")
  if (a.cols && a.rows && a.cols * a.rows > 256)
    throw new Error("A sheet supports up to 256 cells. Select 2 to 240 frames.")
  if (a.autoGrid && (a.engine === "python" || needsPython(a, format)))
    throw new Error("Use manual cols and rows with Python. Inspect sheet first with gpt_image_review.")
  if (a.sheet ? (a.autoGrid ? a.cols || a.rows : !a.cols || !a.rows) : a.cols || a.rows || a.autoGrid)
    throw new Error("Use cols and rows or autoGrid with a sheet")
  if (a.fps && a.frame_ms) throw new Error("Choose fps or frame_ms")
  if (a.interpolate && !a.fps) throw new Error("Choose fps when interpolating")
  if (needsPython(a, format) && a.engine === "rust")
    throw new Error("These optional animation parameters require Python")
  if (a.tolerance != null && !a.key) throw new Error("Color tolerance requires a key")
}
export function decodeReport(raw: string, out: string, format: Format): EngineReport {
  let asset: EngineReport
  try {
    asset = report.parse(JSON.parse(raw))
  } catch {
    throw new Error("Invalid animation receipt. Check the destination before retrying.")
  }
  if (path.dirname(asset.path) !== path.dirname(out) || asset.format !== format || !accepts(out, format))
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
      "Create an animation. For a native GIF use prompt, optional images or editGif, motion, background, frame_count (2 to 16) and frame_duration_ms (20 to 2000), out .gif. Local processing only when requested. For offline animation supply one sheet grid, inputs or sourceGif. Export GIF, WebP, APNG, PNG sheet, PNG sequence or optionally MP4/WebM. Use WebP for 60 fps playback. Preserve files and disclose actual timing and interpolated frames. No automatic fallback.",
    schema: options?.baseURL ? schema : subscriptionSchema,
    async execute(input: unknown, directory: string, signal?: AbortSignal, host: HostAccess = {}) {
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error(validationMessage(parsed.error, input))
      const a = parsed.data
      const format = formats.parse(a.format ?? path.extname(a.out).slice(1).toLowerCase())
      validate(a, format)
      const cfg = parseOptions(options)
      const legacy = !cfg.baseURL && hasProxyHints(a)
      if (legacy && a.requireNative) throw new Error(`${unsupportedHints} No request sent.`)
      return queue.run(
        signal,
        async () => {
          const out = await resolveFile(a.out, directory, "write", host)
          const engine = { enginePath: cfg.enginePath, signal }
          const previewSize = wantsPreview(cfg.preview, host) ? PREVIEW_EDGE : 0
          let asset: EngineReport
          let provenance: string
          let nativeInfo: Record<string, unknown> = {}
          let requestedModel: string | undefined
          let reportedModel: string | undefined
          let route: string
          if (a.prompt) {
            route = "native"
            await checkEngine(engine)
            const images = await readReferenceImages(a.images, directory, engine, host)
            const gif = { frame_count: a.frame_count ?? 9, frame_duration_ms: a.frame_duration_ms ?? 200 }
            if (a.editGif) {
              const file = await resolveFile(a.editGif, directory, "read", host)
              await recheckFile(file, directory, "read")
              const samples = z
                .object({ images: z.array(z.string().min(1)).min(2).max(3) })
                .parse(JSON.parse(await invoke(engine, ["gif-references", "--input", file])))
              for (const sample of samples.images) images.push(`data:image/png;base64,${sample}`)
            }
            requestedModel = cfg.baseURL ? (a.model ?? undefined) : undefined
            const response = await nativeRequest(
              cfg,
              auth,
              {
                prompt: applyBrief(a.prompt, a),
                model: requestedModel,
                images,
                background: a.background ?? "opaque",
                size: "1254x1254",
                ...(cfg.baseURL && {
                  nativeSize: a.nativeSize,
                  nativeQuality: a.nativeQuality,
                  complexity: a.complexity,
                }),
                gif,
              },
              signal,
              host,
              directory,
              out,
              async (bytes) => {
                await recheckFile(out, directory, "write")
                return decodeReport(
                  await invoke(engine, ["save-gif", "--out", out, "--preview", String(previewSize)], bytes),
                  out,
                  format,
                )
              },
            )
            asset = response.asset
            const details = response.details
            reportedModel = details.reportedModel
            const issues = legacy ? [`${unsupportedHints} Legacy hints omitted.`] : []
            if (asset.frames !== gif.frame_count || asset.durationMs !== gif.frame_count * gif.frame_duration_ms)
              issues.push("Provider timing or frame count differs from the request.")
            if (a.nativeSize && a.nativeSize !== [asset.width, asset.height].join("x"))
              issues.push("Native GIF size not satisfied.")
            if (a.nativeQuality && details.quality !== a.nativeQuality) issues.push("Native GIF quality unconfirmed.")
            if (a.model && reportedModel !== a.model) issues.push("Native GIF model unconfirmed.")
            if (a.background && asset.transparent !== (a.background === "transparent"))
              issues.push("Native GIF transparency unconfirmed.")
            if (details.metadataConflict) issues.push("Conflicting provider metadata.")
            if (a.complexity) issues.push("Complexity hint unverified.")
            if (issues.length && a.requireNative)
              issues.push("Native requirement unmet. Retain for review. Do not retry.")
            asset.warnings.push(...issues)
            nativeInfo = {
              ...details,
              nativeSatisfied: !issues.length,
              issues,
              ...(a.editGif ? { sampledReferences: images.length } : {}),
            }
            provenance =
              "Native GIF. Requested model " +
              (requestedModel ?? "server selected") +
              ", server label " +
              (reportedModel ?? "unreported") +
              ". The label cannot prove a different version."
            if (a.editGif)
              provenance += ` Edited using ${images.length} sampled stills. No original animation uploaded.`
          } else {
            const python = a.engine === "python" || needsPython(a, format)
            route = python ? "python" : "rust"
            if (python && !cfg.pythonPath)
              throw new Error(
                "Configure pythonPath to an isolated interpreter with Pillow. Optical flow also needs NumPy and OpenCV.",
              )
            const payload: Record<string, unknown> = { out, format, preview: previewSize }
            if (format === "mp4" || format === "webm") {
              if (!cfg.ffmpegPath)
                throw new Error("Video export requires an absolute ffmpegPath in the plugin configuration")
              payload.ffmpegPath = cfg.ffmpegPath
            }
            for (const key of localKeys)
              if (a[key] != null && !["engine", "sheet", "sourceGif", "inputs"].includes(key)) payload[key] = a[key]
            if (python) {
              delete payload.autoGrid
            }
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
            asset = decodeReport(data, out, format)
            provenance = `Local ${route}. No generation request.`
            if (a.interpolate)
              provenance += ` ${asset.sourceFrames} source frames, ${asset.interpolatedFrames} estimated in-between frames. Inspect motion for artifacts.`
          }
          const { preview, ...receipt } = asset
          const motion = asset.motion
          const message = [
            provenance,
            `Saved ${asset.path}. ${asset.width}x${asset.height}, ${asset.frames} frames, ${asset.durationMs} ms, ${asset.fps.toFixed(2)} encoded fps, ${asset.bytes} bytes.`,
            ...(motion
              ? [
                  "Motion review (candidate frame numbers): " +
                    JSON.stringify(motion) +
                    ". Check intentional pauses and the loop visually.",
                ]
              : []),
            ...asset.warnings,
          ].join(" ")
          return {
            message,
            previews: previewSize && preview ? [{ name: "frames.png", base64: preview }] : [],
            metadata: {
              ...receipt,
              ...nativeInfo,
              out: asset.path,
              route,
              ...(requestedModel ? { requestedModel } : {}),
              ...(reportedModel ? { reportedModel } : {}),
            },
          }
        },
        host.priority,
      )
    },
  }
}
