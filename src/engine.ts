import { execFile } from "node:child_process"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { storageFullError, withDecodeSlot } from "./queue"

export { checkOutputSpace } from "./queue"

export const PREVIEW_EDGE = 256
const ENGINE_NAME = process.platform === "win32" ? "gpt-image.exe" : "gpt-image"
const DEFAULT_ENGINE = fileURLToPath(new URL(`./${ENGINE_NAME}`, import.meta.url))
const engineOutput = z.object({
  path: z.string().nullish(),
  width: z.int().positive(),
  height: z.int().positive(),
  bytes: z.int().positive(),
  alpha: z.boolean(),
  transparent: z.boolean(),
  versioned: z.boolean().optional().default(false),
  diagnostics: z
    .object({
      blank: z.boolean(),
      clippedEdges: z.array(z.string()),
      fringe: z.boolean(),
      transparentRatio: z.number(),
      fingerprint: z.string().regex(/^[0-9a-f]{16}$/i),
      meanRgb: z.array(z.number()).length(3),
    })
    .optional(),
  format: z.enum(["png", "jpeg", "webp"]),
  preview: z
    .string()
    .max(384 * 1024)
    .nullish(),
})

export type EngineOptions = { enginePath?: string; signal?: AbortSignal }

export function invoke(settings: EngineOptions, args: string[], input?: Buffer, python?: string): Promise<string> {
  // Persist returned bytes promptly so completed remote jobs release their buffers.
  const priority = args[0] === "save" || args[0] === "save-gif" ? "interactive" : "normal"
  return withDecodeSlot(settings.signal, () => invokeNow(settings, args, input, python), priority)
}

function invokeNow(settings: EngineOptions, args: string[], input?: Buffer, python?: string): Promise<string> {
  const binary = python ?? settings.enginePath ?? process.env.GPT_IMAGE_BIN ?? DEFAULT_ENGINE
  if (!path.isAbsolute(binary)) throw new Error("GPT-Image requires an absolute engine path")
  const { signal } = settings
  signal?.throwIfAborted()
  // A child only needs the operating-system directories. Do not forward inherited
  // host tokens, proxies, package-manager settings or prompts to the engine.
  const env: NodeJS.ProcessEnv = {}
  for (const key of ["SystemRoot", "WINDIR", "TMP", "TEMP", "TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      {
        windowsHide: true,
        shell: false,
        signal,
        env,
        cwd: path.dirname(binary),
        timeout: python || args[0] === "animate" ? 180_000 : 60_000,
        maxBuffer: args[0] === "gif-references" ? 8 * 1024 * 1024 : 512 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (signal?.aborted) return reject(signal.reason)
        if (!error) return resolve(stdout)
        if (!python && args[0] === "gif-references" && stderr.includes("8 MiB"))
          return reject(new Error("GIF references exceed 8 MiB. Use smaller still images."))
        if (!python && error.code === 73) return reject(storageFullError())
        if (error.code === "ENOENT" || error.code === "EACCES") {
          return reject(new Error("GPT-Image engine missing or not executable. Check enginePath and platform."))
        }
        if (error.killed)
          return reject(new Error("GPT-Image exceeded its time or output limit. Check the output before retrying."))
        if (
          python &&
          [
            "FFmpeg failed. Check APNG, libx264 and libvpx-vp9 support.",
            "ffmpegPath must name an installed local FFmpeg executable",
            "output exceeds maxBytes",
            "sequence exceeds maxBytes",
            "video exceeds maxBytes",
            "interpolate requires requirements-flow.txt",
            "preserving duration at this fps requires 2..240 output frames",
          ].includes(stderr.trim())
        )
          return reject(new Error(stderr.trim()))
        if (python)
          return reject(
            new Error(
              "Local Python animation failed. Check the interpreter, Pillow and optional flow dependencies, input frames, dimensions and timing. No remote fallback.",
            ),
          )
        // Neither stderr nor error.message is safe to echo to the model.
        const hint =
          args[0] === "inspect"
            ? "Expected a valid static PNG, JPEG or WebP within the image limits."
            : "Check image integrity, size limits, output location and free space."
        reject(new Error(`GPT-Image ${args[0]} failed. ${hint}`))
      },
    )
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      // On rejected inputs the engine can exit before stdin finishes. Its
      // exit code above is authoritative, including an early broken pipe.
      if (error.code !== "EPIPE" && !signal?.aborted) {
        child.kill()
        reject(new Error("GPT-Image could not read its image input"))
      }
    })
    child.stdin?.end(input)
  })
}

export async function checkEngine(settings: EngineOptions): Promise<void> {
  const version = await invoke(settings, ["--version"])
  if (!/^gpt-image \d+\.\d+\.\d+/.test(version)) throw new Error("Unrecognized GPT-Image engine")
}

export async function runEngine(settings: EngineOptions, args: string[], input?: Buffer) {
  const output = await invoke(settings, args, input)
  try {
    return engineOutput.parse(JSON.parse(output))
  } catch {
    throw new Error("Invalid GPT-Image response. Check output files before retrying.")
  }
}

export async function writeImage(settings: EngineOptions, args: string[], input?: Buffer) {
  const { path: out, ...result } = await runEngine(settings, args, input)
  if (!out || !path.isAbsolute(out)) throw new Error("Missing GPT-Image output path. Check files before retrying.")
  return { ...result, path: out }
}
