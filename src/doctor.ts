import { createHash } from "node:crypto"
import { constants, createReadStream } from "node:fs"
import { access, lstat, stat, statfs } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { PROMPT_LIMIT } from "./brief"
import { invoke } from "./engine"
import { journal, stateDir } from "./journal"
import { modelHint, nativeFields, type parseOptions } from "./options"
import { decodeStatus, type ImageQueue, resourceStatus } from "./queue"
import { aspectRatio, IMAGE_SIZES } from "./size"
import type { Attachment, LoadOpenAIAuth } from "./types"

type Config = ReturnType<typeof parseOptions>
type Mode = "health" | "capabilities" | "history"
type Entry = Record<string, unknown>
declare const __GPT_IMAGE_SUMS__: Record<string, string>
const expectedVersion = "0.7.0"
const executableName = process.platform === "win32" ? "gpt-image.exe" : "gpt-image"
const models = modelHint.unwrap().unwrap().options
const qualities = nativeFields.nativeQuality.unwrap().options
const formats = ["png", "jpeg", "webp", "svg", "gif"]
const backgrounds = ["opaque", "transparent"]
const complexity = ["low", "medium", "high"]
const states = [
  "waiting",
  "reserved",
  "submitted",
  "writing",
  "recovering",
  "recoverable",
  "unknown",
  "not_sent",
  "saved",
  "rejected",
]
const kinds = ["still", "edit", "gif"]
const receiptId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const parameters = (proxy: boolean) => ({
  promptCharacters: PROMPT_LIMIT,
  images: { max: 5, maxMiB: 12, totalMiB: 24, formats: ["png", "jpeg", "webp"] },
  aspectRatio: aspectRatio.description,
  ...(proxy && {
    model: models,
    size: IMAGE_SIZES,
    nativeSize: { multipleOf: 16, maxEdge: 3840, minPixels: 655360, maxPixels: 8294400, maxAspectRatio: 3 },
    nativeQuality: qualities,
    complexity,
  }),
  nativeFormats: ["png", "gif"],
  experimental: {
    ...(proxy && { probe: { format: "svg", note: "Manual probe only. A PNG response does not verify SVG." } }),
    edits: {
      oneOf: ["mask", "markup"],
      guideMode: ["reference", "native"],
      format: "png",
      match: "first image dimensions",
      note: "A mask requires transparent pixels. Visual confirmation is required.",
    },
  },
  background: backgrounds,
  continuation: {
    keepEditContext: true,
    continueFrom: "receiptId",
    originalPNG: "required as the first image, same connection and project",
  },
  requireNative: [true, false],
  gif: {
    editGif: "2–3 sampled PNG references",
    frame_count: [2, 16],
    frame_duration_ms: [20, 2000],
    ...(proxy && { nativeSizeEdge: [16, 2048] }),
  },
  localDelivery: { formats: ["png", "jpeg", "webp"], maxEdge: 16383, maxPixels: 16777216, export_quality: [1, 100] },
})

function allowed(value: unknown, choices: readonly string[]) {
  return typeof value === "string" && choices.includes(value) ? value : undefined
}
function positive(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}
function size(value: unknown) {
  return typeof value === "string" && /^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(value) ? value : undefined
}

