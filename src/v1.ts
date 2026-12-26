import * as path from "node:path"
import type { Plugin, ToolContext } from "@opencode-ai/plugin"
import { xdgData } from "xdg-basedir"
import { createAnimationTool } from "./animation"
import { createBatchTool } from "./batch"
import { createConvertTool } from "./convert"
import { createHubTool } from "./hub"
import { createImagegenTool } from "./imagegen"
import { parseOptions } from "./options"
import { ImageQueue } from "./queue"
import { createReviewTool } from "./review"
import type { HostAccess } from "./types"
import { loadOpenAIAuth } from "./v1-auth"

function hostAccess(context: ToolContext): HostAccess {
  return {
    vision: false,
    managed: true,
    onProgress: (text) => context.metadata?.({ title: text }),
    external: async (dir) => {
      if (!context.ask) throw new Error("External image paths require host approval")
      await context.ask({ permission: "external_directory", patterns: [dir], always: [], metadata: {} })
    },
  }
}

export const server: Plugin = async (_input, options) => {
  const queue = new ImageQueue(parseOptions(options).concurrency)
  const auth = () =>
    loadOpenAIAuth(process.env.OPENCODE_AUTH_CONTENT, xdgData ? path.join(xdgData, "opencode", "auth.json") : undefined)
  const imagegen = createImagegenTool(options, auth, queue)
  const animation = createAnimationTool(options, auth, queue)
  const batch = createBatchTool(imagegen, options, undefined, animation)
  const review = createReviewTool(options, queue, { imagegen, animation, auth })
  const convert = createConvertTool(options, queue)
  const hub = createHubTool(queue)
  return {
    tool: {
      gpt_imagegen: {
        description: imagegen.description,
        args: imagegen.schema.shape,
        async execute(input, context) {
          const result = await imagegen.execute(input, context.directory, context.abort, hostAccess(context))
          return {
            output: result.message,
            metadata: {
              out: result.savedPath,
              versioned: result.versioned,
              nativeSatisfied: !!result.nativeSatisfied,
              attempts: result.attempts,
              ...(result.exported ? { exported: result.exported } : {}),
            },
          }
        },
      },
      gpt_image_review: {
        description: review.description,
        args: review.schema.shape,
        async execute(input: unknown, context: ToolContext) {
          const r = await review.execute(input, context.directory, context.abort, hostAccess(context))
          return { output: r.message, metadata: r.metadata }
        },
      },
      gpt_imagegen_gif: {
        description: animation.description,
        args: animation.schema.shape,
        async execute(input: unknown, context: ToolContext) {
          const r = await animation.execute(input, context.directory, context.abort, hostAccess(context))
          return { output: r.message, metadata: r.metadata }
        },
      },
      gpt_image_batch: {
        description: batch.description,
        args: batch.schema.shape,
        async execute(input: unknown, context: ToolContext) {
          const r = await batch.execute(input, context.directory, context.abort, hostAccess(context))
          return { output: r.message, metadata: r.metadata }
        },
      },
      ...(hub && {
        gpt_image_hub: {
          description: hub.description,
          args: hub.schema.shape,
          async execute(input: unknown, context: ToolContext) {
            const result = await hub.execute(input, context.directory, context.abort, hostAccess(context))
            return { output: result.message, metadata: result.metadata }
          },
        },
      }),
      ...(options?.convert === false
        ? {}
        : {
            gpt_image_convert: {
              description: convert.description,
              args: convert.schema.shape,
              async execute(input: unknown, context: ToolContext) {
                const result = await convert.execute(input, context.directory, context.abort, hostAccess(context))
                return { output: result.message, metadata: { assets: result.assets, failed: result.failed } }
              },
            },
          }),
    },
  }
}
