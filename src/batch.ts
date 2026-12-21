import * as fs from "node:fs/promises"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import { digest, openStore, type Point, type Revision, type Store } from "./batch-store"
import { type EngineOptions, runEngine, writeImage } from "./engine"
import type { ImagegenTool } from "./imagegen"
import { filePath, modelHint, parseOptions } from "./options"
import { recheckFile, resolveFile } from "./paths"
import { IMAGE_SIZES, type ImageSize } from "./size"
import type { HostAccess } from "./types"

const name = z.string().regex(/^[\p{L}\p{N}._-]{1,64}$/u)
const revision = z.int().min(1)
const png = filePath.regex(/\.png$/i)
const jobSchema = z.strictObject({
  id: name.describe("Stable asset ID within this batch. Keep the ID when editing."),
  prompt: z
    .string()
    .max(32000)
    .refine((s) => !!s.trim()),
  out: png,
  model: modelHint,
  size: z.enum(Object.keys(IMAGE_SIZES) as [ImageSize, ...ImageSize[]]),
  background: z.enum(["opaque", "transparent"]).optional(),
  images: z.array(filePath).max(5).optional(),
  parent: z
    .strictObject({ id: name, revision })
    .optional()
    .describe("Previously completed revision in this batch. Added as the first edit reference."),
})
const schema = z.strictObject({
  batch: name.describe("Stable local batch name. Never include secrets."),
  action: z
    .enum(["run", "history", "restore", "reconcile"])
    .optional()
    .describe(
      "Default run. History lists up to 100 receipts. Restore exports an old PNG. Reconcile attaches a confirmed output to an unknown request.",
    ),
  jobs: z.array(jobSchema).min(1).max(100).optional(),
  concurrency: z.int().min(1).max(8).optional(),
  maxCalls: z.int().min(0).max(100).optional().describe("Maximum new requests. Zero for a dry run."),
  retryRejected: z.boolean().optional().describe("Explicitly retry confirmed rejections only, never unknown outcomes."),
  id: name.optional(),
  revision: revision.optional(),
  before: revision.optional().describe("For history of a specific ID, show revisions earlier than this number."),
  out: png.optional().describe("Restore destination, or existing verified PNG for user-approved reconciliation."),
})
type Job = z.infer<typeof jobSchema>
type Input = z.infer<typeof schema>
type Context = { directory: string; host: HostAccess; engine: EngineOptions; store: Store }
type Planned = { job: Job; fingerprint: string; refs: Map<string, string>; index: number }
type Row = {
  id: string
  revision?: number
  state: string
  out?: string
  parent?: Point
  reason?: string
  requestedModel?: string
  reportedModel?: string
  width?: number
  height?: number
  review?: boolean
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

async function read(file: string, directory: string, limit = 32 * 1024 * 1024) {
  await recheckFile(file, directory, "read")
  const handle = await fs.open(file, "r")
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error("Image exceeds file limits")
    const buf = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buf, offset, stat.size - offset, offset)
      if (!bytesRead) throw new Error("Image file changed")
      offset += bytesRead
    }
    return buf
  } finally {
    await handle.close()
  }
}

function receipt(row: Revision, directory: string): Row {
  const { id, revision, state, file, width, height, parent, review } = row
  const result: Row = { id, revision, state }
  if (parent) result.parent = JSON.parse(parent) as Point
  if (state === "done") {
    const rel = path.relative(directory, file)
    result.out = rel.startsWith("..") || path.isAbsolute(rel) ? "[external PNG]" : rel
    result.width = width
    result.height = height
    result.review = Boolean(review)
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
    return c.store.history(id, before).map((row) => receipt(row, c.directory))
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
    c.store.complete(point, file, digest(data), result.width, result.height, true)
    return [{ ...point, state: "reconciled", out, review: true }]
  }
  const { data } = await verified(row, c)
  const target = await resolveFile(out, c.directory, "write", c.host)
  await recheckFile(target, c.directory, "write")
  const asset = await writeImage(c.engine, ["save", "--out", target, "--preview", "0"], data)
  return [{ ...point, state: "restored", out: asset.path }]
}

async function plan(args: Input, c: Context, route: string) {
  const jobs = args.jobs
  if (!jobs || new Set(jobs.map((job) => job.id)).size !== jobs.length)
    throw new Error("Provide 1–100 jobs with distinct IDs")
  const rows: Row[] = []
  const todo: Planned[] = []
  const files = new Map<string, { sha: string; bytes: number; transparent: boolean }>()
  for (const job of jobs) {
    c.engine.signal?.throwIfAborted()
    const { id, prompt, parent, size } = job
    const links = job.images?.slice() ?? []
    let parentDigest: string | undefined
    if (parent) {
      const source = c.store.lookup(parent)
      const { file } = await verified(source, c)
      parentDigest = source?.sha
      links.unshift(file)
    }
    if (links.length > 5) throw new Error("At most five references including parent")
    const refs = new Map<string, string>()
    const images: string[] = []
    let total = 0
    for (const link of links) {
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
      if (total > 24 * 1024 * 1024) throw new Error("Reference inputs exceed 24 MiB")
      refs.set(file, cached.sha)
      images.push(file)
    }
    const out = await resolveFile(job.out, c.directory, "write", c.host)
    const background = job.background ?? (files.get(images[0])?.transparent ? "transparent" : "opaque")
    const fingerprint = digest(
      JSON.stringify([
        route,
        job.model ?? "gpt-image-2",
        prompt,
        size,
        background,
        parent?.id,
        parent?.revision,
        images.map((f) => refs.get(f)),
      ]),
    )
    const old = c.store.find(id, fingerprint)
    if (old && !(old.state === "rejected" && args.retryRejected)) {
      const entry = receipt(old, c.directory)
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
      if (todo.length < (args.maxCalls ?? jobs.length))
        todo.push({ job: { ...job, out, images, background }, index: rows.length, fingerprint, refs })
      rows.push({ id, state: "held" })
    }
  }
  return { todo, rows }
}

