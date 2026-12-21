import path from "node:path"
import { z } from "zod"
import { requestCodexImage } from "./codex"
import { checkEngine, PREVIEW_EDGE, writeImage } from "./engine"
import { readReferenceImages } from "./input-image"
import { filePath, modelHint, parseOptions, wantsPreview } from "./options"
import { saveGeneratedImage } from "./output-image"
import { recheckFile, resolveFile } from "./paths"
import { ImageQueue } from "./queue"
import { IMAGE_SIZES, type ImageSize, SIZE_CHOICES } from "./size"
import type { Asset, Attachment, Attempt, HostAccess, ImagegenResult, LoadOpenAIAuth } from "./types"

// https://developers.openai.com/api/docs/guides/image-generation
const argsShape = {
  model: modelHint,
  output_format: z
    .enum(["png", "jpeg", "webp"])
    .nullish()
    .describe(
      "Delivery format. Defaults to PNG. Set this explicitly for .jpg/.jpeg and .webp. Source PNG is preserved on conversion.",
    ),
  resolution: z
    .string()
    .regex(/^[1-9]\d{0,4}x[1-9]\d{0,4}$/)
    .refine((v) => {
      const [w, h] = v.split("x").map(Number)
      return w <= 16383 && h <= 16383 && w * h <= 16777216
    })
    .nullish()
    .describe("Exact local output in pixels, e.g. 1920x1080. Use size for the nearest generation aspect ratio."),
  alpha: z
    .boolean()
    .nullish()
    .describe(
      "true requests a genuinely transparent PNG or WebP. Equivalent to background transparent. Verify both alpha and transparent pixels.",
    ),
  fit: z
    .enum(["cover", "contain", "stretch"])
    .nullish()
    .describe("Resize by crop, padding or distortion. Default contain."),
  export_quality: z
    .int()
    .min(1)
    .max(100)
    .nullish()
    .describe("Local JPEG/WebP quality or PNG compression effort. Does not control the remote model."),
  maxBytes: z.int().min(1).max(67108864).nullish(),
  prompt: z
    .string()
    .min(1)
    .max(32000)
    .refine((s) => s.trim().length > 0, "Prompt cannot be blank")
    .describe("Description of the image to generate."),
  out: filePath
    .regex(/\.(png|jpe?g|webp)$/i, "Choose .png, .jpeg or .webp")
    .describe(
      "Output file path, relative to the project directory unless absolute. Match the extension to output_format.",
    ),
  size: z
    .enum(Object.keys(IMAGE_SIZES) as [ImageSize, ...ImageSize[]], {
      error: (issue) =>
        issue.input == null
          ? `Missing size. Use one of: ${SIZE_CHOICES}.`
          : typeof issue.input === "string" && /^\d{1,5}x\d{1,5}$/.test(issue.input)
            ? `Unsupported size "${issue.input}". Use one of: ${SIZE_CHOICES}.`
            : `Unsupported size. Use one of: ${SIZE_CHOICES}.`,
    })
    .describe(
      [
        `Requested shape. Supported size hints: ${SIZE_CHOICES}.`,
        "Typical choices: 1672x941 for a 16:9 video thumbnail, 1254x1254 for a square icon, 941x1672 for a phone wallpaper.",
      ].join(" "),
    ),
  // Same limit as Codex (MAX_EDIT_IMAGES).
  // https://github.com/openai/codex/blob/a4ebc509f4cdff88a8e58e175541970a30a2d385/codex-rs/ext/image-generation/src/tool.rs#L59
  images: z
    .array(filePath)
    .max(5)
    .nullish()
    .describe("Optional reference image paths, up to 5, relative to the project directory unless absolute."),
  // https://github.com/openai/codex/blob/a4ebc509f4cdff88a8e58e175541970a30a2d385/codex-rs/ext/image-generation/imagegen_description.md?plain=1#L9
  background: z
    .enum(["opaque", "transparent"])
    .nullish()
    .describe(
      [
        "Optional background of the output image. Defaults to `opaque`.",
        "Use `transparent` when the request calls for a transparent background, including background removal or a cutout.",
        "When editing reference images, preserve their existing transparency unless the user asks to change it.",
      ].join(" "),
    ),
  review: z
    .boolean()
    .nullish()
    .describe(
      "With user consent, include thumbnails of the first two reference images for visual comparison in the current model's context. Defaults to false.",
    ),
  checkText: z
    .array(z.string().min(1).max(120))
    .max(12)
    .nullish()
    .describe("Exact words the agent should verify in the output, including Chinese. No automated OCR."),
  redraws: z
    .int()
    .min(0)
    .max(2)
    .nullish()
    .describe(
      "Additional requests permitted by the user for failed size or transparency checks. May use extra quota. Default 0 and capped by maxRedraws.",
    ),
}

