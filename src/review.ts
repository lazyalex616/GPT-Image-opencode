import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { z } from "zod"
import { invoke, PREVIEW_EDGE, runEngine } from "./engine"
import { filePath, parseOptions, wantsPreview } from "./options"
import { recheckFile, resolveFile } from "./paths"
import type { ImageQueue } from "./queue"
import type { Asset, Attachment, HostAccess } from "./types"
import { reviewLines, validationMessage } from "./validation"

const schema = z.strictObject({
  inputs: z.array(filePath).min(1).max(16),
  mode: z
    .enum(["stills", "gif", "grid"])
    .optional()
    .describe("Default stills. For GIF motion or grid detection use one input."),
  out: filePath
    .regex(/\.png$/i)
    .optional()
    .describe("Optional contact sheet of stills, in input order."),
  checkText: reviewLines.optional(),
  criteria: reviewLines
    .optional()
    .describe("Visual checks for the agent, such as character continuity or hand anatomy."),
})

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

export function createReviewTool(options: Record<string, unknown> | undefined, queue: ImageQueue) {
  return {
    description:
      "Inspect existing images locally. Compare stills, flag exact or likely duplicates, check GIF timing and motion or detect a sprite grid. Optional visual preview for the current agent. Never generates or redraws.",
    schema,
    async execute(input: unknown, directory: string, signal?: AbortSignal, host: HostAccess = {}) {
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw new Error(validationMessage(parsed.error, input))
      const args = parsed.data
      const cfg = parseOptions(options)
      const settings = { enginePath: cfg.enginePath, signal }
      const mode = args.mode ?? "stills"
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
