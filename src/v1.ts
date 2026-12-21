import * as path from "node:path"
import type { Plugin, ToolContext } from "@opencode-ai/plugin"
import { xdgData } from "xdg-basedir"
import { createConvertTool } from "./convert"
import { createImagegenTool } from "./imagegen"
import { ImageQueue } from "./queue"
import type { HostAccess } from "./types"
import { loadOpenAIAuth } from "./v1-auth"

function hostAccess(context: ToolContext): HostAccess {
  return {
    vision: false,
    external: async (dir) => {
      if (!context.ask) throw new Error("External image paths require host approval")
      await context.ask({ permission: "external_directory", patterns: [dir], always: [], metadata: {} })
    },
  }
}

export const server: Plugin = async (_input, options) => {
  const queue = new ImageQueue(options?.concurrency as number | undefined)
  const imagegen = createImagegenTool(
    options,
    () =>
      loadOpenAIAuth(
        process.env.OPENCODE_AUTH_CONTENT,
        xdgData ? path.join(xdgData, "opencode", "auth.json") : undefined,
      ),
    queue,
  )
  const convert = createConvertTool(options, queue)
  return {
    tool: {
      gpt_imagegen: {
        description: imagegen.description,
        args: imagegen.schema.shape,
        async execute(input, context) {
          const result = await imagegen.execute(input, context.directory, context.abort, hostAccess(context))
          return {
            output: result.message,
            metadata: { out: result.savedPath, versioned: result.versioned, attempts: result.attempts },
          }
        },
      },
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
