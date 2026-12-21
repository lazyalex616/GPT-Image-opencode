import * as fs from "node:fs/promises"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { batchValidation, type Input, type Job, schema, segment } from "./batch-manifest"
import { deliver, destinations, type Outputs } from "./batch-output"
import { digest, openStore, type Point, type Revision, type Store } from "./batch-store"
import { applyBrief } from "./brief"
import { type EngineOptions, runEngine, writeImage } from "./engine"
import type { ImagegenTool } from "./imagegen"
import { parseOptions } from "./options"
import { recheckFile, resolveFile } from "./paths"

import type { Attachment, HostAccess, ImageGenerationDetails } from "./types"

type Context = { convert: boolean; directory: string; host: HostAccess; engine: EngineOptions; store: Store }
type Planned = { job: Job; fingerprint: string; refs: Map<string, string>; index: number }
type Row = ImageGenerationDetails & {
  id: string
  revision?: number
  state: string
  out?: string
  parent?: Point
  source?: string
  exports?: Awaited<ReturnType<typeof deliver>>
  reason?: string
  width?: number
  height?: number
  review?: boolean
  duplicateOf?: string
  similarTo?: string
  nativeSatisfied?: boolean
}

function permissionCache(host: HostAccess): HostAccess {
  const ask = host.external
  if (!ask) return host
  const approved = new Set<string>()
  return {
    ...host,
    external: async (dir) => {
      if (approved.has(dir)) return
      await ask(dir)
      approved.add(dir)
    },
  }
}

async function read(file: string, directory: string, limit = 32 * 1024 * 1024, subject = "Image") {
  await recheckFile(file, directory, "read")
  const handle = await fs.open(file, "r")
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size || stat.size > limit)
      throw new Error(`${subject} has ${stat.size} bytes. Expected 1–${limit} bytes.`)
    const buf = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buf, offset, stat.size - offset, offset)
      if (!bytesRead) throw new Error(`${subject} changed during read`)
      offset += bytesRead
    }
    return buf
  } finally {
    await handle.close()
  }
}

function receipt(row: Revision, directory: string, store: Store): Row {
  const { id, revision, state, file, width, height, parent, review } = row
  const result: Row = { id, revision, state }
  if (parent) result.parent = JSON.parse(parent) as Point
  if (state === "done") {
    Object.assign(result, store.details(row))
    const rel = path.relative(directory, file)
    result.out = rel.startsWith("..") || path.isAbsolute(rel) ? "[external PNG]" : rel
    result.width = width
    result.height = height
    result.review = Boolean(review)
    if (review === 2) result.nativeSatisfied = false
  }
  return result
}

async function verified(row: Revision | undefined, c: Context) {
  if (row?.state !== "done") throw new Error("A completed revision is required")
  const file = await resolveFile(row.file, c.directory, "read", c.host)
  const data = await read(file, c.directory)
  if (digest(data) !== row.sha) throw new Error("Saved image changed. Check history before proceeding.")
  return { file, data }
}

async function localAction(args: Input, c: Context) {
  const { id, revision, out, before } = args
  if (args.jobs) throw new Error("Only run accepts jobs")
  if (args.action === "history") {
    if (before && !id) throw new Error("History pagination requires an ID")
    const { size, start } = paging(args)
    return c.store.history(id, before, size, start).map((row) => receipt(row, c.directory, c.store))
  }
  if (!id || !revision || !out) throw new Error("Provide id, revision and out")
  const point = { id, revision }
  const row = c.store.lookup(point)
  if (args.action === "reconcile") {
    if (row?.state !== "unknown") throw new Error("Only unresolved outcomes can be reconciled")
    const file = await resolveFile(out, c.directory, "read", c.host)
    const data = await read(file, c.directory)
    const result = await runEngine(c.engine, ["inspect", "--input", "-", "--preview", "0"], data)
    if (result.format !== "png") throw new Error("Reconciliation requires a PNG")
    // A recovered file does not attest the provider's native size or quality.
    c.store.complete(point, file, digest(data), result.width, result.height, true, true)
    return [{ ...point, state: "reconciled", out, review: true }]
  }
  const { data } = await verified(row, c)
  const target = await resolveFile(out, c.directory, "write", c.host)
  await recheckFile(target, c.directory, "write")
  const asset = await writeImage(c.engine, ["save", "--out", target, "--preview", "0"], data)
  return [{ ...point, state: "restored", out: asset.path }]
}

