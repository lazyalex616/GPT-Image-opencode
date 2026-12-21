import { z } from "zod"
import { requestCodexImage } from "./codex"
import { checkEngine } from "./engine"
import { readReferenceImages } from "./input-image"
import { filePath, parseOptions, wantsPreview } from "./options"
import { saveGeneratedImage } from "./output-image"
import { recheckFile, resolveFile } from "./paths"
import { ImageQueue } from "./queue"
import { IMAGE_SIZES, type ImageSize, SIZE_CHOICES } from "./size"
import type { Asset, Attachment, Attempt, HostAccess, ImagegenResult, LoadOpenAIAuth } from "./types"

// https://developers.openai.com/api/docs/guides/image-generation
const argsShape = {
  prompt: z
    .string()
    .min(1)
    .max(32000)
    .refine((s) => s.trim().length > 0, "Prompt cannot be blank")
    .describe("Description of the image to generate."),
  out: filePath
    .regex(/\.png$/i, "Generated output must use a .png extension")
    .describe("Output file path, relative to the project directory unless absolute. The plugin writes a PNG."),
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
      "For many distinct assets, invoke gpt_imagegen once per requested asset rather than relying on multi-image output; gpt_imagegen returns one image per call.",
      `${authNote} Returns the absolute path of the saved PNG.`,
      "Before generating, decide the size. If the user named a size that is not supported, or gave no size and the use does not clearly imply a shape, ask the user which size to use (with the question tool when available).",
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
        const out = await resolveFile(args.out, directory, "write", host)
        await checkEngine(engine)
        const references: Attachment[] = []
        const images = await readReferenceImages(
          args.images,
          directory,
          engine,
          host,
          preview && args.review ? references : undefined,
        )
        const background = args.background ?? "opaque"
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
              { prompt, size: args.size, background, images },
              signal,
            )
            await recheckFile(out, directory, "write")
            const { image, message } = await saveGeneratedImage(out, directory, base64, details, engine)
            const { preview: thumb, ...asset } = image
            const issues = checks(asset, args.size, background)
            attempts.push({ ...asset, ...details, issues })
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
        messages.push(`Redraw limit: ${budget}. Saved attempts: ${attempts.length}.`)
        messages.push(reviewNote(previews.length > 0, previews.length > 1, args.checkText))
        return { savedPath: last.path, versioned: last.versioned, message: messages.join("\n"), attempts, previews }
      })
    },
  }
}