// Omit arbitrary provider metadata, filenames, prompts, credential identifiers
// and upstream errors. Only the local attempt ID is needed for recovery.
function receipt(row: Entry) {
  const d: Entry = row.details && typeof row.details === "object" ? (row.details as Entry) : {}
  const saved = row.state === "saved"
  const measuredSize = positive(d.width) && positive(d.height) ? size(`${d.width}x${d.height}`) : undefined
  const measuredFormat = allowed(d.format, formats)
  const conflict =
    d.metadataConflict === true ||
    !!(measuredSize && size(d.reportedSize) && measuredSize !== d.reportedSize) ||
    !!(measuredFormat && allowed(d.reportedFormat, formats) && measuredFormat !== d.reportedFormat)
  const requested = {
    model: allowed(d.requestedModel, models),
    size: size(d.requestedSize),
    quality: allowed(d.requestedQuality, qualities),
    format: allowed(d.requestedFormat, formats),
    background: allowed(d.requestedBackground, backgrounds),
    frames: positive(d.requestedFrames),
    durationMs: positive(d.requestedDurationMs),
    complexity: allowed(d.requestedComplexity, complexity),
  }
  const reported = {
    model:
      typeof d.reportedModel === "string" && /^gpt-image-[a-z0-9.-]{1,64}$/.test(d.reportedModel)
        ? d.reportedModel
        : undefined,
    quality: allowed(d.quality, qualities),
    size: size(d.reportedSize),
    format: allowed(d.reportedFormat, formats),
    background: allowed(d.reportedBackground, backgrounds),
    conflict,
  }
  const actual = {
    size: measuredSize,
    format: measuredFormat,
    bytes: positive(d.bytes),
    background: typeof d.transparent === "boolean" ? (d.transparent ? "transparent" : "opaque") : undefined,
    frames: positive(d.frames),
    durationMs: positive(d.durationMs),
  }
  const observed = {
    ...actual,
    model: conflict ? undefined : reported.model,
    quality: conflict ? undefined : reported.quality,
    complexity: undefined,
  }
  const verification: Record<string, string> = {}
  for (const key of Object.keys(requested) as (keyof typeof requested)[]) {
    if (requested[key] === undefined) continue
    verification[key] =
      !saved || observed[key] === undefined ? "unconfirmed" : observed[key] === requested[key] ? "verified" : "mismatch"
  }
  return {
    receiptId: typeof row.id === "string" && receiptId.test(row.id) ? row.id : undefined,
    kind: allowed(row.kind, kinds),
    state: allowed(row.state, states),
    failure: allowed(row.problem, [
      "network",
      "timeout",
      "auth",
      "invalid_request",
      "response",
      "quota",
      "rate_limit",
      "server",
      "unconfirmed",
      "cancelled",
      "save",
    ]),
    nextStep:
      row.state === "recoverable"
        ? "Run recover with receiptId and a new output path"
        : row.state === "unknown"
          ? "Check files and history. Never repeat automatically"
          : row.problem === "auth"
            ? "Check the active ChatGPT sign-in method"
            : row.problem === "invalid_request"
              ? "Check requested options and input images"
              : undefined,
    issued: positive(row.issued),
    updated: positive(row.updated),
    guide: allowed(d.guide, ["mask", "markup"]),
    shape: size(d.shape) ?? aspectRatio.safeParse(d.shape).data,
    requested,
    reported,
    actual,
    verification,
  }
}

async function disk(path: string, requiredMiB: number) {
  try {
    const fs = await statfs(path, { bigint: true })
    if (fs.blocks > 0n && fs.bsize > 0n) {
      const availableBytes = Number(fs.bsize * fs.bavail)
      return { availableBytes, requiredMiB, sufficient: availableBytes >= requiredMiB * 1024 * 1024 }
    }
  } catch {
    /* Unavailable volume information is not proof of a full disk. */
  }
  return { availableBytes: null, requiredMiB, sufficient: null }
}

async function executable(file?: string) {
  if (!file) return "not_configured"
  try {
    if (!(await stat(file)).isFile()) return "unavailable"
    await access(file, constants.X_OK)
    return "accessible"
  } catch {
    return "unavailable"
  }
}

// Build-time digests are embedded in the JS bundle. Always open known files,
// never filenames supplied by a manifest or provider.
export async function verifyInstall(root: string, sums: Record<string, string> | undefined, signal?: AbortSignal) {
  async function check(name: string) {
    signal?.throwIfAborted()
    if (!sums) return "not_bundled"
    const expected = sums[name]
    if (!expected || !/^[0-9a-f]{64}$/.test(expected)) return "unavailable"
    try {
      const path = join(root, name)
      const file = await lstat(path)
      if (!file.isFile() || file.size > 256 * 1024 * 1024) return "unavailable"
      const digest = createHash("sha256")
      for await (const chunk of createReadStream(path, { signal })) digest.update(chunk)
      return digest.digest("hex") === expected ? "matched" : "mismatch"
    } catch {
      signal?.throwIfAborted()
      return "unavailable"
    }
  }
  const [rust, extension] = await Promise.all([check(executableName), check("sprite_gif.py")])
  return { rust, extension }
}

async function engine(cfg: Config, signal?: AbortSignal) {
  const sums = typeof __GPT_IMAGE_SUMS__ === "undefined" ? undefined : __GPT_IMAGE_SUMS__
  const integrity = await verifyInstall(dirname(fileURLToPath(import.meta.url)), sums, signal)
  const external = Boolean(cfg.enginePath || process.env.GPT_IMAGE_BIN)
  const source = external ? "external" : "bundled"
  if (!external && sums && integrity.rust !== "matched") {
    return { expected: expectedVersion, version: null, status: "not_executed", source, integrity }
  }
  let version: string | undefined
  try {
    const answer = await invoke({ enginePath: cfg.enginePath, signal }, ["--version"])
    version = /^gpt-image (\d+\.\d+\.\d+)$/.exec(answer.trim())?.[1]
  } catch {
    signal?.throwIfAborted()
  }
  return {
    expected: expectedVersion,
    source,
    integrity,
    version: version ?? null,
    status: !version ? "unavailable" : version === expectedVersion ? "matched" : "mismatch",
  }
}