async function plan(
  jobs: Job[],
  labels: string[],
  c: Context,
  route: string,
  limit: number,
  rework?: string,
  retryRejected?: boolean,
) {
  const outputs = new Map<number, Outputs>()
  const rows: Row[] = []
  const todo: Planned[] = []
  const files = new Map<string, { sha: string; bytes: number; transparent: boolean }>()
  for (const [index, job] of jobs.entries()) {
    c.engine.signal?.throwIfAborted()
    try {
      const { id, prompt, parent, size } = job
      const brief = applyBrief(prompt, job)
      const links = job.images?.slice() ?? []
      let parentDigest: string | undefined
      if (parent) {
        const source = c.store.lookup(parent)
        const { file } = await verified(source, c)
        parentDigest = source?.sha
        links.unshift(file)
      }
      if (links.length > 5) throw new Error(`images has ${links.length} references including parent (maximum 5)`)
      const refs = new Map<string, string>()
      const images: string[] = []
      let total = 0
      for (const [refIndex, link] of links.entries()) {
        try {
          const file = await resolveFile(link, c.directory, "read", c.host)
          let cached = files.get(file)
          if (!cached) {
            const bytes = await read(file, c.directory, 12 * 1024 * 1024)
            const info = await runEngine(c.engine, ["inspect", "--input", "-", "--preview", "0"], bytes)
            cached = { sha: digest(bytes), bytes: bytes.length, transparent: info.transparent }
            files.set(file, cached)
          }
          if (!images.length && parentDigest && parentDigest !== cached.sha) throw new Error("Parent image changed")
          total += cached.bytes
          if (total > 24 * 1024 * 1024) throw new Error(`References total ${total} bytes (maximum 25165824)`)
          refs.set(file, cached.sha)
          images.push(file)
        } catch (error) {
          c.engine.signal?.throwIfAborted()
          throw new Error(
            `${parent && refIndex === 0 ? "parent" : `images[${refIndex - Number(!!parent)}]`}. ${error instanceof Error ? error.message : "Unable to read reference"}`,
          )
        }
      }
      if (job.alpha != null && job.background != null && job.alpha !== (job.background === "transparent"))
        throw new Error("alpha conflicts with background")
      if (job.cutout && (!images.length || job.alpha === false || job.background === "opaque"))
        throw new Error("Cutout needs a reference image and transparent output")
      const background = job.cutout
        ? "transparent"
        : (job.background ?? ((job.alpha ?? files.get(images[0])?.transparent) ? "transparent" : "opaque"))
      if (job.referenceRoles && job.referenceRoles.length !== images.length)
        throw new Error(
          `referenceRoles has ${job.referenceRoles.length} entries. Expected ${images.length} including the parent.`,
        )
      const target = await destinations(job, background, c.directory, c.host)
      if (target.list.length) {
        if (!c.convert) throw new Error("Local conversion disabled")
        outputs.set(rows.length, target)
      }
      const out = target.source
      const fingerprint = digest(
        JSON.stringify([
          route,
          job.model ?? "gpt-image-2",
          brief,
          size,
          background,
          parent?.id,
          parent?.revision,
          images.map((f) => refs.get(f)),
          ...(job.nativeSize || job.nativeQuality || job.requireNative
            ? [{ nativeSize: job.nativeSize, nativeQuality: job.nativeQuality, requireNative: job.requireNative }]
            : []),
          ...(rework ? [{ rework }] : []),
        ]),
      )
      const old = c.store.find(id, fingerprint)
      if (old && !(old.state === "rejected" && retryRejected)) {
        const entry = receipt(old, c.directory, c.store)
        if (old.state === "done") {
          try {
            await verified(old, c)
            entry.state = "reused"
          } catch {
            entry.state = "unverified"
          }
        }
        rows.push(entry)
      } else {
        if (todo.length < limit)
          todo.push({ job: { ...job, out, images, background }, index: rows.length, fingerprint, refs })
        rows.push({ id, state: "held" })
      }
    } catch (error) {
      c.engine.signal?.throwIfAborted()
      throw new Error(`${labels[index]}. ${error instanceof Error ? error.message : "Batch preflight failed"}`)
    }
  }
  return { todo, rows, outputs }
}

