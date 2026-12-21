import { z } from "zod"
import { characters } from "./validation"

export const PROMPT_LIMIT = 32000

// Give the agent useful editing targets without making it throw away detail.
// A single long field can borrow the remaining space in the combined prompt.
function detail(label: string, target: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(PROMPT_LIMIT)
    .describe(
      `${label}. Aim for ${target} characters or fewer. Longer text is included in full within the shared 32000-character prompt.`,
    )
}
export const briefFields = {
  cutout: z
    .enum(["subject", "shadow"])
    .nullish()
    .describe("GPT background removal from a reference. Choose shadow to retain the contact shadow."),
  style: detail("Visual style", 8000).nullish(),
  character: detail("Recurring subject", 8000).nullish(),
  palette: z.array(detail("Palette entry", 1000)).max(64).nullish(),
  avoid: z.array(detail("Detail to avoid", 2000)).max(64).nullish(),
  referenceRoles: z
    .array(detail("Reference role", 4000))
    .max(5)
    .nullish()
    .describe("One role per image, in input order."),
}
const schema = z.object(briefFields)
type Brief = z.infer<typeof schema>
export function applyBrief(prompt: string, options: Brief): string {
  const parts: [string, string][] = [["prompt", prompt]]
  if (options.cutout)
    parts.push([
      "cutout",
      "Isolate the requested subject in image 1 on real transparency. Keep the silhouette, delicate hair, translucent edges, original colors and lettering. Remove all background and colored or white matte. " +
        (options.cutout === "shadow" ? "Retain a soft translucent contact shadow." : "Remove the cast shadow too."),
    ])
  if (options.style) parts.push(["style", `Style: ${options.style}`])
  if (options.character) parts.push(["character", `Recurring subject: ${options.character}`])
  if (options.palette?.length) parts.push(["palette", `Palette: ${options.palette.join(", ")}`])
  if (options.avoid?.length) parts.push(["avoid", `Avoid: ${options.avoid.join(", ")}`])
  for (const [i, role] of (options.referenceRoles ?? []).entries())
    parts.push([`referenceRoles[${i}]`, `Image ${i + 1}: ${role}`])
  const lengths = parts.map(([, part], i) => characters(part) + (i ? 1 : 0))
  const total = lengths.reduce((sum, value) => sum + value, 0)
  if (total > PROMPT_LIMIT) {
    const breakdown = parts.map(([field], i) => `${field} ${lengths[i]}`).join(", ")
    throw new Error(
      `Combined prompt and brief: ${total} characters including labels and separators, maximum ${PROMPT_LIMIT}. Shorten by ${total - PROMPT_LIMIT} (${breakdown}). No request sent.`,
    )
  }
  return parts.map(([, part]) => part).join("\n")
}
