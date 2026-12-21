import { z } from "zod"

// Count code points, like JSON Schema maxLength. Use the same measure in
// preflight, transport and diagnostics, including astral characters.
export function characters(s: string): number {
  if (!/[\uD800-\uDBFF]/.test(s)) return s.length
  let count = 0
  for (const _ of s) count++
  return count
}

function fieldAt(input: unknown, path: PropertyKey[]) {
  let value = input
  for (const key of path) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<PropertyKey, unknown>)[key]
  }
  return value
}

// Do not stringify the input or unknown field names in errors. Manifests may
// contain private prompts, and a single invalid preset can affect many jobs.
export function validationMessage(error: z.ZodError, input: unknown): string {
  const issues = error.issues.slice(0, 6).map((issue) => {
    const path = issue.path.map((part, i) => (i > 0 && issue.path[i - 1] === "presets" ? "<preset>" : part))
    let message = issue.message
    if (issue.code === "unrecognized_keys" || issue.code === "invalid_key")
      message = "Unrecognized field or invalid key"
    if (issue.code === "too_big" || issue.code === "too_small") {
      const value = fieldAt(input, issue.path)
      const length = typeof value === "string" ? characters(value) : Array.isArray(value) ? value.length : undefined
      if (length !== undefined) {
        const units = typeof value === "string" ? "characters" : "items"
        const bound = issue.code === "too_big" ? `maximum ${issue.maximum}` : `minimum ${issue.minimum}`
        message = `${length} ${units}, ${bound}.`
      }
    }
    return { ...issue, path, message }
  })
  const more = error.issues.length - issues.length
  return z.prettifyError(new z.ZodError(issues)) + (more ? `\n${more} more validation errors.` : "")
}

const REVIEW_LIMIT = 8192
export const reviewLines = z
  .array(z.string().min(1).max(REVIEW_LIMIT))
  .max(64)
  .refine((lines) => lines.reduce((n, v) => n + characters(v), 0) <= REVIEW_LIMIT, {
    error: (issue) => {
      const count = Array.isArray(issue.input)
        ? issue.input.reduce((n: number, s) => n + (typeof s === "string" ? characters(s) : 0), 0)
        : 0
      return `${count} review characters, maximum ${REVIEW_LIMIT} total.`
    },
  })