// Some OpenCode versions (e.g. 1.18.34) do not validate plugin tool arguments before calling execute,
// so execute validates them against the same schema.
const argsSchema = z.object(argsShape)

function checks(asset: Asset, size: ImageSize, background: "opaque" | "transparent"): string[] {
  const [width, height] = size.split("x").map(Number)
  const issues: string[] = []
  if (Math.abs(asset.width - width) > 1 || Math.abs(asset.height - height) > 1)
    issues.push(`expected ${size} ±1px, received ${asset.width}x${asset.height}`)
  if (background === "transparent" && !asset.transparent) issues.push("no transparent pixels")
  if (background === "opaque" && asset.transparent) issues.push("unexpected transparent pixels")
  return issues
}

function reviewNote(available: boolean, compare: boolean, checkText?: string[] | null): string {
  const text = checkText?.length ? ` Compare the lettering exactly with ${JSON.stringify(checkText)}.` : ""
  if (!available)
    return `No visual review attached. Inspect the saved file before accepting composition or lettering.${text}`
  return [
    "The last thumbnail is the generated image.",
    compare
      ? "Earlier thumbnails are references in input order. Compare subject identity, colors and composition."
      : "",
    `Review layout, clipping, anatomy and lettering.${text} Open the saved PNG for small details. No automated OCR or visual approval.`,
    "Report acceptance or list corrections. Further generations require user authorization.",
  ]
    .filter(Boolean)
    .join(" ")
}

export type ImagegenTool = {
  description: string
  schema: typeof argsSchema
  execute(input: unknown, directory: string, signal?: AbortSignal, host?: HostAccess): Promise<ImagegenResult>
}

