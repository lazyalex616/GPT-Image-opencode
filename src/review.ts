import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { z } from "zod"
import { type createAnimationTool, decodeReport } from "./animation"
import { doctor } from "./doctor"
import { invoke, PREVIEW_EDGE, runEngine, writeImage } from "./engine"
import type { ImagegenTool } from "./imagegen"
import { journal } from "./journal"
import { measurements } from "./native"
import { filePath, modelHint, nativeFields, parseOptions, proxyHints, wantsPreview } from "./options"
import { recheckFile, resolveFile } from "./paths"
import type { ImageQueue } from "./queue"
import { aspectRatio, sizeHint } from "./size"
import type { Asset, Attachment, HostAccess, LoadOpenAIAuth } from "./types"
import { reviewLines, validationMessage } from "./validation"

const schema = z.strictObject({
  inputs: z.array(filePath).min(1).max(16).optional(),
  checkLogin: z
    .boolean()
    .optional()
    .describe("Only for health. Ask the host whether OAuth credentials are configured."),
  receiptId: z.string().uuid().optional(),
  limit: z.int().min(1).max(100).optional(),
  maxCalls: z
    .literal(1)
    .optional()
    .describe("Only probe. Must be explicitly set to 1 to authorize one real image request."),
  probe: z
    .strictObject({
      format: z.enum(["png", "gif", "svg"]).optional(),
      prompt: z.string().trim().min(1).max(32000).optional(),
      model: modelHint,
      nativeSize: z.string().max(16).optional(),
      aspectRatio,
      size: sizeHint.optional(),
      nativeQuality: nativeFields.nativeQuality,
      background: z.enum(["opaque", "transparent"]).optional(),
      complexity: z.enum(["low", "medium", "high"]).optional(),
      frame_count: z.int().min(2).max(16).optional(),
      frame_duration_ms: z.int().min(20).max(2000).optional(),
    })
    .optional(),
  mode: z
    .enum(["stills", "gif", "grid", "health", "capabilities", "history", "recover", "probe"])
    .optional()
    .describe("Default stills. For GIF motion or grid detection use one input."),
  out: filePath
    .regex(/\.(png|gif)$/i)
    .optional()
    .describe("Optional contact sheet of stills, in input order."),
  checkText: reviewLines.optional(),
  criteria: reviewLines
    .optional()
    .describe("Visual checks for the agent, such as character continuity or hand anatomy."),
})

const subscriptionProbe = schema.shape.probe
  .unwrap()
  .omit({ ...proxyHints, size: true })
  .extend({ format: z.enum(["png", "gif"]).optional() })
const subscriptionSchema = schema.extend({ probe: subscriptionProbe.optional() })

async function digest(file: string, signal?: AbortSignal) {
  const hash = createHash("sha256")
  let bytes = 0
  for await (const chunk of createReadStream(file, { signal })) {
    bytes += chunk.length
    if (bytes > 32 * 1024 * 1024) throw new Error("Review input exceeds 32 MiB")
    hash.update(chunk)
  }
  return hash.digest("hex")
}
type Stats = NonNullable<Asset["diagnostics"]>
function similar(a: Stats, b: Stats) {
  const distance = (BigInt(`0x${a.fingerprint}`) ^ BigInt(`0x${b.fingerprint}`)).toString(2).replaceAll("0", "").length
  return (
    distance <= 5 &&
    Math.abs(a.transparentRatio - b.transparentRatio) < 0.05 &&
    a.meanRgb.every((c, i) => Math.abs(c - b.meanRgb[i]) < 12)
  )
}