async function generate(
  imagegen: ImagegenTool,
  args: Input,
  c: Context,
  route: string,
  concurrency: number,
  clock: () => number,
) {
  const { directory, store, host } = c
  const previous = store.progress()
  const manifest = args.manifest ?? (args.action === "resume" ? previous?.file : undefined)
  let source: { file: string; data: Buffer } | undefined
  if (manifest) {
    const file = await resolveFile(manifest, directory, "read", host)
    source = { file, data: await read(file, directory, 16 * 1024 * 1024, `Manifest ${file}`) }
  }
  const selected = segment(args, previous, source)
  const { jobs, progress } = selected
  const dry = args.maxCalls === 0
  const limit = args.localOnly ? 0 : Math.min(args.maxCalls ?? 100, Math.max(0, progress.budget - progress.submitted))
  const controller = new AbortController()
  const signal = c.engine.signal ? AbortSignal.any([c.engine.signal, controller.signal]) : controller.signal
  const active = { ...c, engine: { ...c.engine, signal } }
  // Never overwrite an earlier resume cursor or cumulative budget with an invalid plan.
  const { todo, rows, outputs } = await plan(
    jobs,
    selected.labels,
    active,
    route,
    limit,
    selected.rework,
    args.retryRejected,
  )
  const scheduling = { peak: 0, slowdowns: 0 }
  if (dry || !jobs.length) return { rows, calls: 0, scheduling }
  signal.throwIfAborted()
  store.begin(
    progress,
    jobs.map((job) => job.id),
  )
  const monitor = setInterval(() => {
    try {
      if (store.progress()?.state === "cancelled") controller.abort()
    } catch {
      controller.abort()
    }
  }, 250)
  let calls = 0
  try {
    let cursor = 0
    let stopped = false
    let window = Math.min(concurrency, 3)
    let successes = 0
    let activeRequests = 0
    let baseline = 0
    let recoverAt = 0
    const check = () => store.progress()?.state === "running"
    const worker = async (item: Planned, pilot = false) => {
      const { job, index, refs, fingerprint } = item
      const {
        id,
        parent,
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
      let point: Point | undefined
      let changed = false
      let started = 0
      let received: number | undefined
      try {
        const result = await imagegen.execute(request, directory, signal, {
          ...host,
          vision: false,
          verifyInput(file, bytes) {
            if (refs.get(file) !== digest(bytes)) {
              changed = true
              throw new Error("Reference changed during this batch")
            }
            host.verifyInput?.(file, bytes)
          },
          afterResponse() {
            received = clock()
            host.afterResponse?.()
          },
          beforeSubmit() {
            signal.throwIfAborted()
            if (stopped || point) throw new Error("Batch stopped or duplicate dispatch")
            host.beforeSubmit?.()
            point = store.dispatch(id, fingerprint, parent)
            calls++
            started = clock()
            scheduling.peak = Math.max(scheduling.peak, ++activeRequests)
          },
        })
        // End the service sample before decoding and saving on slower disks.
        const now = received ?? clock()
        const asset = result.attempts.at(-1)
        if (!asset || !point) throw new Error("Missing result or submission receipt")
        const data = await read(result.savedPath, directory)
        const nativeMismatch =
          !!(job.nativeSize || job.nativeQuality || job.requireNative) && result.nativeSatisfied !== true
        const review = Boolean(
          nativeMismatch ||
            asset.issues.length ||
            asset.diagnostics?.blank ||
            asset.diagnostics?.fringe ||
            asset.diagnostics?.clippedEdges.length,
        )
        const details = {
          requestedModel: job.model ?? "gpt-image-2",
          reportedModel: asset.reportedModel,
          requestedSize: job.nativeSize ?? job.size,
          requestedQuality: job.nativeQuality ?? "auto",
          quality: asset.quality,
          outputTokens: asset.outputTokens,
        }
        store.complete(
          point,
          result.savedPath,
          digest(data),
          asset.width,
          asset.height,
          review,
          nativeMismatch,
          details,
        )
        rows[index] = {
          ...point,
          state: "done",
          out: result.savedPath,
          width: asset.width,
          height: asset.height,
          review,
          parent,
          ...details,
          nativeSatisfied: result.nativeSatisfied,
        }
        const elapsed = now - started
        if (!pilot && now >= recoverAt && elapsed > Math.max(500, baseline * 2)) {
          window = Math.max(1, Math.floor(window / 2))
          successes = 0
          scheduling.slowdowns++
          recoverAt = now + Math.min(60_000, Math.max(2000, baseline))
        } else if (!pilot && now >= recoverAt && ++successes >= window) {
          window = Math.min(concurrency, window * 2)
          successes = 0
        }
        baseline = baseline === 0 ? elapsed : 0.85 * baseline + 0.15 * elapsed
      } catch (error) {
        const http = error as { status?: number; retryAfterMs?: number }
        const code = Number(
          http?.status ??
            (error instanceof Error ? /^codex images request failed: (\d{3})\./.exec(error.message)?.[1] : undefined),
        )
        const rejected = [400, 401, 403, 413, 422, 429].includes(code)
        if (!point) {
          // No durable send intent means the adapter never entered fetch.
          rows[index] = {
            id,
            state: signal.aborted ? "cancelled" : changed ? "rejected" : "notSent",
            reason: changed ? "reference changed" : "before submission",
          }
        } else {
          const state = rejected ? "rejected" : "unknown"
          store.failed(point, state)
          rows[index] = { ...point, state, reason: Number.isFinite(code) ? String(code) : undefined }
        }
        if (code === 429) store.cooldown(http?.retryAfterMs)
        if (!point || !rejected || code === 429 || code === 401 || code === 403 || pilot) stopped = true
        window = Math.max(1, Math.floor(window / 2))
        successes = 0
      } finally {
        if (point) activeRequests--
        store.release()
      }
    }
    // Keep a single task per open slot. Wait for every outstanding receipt before
    // releasing the plan, even when a concurrent store write fails.
    const inflight = new Set<Promise<void>>()
    let fatal: unknown
    try {
      while (cursor < todo.length && !stopped && !signal.aborted && check()) {
        if (inflight.size >= window) {
          await Promise.race(inflight)
          continue
        }
        const slot = store.acquire(Math.max(args.startIntervalMs ?? 0, clock() < recoverAt ? 250 : 0))
        if (slot === "limited") {
          for (const job of todo.slice(cursor)) rows[job.index].reason = "cooldown"
          break
        }
        if (slot === "busy") {
          await sleep(125, undefined, { signal }).catch(() => {})
          continue
        }
        const pilot = cursor === 0
        const item = todo[cursor++]
        if (pilot) {
          await worker(item, true)
          continue
        }
        const task = worker(item)
          .catch((err) => {
            stopped = true
            fatal = err
          })
          .finally(() => inflight.delete(task))
        inflight.add(task)
      }
    } finally {
      await Promise.allSettled(inflight)
    }
    if (fatal) throw fatal

    for (const [index, row] of rows.entries()) {
      if (jobs[index].requireNative && row.nativeSatisfied === false)
        row.reason = "native requirement unmet; source retained"
    }
    for (const [index, settings] of outputs) {
      const row = rows[index]
      if (!row.revision || !["done", "reused"].includes(row.state)) continue
      if (jobs[index].requireNative && row.nativeSatisfied === false) continue
      if (signal.aborted || !check()) {
        row.state = "exportPending"
        continue
      }
      try {
        const source = store.lookup({ id: row.id, revision: row.revision })
        if (!source) throw new Error("Missing receipt")
        const { file, data } = await verified(source, active)
        row.source = file
        row.exports = await deliver(settings, data, source.sha, { ...active, read })
        row.out = row.exports.find((item) => item.primary)?.out ?? file
      } catch {
        row.state = "exportPending"
        row.reason = "source retained; retry locally"
      }
    }
    if (signal.aborted || store.progress()?.state === "cancelled")
      for (const row of rows) if (row.state === "held") row.state = "cancelled"
    const firstIncomplete = rows.findIndex((r) => ["held", "cancelled", "notSent", "exportPending"].includes(r.state))
    const position = progress.position + (firstIncomplete < 0 ? rows.length : firstIncomplete)
    const warning =
      rows.some((r) => ["unknown", "rejected", "unverified"].includes(r.state)) || !!store.totals().unknown
    store.finish(
      position,
      signal.aborted ? "cancelled" : position < progress.total ? "pending" : warning ? "review" : "finished",
    )
    return { rows, calls, scheduling }
  } catch (error) {
    store.finish(progress.position, signal.aborted ? "cancelled" : "interrupted")
    throw error
  } finally {
    clearInterval(monitor)
  }
}
function paging(args: Input) {
  const size = args.pageSize ?? (args.action === "overview" ? 16 : 100)
  const page = args.page ?? 1
  return { size, page, start: (page - 1) * size }
}

async function overview(args: Input, c: Context) {
  if (!args.out) throw new Error("Provide a PNG out path for the contact sheet")
  const { size, start } = paging(args)
  const sources = args.select
    ? args.select.slice(start, start + size).map((id) => c.store.latest(id))
    : c.store.overview(size, start)
  if (!sources.length) throw new Error("No completed images for this page")
  const inputs: string[] = []
  const rows: Row[] = []
  const seen: { id: string; sha: string; fingerprint?: string; rgb?: number[] }[] = []
  for (const item of sources) {
    if (!item) throw new Error("A selected ID has no completed image")
    const { file, data } = await verified(item, c)
    inputs.push(file)
    const row = receipt(item, c.directory, c.store)
    const same = seen.find((other) => other.sha === item.sha)
    if (same) {
      row.duplicateOf = same.id
    } else {
      const { diagnostics } = await runEngine(c.engine, ["inspect", "--input", "-", "--preview", "0"], data)
      if (diagnostics) {
        const a = BigInt(`0x${diagnostics.fingerprint}`)
        const close = seen.find(
          (o) =>
            o.fingerprint &&
            o.rgb?.every((value, i) => Math.abs(value - diagnostics.meanRgb[i]) <= 8) &&
            (a ^ BigInt(`0x${o.fingerprint}`)).toString(2).replaceAll("0", "").length <= 4,
        )
        if (close) row.similarTo = close.id
      }
      seen.push({ id: item.id, sha: item.sha, fingerprint: diagnostics?.fingerprint, rgb: diagnostics?.meanRgb })
    }
    rows.push(row)
  }
  const out = await resolveFile(args.out, c.directory, "write", c.host)
  for (const file of inputs) await recheckFile(file, c.directory, "read")
  await recheckFile(out, c.directory, "write")
  const payload = Buffer.from(JSON.stringify({ inputs, out, cols: args.cols, preview: c.host.vision ? 256 : 0 }))
  const result = await writeImage(c.engine, ["contact"], payload)
  return { rows, out: result.path, previews: result.preview ? [{ name: "overview.png", base64: result.preview }] : [] }
}

export function createBatchTool(
  imagegen: ImagegenTool,
  options?: Record<string, unknown>,
  clock: () => number = () => performance.now(),
) {
  return {
    description:
      "Batch generation and edits. Up to 100 inline jobs or a local JSON manifest of up to 10000 jobs in segments. Use maxCalls:0 for preflight. Use run, status, pause, cancel or resume with the same batch name. Never replay unknown submissions. Edit with parent:{id,revision}, review history, restore original PNGs, or reconcile user-confirmed files. Use overview with out for a local contact sheet. localOnly re-exports verified sources without generation.",
    schema,
    async execute(
      input: unknown,
      directory: string,
      signal?: AbortSignal,
      host: HostAccess = {},
    ): Promise<{ message: string; metadata: Record<string, unknown>; previews?: Attachment[] }> {
      signal?.throwIfAborted()
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error(`Invalid batch arguments. ${batchValidation(parsed.error, input)}`)
      const args = parsed.data
      const settings = parseOptions(options)
      const ceiling = settings.concurrency
      const concurrency = Math.min(args.concurrency ?? 3, ceiling)
      const action = args.action ?? "run"
      const root = await fs.realpath(directory)
      const scope = digest(JSON.stringify([root, args.batch]))
      const store = await openStore(scope, options).catch(() => {
        throw new Error(
          "Batch history unavailable. Check node:sqlite support and permissions on the private state directory. No images submitted.",
        )
      })
      try {
        store.recover()
        if (["run", "resume", "restore", "reconcile"].includes(action)) store.claim(ceiling)
        const context: Context = {
          store,
          host: { ...permissionCache(host), vision: host.vision === true && settings.preview !== false },
          directory: root,
          engine: { enginePath: settings.enginePath, signal },
          convert: settings.convert,
        }
        let rows: Row[] = []
        let calls = 0
        let scheduling: { peak: number; slowdowns: number } | undefined
        let out: string | undefined
        let previews: Attachment[] | undefined
        if (action === "pause" || action === "cancel") store.control(action === "pause" ? "paused" : "cancelled")
        else if (action === "run" || action === "resume") {
          const result = await generate(imagegen, args, context, settings.baseURL ?? "direct", concurrency, clock)
          rows = result.rows
          calls = result.calls
          scheduling = result.scheduling
        } else if (action === "overview") {
          const result = await overview(args, context)
          rows = result.rows
          previews = result.previews
          out = result.out
        } else if (action !== "status") rows = await localAction(args, context)
        const { page, size, start } = paging(args)
        const counts: Record<string, number> = {}
        for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1
        const totals = store.totals()
        const warning =
          totals.unknown || rows.some((r) => r.state === "unverified")
            ? " Check files before proceeding. Never automatically repeat unresolved requests."
            : ""
        const visible = action === "run" || action === "resume" ? rows.slice(start, start + size) : rows
        const line = (row: Row) =>
          [
            row.id,
            row.revision ? `r${row.revision}` : "",
            row.state,
            row.reason,
            row.duplicateOf ? `identical to ${row.duplicateOf}` : "",
            row.similarTo ? `possibly similar to ${row.similarTo}` : "",
            row.review ? "review" : "",
            row.parent ? `from ${row.parent.id}/r${row.parent.revision}` : "",
            row.requestedModel ? `requested ${row.requestedModel}, server ${row.reportedModel ?? "not reported"}` : "",
            row.out,
            ...(row.exports?.filter((e) => !e.primary).map((e) => e.out) ?? []),
          ]
            .filter(Boolean)
            .join(" ")
        const resultText = visible.map(line).join("\n")
        const summary =
          resultText.length > 16000
            ? `${resultText.slice(0, 15900)}\nTruncated. Choose smaller pages or inspect metadata.`
            : resultText
        const state = store.progress()
        const progress = state
          ? {
              state: state.state,
              total: state.total,
              position: state.position,
              submitted: state.submitted,
              budget: state.budget,
              manifest: !!state.file,
            }
          : undefined
        const retryAfterMs = store.retryAfterMs()
        const message = [
          `Batch ${args.batch} | ${action} | ${calls} new submission(s) | page ${page}.\n${JSON.stringify(counts)}${warning}`,
          progress
            ? `Plan ${progress.state}, cursor ${progress.position}/${progress.total}, submitted ${progress.submitted}/${progress.budget}.`
            : "",
          action === "status" ? `History totals ${JSON.stringify(totals)}` : "",
          retryAfterMs ? `Shared hold. Wait at least ${retryAfterMs} ms.` : "",
          out ? `Contact sheet ${out} in row order.` : "",
          summary,
        ]
          .filter(Boolean)
          .join("\n")
        return {
          message,
          metadata: {
            batch: args.batch,
            action,
            calls,
            rows: visible,
            counts,
            page,
            pageSize: size,
            totals,
            progress,
            retryAfterMs,
            scheduling,
            ...(out ? { out } : {}),
          },
          ...(previews ? { previews } : {}),
        }
      } finally {
        store.close()
      }
    },
  }
}
