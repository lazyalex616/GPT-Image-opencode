import { PROMPT_LIMIT } from "./brief"
import { type EditContext, type EditSession, editSession } from "./edit-context"
import { hasProxyHints, modelHint, nativeFields, unsupportedHints } from "./options"
import { appendSizeToPrompt, aspectRatio, IMAGE_SIZES, type ImageSize } from "./size"
import { httpFailure, ImageRequestError } from "./transport-error"
import { readImageBody, requestIdentifier, tooLarge } from "./transport-response"
import type { ImageGenerationDetails, LoadOpenAIAuth } from "./types"
import { characters } from "./validation"

export { ImageRequestError }

// Codex OAuth images endpoint URLs. Codex calls edits when reference images are given.
// https://github.com/openai/codex/blob/a4ebc509f4cdff88a8e58e175541970a30a2d385/codex-rs/model-provider-info/src/lib.rs#L80
// https://github.com/openai/codex/blob/a4ebc509f4cdff88a8e58e175541970a30a2d385/codex-rs/codex-api/src/endpoint/images.rs#L62-L83
const CODEX_IMAGES_BASE_URL = "https://chatgpt.com/backend-api/codex"

// Keep the old defaults for compatible proxies. Subscription requests leave
// these to the server unless the caller explicitly provides a hint.
const LEGACY_DEFAULTS = { model: "gpt-image-2", quality: "auto", size: "auto" }

type CodexImageResult = { base64: string } & ImageGenerationDetails

export type CodexImageRequest = {
  prompt: string
  size?: ImageSize
  aspectRatio?: string
  nativeSize?: string | null
  nativeQuality?: string | null
  model?: string | null
  complexity?: "low" | "medium" | "high"
  outputFormat?: "svg"
  gif?: { frame_count: number; frame_duration_ms: number }
  background: "opaque" | "transparent"
  // Reference and edit inputs as data URLs.
  images: string[]
  mask?: string
  markup?: string
  editContext?: EditContext
}

type Connection = { baseURL?: string; timeoutMs?: number; omitDefaults?: boolean }
type CodexImagesTarget = { baseURL: string; headers: Record<string, string>; edit?: EditSession }

async function resolveImagesTarget(
  connection: Connection,
  loadOpenAIAuth: LoadOpenAIAuth,
  context?: EditContext,
): Promise<CodexImagesTarget> {
  // A proxy that serves the same endpoints holds the ChatGPT credentials itself, so none are loaded or sent to it.
  if (connection.baseURL) return { baseURL: connection.baseURL, headers: {} }
  let auth: Awaited<ReturnType<LoadOpenAIAuth>>
  try {
    auth = await loadOpenAIAuth()
  } catch (error) {
    if (error instanceof SignInError) throw error
    throw new SignInError("Could not resolve OpenAI credentials. Check the active connection.")
  }
  if (!auth || typeof auth.access !== "string" || !auth.access.trim())
    throw new SignInError("OpenAI ChatGPT OAuth credentials not configured.")
  return {
    baseURL: CODEX_IMAGES_BASE_URL,
    edit: context ? editSession(context, auth) : undefined,
    headers: {
      Authorization: `Bearer ${auth.access}`,
      ...(auth.accountId ? { "ChatGPT-Account-Id": auth.accountId } : {}),
    },
  }
}

function imagesEndpoint(baseURL: string, operation: "generations" | "edits"): string {
  return new URL(`images/${operation}`, baseURL.endsWith("/") ? baseURL : `${baseURL}/`).toString()
}

export class SignInError extends ImageRequestError {
  constructor(message: string) {
    super(message, "auth", "not_sent")
  }
}

function invalid(message: string): never {
  throw new ImageRequestError(`${message} No request sent.`, "invalid_request", "not_sent")
}

function validateRequest(request: CodexImageRequest, proxy: boolean) {
  if (!proxy && (hasProxyHints(request) || request.outputFormat))
    invalid(`${unsupportedHints} Native formats are PNG and GIF.`)
  if (
    !aspectRatio.safeParse(request.aspectRatio).success ||
    (request.aspectRatio && (request.gif || request.size || request.nativeSize))
  )
    invalid("Invalid or conflicting aspect ratio.")
  const length = characters(request.prompt)
  if (length > PROMPT_LIMIT) invalid(`Prompt: ${length} characters, maximum ${PROMPT_LIMIT}.`)
  if (!modelHint.safeParse(request.model).success) invalid("Unsupported model hint.")
  if (request.gif && request.nativeSize != null) {
    const shape = /^([1-9][0-9]{1,3})x([1-9][0-9]{1,3})$/.exec(request.nativeSize)
    if (!shape?.slice(1).every((edge) => Number(edge) >= 16 && Number(edge) <= 2048))
      invalid("Native GIF dimensions must be 16 to 2048 pixels per edge.")
  } else if (!nativeFields.nativeSize.safeParse(request.nativeSize ?? undefined).success)
    invalid("Unsupported size hint.")
  if (!nativeFields.nativeQuality.safeParse(request.nativeQuality ?? undefined).success)
    invalid("Unsupported quality hint.")
  if (request.complexity !== undefined && !["low", "medium", "high"].includes(request.complexity))
    invalid("Unsupported complexity.")
  if (request.outputFormat !== undefined && (request.outputFormat !== "svg" || request.gif))
    invalid("Unsupported output format combination.")
  if (request.mask !== undefined && request.markup !== undefined) invalid("Use one of mask or markup.")
  const edit = request.mask ?? request.markup
  if (edit !== undefined) {
    if (!request.images.length || request.gif) invalid("A mask or markup needs a still reference image.")
    if (typeof edit !== "string" || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(edit))
      invalid("Invalid edit image data URL.")
  }
}

