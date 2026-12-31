import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createAnimationTool } from "../../src/animation"
import { type CodexImageRequest, requestCodexImage } from "../../src/codex"
import { createConvertTool } from "../../src/convert"
import { writeImage } from "../../src/engine"
import { createImagegenTool } from "../../src/imagegen"
import { ImageQueue } from "../../src/queue"
import { PNG_BASE64, PNG_BUFFER } from "./fixtures"

let base: string
let dir: string
const originalFetch = globalThis.fetch
const args = { prompt: "fixture", out: "image.png", size: "1254x1254" }
const normalReply = () => Response.json({ data: [{ b64_json: PNG_BASE64 }] })
const auth = async () => ({ type: "oauth" as const, access: "mock-credential" })
const request: CodexImageRequest = { prompt: args.prompt, size: "1254x1254", background: "opaque", images: [] }

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gpt-images-")))
  dir = path.join(base, "session")
  await fs.mkdir(dir)
  globalThis.fetch = mock(async () => normalReply()) as unknown as typeof fetch
})
afterEach(async () => {
  globalThis.fetch = originalFetch
  await fs.rm(base, { recursive: true, force: true })
})

describe("preflight", () => {
  test("invalid filenames and directories never submit still or GIF requests", async () => {
    const load = mock(auth)
    const still = createImagegenTool({}, load)
    const animation = createAnimationTool({}, load, new ImageQueue())
    await fs.mkdir(path.join(dir, "existing.png"))
    for (const out of ["", " ", "\t", ".", "assets/", "cat.png/", "existing.png", ".png", "assets/.jpg", "a.txt"]) {
      await expect(still.execute({ ...args, out }, dir)).rejects.toThrow()
    }
    for (const out of [".gif", "assets/.gif", "image.gif/", "assets/"]) {
      await expect(animation.execute({ prompt: "wave", format: "gif", out }, dir)).rejects.toThrow("requires .gif")
    }
    expect(load).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test("the output bytes match each requested still extension", async () => {
    const still = createImagegenTool({}, auth)
    for (const out of ["cat.PNG", "cat.JPG", "cat.Jpeg", "cat.WebP"]) {
      const result = await still.execute({ ...args, out }, dir)
      expect(result.savedPath).toBe(path.join(dir, out))
      const bytes = await fs.readFile(result.savedPath)
      if (out === "cat.PNG") expect(bytes).toEqual(PNG_BUFFER)
      else if (out === "cat.WebP") expect(bytes.toString("ascii", 8, 12)).toBe("WEBP")
      else expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
      expect(await fs.readFile(result.attempts[0].path)).toEqual(PNG_BUFFER)
    }
    expect(globalThis.fetch).toHaveBeenCalledTimes(4)
  })

  test("bad paths, oversize input and missing engine never consume a request", async () => {
    const missing = createImagegenTool({ enginePath: path.join(dir, "missing") }, auth)
    const tool = createImagegenTool({}, auth)
    const big = path.join(dir, "big.png")
    await fs.writeFile(big, "")
    await fs.truncate(big, 12 * 1024 * 1024 + 1)
    await expect(missing.execute(args, dir)).rejects.toThrow("engine")
    await expect(tool.execute({ ...args, images: ["big.png"] }, dir)).rejects.toThrow("12 MiB")
    await expect(tool.execute({ ...args, out: "bad.jpeg", output_format: "png" }, dir)).rejects.toThrow(
      "does not match output_format",
    )
    await expect(tool.execute({ ...args, out: "../out.png" }, dir)).rejects.toThrow("approval")
    await expect(tool.execute({ ...args, out: "https://example.org/img.png" }, dir)).rejects.toThrow("local file")
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test("canonical external paths require permission, including directory links", async () => {
    const elsewhere = path.join(base, "elsewhere")
    await fs.mkdir(elsewhere)
    await fs.writeFile(path.join(elsewhere, "sample.png"), PNG_BUFFER)
    await fs.symlink(elsewhere, path.join(dir, "link"), process.platform === "win32" ? "junction" : "dir")
    const deny = mock(async () => {
      throw new Error("denied")
    })
    const tool = createImagegenTool({}, auth)
    await expect(
      tool.execute({ ...args, images: ["link/sample.png"] }, dir, undefined, { external: deny }),
    ).rejects.toThrow("denied")
    await expect(tool.execute({ ...args, out: "link/a.png" }, dir, undefined, { external: deny })).rejects.toThrow(
      "denied",
    )
    expect(deny).toHaveBeenCalledWith(elsewhere)
    expect(globalThis.fetch).not.toHaveBeenCalled()
    const allow = mock(async () => {})
    const result = await tool.execute({ ...args, out: "link/a.png" }, dir, undefined, { external: allow })
    expect(allow).toHaveBeenCalledTimes(1)
    expect(result.savedPath).toBe(path.join(elsewhere, "a.png"))
  })

  test("rejects a new directory link introduced during the request", async () => {
    const route = path.join(dir, "result")
    const external = path.join(base, "outside")
    await fs.mkdir(external)
    globalThis.fetch = mock(async () => {
      await fs.symlink(external, route, process.platform === "win32" ? "junction" : "dir")
      return normalReply()
    }) as unknown as typeof fetch
    const tool = createImagegenTool({}, auth)
    await expect(tool.execute({ ...args, out: "result/new.png" }, dir)).rejects.toThrow("output changed")
    expect(await fs.readdir(external)).toEqual([])
  })
})

describe("transport safety", () => {
  test("limits response size and hides untrusted JSON or auth failures", async () => {
    globalThis.fetch = mock(
      async () => new Response("private-token", { headers: { "content-length": "50000000" } }),
    ) as unknown as typeof fetch
    await expect(requestCodexImage({}, auth, request)).rejects.toThrow("exceeds 46 MiB")
    globalThis.fetch = mock(async () => new Response("private-token")) as unknown as typeof fetch
    await expect(requestCodexImage({}, auth, request)).rejects.toThrow(
      /^Incomplete or malformed Codex image response\..*automatically\.$/,
    )
    const failed = async () => {
      throw new Error("private-token")
    }
    await expect(requestCodexImage({}, failed, request)).rejects.toThrow(
      /^Could not resolve OpenAI credentials\. Check the active connection\.$/,
    )
    await expect(
      createImagegenTool({ baseURL: "https://user:private-token@example.org" }, auth).execute(args, dir),
    ).rejects.toThrow("embedded credentials")
  })

  test("propagates cancellation in flight and never follows a redirect", async () => {
    const controller = new AbortController()
    const abort = new DOMException("Cancelled", "AbortError")
    let seen: RequestInit | undefined
    const intercept = mock(async (_url: string, init: RequestInit) => {
      seen = init
      controller.abort(abort)
      return normalReply()
    })
    globalThis.fetch = intercept as unknown as typeof fetch
    await expect(requestCodexImage({}, auth, request, controller.signal)).rejects.toBe(abort)
    expect(seen?.signal?.aborted).toBe(true)
    expect(seen?.redirect).toBe("error")
    expect(intercept).toHaveBeenCalledTimes(1)
  })

  test("a delayed credential cannot start a generation after cancellation", async () => {
    const credentials = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>()
    const controller = new AbortController()
    const cause = new DOMException("cancel before login", "AbortError")
    const requestInFlight = requestCodexImage({}, () => credentials.promise, request, controller.signal)
    controller.abort(cause)
    await expect(requestInFlight).rejects.toBe(cause)
    credentials.resolve(await auth())
    await Promise.resolve()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test("a deadline also cancels an incomplete response stream", async () => {
    const cancel = mock(() => {})
    const body = new ReadableStream<Uint8Array>({
      start(s) {
        s.enqueue(new TextEncoder().encode("{"))
      },
      cancel,
    })
    globalThis.fetch = mock(async () => new Response(body)) as unknown as typeof fetch
    await expect(requestCodexImage({ timeoutMs: 30 }, auth, request)).rejects.toThrow("timed out")
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  test("a timeout is not replayed", async () => {
    const intercept = mock(async (_url: string, init: RequestInit) => {
      await new Promise((resolve) => init.signal?.addEventListener("abort", resolve, { once: true }))
      throw new Error("private-token")
    })
    globalThis.fetch = intercept as unknown as typeof fetch
    await expect(requestCodexImage({ timeoutMs: 30 }, auth, request)).rejects.toThrow("timed out")
    expect(intercept).toHaveBeenCalledTimes(1)
  })
})

describe("review and local conversion", () => {
  test("redraws require an explicit request and a configured budget", async () => {
    const disabled = createImagegenTool({}, auth)
    const enabled = createImagegenTool({ maxRedraws: 1 }, auth)
    expect((await disabled.execute({ ...args, redraws: 2 }, dir)).attempts).toHaveLength(1)
    expect((await enabled.execute(args, dir)).attempts).toHaveLength(1)
    const result = await enabled.execute({ ...args, redraws: 2 }, dir)
    expect(result.attempts).toHaveLength(2)
    expect(result.attempts[0].path).not.toBe(result.attempts[1].path)
    expect(globalThis.fetch).toHaveBeenCalledTimes(4)
  })

  test("stops when the retained output meets the request and never claims OCR", async () => {
    const valid = await writeImage(
      {},
      ["convert", "--input", "-", "--out", path.join(dir, "size.png"), "--size", "1254x1254"],
      PNG_BUFFER,
    )
    const correct = (await fs.readFile(valid.path)).toString("base64")
    const seen: string[] = []
    globalThis.fetch = mock(async (_: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)).prompt)
      return Response.json({ data: [{ b64_json: seen.length === 1 ? PNG_BASE64 : correct }] })
    }) as unknown as typeof fetch
    const result = await createImagegenTool({ maxRedraws: 2 }, auth).execute(
      { ...args, background: "transparent", redraws: 2, checkText: ["雨后"] },
      dir,
      undefined,
      { vision: true },
    )
    expect(seen).toHaveLength(2)
    expect(seen[0]).not.toBe(seen[1])
    expect(result.attempts[1].issues).toEqual([])
    expect(result.previews).toHaveLength(1)
    expect(Buffer.from(result.previews[0].base64, "base64").readUInt32BE(16)).toBe(256)
    expect(result.message).toContain("雨后")
    expect(result.message).toContain("No automated OCR")
  })

  test("retains the first saved file after an uncertain redraw", async () => {
    let requests = 0
    globalThis.fetch = mock(async () => {
      if (requests++) throw new Error("private-token")
      return normalReply()
    }) as unknown as typeof fetch
    const result = await createImagegenTool({ maxRedraws: 2 }, auth).execute({ ...args, redraws: 2 }, dir)
    expect(requests).toBe(2)
    expect(result.attempts).toHaveLength(1)
    expect(result.message).toContain("Redraw failed")
    expect(result.message).not.toContain("private-token")
    expect(await fs.readFile(result.savedPath)).toEqual(PNG_BUFFER)
  })

  test("local batch reports invalid images without losing good ones", async () => {
    await fs.writeFile(path.join(dir, "good.png"), PNG_BUFFER)
    await fs.writeFile(path.join(dir, "bad.png"), "invalid")
    const convert = createConvertTool()
    const input = { inputs: ["good.png", "bad.png"], outDir: "converted", format: "jpeg", preset: "avatar" }
    const result = await convert.execute(input, dir, undefined, { vision: true })
    expect(result.assets).toHaveLength(1)
    expect(result.previews).toHaveLength(1)
    expect(result.failed).toEqual([path.join(dir, "bad.png")])
    expect(result.assets[0]).toMatchObject({ width: 512, height: 512, format: "jpeg", transparent: false })
    await expect(convert.execute({ ...input, size: "120x120" }, dir)).rejects.toThrow("size or preset")
    await expect(convert.execute({ ...input, background: "transparent" }, dir)).rejects.toThrow("JPEG")
    await expect(convert.execute({ ...input, inputs: Array(17).fill("good.png") }, dir)).rejects.toThrow()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })
})

describe("per-plugin queue", () => {
  test("holds the limit across generation and conversion, dropping cancelled callers", async () => {
    const queue = new ImageQueue(1)
    const wait = Promise.withResolvers<void>()
    const active = queue.run(undefined, () => wait.promise)
    const controller = new AbortController()
    const error = new DOMException("stop", "AbortError")
    const generation = createImagegenTool({}, auth, queue).execute(args, dir, controller.signal)
    const conversion = createConvertTool({}, queue).execute(
      { inputs: ["missing.png"], format: "png", outDir: "out" },
      dir,
      controller.signal,
    )
    const completed = Promise.allSettled([generation, conversion])
    controller.abort(error)
    expect(await completed).toEqual([
      { status: "rejected", reason: error },
      { status: "rejected", reason: error },
    ])
    expect(globalThis.fetch).not.toHaveBeenCalled()
    wait.resolve()
    await active
    expect(await queue.run(undefined, async () => 1)).toBe(1)
  })

  test("queues 96 callers in order and rejects excess work before it starts", async () => {
    for (const limit of [0, 33, 1.25]) expect(() => new ImageQueue(limit)).toThrow()
    const queue = new ImageQueue(1)
    const wait = Promise.withResolvers<void>()
    const active = queue.run(undefined, () => wait.promise)
    const order: number[] = []
    const jobs = Array.from({ length: 96 }, (_, i) => queue.run(undefined, async () => order.push(i)))
    await expect(
      queue.run(undefined, async () => {
        throw new Error("unreachable")
      }),
    ).rejects.toThrow("queue is full")
    expect(order).toEqual([])
    wait.resolve()
    await Promise.all([active, ...jobs])
    expect(order).toEqual(Array.from({ length: 96 }, (_, i) => i))
  })
})
