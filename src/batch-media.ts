import * as path from "node:path"
import { z } from "zod"
import type { createAnimationTool } from "./animation"
import type { Job } from "./batch-manifest"
import { type Details, digest, type Point, type Store } from "./batch-store"
import { type EngineOptions, invoke, runEngine } from "./engine"
import type { ImagegenTool } from "./imagegen"
import { compositionKey, matchesRatio } from "./size"
import type { HostAccess } from "./types"

export type Animation = ReturnType<typeof createAnimationTool>
export const isGif = (file: string) => /\.gif$/i.test(file)
const timing = (job: Job) => ({ frames: job.frame_count ?? 9, delay: job.frame_duration_ms ?? 200 })
const gifReceipt = z.object({
  width: z.int().positive(),
  height: z.int().positive(),
  frames: z.int().min(2),
  transparent: z.boolean().optional(),
  durationMs: z.int().positive(),
  path: z.string(),
  format: z.literal("gif"),
})

export async function gifBytes(engine: EngineOptions, data: Buffer, out?: string) {
  const args = out ? ["save-gif", "--out", out] : ["inspect-gif", "--input", "-"]
  const decoded = gifReceipt.parse(JSON.parse(await invoke(engine, [...args, "--preview", "0"], data)))
  if (out && path.dirname(decoded.path) !== path.dirname(out)) throw new Error("Unexpected animation path")
  return decoded
}

export function requestIdentity(
  job: Job,
  route: string,
  brief: string,
  background: string,
  hashes: (string | undefined)[],
  rework?: string,
) {
  const gif = isGif(job.out)
  const shape = gif
    ? "gif"
    : (job.size ?? (route === "direct" ? compositionKey(job.aspectRatio) : (job.aspectRatio ?? "auto")))
  const common = [
    route,
    job.model ?? "gpt-image-2",
    brief,
    shape,
    background,
    job.parent?.id,
    job.parent?.revision,
    hashes,
  ]
  const extra = [
    ...(gif ? [timing(job)] : []),
    ...(job.complexity ? [{ complexity: job.complexity }] : []),
    ...(rework ? [{ rework }] : []),
  ]
  // Acceptance is independent of rendering. Query old journal keys too, including
  // the serialized false policy when a native option was present.
  const key = (requireNative?: boolean) =>
    digest(
      JSON.stringify([
        ...common,
        ...(job.nativeSize || job.nativeQuality || requireNative
          ? [
              {
                nativeSize: job.nativeSize,
                nativeQuality: job.nativeQuality,
                requireNative,
              },
            ]
          : []),
        ...extra,
      ]),
    )
  const fingerprints = Array.from(new Set([key(), key(true), key(false)]))
  const capability = digest(
    JSON.stringify([
      route,
      gif ? "gif" : "still",
      hashes.length > 0,
      background,
      job.model,
      job.nativeSize ?? (gif ? null : shape),
      job.nativeQuality,
      job.complexity,
      gif ? timing(job) : null,
    ]),
  )
  return { fingerprints, capability }
}

export function priorReceipt(store: Store, id: string, keys: string[]) {
  // If the same job has both legacy entries, prefer a verified output. Preserve
  // uncertain intent over a known refusal so a retry can never replay it.
  const receipts = keys.flatMap((key) => store.find(id, key) ?? []).sort((a, b) => b.revision - a.revision)
  return receipts.find((r) => r.state === "done") ?? receipts.find((r) => r.state !== "rejected") ?? receipts[0]
}

export type Evidence = Details & { width: number; height: number }
export function accepted(job: Job, asset: Evidence) {
  const gif = isGif(job.out)
  const size = job.nativeSize ?? (gif ? null : job.size)
  if (size && size !== `${asset.width}x${asset.height}`) return false
  if (!gif && !matchesRatio(job.aspectRatio, asset.width, asset.height)) return false
  if (job.nativeQuality && asset.quality !== job.nativeQuality) return false
  if (job.model && asset.reportedModel !== job.model) return false
  if (asset.metadataConflict || job.complexity) return false
  if (asset.reportedFormat && asset.reportedFormat !== (gif ? "gif" : "png")) return false
  if (asset.reportedSize && asset.reportedSize !== "auto" && asset.reportedSize !== `${asset.width}x${asset.height}`)
    return false
  if (
    !gif &&
    asset.reportedBackground &&
    asset.reportedBackground !== "auto" &&
    asset.reportedBackground !== job.background
  )
    return false
  if (gif) {
    const { frames, delay } = timing(job)
    if (job.background && (job.background === "transparent") !== asset.transparent) return false
    return asset.frames === frames && asset.durationMs === frames * delay
  }
  return (job.background === "transparent") === asset.transparent
}