type Services = { auth: LoadOpenAIAuth; imagegen: ImagegenTool; animation: ReturnType<typeof createAnimationTool> }
export function createReviewTool(options: Record<string, unknown> | undefined, queue: ImageQueue, services?: Services) {
  return {
    description:
      "Inspect existing images locally. Compare stills, flag exact or likely duplicates, check GIF timing and motion or detect a sprite grid. Optional visual preview for the current agent. Use health, capabilities or history without generating. Recover a received original offline by receiptId and out. Only mode probe with explicit maxCalls:1 authorizes one generation.",
    schema: options?.baseURL ? schema : subscriptionSchema,
    async execute(input: unknown, directory: string, signal?: AbortSignal, host: HostAccess = {}) {
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error(validationMessage(parsed.error, input))
      const data = parsed.data
      const cfg = parseOptions(options)
      const settings = { enginePath: cfg.enginePath, signal }
      const mode = data.mode ?? "stills"
      if (mode !== "probe" && (data.probe || data.maxCalls)) throw new Error("Only probe accepts probe options")
      if (mode === "health" || mode === "capabilities" || mode === "history") {
        const status = await doctor(
          mode,
          cfg,
          directory,
          queue,
          signal,
          data.checkLogin ? services?.auth : undefined,
          data.limit,
        )
        if (mode === "health") {
          status.metadata.tools =
            (await host.tools?.().catch(() => undefined)) ?? "Registration list unavailable in this host"
          status.message = JSON.stringify(status.metadata)
        }
        return status
      }
      if (mode === "probe") {
        if (!services || data.maxCalls !== 1 || !data.out || !data.probe)
          throw new Error("Probe requires probe options, maxCalls:1 and an output path. No request sent.")
        const { format = "png", prompt, size, frame_count, frame_duration_ms, ...hints } = data.probe
        if (!cfg.baseURL && (format === "svg" || Object.keys(proxyHints).some((key) => Object.hasOwn(hints, key))))
          throw new Error(
            "Unsupported subscription probe. Choose PNG or GIF and omit model and pixel controls. No request sent.",
          )
        const common = { ...hints, images: data.inputs, out: data.out, requireNative: true }
        if (format === "gif") {
          if (size || hints.aspectRatio) throw new Error("Composition hints apply only to still images")
          return services.animation.execute(
            {
              ...common,
              prompt: prompt ?? "A simple blue paper boat bobbing gently in a loop, centered.",
              frame_count,
              frame_duration_ms,
            },
            directory,
            signal,
            host,
          )
        }
        if (frame_count || frame_duration_ms || !/[.]png$/i.test(data.out))
          throw new Error("Use a PNG destination without animation parameters")
        const r = await services.imagegen.execute(
          {
            ...common,
            size,
            prompt: prompt ?? "A single folded blue paper boat, centered. No text.",
          },
          directory,
          signal,
          { ...host, experimentalSvg: format === "svg" },
        )
        const { attempts, nativeSatisfied, savedPath } = r
        return {
          message: r.message,
          previews: r.previews,
          metadata: { mode, attempts, nativeSatisfied, out: savedPath },
        }
      }
      if (mode === "recover") {
        if (!data.receiptId || !data.out) throw new Error("Provide receiptId from history and a PNG or GIF output")
        const id = data.receiptId
        const destination = await resolveFile(data.out, directory, "write", host)
        return queue.run(
          signal,
          async () => {
            const log = await journal(cfg, directory)
            try {
              const bytes = log.take(id)
              try {
                const gif = /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))
                if (gif !== /[.]gif$/i.test(destination))
                  throw new Error("Recovery output extension does not match the original")
                await recheckFile(destination, directory, "write")
                const asset = gif
                  ? decodeReport(
                      await invoke(settings, ["save-gif", "--out", destination, "--preview", "0"], bytes),
                      destination,
                      "gif",
                    )
                  : await writeImage(settings, ["save", "--out", destination, "--preview", "0"], bytes)
                log.finish(id, measurements(asset))
                return {
                  message: `Recovered original without generation: ${asset.path}`,
                  metadata: { mode, receiptId: id, out: asset.path, ...measurements(asset) },
                  previews: [],
                }
              } catch (e) {
                log.releaseRecovery(id)
                throw e
              }
            } finally {
              log.close()
            }
          },
          "interactive",
        )
      }
      if (!data.inputs || (data.out && !/[.]png$/i.test(data.out)))
        throw new Error("Supply at least one input. Contact sheets require a PNG path.")
      const args = { ...data, inputs: data.inputs }
      const edge = wantsPreview(cfg.preview, host) ? PREVIEW_EDGE : 0
      if (mode !== "stills" && (args.inputs.length !== 1 || args.out))
        throw new Error("GIF or grid inspection expects one file and no output")
      return queue.run(signal, async () => {
        const inputs: string[] = []
        for (const name of args.inputs) inputs.push(await resolveFile(name, directory, "read", host))
        const out = args.out ? await resolveFile(args.out, directory, "write", host) : undefined
        const previews: Attachment[] = []
        const metadata: Record<string, unknown> = { mode }
        const lines: string[] = []
        if (mode !== "stills") {
          await recheckFile(inputs[0], directory, "read")
          const flags =
            mode === "gif"
              ? ["inspect-gif", "--input", inputs[0], "--preview", String(edge)]
              : ["inspect-grid", "--input", inputs[0]]
          const { preview, ...data } = JSON.parse(await invoke(settings, flags))
          if (edge && preview) previews.push({ name: "frames.png", base64: preview })
          metadata[mode] = data
          lines.push(JSON.stringify(data))
        } else {
          const results: (Asset & { sha256: string; duplicateOf?: number; similarTo?: number })[] = []
          for (const file of inputs) {
            await recheckFile(file, directory, "read")
            const { preview: _, ...asset } = await runEngine(settings, ["inspect", "--input", file, "--preview", "0"])
            const stats = asset.diagnostics
            const sha256 = await digest(file, signal)
            const same = results.findIndex((r) => r.sha256 === sha256)
            const near = results.findIndex((r) => stats && r.diagnostics && similar(stats, r.diagnostics))
            const tags = [
              same >= 0 ? `identical to #${same + 1}` : near >= 0 ? `visually similar to #${near + 1}` : "",
              stats?.blank && "possibly blank",
              stats?.fringe && "possible color fringe",
              stats?.clippedEdges.length && `edge contact ${stats.clippedEdges.join("/")}`,
            ].filter(Boolean)
            results.push({
              ...asset,
              path: file,
              sha256,
              ...(same >= 0 ? { duplicateOf: same + 1 } : near >= 0 ? { similarTo: near + 1 } : {}),
            })
            lines.push(
              "#" +
                results.length +
                " " +
                asset.width +
                "x" +
                asset.height +
                " " +
                asset.format +
                " transparent=" +
                asset.transparent +
                " mean RGB=" +
                (stats?.meanRgb.join("/") ?? "unavailable") +
                " " +
                tags.join(", "),
            )
          }
          metadata.assets = results
          if (edge || out) {
            for (const file of inputs) await recheckFile(file, directory, "read")
            if (out) await recheckFile(out, directory, "write")
            const { preview, ...board } = await runEngine(
              settings,
              ["contact"],
              Buffer.from(JSON.stringify({ inputs, out, preview: edge, cell: out ? 256 : 128 })),
            )
            if (edge && preview) previews.push({ name: "comparison.png", base64: preview })
            if (out) {
              metadata.contact = board
              lines.push(`Saved contact sheet: ${board.path}`)
            }
          }
        }
        if (args.checkText?.length) lines.push(`Compare exact text: ${JSON.stringify(args.checkText)}`)
        if (args.criteria?.length) lines.push(`Review against: ${JSON.stringify(args.criteria)}`)
        lines.push(
          "Review hints only. Inspect originals for lettering, composition and continuity. No automatic OCR or redraw.",
        )
        return { message: lines.join("\n"), previews, metadata }
      })
    },
  }
}
