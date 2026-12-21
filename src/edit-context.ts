import { createHash } from "node:crypto"
import { decodePayload } from "./output-image"
import { ImageRequestError } from "./transport-error"
import type { OpenAIAuth } from "./types"

export type EditContext = { project: string; id: string; previous?: string }
const TTL = 600_000
const MAX_BYTES = 8 * 1024 * 1024
const MAX_ITEMS = 8
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const prefix = "data:image/png;base64,"
const entries = new Map<
  string,
  { image: string; data: Buffer; expires: number; timer: ReturnType<typeof setTimeout> }
>()

function fail(reason: string): never {
  throw new ImageRequestError(`${reason} No request sent.`, "invalid_request", "not_sent")
}
function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex")
}
function pngHash(base64: string) {
  try {
    const bytes = decodePayload(base64, "PNG")
    if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return hash(bytes)
  } catch {
    /* Invalid payloads are never eligible for reuse. */
  }
}
function discard(key: string) {
  const entry = entries.get(key)
  if (entry) {
    clearTimeout(entry.timer)
    entry.data.fill(0)
    entries.delete(key)
  }
}
function prune() {
  for (const [key, entry] of entries) if (entry.expires <= Date.now()) discard(key)
}

function retain(key: string, base64: string, state: unknown): boolean {
  if (typeof state !== "string" || !state.length) return false
  const size = Buffer.byteLength(state)
  if (size > MAX_BYTES) return false
  const image = pngHash(base64)
  if (!image) return false
  prune()
  discard(key)
  let total = size
  for (const entry of entries.values()) total += entry.data.length
  for (const [old, entry] of entries) {
    if (total <= MAX_BYTES && entries.size < MAX_ITEMS) break
    total -= entry.data.length
    discard(old)
  }
  // Keep an independent copy, never a slice of the full JSON reply.
  const data = Buffer.alloc(size)
  data.write(state)
  const timer = setTimeout(discard, TTL, key)
  timer.unref()
  entries.set(key, { data, image, expires: Date.now() + TTL, timer })
  return true
}

// Only caller-generated receipt IDs leave the process. No credentials,
// project paths, image payloads or edit tokens appear in a cache key.
export function editSession(context: EditContext, auth: OpenAIAuth) {
  if (
    !context.project ||
    !uuid.test(context.id) ||
    (context.previous !== undefined &&
      (!uuid.test(context.previous) || context.previous.toLowerCase() === context.id.toLowerCase()))
  )
    fail("Invalid edit receipt.")
  const account = auth.accountId?.trim() ? hash(`account:${auth.accountId}`) : hash(`access:${auth.access}`)
  const key = (id: string) => hash(JSON.stringify([context.project, account, id.toLowerCase()]))
  return session(key(context.id), context.previous ? key(context.previous) : undefined)
}

function session(id: string, previous?: string) {
  return {
    sent: previous !== undefined,
    retain: (base64: string, state: unknown) => retain(id, base64, state),
    serialize(body: { images?: { image_url: string }[] }) {
      const refs = body.images ?? []
      if (refs.length > 2 || (previous && !refs.length))
        fail("Edit context accepts at most two PNGs. Continuation requires the original PNG as images[0].")
      const digests = refs.map(({ image_url: url }) => {
        const digest = url.startsWith(prefix) && pngHash(url.slice(prefix.length))
        if (!digest) fail("Edit context requires PNG references.")
        return digest
      })
      if (!previous) return JSON.stringify(body)
      prune()
      const entry = entries.get(previous)
      if (!entry)
        fail(
          "Edit receipt is unavailable or expired. Use the same project, account and running session within 10 minutes.",
        )
      if (entry.image !== digests[0]) fail("Edit context requires the exact original PNG as images[0].")
      return JSON.stringify({ ...body, encrypted_edit_state: entry.data.toString("utf8") })
    },
  }
}
export type EditSession = ReturnType<typeof editSession>
