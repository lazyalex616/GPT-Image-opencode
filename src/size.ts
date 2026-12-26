import { z } from "zod"
// Legacy size values remain valid for existing callers and batch fingerprints.
export const IMAGE_SIZES = {
  "1254x1254": "1:1",
  "1536x1024": "3:2",
  "1024x1536": "2:3",
  "1448x1086": "4:3",
  "1086x1448": "3:4",
  "1672x941": "16:9",
  "941x1672": "9:16",
} as const

export type ImageSize = keyof typeof IMAGE_SIZES

export const SIZE_CHOICES = Object.entries(IMAGE_SIZES)
  .map(([size, aspectRatio]) => `${size} (${aspectRatio})`)
  .join(", ")

export function appendSizeToPrompt(prompt: string, size: ImageSize): string {
  const [width, height] = size.split("x")
  return `${prompt} Generate the image with a width of ${width} pixels and a height of ${height} pixels (${IMAGE_SIZES[size]} aspect ratio).`
}

// Keep the ratio a composition instruction. A subscription cannot guarantee exact pixels.
export const aspectRatio = z
  .string()
  .trim()
  .regex(/^(?:auto|[1-9]\d{0,4}\s*:\s*[1-9]\d{0,4})$/, "Expected auto or W:H, e.g. 16:9")
  .overwrite((value) => value.replace(/\s+/g, ""))
  .optional()
  .describe(
    "Still composition hint. Default auto. Use 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3 or custom W:H. Server chooses pixels.",
  )

// A new W:H request may refer to a completed or uncertain 0.6 size-hint job.
// Reuse that journal key. Normalizing equivalent custom shapes also prevents
// re-submission when e.g. 21:9 is rewritten as 7:3.
export function compositionKey(ratio?: string) {
  if (!ratio || ratio === "auto") return "auto"
  const [w, h] = ratio.split(":").map(Number)
  let x = w,
    y = h
  while (y) [x, y] = [y, x % y]
  const reduced = `${w / x}:${h / x}`
  return choices.find((key) => IMAGE_SIZES[key] === reduced) ?? reduced
}

export function matchesRatio(ratio: string | undefined, width: number, height: number) {
  if (!ratio || ratio === "auto") return true
  const [w, h] = ratio.split(":").map(Number)
  // Compare relative proportions, allowing pixel rounding in either orientation.
  return Math.abs(Math.log((width * h) / (height * w))) <= Math.log(1.01)
}

function normalizeSize(value: string) {
  return value.trim().replace(/\s*[xX×]\s*/, "x")
}
const choices = Object.keys(IMAGE_SIZES) as [ImageSize, ...ImageSize[]]
const sizePattern = new RegExp(`^\\s*(?:${choices.map((s) => s.replace("x", "\\s*[xX×]\\s*")).join("|")})\\s*$`)
export const sizeHint = z
  .string({
    error: (issue) =>
      issue.input == null
        ? `Missing size. Use one of: ${SIZE_CHOICES}.`
        : `Unsupported size. Use one of: ${SIZE_CHOICES}.`,
  })
  .regex(sizePattern, {
    error: (issue) =>
      typeof issue.input === "string" && /^\d{1,5}x\d{1,5}$/.test(issue.input)
        ? `Unsupported size "${issue.input}". Use one of: ${SIZE_CHOICES}.`
        : `Unsupported size. Use one of: ${SIZE_CHOICES}.`,
  })
  .overwrite(normalizeSize)
  .pipe(z.enum(choices))
  .describe(
    `Requested shape. Supported size hints: ${SIZE_CHOICES}. Typical choices: 1672x941 for a 16:9 video thumbnail, 1254x1254 for a square icon, 941x1672 for a phone wallpaper.`,
  )

export const dimensions = z
  .string()
  .regex(/^\s*[1-9]\d{0,4}\s*[xX×]\s*[1-9]\d{0,4}\s*$/, "Expected dimensions such as 1920x1080")
  .overwrite(normalizeSize)
export const deliverySize = dimensions.refine((value) => {
  const [w, h] = value.split("x").map(Number)
  return w <= 16383 && h <= 16383 && w * h <= 16777216
}, "Size must fit 16383 pixels per edge and 16 megapixels")

// Choose the closest shape symmetrically for landscape and portrait targets.
// Exact delivery or native dimensions remain separate from this hint.
export function inferSize(target?: string | null): ImageSize | undefined {
  if (!target) return undefined
  const ratio = (value: string) => {
    const [w, h] = value.split("x").map(Number)
    return Math.log(w / h)
  }
  const targetRatio = ratio(target)
  return choices.reduce((best, key) =>
    Math.abs(ratio(key) - targetRatio) < Math.abs(ratio(best) - targetRatio) ? key : best,
  )
}