async function generate(imagegen: ImagegenTool, args: Input, c: Context, route: string, concurrency: number) {
  const { todo, rows } = await plan(args, c, route)
  const {
    store,
    directory,
    host,
    engine: { signal },
  } = c
  let cursor = 0
  let calls = 0
  let stopped = false
  async function worker(pilot = false) {
    try {
      while (!stopped && !signal?.aborted && cursor < todo.length) {
        const slot = store.acquire()
        if (slot === "limited") {
          for (const job of todo.slice(cursor)) rows[job.index].reason = "cooldown"
          stopped = true
          return
        }
        if (slot === "busy") {
          await sleep(125, undefined, { signal }).catch(() => {})
          continue
        }
        try {
          const { job, index, refs, fingerprint } = todo[cursor++]
          const { id, parent, ...request } = job
          const point = store.start(id, fingerprint, parent)
          calls++
          let changed = false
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
            })
            const asset = result.attempts.at(-1)
            if (!asset) throw new Error("Missing result")
            const data = await read(result.savedPath, directory)
            const review = Boolean(asset.issues.length)
            store.complete(point, result.savedPath, digest(data), asset.width, asset.height, review)
            rows[index] = {
              ...point,
              state: "done",
              out: result.savedPath,
              width: asset.width,
              height: asset.height,
              review,
              parent,
              requestedModel: asset.requestedModel,
              reportedModel: asset.reportedModel,
            }
          } catch (error) {
            const code =
              error instanceof Error
                ? /^codex images request failed: (400|401|403|413|422|429)\./.exec(error.message)?.[1]
                : undefined
            const state = code || changed ? "rejected" : "unknown"
            store.failed(point, state)
            rows[index] = { ...point, state, reason: changed ? "reference changed" : code }
            if (code === "429") store.cooldown()
            if (!code || code === "429" || code === "401" || code === "403" || pilot) stopped = true
          }
        } finally {
          store.release()
        }
        if (pilot) return
      }
    } catch (e) {
      stopped = true
      throw e
    }
  }
  if (todo.length) await worker(true)
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, todo.length - cursor) }, () => worker()),
  )
  for (const entry of settled) if (entry.status === "rejected") throw entry.reason
  if (signal?.aborted) for (const row of rows) if (row.state === "held") row.state = "cancelled"
  return { rows, calls }
}

export function createBatchTool(imagegen: ImagegenTool, options?: Record<string, unknown>) {
  return {
    description:
      "Generate or edit 1–100 PNGs. Use stable batch and job IDs, a pilot and bounded concurrency. Repeat the same run to resume. Never automatically replace an unknown job. Inspect history by ID, edit with parent:{id,revision}, restore to a new out without a new request. Use reconcile only with a user-confirmed existing PNG after interruption. maxCalls:0 previews the plan. No automatic quality retries.",
    schema,
    async execute(
      input: unknown,
      directory: string,
      signal?: AbortSignal,
      host: HostAccess = {},
    ): Promise<{ message: string; metadata: Record<string, unknown> }> {
      signal?.throwIfAborted()
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error("Invalid batch arguments. Check action, IDs, image sizes and PNG paths.")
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
        if (action !== "history") store.claim(ceiling)
        const context = {
          store,
          host: permissionCache(host),
          directory: root,
          engine: { enginePath: settings.enginePath, signal },
        }
        const { rows, calls } =
          action === "run"
            ? await generate(imagegen, args, context, settings.baseURL ?? "direct", concurrency)
            : { rows: await localAction(args, context), calls: 0 }
        const summary = rows
          .map((row) =>
            [
              row.id,
              row.revision ? `r${row.revision}` : "",
              row.state,
              row.reason,
              row.review ? "review" : "",
              row.parent ? `from ${row.parent.id}/r${row.parent.revision}` : "",
              row.requestedModel
                ? `requested ${row.requestedModel}, server ${row.reportedModel ?? "not reported"}`
                : "",
              row.out,
            ]
              .filter(Boolean)
              .join(" "),
          )
          .join("\n")
        const warning = rows.some((row) => row.state === "unknown" || row.state === "unverified")
          ? " Check the files. Never automatically repeat unresolved requests."
          : ""
        return {
          message: `Batch ${args.batch} | ${action} | ${calls} new attempt(s).${warning}\n${summary}`.trim(),
          metadata: { batch: args.batch, action, calls, rows },
        }
      } finally {
        store.close()
      }
    },
  }
}
