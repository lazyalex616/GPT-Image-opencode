import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { type CodexImageRequest, ImageRequestError, requestCodexImage } from "./codex"
import { hash, journal, stateDir } from "./journal"
import type { parseOptions } from "./options"
import { decodePayload } from "./output-image"
import { checkOutputSpace } from "./queue"
import type { HostAccess, ImageGenerationDetails, LoadOpenAIAuth } from "./types"

function fingerprint(request: CodexImageRequest) {
  const { images, mask, markup, ...text } = request
  return hash(
    JSON.stringify({ ...text, images: images.map(hash), mask: mask && hash(mask), markup: markup && hash(markup) }),
  )
}
export type Measurement = {
  width: number
  height: number
  format: string
  bytes: number
  transparent?: boolean
  frames?: number
  durationMs?: number
}
export function measurements({ width, height, format, bytes, transparent, frames, durationMs }: Measurement) {
  return { width, height, format, bytes, transparent, frames, durationMs }
}

export async function nativeRequest<T extends Measurement>(
  options: ReturnType<typeof parseOptions>,
  auth: LoadOpenAIAuth,
  request: CodexImageRequest,
  signal: AbortSignal | undefined,
  host: HostAccess & { keepEditContext?: boolean; continueFrom?: string; guideType?: "mask" | "markup" },
  directory: string,
  out: string,
  save: (bytes: Buffer) => Promise<T>,
) {
  await checkOutputSpace(out)
  const managed = host.managed || options.batchStateDir
  if (managed) await checkOutputSpace(join(stateDir(options), "requests.sqlite"), 68 * 1024 * 1024)
  const log = managed ? await journal(options, directory) : undefined
  let sent = false
  let staged = false
  let saved = false
  const gif = request.gif
  const kind = gif ? "gif" : request.images.length ? "edit" : "still"
  const info = {
    requestedSize: request.nativeSize ?? undefined,
    shape: gif ? undefined : (request.aspectRatio ?? request.size),
    requestedFormat: gif ? "gif" : (request.outputFormat ?? "png"),
    requestedBackground: request.background,
    requestedModel: request.model ?? undefined,
    requestedQuality: request.nativeQuality ?? undefined,
    requestedComplexity: request.complexity,
    requestedFrames: gif?.frame_count,
    requestedDurationMs: gif && gif.frame_count * gif.frame_duration_ms,
    guide: request.mask ? "mask" : request.markup ? "markup" : host.guideType,
  }
  try {
    await log?.reserve(
      kind,
      host.priority ?? "interactive",
      info,
      options.deduplicate ? fingerprint(request) : undefined,
      signal,
    )
    if (host.keepEditContext || host.continueFrom) {
      if (!log) throw new Error("Continuation requires a managed OpenCode session")
      request.editContext = { project: hash(await realpath(directory)), id: log.id, previous: host.continueFrom }
    }
    const { base64, ...response } = await requestCodexImage(options, auth, request, signal, () => {
      log?.submitted()
      host.beforeSubmit?.()
      sent = true
    })
    const details: ImageGenerationDetails = { ...info, ...response, ...(log ? { receiptId: log.id } : {}) }
    const bytes = decodePayload(base64, gif ? "GIF" : "PNG")
    if (gif && !/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii")))
      throw new Error("The provider returned no native GIF. No PNG was renamed or automatically resubmitted.")
    if (request.outputFormat === "svg" && bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a")
      throw new Error(
        "Non-PNG response to SVG experiment. No executable vector content saved or rendered. Confirm format independently.",
      )
    if (log) {
      log.stage(bytes, details)
      staged = true
    }
    host.afterResponse?.()
    const asset = await save(bytes)
    saved = true
    log?.finish(log.id, measurements(asset))
    if (
      details.reportedSize &&
      details.reportedSize !== "auto" &&
      details.reportedSize !== `${asset.width}x${asset.height}`
    )
      details.metadataConflict = true
    if (details.reportedFormat && details.reportedFormat !== "auto" && details.reportedFormat !== asset.format)
      details.metadataConflict = true
    if (
      details.reportedBackground &&
      details.reportedBackground !== "auto" &&
      asset.transparent !== undefined &&
      (details.reportedBackground === "transparent") !== asset.transparent
    )
      details.metadataConflict = true
    return { asset, details }
  } catch (e) {
    const failure = e instanceof ImageRequestError ? e : undefined
    log?.set(
      staged ? "recoverable" : sent ? (failure?.outcome ?? "unknown") : "not_sent",
      failure?.kind ?? (signal?.aborted ? "cancelled" : staged ? "save" : "unconfirmed"),
    )
    if (log && failure && sent) {
      const { kind: why, resetAt, retryAfterMs } = failure
      if (why === "quota" || why === "rate_limit" || why === "network" || why === "server" || why === "timeout") {
        const fallback = why === "quota" ? 300_000 : why === "rate_limit" ? 60_000 : 15_000
        log.cooldown(resetAt ?? Date.now() + (retryAfterMs ?? fallback), why)
      }
    }
    if (staged && log) {
      const message =
        (e as NodeJS.ErrnoException)?.code === "ENOSPC"
          ? "Insufficient disk space."
          : "Image save or validation failed."
      throw Object.assign(
        new Error(
          `${message} ${saved ? "Check the saved file before recovery." : ""} Received image retained. Use gpt_image_review mode recover with receiptId ${log.id}. Do not regenerate.`,
        ),
        { receiptId: log.id, outcome: "unknown" },
      )
    }
    throw e
  } finally {
    log?.close()
  }
}