export async function revalidate(job: Job, data: Buffer, row: Evidence, engine: EngineOptions) {
  if (isGif(job.out)) {
    const info = await gifBytes(engine, data)
    return accepted(job, { ...row, ...info })
  }
  const info = await runEngine(engine, ["inspect", "--input", "-", "--preview", "0"], data)
  return (
    info.format === "png" &&
    accepted(job, { ...row, width: info.width, height: info.height, transparent: info.transparent })
  )
}

export async function submitJob(
  job: Job,
  imagegen: ImagegenTool,
  animation: Animation | undefined,
  directory: string,
  signal: AbortSignal,
  host: HostAccess,
) {
  const {
    id: _id,
    parent: _parent,
    preset: _preset,
    trim: _trim,
    exports: _exports,
    resolution: _resolution,
    fit: _fit,
    output_format: _format,
    maxBytes: _maxBytes,
    export_quality: _quality,
    ...request
  } = job
  const gif = isGif(job.out)
  if (gif) {
    if (!animation) throw new Error("Missing animation adapter")
    const { size: _size, alpha: _alpha, cutout: _cutout, ...gifRequest } = request
    if (job.editGif) delete gifRequest.images
    const result = await animation.execute(gifRequest, directory, signal, host)
    const info = gifReceipt.parse(result.metadata)
    const meta = result.metadata as typeof result.metadata & Details
    const details: Details = {
      format: "gif",
      frames: info.frames,
      sampledReferences: meta.sampledReferences,
      receiptId: meta.receiptId,
      transparent: info.transparent,
      durationMs: info.durationMs,
      requestedModel: job.model ?? undefined,
      requestedQuality: job.nativeQuality,
      requestedSize: job.nativeSize,
      quality: meta.quality,
      reportedModel: meta.reportedModel,
      metadataConflict: meta.metadataConflict,
      reportedFormat: meta.reportedFormat,
      reportedSize: meta.reportedSize,
      outputTokens: meta.outputTokens,
    }
    return {
      file: info.path,
      width: info.width,
      height: info.height,
      details,
      satisfied:
        meta.nativeSatisfied !== false && accepted(job, { ...details, width: info.width, height: info.height }),
      review: !!meta.warnings?.length,
    }
  }
  const result = await imagegen.execute(request, directory, signal, host)
  const asset = result.attempts.at(-1)
  if (!asset) throw new Error("Missing result")
  const details: Details = {
    format: "png",
    requestedModel: job.model ?? undefined,
    receiptId: asset.receiptId,
    reportedModel: asset.reportedModel,
    requestedSize: job.nativeSize ?? job.size,
    requestedQuality: job.nativeQuality ?? "auto",
    quality: asset.quality,
    outputTokens: asset.outputTokens,
    transparent: asset.transparent,
    metadataConflict: asset.metadataConflict,
    reportedFormat: asset.reportedFormat,
    reportedSize: asset.reportedSize,
    reportedBackground: asset.reportedBackground,
  }
  return {
    file: result.savedPath,
    width: asset.width,
    height: asset.height,
    details,
    satisfied:
      result.nativeSatisfied !== false &&
      (!job.requireNative || accepted(job, { ...details, width: asset.width, height: asset.height })),
    review: !!(
      asset.issues.length ||
      asset.diagnostics?.blank ||
      asset.diagnostics?.fringe ||
      asset.diagnostics?.clippedEdges.length
    ),
  }
}

export function classify(error: unknown, point?: Point) {
  const e = error as { kind?: string; outcome?: string; status?: number; retryAfterMs?: number; resetAt?: number }
  const code = Number(
    e?.status ??
      (error instanceof Error ? /^codex images request failed: (\d{3})\./.exec(error.message)?.[1] : undefined),
  )
  const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined
  const kind =
    e?.kind &&
    ["auth", "quota", "rate_limit", "invalid_request", "server", "network", "timeout", "response"].includes(e.kind)
      ? e.kind
      : code === 429
        ? "rate_limit"
        : code === 401 || code === 403
          ? "auth"
          : code >= 500
            ? "server"
            : code >= 400
              ? "invalid_request"
              : point
                ? "unknown"
                : "preflight"
  const refused = e?.outcome === "rejected" || (e?.outcome == null && [400, 401, 403, 413, 422, 429].includes(code))
  return {
    kind,
    status,
    refused,
    hold: kind === "quota" || kind === "rate_limit" || code === 429,
    wait: Math.max(0, e?.retryAfterMs ?? 0, (e?.resetAt ?? 0) - Date.now()),
  }
}
