import path from "node:path"
import { z } from "zod"
import { applyBrief, briefFields, PROMPT_LIMIT } from "./brief"
import { checkEngine, PREVIEW_EDGE, writeImage } from "./engine"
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
import { buildSavedMessage, saveGeneratedImage } from "./output-image"
import { recheckFile, resolveFile } from "./paths"
import { ImageQueue } from "./queue"
import { aspectRatio, deliverySize, inferSize, matchesRatio, sizeHint } from "./size"
import type { Asset, Attachment, Attempt, HostAccess, ImagegenResult, LoadOpenAIAuth } from "./types"
import { characters, reviewLines, validationMessage } from "./validation"

// https://developers.openai.com/api/docs/guides/image-generation
const argsShape = {
  ...z.object(briefFields).omit({ motion: true }).shape,
  keepEditContext: z
    .boolean()
    .optional()
    .describe("Opt in to short-lived memory-only edit state for this PNG. Use its receipt ID to continue."),
  continueFrom: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Receipt ID from keepEditContext. Supply the exact original PNG as images[0]. Never fall back implicitly.",
    ),
  guideMode: z
    .enum(["reference", "native"])
    .optional()
    .describe(
      "By default attach the guide as the last visual reference. Native mask or markup fields are experimental and may be ignored.",
    ),
  mask: filePath
    .optional()
    .describe(
      "Experimental transparent PNG mask matching the first input, with transparent pixels marking the edit region. Confirm visually.",
    ),
  markup: filePath
    .optional()
    .describe("Experimental PNG guide, same dimensions as the first input. Not combined with mask."),
  complexity: z
    .enum(["low", "medium", "high"])
    .optional()
    .describe("Experimental hint. The subscription server may ignore it."),
  ...nativeFields,
  model: modelHint,
  output_format: z
    .enum(["png", "jpeg", "webp"])
    .nullish()
    .describe("Local delivery format inferred from the filename. JPEG and WebP conversion preserves the original PNG."),
  resolution: deliverySize
    .nullish()
    .describe("Exact local delivery size in pixels, e.g. 1920x1080. The original PNG is kept separately."),
  trim: z.boolean().optional().describe("Trim fully transparent margins in a separate local export before resizing."),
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
    .max(PROMPT_LIMIT)
    .refine((s) => s.trim().length > 0, "Prompt cannot be blank")
    .describe("Description of the image to generate."),
  out: filePath
    .regex(/\.(png|jpe?g|webp)$/i, "Choose .png, .jpeg or .webp")
    .describe(
      "Output file path, relative to the project directory unless absolute. Match the extension to output_format.",
    ),
  aspectRatio,
  size: sizeHint.optional(),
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
  checkText: reviewLines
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

// Keep the reader compatible with raw 0.6 calls while advertising only applicable controls.
const argsSchema = z.object(argsShape)
const subscriptionSchema = argsSchema.omit({ ...proxyHints, size: true }).strict()

function checks(
  asset: Asset,
  size: string | undefined,
  ratio: string | undefined,
  background: "opaque" | "transparent",
  exact: boolean,
): string[] {
  const issues: string[] = []
  if (size) {
    const [width, height] = size.split("x").map(Number)
    const margin = exact ? 0 : 1
    if (Math.abs(asset.width - width) > margin || Math.abs(asset.height - height) > margin)
      issues.push(`expected ${size}${exact ? "" : " ±1px"}, received ${asset.width}x${asset.height}`)
  } else if (!matchesRatio(ratio, asset.width, asset.height)) {
    issues.push(`expected ${ratio} composition, received ${asset.width}x${asset.height}`)
  }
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
    `Review layout, clipping, anatomy, clothing, identity, logos and lettering.${text} Open the saved PNG for small details. No automated OCR or visual approval.`,
    "Report acceptance or list corrections. Further generations require user authorization.",
  ]
    .filter(Boolean)
    .join(" ")
}

