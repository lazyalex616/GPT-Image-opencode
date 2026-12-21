import { PROMPT_LIMIT } from "./brief"
import { appendSizeToPrompt, type ImageSize } from "./size"
import type { ImageGenerationDetails, LoadOpenAIAuth } from "./types"
import { characters } from "./validation"

// Codex OAuth images endpoint URLs. Codex calls edits when reference images are given.
// https://github.com/openai/codex/blob/a4ebc509f4cdff88a8e58e175541970a30a2d385/codex-rs/model-provider-info/src/lib.rs#L80
// https://github.com/openai/codex/blob/a4ebc509f4cdff88a8e58e175541970a30a2d385/codex-rs/codex-api/src/endpoint/images.rs#L62-L83
const CODEX_IMAGES_BASE_URL = "https://chatgpt.com/backend-api/codex"

// Same body as Codex. The backend appears to ignore model, quality, and size, and honors only background.
// https://github.com/openai/codex/blob/a4ebc509f4cdff88a8e58e175541970a30a2d385/codex-rs/ext/image-generation/src/tool.rs#L414-L440
// https://github.com/yuji-hatakeyama/opencode-gpt-imagegen/issues/107#issuecomment-6020014602
const CODEX_REQUEST_DEFAULTS = { model: "gpt-image-2", quality: "auto", size: "auto" }

type CodexImagesResponse = {
  data?: Array<{ b64_json?: string; model?: unknown }>
  model?: unknown
  quality?: unknown
  usage?: { output_tokens?: unknown } | null
}

type CodexImageResult = { base64: string } & ImageGenerationDetails

export type CodexImageRequest = {
  prompt: string
  size: ImageSize
  nativeSize?: string | null
  nativeQuality?: string | null
  model?: string | null
  gif?: { frame_count: number; frame_duration_ms: number }
  background: "opaque" | "transparent"
  // Reference images as data URLs.
  images: string[]
}

// Where the images endpoints live and which credentials go with them.
type CodexImagesTarget = { baseURL: string; headers: Record<string, string> }

async function resolveImagesTarget(
  connection: { baseURL?: string },
  loadOpenAIAuth: LoadOpenAIAuth,
): Promise<CodexImagesTarget> {
  // A proxy that serves the same endpoints holds the ChatGPT credentials itself, so none are loaded or sent to it.
  if (connection.baseURL) {
    return { baseURL: connection.baseURL, headers: {} }
  }
  let auth: Awaited<ReturnType<LoadOpenAIAuth>>
  try {
    auth = await loadOpenAIAuth()
  } catch (error) {
    if (error instanceof SignInError) throw error
    throw new Error("Could not resolve OpenAI credentials. Check the active connection.")
  }
  if (!auth) {
    throw new Error("OpenAI ChatGPT OAuth credentials not configured.")
  }
  return {
    baseURL: CODEX_IMAGES_BASE_URL,
    headers: {
      Authorization: `Bearer ${auth.access}`,
      ...(auth.accountId ? { "ChatGPT-Account-Id": auth.accountId } : {}),
    },
  }
}

function imagesEndpoint(baseURL: string, operation: "generations" | "edits"): string {
  return new URL(`images/${operation}`, baseURL.endsWith("/") ? baseURL : `${baseURL}/`).toString()
}

export class SignInError extends Error {}

const RESPONSE_LIMIT = 46 * 1024 * 1024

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

async function readResponse(res: Response, signal: AbortSignal): Promise<CodexImagesResponse> {
  const limitError = new Error("Codex image response exceeds 46 MiB")
  if (Number(res.headers.get("content-length")) > RESPONSE_LIMIT) {
    await res.body?.cancel().catch(() => {})
    throw limitError
  }
  if (!res.body) throw new Error("no image returned by codex images endpoint")
  const reader = res.body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  const decoder = new TextDecoder()
  const parts: string[] = []
  let count = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      count += value.byteLength
      if (count > RESPONSE_LIMIT) {
        await reader.cancel().catch(() => {})
        throw limitError
      }
      parts.push(decoder.decode(value, { stream: true }))
    }
    parts.push(decoder.decode())
    return JSON.parse(parts.join(""))
  } catch (error) {
    if (error === limitError) throw error
    throw new Error(
      "Incomplete or malformed Codex image response. Request outcome unknown. Do not retry automatically.",
    )
  } finally {
    signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
}