function encodeRequest(request: CodexImageRequest, connection: Connection, edit?: EditSession): string {
  const ratio = request.aspectRatio ?? (!connection.baseURL && request.size ? IMAGE_SIZES[request.size] : undefined)
  let hinted = request.prompt
  if (!request.gif) {
    if (request.nativeSize) hinted += ` Generate at ${request.nativeSize} pixels.`
    else if (ratio && ratio !== "auto") hinted += ` Use a ${ratio} aspect ratio.`
    else if (request.size) hinted = appendSizeToPrompt(hinted, request.size)
  }
  // Preserve the user's complete text at the boundary. Structured size fallback
  // is limited to proxies. Never pass unsupported fields to the subscription.
  const fits = characters(hinted) <= PROMPT_LIMIT
  const body = {
    prompt: fits ? hinted : request.prompt,
    ...(connection.baseURL && {
      ...(!connection.omitDefaults && LEGACY_DEFAULTS),
      ...(request.nativeSize || !fits ? { size: request.nativeSize ?? request.size } : {}),
      ...(request.nativeQuality ? { quality: request.nativeQuality } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.complexity ? { complexity: request.complexity } : {}),
      ...(request.outputFormat ? { output_format: request.outputFormat } : {}),
    }),
    ...(request.gif
      ? { output_format: "gif", frame_count: request.gif.frame_count, frame_duration_ms: request.gif.frame_duration_ms }
      : {}),
    background: request.background,
    ...(request.images.length ? { images: request.images.map((dataUrl) => ({ image_url: dataUrl })) } : {}),
    ...(request.mask ? { mask: { image_url: request.mask } } : {}),
    ...(request.markup ? { markup: { image_url: request.markup } } : {}),
  }
  return edit ? edit.serialize(body) : JSON.stringify(body)
}

// Host credential resolution can outlive a cancelled turn. Stop waiting
// promptly and ensure a late credential never initiates a generation.
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
    if (signal.aborted) cancel()
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel))
  })
}

// No automatic replay. An interrupted response may already have used quota.
export async function requestCodexImage(
  connection: Connection,
  loadOpenAIAuth: LoadOpenAIAuth,
  request: CodexImageRequest,
  signal?: AbortSignal,
  beforeSubmit?: () => void,
): Promise<CodexImageResult> {
  signal?.throwIfAborted()
  validateRequest(request, !!connection.baseURL)
  if (
    request.editContext &&
    (connection.baseURL || request.mask || request.markup || request.gif || request.outputFormat)
  )
    invalid("Edit context requires direct ChatGPT subscription PNG requests without guides.")
  const timeout = AbortSignal.timeout(connection.timeoutMs ?? 180_000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  let submitted = false
  let requestId: string | undefined
  try {
    const target = await untilStopped(resolveImagesTarget(connection, loadOpenAIAuth, request.editContext), stop)
    stop.throwIfAborted()
    const payload = encodeRequest(request, connection, target.edit)
    const endpoint = imagesEndpoint(target.baseURL, request.images.length ? "edits" : "generations")
    stop.throwIfAborted()
    beforeSubmit?.()
    stop.throwIfAborted()
    submitted = true
    const res = await untilStopped(
      fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...target.headers, originator: "opencode" },
        body: payload,
        redirect: "error",
        signal: stop,
      }),
      stop,
    )
    requestId = requestIdentifier(res.headers.get("x-request-id"))
    if (!res.ok) throw await httpFailure(res, stop)
    if (!res.body) throw noImage(requestId)
    const { base64, details } = await readImageBody(res, stop, target.edit).catch((error) => {
      const message =
        error === tooLarge
          ? "Codex image response exceeds 46 MiB"
          : "Incomplete or malformed Codex image response. Request outcome unknown. Do not retry automatically."
      throw new ImageRequestError(message, "response", "unknown", { requestId })
    })
    stop.throwIfAborted()
    if (!base64 || typeof base64 !== "string") throw noImage(details.requestId)
    return {
      base64,
      ...(request.nativeSize ? { requestedSize: request.nativeSize } : {}),
      ...(request.nativeQuality ? { requestedQuality: request.nativeQuality } : {}),
      ...(request.model ? { requestedModel: request.model } : {}),
      ...details,
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof ImageRequestError && error.status) throw error
    if (timeout.aborted) {
      if (!submitted)
        throw new ImageRequestError("Codex image request timed out. No request sent.", "timeout", "not_sent")
      throw new ImageRequestError(
        "Codex image request timed out. Request outcome unknown. Do not retry automatically.",
        "timeout",
        "unknown",
        { requestId },
      )
    }
    if (!submitted || error instanceof ImageRequestError) throw error
    throw new ImageRequestError(
      "Codex image connection failed. Request outcome unknown. Do not retry automatically.",
      "network",
      "unknown",
      { requestId },
    )
  }
}

function noImage(requestId?: string) {
  return new ImageRequestError("no image returned by codex images endpoint", "response", "unknown", { requestId })
}