async function login(cfg: Config, auth?: LoadOpenAIAuth, signal?: AbortSignal) {
  if (cfg.baseURL) return "proxy"
  if (!auth) return "not_checked"
  const deadline = AbortSignal.timeout(5000)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    stop.throwIfAborted()
    const result = await new Promise<Awaited<ReturnType<LoadOpenAIAuth>>>((resolve, reject) => {
      const cancel = () => reject(stop.reason)
      stop.addEventListener("abort", cancel, { once: true })
      Promise.resolve()
        .then(auth)
        .then(resolve, reject)
        .finally(() => stop.removeEventListener("abort", cancel))
    })
    return result?.type === "oauth" && typeof result.access === "string" && result.access.trim()
      ? "configured"
      : "missing"
  } catch {
    signal?.throwIfAborted()
    return "unavailable"
  }
}

async function readJournal(mode: Mode, cfg: Config, directory: string, limit: number) {
  try {
    const db = await journal(cfg, directory)
    try {
      const { counts, hold, recoverableIds } = db.status()
      const status = {
        recoverableIds: recoverableIds.filter((id) => receiptId.test(id)),
        counts: Object.fromEntries(Object.entries(counts).filter(([key]) => states.includes(key))),
        ...(hold
          ? {
              hold: {
                resetAt: positive(hold.resetAt),
                resetLocal: hold.resetLocal,
                resetBeijing: hold.resetBeijing,
                cause: allowed(hold.cause, ["rate_limit", "quota", "auth", "server", "network", "timeout"]),
              },
            }
          : {}),
      }
      const rows = mode === "health" ? [] : db.history(mode === "history" ? limit : 500).map(receipt)
      return { status, rows }
    } finally {
      db.close()
    }
  } catch {
    if (mode === "history")
      throw new Error("Request history unavailable. Check the local journal and project permissions.")
    return { status: null, rows: [] }
  }
}

export async function doctor(
  mode: Mode,
  cfg: Config,
  directory: string,
  queue: ImageQueue,
  signal?: AbortSignal,
  auth?: LoadOpenAIAuth,
  limit = 20,
): Promise<{ message: string; metadata: Record<string, unknown>; previews: Attachment[] }> {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("History limit must be an integer from 1 to 100")
  const { status, rows } = await readJournal(mode, cfg, directory, limit)
  signal?.throwIfAborted()
  const metadata: Entry = { mode, route: cfg.baseURL ? "proxy" : "subscription", journal: status }
  if (mode === "health") {
    const [rust, project, storage, python, ffmpeg, oauth] = await Promise.all([
      engine(cfg, signal),
      disk(directory, 32),
      disk(stateDir(cfg), 68),
      executable(cfg.pythonPath),
      executable(cfg.ffmpegPath),
      login(cfg, auth, signal),
    ])
    Object.assign(metadata, {
      engine: rust,
      login: oauth,
      processors: availableParallelism(),
      resources: resourceStatus(cfg),
      queue: queue.status(),
      decoders: decodeStatus(),
      disk: { project, storage },
      optional: { python, ffmpeg, dependencies: "not_checked" },
      note: "Login checks only credential presence. Optional executable checks do not load packages or codecs.",
    })
  } else if (mode === "capabilities") {
    const recent = rows.filter((row) => row.state === "saved").slice(0, limit)
    const unique = (values: (string | undefined)[]) => [
      ...new Set(values.filter((item): item is string => item !== undefined)),
    ]
    const consistent = recent.filter((row) => !row.reported.conflict)
    Object.assign(metadata, {
      parameters: parameters(!!cfg.baseURL),
      observed: {
        saved: recent.length,
        sizes: unique(recent.map((row) => row.actual.size)),
        formats: unique(recent.map((row) => row.actual.format)),
        modelLabels: unique(consistent.map((row) => row.reported.model)),
        qualityLabels: unique(consistent.map((row) => row.reported.quality)),
      },
      omitDefaults: !cfg.baseURL || !!cfg.omitDefaults,
      recent,
      note: "These are plugin request ranges. Recent saved sources are from this project and route, across accounts. Verification compares decoded files or server labels for model and quality. A matching label cannot establish the underlying model. No live probe.",
    })
  } else {
    metadata.history = rows
    metadata.note =
      "This project and route only. Unknown submissions may have consumed quota. Do not replay automatically."
  }
  signal?.throwIfAborted()
  return { metadata, message: JSON.stringify(metadata), previews: [] }
}