// No automatic replay. An interrupted response may already have used quota.
export async function requestCodexImage(
  connection: { baseURL?: string; timeoutMs?: number },
  loadOpenAIAuth: LoadOpenAIAuth,
  request: CodexImageRequest,
  signal?: AbortSignal,
  beforeSubmit?: () => void,
): Promise<CodexImageResult> {
  signal?.throwIfAborted()
  const length = characters(request.prompt)
  if (length > PROMPT_LIMIT) throw new Error(`Prompt: ${length} characters, maximum ${PROMPT_LIMIT}. No request sent.`)
  const timeout = AbortSignal.timeout(connection.timeoutMs ?? 180_000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const target = await untilStopped(resolveImagesTarget(connection, loadOpenAIAuth), stop)
    stop.throwIfAborted()
    const isEdit = request.images.length > 0
    const hinted = request.gif
      ? request.prompt
      : request.nativeSize
        ? `${request.prompt} Generate at ${request.nativeSize} pixels.`
        : appendSizeToPrompt(request.prompt, request.size)
    // Budget the actual wire prompt. At the boundary drop only our redundant
    // size prose, never the user's text. Send the dimensions structurally.
    const fits = characters(hinted) <= PROMPT_LIMIT
    const body = {
      prompt: fits ? hinted : request.prompt,
      ...CODEX_REQUEST_DEFAULTS,
      ...(request.nativeSize || !fits ? { size: request.nativeSize ?? request.size } : {}),
      ...(request.nativeQuality ? { quality: request.nativeQuality } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.gif ? { output_format: "gif", ...request.gif } : {}),
      background: request.background,
      ...(isEdit ? { images: request.images.map((dataUrl) => ({ image_url: dataUrl })) } : {}),
    }
    const payload = JSON.stringify(body)
    const endpoint = imagesEndpoint(target.baseURL, isEdit ? "edits" : "generations")
    stop.throwIfAborted()
    beforeSubmit?.()
    stop.throwIfAborted()
    const res = await untilStopped(
      fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...target.headers, originator: "opencode" },
        body: payload,
        redirect: "error",
        signal: stop,
      }),
      stop,
    ).catch(() => {
      throw new Error("Codex image connection failed. Request outcome unknown. Do not retry automatically.")
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      const hint =
        res.status === 401 || res.status === 403
          ? "Check the active connection and access."
          : res.status === 429
            ? "Rate limit or quota reached."
            : "Check the endpoint and request settings."
      const retry = res.headers.get("retry-after")?.trim()
      const ms = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()) : NaN
      throw Object.assign(new Error(`codex images request failed: ${res.status}. ${hint}`), {
        status: res.status,
        retryAfterMs: Number.isFinite(ms) ? Math.max(ms, 0) : undefined,
      })
    }
    const response = await readResponse(res, stop)
    stop.throwIfAborted()
    const base64 = response?.data?.[0]?.b64_json
    if (!base64 || typeof base64 !== "string") throw new Error("no image returned by codex images endpoint")
    const actual = response.model ?? response.data?.[0]?.model
    const { quality, usage } = response
    const outputTokens = usage?.output_tokens
    return {
      base64,
      ...(request.nativeSize ? { requestedSize: request.nativeSize } : {}),
      ...(request.nativeQuality ? { requestedQuality: request.nativeQuality } : {}),
      ...(request.model ? { requestedModel: request.model } : {}),
      ...(typeof actual === "string" && /^gpt-image-[a-z0-9.-]{1,64}$/.test(actual) ? { reportedModel: actual } : {}),
      quality: typeof quality === "string" && ["low", "medium", "high", "auto"].includes(quality) ? quality : undefined,
      outputTokens:
        typeof outputTokens === "number" && Number.isSafeInteger(outputTokens) && outputTokens >= 0
          ? outputTokens
          : undefined,
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted)
      throw new Error("Codex image request timed out. Request outcome unknown. Do not retry automatically.")
    throw error
  }
}
