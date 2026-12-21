import { randomUUID } from "node:crypto"
import type { EditSession } from "./edit-context"
import type { ImageGenerationDetails } from "./types"

const PAGE = 64 * 1024
const LIMIT = 46 * 1024 * 1024
// The encrypted edit state can grow with the image. Bound non-image JSON
// separately (UTF-16 code units) within the same total response byte limit.
const ENVELOPE_LIMIT = 8 * 1024 * 1024
const ERROR_LIMIT = 32 * 1024

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function requestIdentifier(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^(?:req(?:uest)?[-_][a-zA-Z0-9_-]{1,110}|[a-fA-F0-9]{16,64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/.test(
      value,
    )
    ? value
    : undefined
}

function generationIdentifier(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^(?:(?:gen|img|ig|image|imagegen|image_generation)[-_][a-zA-Z0-9_-]{1,110}|[a-fA-F0-9]{16,64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/.test(
      value,
    )
    ? value
    : undefined
}

const allowed = (v: unknown, values: string[]) => (typeof v === "string" && values.includes(v) ? v : undefined)
function readSize(obj: Record<string, unknown>) {
  if (typeof obj.size === "string" && /^(?:auto|[1-9]\d{0,4}x[1-9]\d{0,4})$/.test(obj.size)) return obj.size
  const { width, height } = obj
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    [width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 99999)
  )
    return `${width}x${height}`
}

// Only primitive, allow-listed fields cross into user-visible or persistent
// receipts. A provider can attach prompts or account details to arbitrary keys.
export function detailsOf(
  root: Record<string, unknown>,
  image: Record<string, unknown>,
  headers: Headers,
): ImageGenerationDetails {
  const records = [record(image.image_metadata), image, record(root.image_metadata), root]
  const fields = new Set<string>()
  let conflict = false
  function read(key: string, pick: (item: Record<string, unknown>) => string | undefined) {
    const distinct = new Set<string>()
    let automatic = false
    for (const obj of records) {
      const value = pick(obj)
      if (value === undefined) continue
      fields.add(key)
      if (value === "auto") automatic = true
      else distinct.add(value)
    }
    if (distinct.size > 1) conflict = true
    return distinct.values().next().value ?? (automatic ? "auto" : undefined)
  }
  const reportedModel = read("model", (obj) =>
    typeof obj.model === "string" && /^gpt-image-[a-z0-9.-]{1,64}$/.test(obj.model) ? obj.model : undefined,
  )
  const quality = read("quality", (obj) => allowed(obj.quality, ["low", "medium", "high", "xhigh", "max", "auto"]))
  const reportedSize = read("size", readSize)
  const reportedFormat = read("output_format", (obj) =>
    allowed(obj.output_format ?? obj.format, ["png", "jpeg", "webp", "gif", "svg"]),
  )
  const reportedBackground = read("background", (obj) => allowed(obj.background, ["transparent", "opaque", "auto"]))
  const generationId = read("generation_id", (obj) => generationIdentifier(obj.generation_id ?? obj.generationId))
  const requestId = requestIdentifier(headers.get("x-request-id")) ?? requestIdentifier(root.request_id)
  const tokens = record(root.usage).output_tokens
  const hasEditState = [image, root].some(
    (obj) => typeof obj.encrypted_edit_state === "string" && obj.encrypted_edit_state.length > 0,
  )
  return {
    ...(reportedModel && { reportedModel }),
    ...(quality && { quality }),
    ...(reportedSize && { reportedSize }),
    ...(reportedFormat && { reportedFormat }),
    ...(reportedBackground && { reportedBackground }),
    ...(generationId && { generationId }),
    ...(requestId && { requestId }),
    ...(conflict ? { metadataConflict: true } : {}),
    ...(hasEditState && { hasEditState: true }),
    ...(fields.size ? { metadataFields: [...fields] } : {}),
    ...(typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 ? { outputTokens: tokens } : {}),
  }
}

export const tooLarge = new Error("Image response exceeds byte budget")

// One fixed page amortizes small network fragments. Keeping an array of every
// fragment would allow a tiny-chunk stream to exhaust the heap under the byte cap.
async function readPages(res: Response, signal: AbortSignal, limit: number, push: (s: string) => void) {
  if (Number(res.headers.get("content-length")) > limit) {
    void res.body?.cancel().catch(() => {})
    throw tooLarge
  }
  if (!res.body) return
  const reader = res.body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener("abort", cancel, { once: true })
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const page = new Uint8Array(Math.min(PAGE, limit))
  let used = 0
  let count = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      count += value.byteLength
      if (count > limit) throw tooLarge
      let pos = 0
      while (pos < value.length) {
        const n = Math.min(value.length - pos, page.length - used)
        page.set(value.subarray(pos, pos + n), used)
        used += n
        pos += n
        if (used === page.length) {
          push(decoder.decode(page, { stream: true }))
          used = 0
        }
      }
    }
    push(decoder.decode(page.subarray(0, used)))
  } catch (error) {
    if (!signal.aborted) cancel()
    throw error
  } finally {
    signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
}

export async function readErrorBody(res: Response, signal: AbortSignal) {
  let value = ""
  try {
    await readPages(res, signal, ERROR_LIMIT, (part) => {
      value += part
    })
    return record(JSON.parse(value))
  } catch {
    // HTTP status and Retry-After remain useful on invalid/oversized error bodies.
    return {}
  }
}

// Keep the long ASCII image payload out of JSON.parse. This avoids materializing
// the whole image again as UTF-16 when a provider includes non-ASCII metadata.
// The marker must occur at data[0].b64_json after parsing the JSON envelope.
export async function readImageBody(res: Response, signal: AbortSignal, edit?: EditSession) {
  let envelope = ""
  let marker = ""
  let complete = false
  let escaped = false
  const data: string[] = []
  await readPages(res, signal, LIMIT, (part) => {
    if (complete) envelope += part
    else {
      if (!marker) {
        envelope += part
        // Opaque edit-state blocks before the image contain no quote. Skip
        // rescanning the accumulated prefix until the field could end.
        const m = part.includes('"') ? /(?<!\\)"b64_json"[ \t\r\n]*:[ \t\r\n]*"/.exec(envelope) : null
        if (m) {
          const start = m.index + m[0].length
          marker = randomUUID()
          part = envelope.slice(start)
          envelope = envelope.slice(0, start) + marker
        }
      }
      if (marker) {
        const end = part.indexOf('"')
        const chunk = end === -1 ? part : part.slice(0, end)
        if (/[^a-zA-Z0-9+/=]/.test(chunk)) escaped = true
        data.push(chunk)
        if (end !== -1) {
          complete = true
          envelope += part.slice(end)
        }
      }
    }
    if (envelope.length > ENVELOPE_LIMIT) throw new Error("Invalid response envelope")
  })
  const root = record(JSON.parse(envelope))
  const image = record(Array.isArray(root.data) ? root.data[0] : undefined)
  let base64 = image.b64_json
  if (marker && !complete) throw new Error("Incomplete image data")
  if (marker && (escaped || base64 === marker)) {
    const raw = data.join("")
    // A double quote is never an image byte. Reject invalid escaping rather
    // than letting the detached payload change the shape of the envelope.
    const detached: unknown = escaped ? JSON.parse(`"${raw}"`) : raw
    if (base64 === marker) base64 = detached
  }
  const details = detailsOf(root, image, res.headers)
  if (edit && typeof base64 === "string") {
    signal.throwIfAborted()
    details.editContextSent = edit.sent
    details.editContextReady = edit.retain(base64, image.encrypted_edit_state)
  }
  return { base64, details }
}
