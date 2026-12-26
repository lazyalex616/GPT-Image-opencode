import * as fs from "node:fs/promises"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { batchValidation, type Input, type Job, schema, segment, subscriptionSchema } from "./batch-manifest"
import {
  type Animation,
  classify,
  gifBytes,
  isGif,
  priorReceipt,
  requestIdentity,
  revalidate,
  submitJob,
} from "./batch-media"
import { deliver, destinations, type Outputs } from "./batch-output"
import { correction, reviewSpec } from "./batch-review"
import { type Details, digest, openStore, type Point, type Revision, type Store } from "./batch-store"
import { applyBrief } from "./brief"
import { type EngineOptions, runEngine, writeImage } from "./engine"
import type { ImagegenTool } from "./imagegen"
import { hasProxyHints, parseOptions, unsupportedHints } from "./options"
import { recheckFile, resolveFile } from "./paths"

import type { Attachment, HostAccess } from "./types"

type Context = {
  convert: boolean
  directory: string
  host: HostAccess
  engine: EngineOptions
  store: Store
  animation?: Animation
}
type Planned = { job: Job; fingerprint: string; refs: Map<string, string>; index: number; group: string }
type Row = Details & {
  approval?: string
  recoveryReceiptId?: string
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
  Object.assign(result, store.details(row))
  if (state === "done") {
    const rel = path.relative(directory, file)
    result.out =
      rel.startsWith("..") || path.isAbsolute(rel) ? (isGif(file) ? "[external GIF]" : "[external PNG]") : rel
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
  const data = await read(file, c.directory, isGif(file) ? 64 * 1024 * 1024 : undefined)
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
  const gif = c.store.details(point).format === "gif"
  if (gif !== isGif(out)) throw new Error("Choose the original file type for restoration or reconciliation")
  if (args.action === "reconcile") {
    if (row?.state !== "unknown") throw new Error("Only unresolved outcomes can be reconciled")
    const file = await resolveFile(out, c.directory, "read", c.host)
    const data = await read(file, c.directory, gif ? 64 * 1024 * 1024 : undefined)
    const result = gif
      ? await gifBytes(c.engine, data)
      : await runEngine(c.engine, ["inspect", "--input", "-", "--preview", "0"], data)
    if (result.format !== (gif ? "gif" : "png")) throw new Error("Reconciliation requires the original file type")
    // A recovered file does not attest the provider's native size or quality.
    c.store.complete(
      point,
      file,
      digest(data),
      result.width,
      result.height,
      true,
      true,
      "frames" in result ? { format: "gif", frames: result.frames, durationMs: result.durationMs } : { format: "png" },
    )
    return [{ ...point, state: "reconciled", out, review: true }]
  }
  const { data } = await verified(row, c)
  const target = await resolveFile(out, c.directory, "write", c.host)
  await recheckFile(target, c.directory, "write")
  const asset = gif
    ? await gifBytes(c.engine, data, target)
    : await writeImage(c.engine, ["save", "--out", target, "--preview", "0"], data)
  return [{ ...point, state: "restored", out: asset.path }]
}

async function plan(
  jobs: Job[],
  labels: string[],
  c: Context,
  route: string,
  planKey: string,
  duplicates: Input["duplicatePolicy"],
  rework?: string,
  retryRejected?: boolean,
) {
  const outputs = new Map<number, Outputs>()
  const rows: Row[] = []
  const todo: Planned[] = []
  const blocked = c.store.gates(planKey)
  const holds: { group: string; point: Point }[] = []
  const seen = new Map<string, string>()
  const files = new Map<string, { sha: string; bytes: number; transparent: boolean }>()
  for (const [index, job] of jobs.entries()) {
    c.engine.signal?.throwIfAborted()
    try {
      const { id, prompt, parent } = job
      const gif = isGif(job.out)
      if (gif && !c.animation) throw new Error("Native GIF tool unavailable")
      const brief = applyBrief(gif ? prompt.trim() : prompt, job)
      const links = job.images?.slice() ?? []
      let parentDigest: string | undefined
      let editGif: string | undefined
      if (parent) {
        const source = c.store.lookup(parent)
        const { file } = await verified(source, c)
        parentDigest = source?.sha
        if (isGif(file)) {
          if (!gif || links.length || job.referenceRoles)
            throw new Error("A GIF parent is only supported by GIF edits without additional images or roles")
          editGif = file
        } else links.unshift(file)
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
      const background = gif
        ? (job.background ?? (job.alpha ? "transparent" : "opaque"))
        : job.cutout
          ? "transparent"
          : (job.background ?? ((job.alpha ?? files.get(images[0])?.transparent) ? "transparent" : "opaque"))
      if (job.referenceRoles && job.referenceRoles.length !== images.length)
        throw new Error(
          `referenceRoles has ${job.referenceRoles.length} entries. Expected ${images.length} including the parent.`,
        )
      const target = gif
        ? { source: await resolveFile(job.out, c.directory, "write", c.host), list: [] }
        : await destinations(job, background, c.directory, c.host)
      if (target.list.length) {
        if (!c.convert) throw new Error("Local conversion disabled")
        outputs.set(rows.length, target)
      }
      const out = target.source
      const resolved = {
        ...job,
        out,
        images,
        background: gif && !job.background && job.alpha == null ? undefined : background,
        ...(editGif ? { editGif } : {}),
      }
      const { fingerprints, capability } = requestIdentity(
        job,
        route,
        brief,
        background,
        editGif ? [parentDigest] : images.map((f) => refs.get(f)),
        rework,
      )
      const group = job.requireNative ? capability : gif ? "gif" : "still"
      const old = priorReceipt(c.store, id, fingerprints)
      const duplicateKey = fingerprints[0]
      const duplicateOf =
        seen.get(duplicateKey) ?? (!old && duplicates !== "allow" ? c.store.equivalent(id, fingerprints) : undefined)
      if (duplicateOf && duplicates === "reject")
        throw new Error(`Duplicate request already specified by ${duplicateOf}`)
      if (duplicateOf && duplicates === "skip") {
        rows.push({ id, state: "duplicate", duplicateOf })
        continue
      }
      seen.set(duplicateKey, id)
      if (old && !(old.state === "rejected" && retryRejected)) {
        const entry = receipt(old, c.directory, c.store)
        if (old.state === "done") {
          try {
            const { data } = await verified(old, c)
            if (job.requireNative) {
              entry.nativeSatisfied =
                old.review !== 2 &&
                (await revalidate(
                  resolved,
                  data,
                  { ...c.store.details(old), width: old.width, height: old.height },
                  c.engine,
                ))
              if (!entry.nativeSatisfied) entry.review = true
            }
            entry.state = "reused"
          } catch {
            c.engine.signal?.throwIfAborted()
            entry.state = "unverified"
          }
        }
        if (job.requireNative && (!entry.nativeSatisfied || entry.state !== "reused")) {
          blocked.add(group)
          if (entry.state !== "unverified" && old.state !== "rejected") holds.push({ group, point: old })
        }
        rows.push(entry)
      } else {
        if (route === "direct" && job.requireNative && hasProxyHints(job)) {
          // Legacy strict jobs can still reuse earlier sources, but must never
          // spend quota on a new submission that cannot satisfy their request.
          blocked.add(group)
          rows.push({ id, state: "held", reason: unsupportedHints, review: true })
          continue
        }
        todo.push({ job: resolved, index: rows.length, fingerprint: old?.fingerprint ?? fingerprints[0], refs, group })
        rows.push({ id, state: "held" })
      }
    } catch (error) {
      c.engine.signal?.throwIfAborted()
      throw new Error(`${labels[index]}. ${error instanceof Error ? error.message : "Batch preflight failed"}`)
    }
  }
  return { todo, rows, outputs, blocked, holds }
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
  const revising = args.action === "review"
  const original = revising ? { id: args.id as string, revision: args.revision as number } : undefined
  const selected = revising ? correction(args, previous, store) : segment(args, previous, source)
  const { jobs, progress } = selected
  const dry = args.maxCalls === 0
  const limit = args.localOnly
    ? 0
    : Math.min(
        args.maxCalls ?? 100,
        Math.max(0, progress.budget - progress.submitted),
        selected.autoReview && !store.reviews(progress.sha, "accepted", 1).length ? 1 : 100,
      )
  const controller = new AbortController()
  const signal = c.engine.signal ? AbortSignal.any([c.engine.signal, controller.signal]) : controller.signal
  const active = { ...c, engine: { ...c.engine, signal } }
  // Never overwrite an earlier resume cursor or cumulative budget with an invalid plan.
  const { todo, rows, outputs, blocked, holds } = await plan(
    jobs,
    selected.labels,
    active,
    route,
    progress.sha,
    selected.duplicatePolicy,
    selected.rework,
    args.retryRejected,
  )
  const scheduling = { peak: 0, slowdowns: 0, pilots: 0, heldGroups: blocked.size, estimatedRemainingMs: 0, settled: 0 }
  if (!revising && selected.autoReview && !dry) {
    for (const [i, row] of rows.entries())
      if (row.state === "reused" && row.revision)
        store.track({ id: row.id, revision: row.revision }, { plan: progress.sha, spec: reviewSpec(jobs[i]) })
    if (store.reviews(progress.sha, "pending", 1).length) {
      store.begin({ ...progress, state: "awaiting_review" }, [])
      return { rows, calls: 0, scheduling }
    }
  }
  const pilots = new Map<string, Planned>()
  for (const item of todo) if (!pilots.has(item.group)) pilots.set(item.group, item)
  // Check each distinct capability before spending on the remaining images.
  const queue = [...pilots.values(), ...todo.filter((item) => pilots.get(item.group) !== item)]
  for (const item of queue) if (blocked.has(item.group)) rows[item.index].reason = "strict pilot hold"
  if (dry || !jobs.length) return { rows, calls: 0, scheduling }
  signal.throwIfAborted()
  store.begin(
    progress,
    jobs.map((job) => job.id),
  )
  for (const hold of holds) store.hold({ plan: progress.sha, capability: hold.group }, hold.point)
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
    let reserved = 0
    let stopped = false
    let window = Math.min(concurrency, 3)
    let successes = 0
    let activeRequests = 0
    let baseline = 0
    let recoverAt = 0
    const check = () => store.progress()?.state === "running"
    const update = () => {
      const remaining =
        Math.min(Math.max(0, limit - calls), queue.slice(cursor).filter((q) => !blocked.has(q.group)).length) +
        activeRequests
      scheduling.estimatedRemainingMs = Math.ceil((remaining / Math.max(window, 1)) * baseline)
      scheduling.heldGroups = blocked.size
      const eta =
        baseline && remaining
          ? ` ETA about ${Math.ceil(scheduling.estimatedRemainingMs / 1000)} s for this segment.`
          : ""
      try {
        Promise.resolve(
          host.onProgress?.(
            `Segment: ${scheduling.settled} settled, ${activeRequests} active, ${calls}/${limit} submissions.${eta}`,
          ),
        ).catch(() => {})
      } catch {}
      // Limit writes to the progress cache. Submission receipts are separate.
      if (scheduling.settled === 1 || scheduling.settled % 5 === 0 || remaining === 0)
        store.metrics(progress.config, {
          settled: scheduling.settled,
          estimatedRemainingMs: scheduling.estimatedRemainingMs,
          peak: scheduling.peak,
        })
    }
    const worker = async (item: Planned, pilot = false) => {
      const { job, index, refs, fingerprint, group } = item
      const { id, parent } = job
      const gif = isGif(job.out)
      const gate = job.requireNative ? { plan: progress.sha, capability: group } : undefined
      let point: Point | undefined
      let changed = false
      let started = 0
      let received: number | undefined
      try {
        const result = await submitJob(job, imagegen, c.animation, directory, signal, {
          ...host,
          priority: selected.priority,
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
            if (stopped || blocked.has(group) || point) throw new Error("Batch stopped or duplicate dispatch")
            host.beforeSubmit?.()
            point = store.dispatch(id, fingerprint, parent, gate, gif, original)
            calls++
            started = clock()
            scheduling.peak = Math.max(scheduling.peak, ++activeRequests)
          },
        })
        // End the service sample before decoding and saving on slower disks.
        const now = received ?? clock()
        if (!point) throw new Error("Missing submission receipt")
        const data = await read(result.file, directory, gif ? 64 * 1024 * 1024 : undefined)
        const nativeMismatch = !!(gif || job.nativeSize || job.nativeQuality || job.requireNative) && !result.satisfied
        const review = result.review || nativeMismatch
        if (gate && nativeMismatch) blocked.add(group)
        store.complete(
          point,
          result.file,
          digest(data),
          result.width,
          result.height,
          review,
          nativeMismatch,
          result.details,
          selected.autoReview ? { plan: progress.sha, spec: reviewSpec(job), original } : undefined,
        )
        rows[index] = {
          ...point,
          state: "done",
          out: result.file,
          width: result.width,
          height: result.height,
          review,
          parent,
          ...result.details,
          nativeSatisfied: result.satisfied,
          ...(route === "direct" && hasProxyHints(job) ? { reason: `${unsupportedHints} Legacy hints omitted.` } : {}),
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
        const failure = classify(error, point)
        const { kind, status: code, refused: rejected } = failure
        if (!point) {
          // No durable send intent means the adapter never entered fetch.
          rows[index] = {
            id,
            state: signal.aborted ? "cancelled" : changed ? "rejected" : "notSent",
            reason: changed ? "reference changed" : "before submission",
            failureKind: kind,
          }
        } else {
          const state = rejected ? "rejected" : "unknown"
          store.failed(point, state, kind)
          const receipt = (error as { receiptId?: unknown })?.receiptId
          rows[index] = {
            ...point,
            state,
            reason: code ? String(code) : undefined,
            failureKind: kind,
            ...(typeof receipt === "string" && /^[a-f\d]{8}-[a-f\d-]{27}$/i.test(receipt)
              ? { recoveryReceiptId: receipt }
              : {}),
          }
        }
        if (failure.hold) store.cooldown(failure.wait)
        if (gate && pilot) blocked.add(group)
        if (!point || !rejected || failure.hold || kind === "auth" || (pilot && !gate)) stopped = true
        window = Math.max(1, Math.floor(window / 2))
        successes = 0
      } finally {
        if (point) activeRequests--
        store.release()
        scheduling.settled++
        update()
      }
    }
    // Keep a single task per open slot. Wait for every outstanding receipt before
    // releasing the plan, even when a concurrent store write fails.
    const inflight = new Set<Promise<void>>()
    let fatal: unknown
    try {
      while (cursor < queue.length && reserved < limit && !stopped && !signal.aborted && check()) {
        const item = queue[cursor]
        if (blocked.has(item.group)) {
          cursor++
          continue
        }
        if (inflight.size >= window) {
          await Promise.race(inflight)
          continue
        }
        const slot = store.acquire(Math.max(args.startIntervalMs ?? 0, clock() < recoverAt ? 250 : 0))
        if (slot === "limited") {
          for (const job of queue.slice(cursor)) rows[job.index].reason = "cooldown"
          break
        }
        if (slot === "busy") {
          await sleep(125, undefined, { signal }).catch(() => {})
          continue
        }
        cursor++
        reserved++
        if (pilots.get(item.group) === item) {
          scheduling.pilots++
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
    for (const item of queue) {
      const row = rows[item.index]
      if (blocked.has(item.group) && row.state === "held") row.reason ??= "strict pilot hold"
    }
    scheduling.estimatedRemainingMs = 0
    scheduling.heldGroups = blocked.size
    store.metrics(progress.config, { ...scheduling })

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
    const firstIncomplete = rows.findIndex(
      (r) =>
        r.reason !== "strict pilot hold" &&
        r.reason !== unsupportedHints &&
        ["held", "cancelled", "notSent", "exportPending"].includes(r.state),
    )
    const position = revising
      ? progress.position
      : progress.position + (firstIncomplete < 0 ? rows.length : firstIncomplete)
    const warning =
      blocked.size > 0 ||
      rows.some((r) => ["unknown", "rejected", "unverified"].includes(r.state)) ||
      !!store.totals().unknown
    store.finish(
      position,
      signal.aborted
        ? "cancelled"
        : selected.autoReview && store.reviews(progress.sha, "pending", 1).length
          ? "awaiting_review"
          : position < progress.total
            ? "pending"
            : warning
              ? "review"
              : "finished",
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
  if (!args.out || isGif(args.out)) throw new Error("Provide a PNG out path for the contact sheet")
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
    if (isGif(item.file)) throw new Error("Contact sheets require static images. Review GIFs individually.")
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
  animation?: Animation,
) {
  return {
    description:
      "Batch still images and native GIFs. Use aspectRatio for still composition. Resolution and file conversion are local. Set .gif with optional frame_count and frame_duration_ms. Require native capabilities to stop mismatched groups. Up to 100 inline jobs or a local JSON manifest of up to 10000 jobs in segments. Use maxCalls:0 for preflight. Use run, status, pause, cancel or resume with the same batch name. Never replay unknown submissions. Edit with parent:{id,revision}, review history, restore original PNGs or GIFs, or reconcile user-confirmed files. Use overview with out for a local contact sheet. With autoReview inspect each sample, then use action review with id, revision and decision accept or revise. Revise also needs feedback and maxCalls:1. localOnly re-exports verified sources without generation.",
    schema: options?.baseURL ? schema : subscriptionSchema,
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
      const batchDefault = settings.profile === "adaptive" || settings.profile === "performance" ? ceiling : 3
      const concurrency = Math.min(args.concurrency ?? batchDefault, ceiling)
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
        if (["run", "resume", "restore", "reconcile", "review"].includes(action)) store.claim(ceiling)
        const context: Context = {
          store,
          animation,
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
        else if (action === "run" || action === "resume" || (action === "review" && args.decision === "revise")) {
          const result = await generate(imagegen, args, context, settings.baseURL ?? "direct", concurrency, clock)
          rows = result.rows
          calls = result.calls
          scheduling = result.scheduling
        } else if (action === "review") {
          const state = store.progress()
          if (!state) throw new Error("No active review")
          if (args.decision === "accept") {
            if (!args.id || !args.revision) throw new Error("Choose an ID and revision")
            const point = { id: args.id, revision: args.revision }
            await verified(store.lookup(point), context)
            store.accept(state.sha, point)
            rows = [{ ...point, state: "accepted" }]
          } else {
            const { size, start } = paging(args)
            for (const approval of store.reviews(state.sha, "pending", size, start)) {
              const asset = store.lookup(approval)
              if (asset) rows.push(receipt(asset, root, store))
            }
          }
        } else if (action === "overview") {
          const result = await overview(args, context)
          rows = result.rows
          previews = result.previews
          out = result.out
        } else if (action !== "status") rows = await localAction(args, context)
        const state = store.progress()
        if (state && JSON.parse(state.config).autoReview) {
          for (const row of rows)
            if (row.revision) row.approval = store.approval(state.sha, { id: row.id, revision: row.revision })?.state
        }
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
            row.approval,
            row.recoveryReceiptId ? `recovery receipt ${row.recoveryReceiptId}` : "",
            row.reason,
            row.failureKind,
            row.frames ? `${row.frames} frames / ${row.durationMs} ms` : "",
            row.sampledReferences ? `edited from ${row.sampledReferences} sampled stills` : "",
            row.duplicateOf
              ? `${row.state === "duplicate" ? "same request as" : "identical to"} ${row.duplicateOf}`
              : "",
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
        const progress = state
          ? {
              state: state.state,
              total: state.total,
              position: state.position,
              submitted: state.submitted,
              budget: state.budget,
              manifest: !!state.file,
              metrics: JSON.parse(state.config).metrics,
            }
          : undefined
        const retryAfterMs = store.retryAfterMs()
        const message = [
          `Batch ${args.batch} | ${action} | ${calls} new submission(s) | page ${page}.\n${JSON.stringify(counts)}${warning}`,
          progress
            ? `Plan ${progress.state}, cursor ${progress.position}/${progress.total}, submitted ${progress.submitted}/${progress.budget}.`
            : "",
          action === "status" && progress?.metrics ? `Current segment ${JSON.stringify(progress.metrics)}` : "",
          action === "status" ? `History totals ${JSON.stringify(totals)}` : "",
          state?.state === "awaiting_review"
            ? "Inspect original assets. Use action review to list pending images. Accept or revise per ID and revision. No automatic correction."
            : "",
          totals.unknown ? "For unresolved requests check gpt_image_review history before retrying." : "",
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