export type ImagegenTool = {
  description: string
  schema: typeof argsSchema | typeof subscriptionSchema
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
      "Use aspectRatio for composition, or omit for automatic framing. For cutouts use cutout and a reference image.",
      "Local exports can resize or convert PNGs. Never describe a local resize as native output.",
      "The service decides the final pixels, model and quality. Report actual results. For exact pixels use local conversion. Never auto-replay a failed request.",
    ].join(" "),
    schema: optionsInput?.baseURL ? argsSchema : subscriptionSchema,
    async execute(input, directory, signal, host = {}) {
      signal?.throwIfAborted()
      const parsed = argsSchema.safeParse(input)
      if (!parsed.success) throw new Error(validationMessage(parsed.error, input))
      const legacy = !optionsInput?.baseURL && hasProxyHints(parsed.data)
      if (legacy && parsed.data.requireNative) throw new Error(`${unsupportedHints} No request sent.`)
      if (parsed.data.aspectRatio && (parsed.data.size || parsed.data.nativeSize))
        throw new Error("Choose aspectRatio or legacy dimensions, not both")
      const size =
        legacy && parsed.data.nativeSize
          ? inferSize(parsed.data.nativeSize)
          : (parsed.data.size ??
            (parsed.data.aspectRatio ? undefined : inferSize(parsed.data.nativeSize ?? parsed.data.resolution)))
      const args = { ...parsed.data, size }
      if (args.referenceRoles && args.referenceRoles.length !== (args.images?.length ?? 0))
        throw new Error("Provide one reference role per image")
      let original = applyBrief(args.prompt, args)
      if (args.guideMode && !args.mask && !args.markup) throw new Error("guideMode requires mask or markup")
      if (args.keepEditContext || args.continueFrom) {
        if (
          args.redraws ||
          args.mask ||
          args.markup ||
          host.experimentalSvg ||
          (args.continueFrom && !args.images?.length)
        )
          throw new Error("For edit context use the source PNG for continuation, without guides, SVG or redraws")
      }
      if (args.requireNative && args.resolution && args.resolution !== (args.nativeSize ?? args.size))
        throw new Error("requireNative conflicts with an alternate local resolution")
      return queue.run(
        signal,
        async () => {
          const options = parseOptions(optionsInput)
          const preview = wantsPreview(options.preview, host)
          const engine = { enginePath: options.enginePath, signal, preview }
          const suffix = path.extname(args.out).toLowerCase().slice(1)
          const format = suffix === "jpg" ? "jpeg" : suffix
          if (args.output_format && format !== args.output_format)
            throw new Error("File extension does not match output_format")
          if (args.alpha != null && args.background != null && args.alpha !== (args.background === "transparent"))
            throw new Error("alpha conflicts with background")
          if (args.cutout && (!args.images?.length || args.alpha === false || args.background === "opaque"))
            throw new Error("Cutout requires a reference image and a transparent background")
          let background = args.background ?? (args.alpha || args.cutout ? "transparent" : "opaque")
          if (format === "jpeg" && background === "transparent")
            throw new Error("JPEG cannot retain transparency. Choose PNG or WebP.")
          if (args.fit && !args.resolution) throw new Error("fit requires resolution")
          const exportNeeded =
            !!args.trim || format !== "png" || !!args.resolution || !!args.export_quality || !!args.maxBytes
          const target = await resolveFile(args.out, directory, "write", host)
          const out = exportNeeded
            ? await resolveFile(`${target.slice(0, -path.extname(target).length)}-source.png`, directory, "write", host)
            : target
          await checkEngine(engine)
          const references: Attachment[] = []
          const inspected: { width: number; height: number; transparent: boolean; format: string }[] = []
          const images = await readReferenceImages(
            args.images,
            directory,
            engine,
            host,
            preview && args.review ? references : undefined,
            (info) => inspected.push(info),
          )
          if (inspected[0]?.transparent && args.alpha == null && args.background == null) background = "transparent"
          if (format === "jpeg" && background === "transparent")
            throw new Error("JPEG cannot retain transparency. Choose PNG or WebP, or explicitly request opaque.")
          if (args.mask && args.markup) throw new Error("Use either mask or markup")
          let guide: string | undefined
          if (args.mask || args.markup) {
            if (!images.length) throw new Error("Provide the image to edit first")
            const first = inspected[0]
            ;[guide] = await readReferenceImages(
              [args.mask ?? args.markup ?? ""],
              directory,
              engine,
              host,
              undefined,
              (info) => {
                if (
                  info.format !== "png" ||
                  first.width !== info.width ||
                  first.height !== info.height ||
                  (args.mask && !info.transparent)
                )
                  throw new Error("Guide must be a matching PNG. Masks need transparent pixels.")
              },
            )
          }
          if (guide) {
            if (images.reduce((sum, i) => sum + i.length, guide.length) > 32 * 1024 * 1024 + 1024)
              throw new Error("References including guide exceed 24 MiB")
            if (args.guideMode !== "native") {
              if (images.length >= 5) throw new Error("Leave one of the five reference slots for the guide")
              images.push(guide)
              const region = args.mask
                ? "the transparent hole of this mask"
                : "the marked region indicated by the annotations"
              original += `\nEdit image 1. Image ${images.length} is a positioning guide only. Change only ${region}. Keep all other areas unchanged. Do not copy the marks or guide.`
            }
          }
          const budget = Math.min(options.maxRedraws, args.redraws ?? 0)
          const attempts: Attempt[] = []
          const messages: string[] = legacy ? [`${unsupportedHints} Legacy hints omitted.`] : []
          let previews: Attachment[] = []
          let prompt = original
          let nativeSatisfied = false

          for (let index = 0; index <= budget; index++) {
            try {
              const { asset: image, details } = await nativeRequest(
                options,
                loadOpenAIAuth,
                {
                  prompt,
                  size: args.size,
                  aspectRatio: args.aspectRatio,
                  background,
                  images,
                  ...(options.baseURL && {
                    model: args.model,
                    nativeSize: args.nativeSize,
                    nativeQuality: args.nativeQuality,
                    complexity: args.complexity,
                  }),
                  mask: args.mask && args.guideMode === "native" ? guide : undefined,
                  markup: args.markup && args.guideMode === "native" ? guide : undefined,
                  outputFormat: host.experimentalSvg ? "svg" : undefined,
                },
                signal,
                {
                  ...host,
                  keepEditContext: args.keepEditContext,
                  continueFrom: args.continueFrom,
                  guideType: args.mask ? "mask" : args.markup ? "markup" : undefined,
                },
                directory,
                out,
                async (bytes) => {
                  await recheckFile(out, directory, "write")
                  return (await saveGeneratedImage(out, directory, bytes, undefined, engine)).image
                },
              )
              const message = buildSavedMessage(image.path, out, image, details)
              const { preview: thumb, ...asset } = image
              const issues = checks(
                asset,
                args.nativeSize ?? args.size,
                args.aspectRatio,
                background,
                !!args.nativeSize || !!args.requireNative,
              )
              const redrawable = issues.length > 0
              if (legacy) issues.push("unsupported legacy hints omitted")
              if (args.model && details.reportedModel !== args.model) issues.push("requested model unconfirmed")
              if (args.nativeQuality && details.quality !== args.nativeQuality)
                issues.push("requested quality unconfirmed")
              if (details.metadataConflict) issues.push("conflicting provider metadata")
              if (host.experimentalSvg) issues.push("SVG requested, PNG received")
              if (args.complexity) issues.push("complexity unverified")
              if (guide)
                issues.push(
                  `${args.guideMode === "native" ? "experimental native field" : "additional reference guide"}. Verify the changed region and unchanged areas visually`,
                )
              if (args.keepEditContext || args.continueFrom)
                messages.push(
                  details.editContextReady
                    ? `In-memory edit receipt ${details.receiptId}. Continue with the original PNG. Matching server state is not proof of its effect.`
                    : "No continuation state available.",
                )
              nativeSatisfied = issues.length === 0
              if (!legacy && (args.nativeSize || args.nativeQuality || args.requireNative))
                messages.push(
                  `Native request: ${args.nativeSize ?? args.size ?? args.aspectRatio ?? "auto"}, ${args.nativeQuality ?? "auto"}. Received ${asset.width}x${asset.height}, ${details.quality ?? "quality unreported"}.`,
                )
              if (asset.diagnostics?.blank) messages.push("Review: possible blank or uniform output.")
              if (asset.diagnostics?.fringe) messages.push("Review: possible alpha fringe.")
              if (asset.diagnostics?.clippedEdges.length)
                messages.push(`Review edge contact: ${asset.diagnostics.clippedEdges.join(", ")}.`)
              attempts.push({ ...asset, ...details, issues })
              if (details.reportedModel || (!legacy && args.model))
                messages.push(
                  `Model requested: ${legacy ? "server selected" : (args.model ?? "server selected")}. Server label: ${details.reportedModel ?? "not reported"}. Do not infer a different model version.`,
                )
              messages.push(
                `${message} Transparent pixels: ${image.transparent}. Source checks: ${issues.join(", ") || "pass"}.`,
              )
              previews = thumb ? [...references, { name: `generated-${index + 1}.png`, base64: thumb }] : []
              if (
                !redrawable ||
                guide ||
                args.model ||
                args.complexity ||
                args.requireNative ||
                args.nativeSize ||
                args.nativeQuality
              )
                break
              if (index === budget) break
              prompt = `${original} Correct this previous attempt's technical issues: ${issues.join(", ")}. Use a ${background} background.`
              if (characters(prompt) > PROMPT_LIMIT) {
                messages.push(
                  "Redraw skipped. Its extra instructions would exceed the prompt limit. The original was preserved.",
                )
                break
              }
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
          if (args.requireNative && !nativeSatisfied)
            messages.push(
              "Native requirement unmet or unconfirmed. Source retained. No local conversion or retry. Do not treat as accepted.",
            )
          if (exportNeeded && !(args.requireNative && !nativeSatisfied)) {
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
            if (args.trim) flags.push("--trim")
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
          messages.push(reviewNote(previews.length > 0, previews.length > 1, args.checkText ?? args.text))
          return {
            nativeSatisfied,
            savedPath: final.path,
            versioned: final.versioned,
            message: messages.join("\n"),
            attempts,
            previews,
            exported,
          }
        },
        host.priority,
      )
    },
  }
}