export function createImagegenTool(
  optionsInput: Record<string, unknown> | undefined,
  loadOpenAIAuth: LoadOpenAIAuth,
  queue = new ImageQueue(optionsInput?.concurrency as number | undefined),
): ImagegenTool {
  const authNote = optionsInput?.baseURL
    ? "Sends requests to the proxy set by the plugin's `baseURL` option instead of ChatGPT, so ChatGPT OAuth is not used."
    : "Requires OpenCode to be authenticated with ChatGPT OAuth."
  return {
    description: [
      "Generate raster images through the image generation endpoints of the ChatGPT Codex backend.",
      "Use for AI-created bitmap visuals such as photos, illustrations, textures, sprites, and mockups.",
      "Do not use when the task is better handled by editing existing SVG/vector/code-native assets, extending an established icon or logo system, or building the visual directly in HTML/CSS/canvas.",
      "Reference images may be attached through `images`; label each image's role inline in `prompt`, for example: 'Image 1: reference image'.",
      "One image per call. For a series use gpt_image_batch when available. For an animated GIF use gpt_imagegen_gif. For transparent assets request background transparent. Avoid chroma keys except on sprite sheets.",
      `${authNote} Returns the absolute path of the delivered image and any preserved source PNG.`,
      "Before generating, decide the size. For a specific output resolution use the closest size hint and set resolution to the exact requested dimensions. Ask only if the shape cannot be inferred.",
      "In that question, offer every supported size as an option labeled like `1672x941 (16:9)`, put the one you recommend first with ` (Recommended)` appended to its label, and give each option a short description of what it suits.",
      "Do not add catch-all options such as 'Other' or 'Let me decide'.",
      "In the question text, say that other sizes cannot be generated directly and that the image can be resized or cropped to an exact size afterwards, with local conversion.",
      "If the use clearly implies a shape, such as a YouTube thumbnail or an app icon, pick the matching size without asking.",
      "The service decides the final pixels, model and quality. Report actual results. For exact pixels use local conversion. Never auto-replay a failed request.",
    ].join(" "),
    schema: argsSchema,
    async execute(input, directory, signal, host = {}) {
      signal?.throwIfAborted()
      const parsed = argsSchema.safeParse(input)
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
      const args = parsed.data
      return queue.run(signal, async () => {
        const options = parseOptions(optionsInput)
        const preview = wantsPreview(options.preview, host)
        const engine = { enginePath: options.enginePath, signal, preview }
        const format = args.output_format ?? "png"
        const suffix = path.extname(args.out).toLowerCase().slice(1)
        if ((suffix === "jpg" ? "jpeg" : suffix) !== format)
          throw new Error(
            format === "png"
              ? "Generated output must use a .png extension by default. Set output_format for another format."
              : "File extension does not match output_format",
          )
        if (args.alpha != null && args.background != null && args.alpha !== (args.background === "transparent"))
          throw new Error("alpha conflicts with background")
        const background = args.background ?? (args.alpha ? "transparent" : "opaque")
        if (
          background === "opaque" &&
          /(?:chroma[ -]?key|green screen|绿幕|绿底抠图|#00b140)/i.test(args.prompt) &&
          !/(?:sprite ?sheet|animation grid|精灵图|分镜格)/i.test(args.prompt)
        )
          throw new Error(
            "For cutouts choose background transparent instead of a chroma key. Identify sprite sheets explicitly.",
          )
        if (format === "jpeg" && background === "transparent")
          throw new Error("JPEG cannot retain transparency. Choose PNG or WebP.")
        if (args.fit && !args.resolution) throw new Error("fit requires resolution")
        const exportNeeded = format !== "png" || !!args.resolution || !!args.export_quality || !!args.maxBytes
        const target = await resolveFile(args.out, directory, "write", host)
        const out = exportNeeded
          ? await resolveFile(`${target.slice(0, -path.extname(target).length)}-source.png`, directory, "write", host)
          : target
        await checkEngine(engine)
        const references: Attachment[] = []
        const images = await readReferenceImages(
          args.images,
          directory,
          engine,
          host,
          preview && args.review ? references : undefined,
        )
        const budget = Math.min(options.maxRedraws, args.redraws ?? 0)
        const attempts: Attempt[] = []
        const messages: string[] = []
        let previews: Attachment[] = []
        let prompt = args.prompt

        for (let index = 0; index <= budget; index++) {
          try {
            const { base64, ...details } = await requestCodexImage(
              options,
              loadOpenAIAuth,
              { prompt, size: args.size, background, images, model: args.model },
              signal,
            )
            await recheckFile(out, directory, "write")
            const { image, message } = await saveGeneratedImage(out, directory, base64, details, engine)
            const { preview: thumb, ...asset } = image
            const issues = checks(asset, args.size, background)
            attempts.push({ ...asset, ...details, issues })
            if (details.reportedModel || args.model)
              messages.push(
                `Model requested: ${args.model ?? "gpt-image-2"}. Server label: ${details.reportedModel ?? "not reported"}. Do not infer a different model version.`,
              )
            messages.push(
              `${message} Transparent pixels: ${image.transparent}. Size and transparency: ${issues.join(", ") || "pass"}.`,
            )
            previews = thumb ? [...references, { name: `generated-${index + 1}.png`, base64: thumb }] : []
            if (issues.length === 0) break
            prompt = `${args.prompt} Correct this previous attempt's technical issues: ${issues.join(", ")}. Use a ${background} background.`
          } catch (error) {
            signal?.throwIfAborted()
            if (!attempts.length) throw error
            messages.push(
              "Redraw failed. Its outcome may be unknown. Earlier images remain saved. Do not retry automatically.",
            )
            break
          }
        }
        const last = attempts[attempts.length - 1]
        let exported: Asset | undefined
        if (exportNeeded) {
          await recheckFile(last.path, directory, "read")
          await recheckFile(target, directory, "write")
          const flags = [
            "convert",
            "--input",
            last.path,
            "--out",
            target,
            "--format",
            format,
            "--preview",
            String(preview ? PREVIEW_EDGE : 0),
          ]
          if (args.resolution) flags.push("--size", args.resolution, "--fit", args.fit ?? "contain")
          if (args.export_quality) flags.push("--quality", String(args.export_quality))
          if (args.maxBytes) flags.push("--max-bytes", String(args.maxBytes))
          flags.push("--background", background === "opaque" ? "#ffffff" : "transparent")
          let delivered: Awaited<ReturnType<typeof writeImage>>
          try {
            delivered = await writeImage(engine, flags)
          } catch {
            signal?.throwIfAborted()
            throw new Error(
              "Local export failed. Source retained at " +
                last.path +
                ". Check size, output bytes and folder. Use gpt_image_convert locally. Do not regenerate.",
            )
          }
          const { preview: thumbnail, ...asset } = delivered
          exported = asset
          if (thumbnail) previews = [...references, { name: "export.png", base64: thumbnail }]
          messages.push(
            "Local export: " +
              asset.path +
              " (" +
              asset.format +
              ", " +
              asset.width +
              "x" +
              asset.height +
              ", " +
              asset.bytes +
              " bytes). Source retained. This is a local conversion.",
          )
        }
        const final = exported ?? last
        messages.push(`Delivery alpha channel: ${final.alpha}. Transparent pixels: ${final.transparent}.`)
        if (background === "transparent" && (!last.transparent || !final.transparent))
          messages.push("WARNING: transparency request not satisfied. Transparent padding alone is insufficient.")
        messages.push(`Redraw limit: ${budget}. Saved attempts: ${attempts.length}.`)
        messages.push(reviewNote(previews.length > 0, previews.length > 1, args.checkText))
        return {
          savedPath: final.path,
          versioned: final.versioned,
          message: messages.join("\n"),
          attempts,
          previews,
          exported,
        }
      })
    },
  }
}
