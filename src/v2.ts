import type { Context, Plugin } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { createAnimationTool } from "./animation"
import { createBatchTool } from "./batch"
import { createConvertTool } from "./convert"
import { createImagegenTool } from "./imagegen"
import { ImageQueue } from "./queue"
import { createReviewTool } from "./review"
import type { Attachment, HostAccess } from "./types"
import { loadOpenAIAuth } from "./v2-auth"

async function hostSession(context: Context, execution: ToolContext) {
  const session = await context.session.get({ sessionID: execution.sessionID })
  const directory = session.location.directory
  const host: HostAccess = {
    external: async (dir) => {
      if (!context.permission?.assert) throw new Error("External image paths require host approval")
      await context.permission.assert({
        action: "external_directory",
        resources: [dir],
        sessionID: execution.sessionID,
        agent: execution.agent,
        source: { type: "tool", messageID: execution.messageID, id: execution.id },
      })
    },
  }
  if (context.options?.preview !== false && session.model && context.model?.list) {
    const selected = session.model
    try {
      const models = await context.model.list({ location: { directory } })
      const model = models.data.find((item) => item.id === selected.id && item.providerID === selected.providerID)
      host.vision = model?.capabilities.input.includes("image")
    } catch {
      // Older hosts can omit the model list. Only opt in via explicit preview:true.
    }
  }
  return { directory, host }
}

function content(message: string, previews: Attachment[]) {
  if (!previews.length) return message
  return [
    { type: "text" as const, text: message },
    ...previews.map(({ name, base64 }) => ({
      type: "file" as const,
      name,
      mime: "image/png",
      uri: `data:image/png;base64,${base64}`,
    })),
  ]
}

export const setup: Plugin["setup"] = async (context) => {
  const queue = new ImageQueue(context.options?.concurrency)
  const auth = () => loadOpenAIAuth(context.integration.connection)
  const imagegen = createImagegenTool(context.options, auth, queue)
  const animation = createAnimationTool(context.options, auth, queue)
  const batch = createBatchTool(imagegen, context.options)
  const review = createReviewTool(context.options, queue)
  const convert = createConvertTool(context.options, queue)
  // Use the plugin's own Zod registry so that descriptions survive host version differences.
  await context.tool.transform((editor) => {
    editor.add({
      name: "gpt_imagegen",
      description: imagegen.description,
      input: z.toJSONSchema(imagegen.schema, { io: "input" }),
      options: { codemode: false },
      async execute(args, execution) {
        const { signal } = execution
        const { directory, host } = await hostSession(context, execution)
        const result = await imagegen.execute(args, directory, signal, host)
        return {
          content: content(result.message, result.previews),
          metadata: {
            out: result.savedPath,
            versioned: result.versioned,
            nativeSatisfied: !!result.nativeSatisfied,
            attempts: JSON.parse(JSON.stringify(result.attempts)),
            ...(result.exported ? { exported: result.exported } : {}),
          },
        }
      },
    })
    for (const [name, tool] of [
      ["gpt_image_review", review],
      ["gpt_imagegen_gif", animation],
      ["gpt_image_batch", batch],
    ] as const) {
      editor.add({
        name,
        description: tool.description,
        input: z.toJSONSchema(tool.schema, { io: "input" }),
        options: { codemode: false },
        async execute(args, execution) {
          const { directory, host } = await hostSession(context, execution)
          const r = await tool.execute(args, directory, execution.signal, host)
          // OpenCode persists JSON values only. Missing optional fields must
          // be absent, including those nested in per-job receipts.
          return { content: content(r.message, r.previews ?? []), metadata: JSON.parse(JSON.stringify(r.metadata)) }
        },
      })
    }
    if (context.options?.convert !== false)
      editor.add({
        name: "gpt_image_convert",
        description: convert.description,
        input: z.toJSONSchema(convert.schema, { io: "input" }),
        options: { codemode: false },
        async execute(args, execution) {
          const { signal } = execution
          const { directory, host } = await hostSession(context, execution)
          const result = await convert.execute(args, directory, signal, host)
          return {
            content: content(result.message, result.previews),
            metadata: { assets: result.assets, failed: result.failed },
          }
        },
      })
  })
}
