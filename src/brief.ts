import { z } from "zod"

const line = z.string().trim().min(1).max(500)
export const briefFields = {
  cutout: z
    .enum(["subject", "shadow"])
    .nullish()
    .describe("GPT background removal from a reference. Choose shadow to retain the contact shadow."),
  style: line.nullish(),
  character: line.nullish(),
  palette: z.array(line).max(12).nullish(),
  avoid: z.array(line).max(16).nullish(),
  referenceRoles: z.array(line).max(5).nullish().describe("One role per image, in input order."),
}
const schema = z.object(briefFields)
type Brief = z.infer<typeof schema>
export function applyBrief(prompt: string, options: Brief): string {
  const result = [
    prompt,
    options.cutout &&
      "Isolate the requested subject in image 1 on real transparency. Keep the silhouette, delicate hair, translucent edges, original colors and lettering. Remove all background and colored or white matte. " +
        (options.cutout === "shadow" ? "Retain a soft translucent contact shadow." : "Remove the cast shadow too."),
    options.style && `Style: ${options.style}`,
    options.character && `Recurring subject: ${options.character}`,
    options.palette?.length && `Palette: ${options.palette.join(", ")}`,
    options.avoid?.length && `Avoid: ${options.avoid.join(", ")}`,
    ...(options.referenceRoles ?? []).map((role, i) => `Image ${i + 1}: ${role}`),
  ]
    .filter(Boolean)
    .join("\n")
  if (result.length > 32000) throw new Error("Combined prompt and brief exceed 32000 characters")
  return result
}
