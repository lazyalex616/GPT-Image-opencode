import { readErrorBody, record, requestIdentifier } from "./transport-response"

export type FailureKind =
  "auth" | "quota" | "rate_limit" | "invalid_request" | "server" | "network" | "timeout" | "response"
export type RequestOutcome = "not_sent" | "rejected" | "unknown"
type FailureInfo = {
  status?: number
  retryAfterMs?: number
  resetAt?: number
  requestId?: string
  limitId?: "image_gen" | "imagegen_premium"
}

// Never attach a raw provider error, request, header collection or unfiltered
// JSON. These values may reach tool logs, task history and diagnostics.
export class ImageRequestError extends Error implements FailureInfo {
  readonly status?: number
  readonly retryAfterMs?: number
  readonly resetAt?: number
  readonly requestId?: string
  readonly limitId?: FailureInfo["limitId"]
  constructor(
    message: string,
    readonly kind: FailureKind,
    readonly outcome: RequestOutcome,
    info: FailureInfo = {},
  ) {
    super(message)
    this.name = "ImageRequestError"
    this.status = info.status
    this.retryAfterMs = info.retryAfterMs
    this.resetAt = info.resetAt
    this.requestId = info.requestId
    this.limitId = info.limitId
  }
}

const DAY = 86_400_000
function digits(v: unknown) {
  if (typeof v === "string" && /^\d{1,15}$/.test(v)) return Number(v)
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : NaN
}
function relativeTime(value: unknown, now: number) {
  return now + digits(value) * 1000
}
function absoluteTime(value: unknown) {
  const timestamp = digits(value)
  if (Number.isFinite(timestamp)) return timestamp >= 1e12 ? timestamp : timestamp * 1000
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN
}
function retryTime(header: string | null, now: number) {
  if (!header) return NaN
  const v = header.trim()
  return /^[A-Za-z]{3}, /.test(v) ? Date.parse(v) : relativeTime(v, now)
}
function rateDetails(body: Record<string, unknown>, res: Response): FailureInfo {
  const now = Date.now()
  const e = record(body.error ?? body.detail)
  const requestId =
    requestIdentifier(res.headers.get("x-request-id")) ??
    requestIdentifier(body.request_id) ??
    requestIdentifier(e.request_id)
  const info: FailureInfo = { requestId, status: res.status }
  // A provider retry header can apply to maintenance as well as throttling.
  let latest = 0
  function account(value: number) {
    if (value > now && value <= now + 365 * DAY) latest = Math.max(latest, value)
  }
  account(retryTime(res.headers.get("retry-after"), now))
  if (res.status === 429 || res.status === 402) {
    const limit = record(e.rate_limit ?? body.rate_limit)
    for (const obj of [e, body, record(e.details), record(e.metadata), limit, record(limit.primary_window)]) {
      for (const id of [obj.limit_id, obj.limitId, obj.limit_name, obj.code]) {
        if (id === "image_gen" || id === "imagegen_premium") info.limitId ??= id
      }
      account(absoluteTime(obj.resets_at ?? obj.reset_at))
      account(relativeTime(obj.resets_in_seconds ?? obj.reset_after_seconds, now))
      account(relativeTime(obj.retry_after, now))
    }
  }
  if (latest) {
    info.resetAt = latest
    info.retryAfterMs = latest - now
  }
  return info
}

function classify(status: number, body: Record<string, unknown>, info: FailureInfo): FailureKind {
  if (status === 401 || status === 403) return "auth"
  if (status === 402) return "quota"
  if (status === 429) {
    const e = record(body.error ?? body.detail)
    const exhausted = [e.type, e.code, body.type, body.code].some(
      (value) =>
        value === "insufficient_quota" ||
        value === "usage_limit_reached" ||
        value === "usage_limit_exceeded" ||
        value === "quota_exceeded",
    )
    return info.limitId || exhausted ? "quota" : "rate_limit"
  }
  if (status === 408 || status === 504) return "timeout"
  if (status >= 500) return "server"
  return "invalid_request"
}

export async function httpFailure(res: Response, signal: AbortSignal): Promise<ImageRequestError> {
  // A stalled error page must not swallow a known status or hold a worker.
  const body = await readErrorBody(res, AbortSignal.any([signal, AbortSignal.timeout(1000)]))
  const info = rateDetails(body, res)
  const kind = classify(res.status, body, info)
  const outcome = [400, 401, 402, 403, 413, 422, 429].includes(res.status) ? "rejected" : "unknown"
  const hint =
    kind === "auth"
      ? "Check the active connection and access."
      : kind === "quota"
        ? "Image quota reached."
        : kind === "rate_limit"
          ? "Rate limit or quota reached."
          : "Check the endpoint and request settings."
  const limit = info.limitId ? ` Limit: ${info.limitId}.` : ""
  const reset = info.resetAt
    ? ` Retry no earlier than ${new Date(info.resetAt).toISOString()} (Beijing: ${new Date(info.resetAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}).`
    : ""
  return new ImageRequestError(
    `codex images request failed: ${res.status}. ${hint}${limit}${reset}`,
    kind,
    outcome,
    info,
  )
}
