import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { z } from "zod"
import { createImagegenTool } from "../../src/imagegen"
import type { OpenAIAuth } from "../../src/types"
import { PNG_BASE64, PNG_BUFFER } from "./fixtures"

const originalFetch = globalThis.fetch
let dir: string

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "imagegen-")))
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  await rm(dir, { recursive: true, force: true })
})

function imagesResponse(b64Json: string): Response {
  return new Response(JSON.stringify({ created: 0, data: [{ b64_json: b64Json }] }))
}

async function loadAuth(): Promise<OpenAIAuth> {
  return { type: "oauth", access: "tok", accountId: "acct" }
}

describe("createImagegenTool", () => {
  const supportedSizes =
    "1254x1254 (1:1), 1536x1024 (3:2), 1024x1536 (2:3), 1448x1086 (4:3), 1086x1448 (3:4), 1672x941 (16:9), 941x1672 (9:16)"

  test("defines the argument descriptions and constraints (#136)", () => {
    const imagegen = createImagegenTool(undefined, loadAuth)

    const schema = z.toJSONSchema(imagegen.schema, { io: "input" })
    const field = schema.properties?.out
    if (typeof field !== "object" || !field.pattern) throw new Error("Missing output path pattern")
    const pattern = new RegExp(field.pattern)
    for (const out of ["cat.png", "cat.PNG", "photo.JPG", "files/photo.Jpeg", "cat.WebP"]) {
      expect(pattern.test(out)).toBeTrue()
      expect(imagegen.schema.shape.out.parse(out)).toBe(out)
    }
    for (const out of ["", " ", ".", "assets/", "cat.png/", ".png", "assets/.jpg", "cat.gif", "cat.png.txt"]) {
      expect(pattern.test(out)).toBeFalse()
      expect(imagegen.schema.shape.out.safeParse(out).success).toBeFalse()
    }

    expect(schema).toMatchObject({
      type: "object",
      required: ["prompt", "out"],
      properties: {
        prompt: { type: "string", description: "Description of the image to generate." },
        out: {
          type: "string",
          description: expect.stringContaining("relative to the project directory unless absolute"),
        },
        aspectRatio: {
          type: "string",
          description: expect.stringContaining("16:9"),
        },
        images: {
          description: expect.stringContaining("Optional reference image paths, up to 5"),
          anyOf: [{ type: "array", items: { type: "string" }, maxItems: 5 }, { type: "null" }],
        },
        background: {
          description: expect.stringContaining("preserve their existing transparency"),
          anyOf: [{ type: "string", enum: ["opaque", "transparent"] }, { type: "null" }],
        },
      },
    })
  })

  test("saves the generated image and reports its size and backend details (#166)", async () => {
    const fetchMock = mock(async (_url: string, _init: RequestInit) =>
      Response.json({ data: [{ b64_json: PNG_BASE64 }], quality: "low", usage: { output_tokens: 515 } }),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const out = "cat.png"
    const size = "1672x941"

    const result = await imagegen.execute({ prompt: "a cat", out, size }, dir)

    const savedPath = path.join(dir, out)
    expect(await readFile(savedPath)).toEqual(PNG_BUFFER)
    // PNG_BASE64 is a 1x1 image. The message reports the size of the saved image, not the requested size.
    expect(result).toMatchObject({
      message: expect.stringContaining(
        `Generated image saved to ${savedPath}. The image is 1x1 pixels (quality: low, output_tokens: 515).`,
      ),
      attempts: [{ path: savedPath, width: 1, height: 1, transparent: true, quality: "low", outputTokens: 515 }],
      previews: [],
      savedPath,
      versioned: false,
    })
    const [, init] = fetchMock.mock.calls[0]
    expect(JSON.parse(init.body as string).prompt).toBe("a cat Use a 16:9 aspect ratio.")
  })

  test("ignores a quality argument from callers written for older versions", async () => {
    const fetchMock = mock(async (_url: string, _init: RequestInit) => imagesResponse(PNG_BASE64))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const out = "cat.png"
    // Versions before 1.0.0 required quality, so older prompts and skills may still pass it.
    const args = { prompt: "a cat", out, size: "1672x941", quality: "low" } as const

    await imagegen.execute(args, dir)

    expect(await readFile(path.join(dir, out))).toEqual(PNG_BUFFER)
    const [, init] = fetchMock.mock.calls[0]
    expect(JSON.parse(init.body as string).quality).toBeUndefined()
  })

  test("rejects an unsupported size with the supported sizes without calling the backend", async () => {
    const fetchMock = mock()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    // Some OpenCode versions pass arguments to execute without validating them against the schema.
    const size = "1280x720"

    const act = imagegen.execute({ prompt: "a cat", out: "cat.png", size }, dir)

    await expect(act).rejects.toThrow(`Unsupported size "${size}". Use one of: ${supportedSizes}.`)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("automatic and custom compositions preserve user text and respect source proportions", async () => {
    const calls: Record<string, unknown>[] = []
    globalThis.fetch = (async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)))
      return imagesResponse(PNG_BASE64)
    }) as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const req = { prompt: "a cat", out: "cat.png", background: "transparent", requireNative: true }
    for (const ratio of [undefined, "auto", "1:1", "21:9"]) {
      const r = await imagegen.execute({ ...req, aspectRatio: ratio }, dir)
      expect(r.nativeSatisfied).toBe(ratio !== "21:9")
    }
    expect(calls.map((c) => c.prompt)).toEqual([
      "a cat",
      "a cat",
      "a cat Use a 1:1 aspect ratio.",
      "a cat Use a 21:9 aspect ratio.",
    ])
    expect(calls.every((c) => Object.keys(c).length === 2)).toBeTrue()
    for (const invalid of ["0:2", "21:9\nextra", "1.8:1", "9:0", "4x3"])
      await expect(imagegen.execute({ ...req, aspectRatio: invalid }, dir)).rejects.toThrow("W:H")
    await expect(imagegen.execute({ ...req, aspectRatio: "1:1", size: "1254x1254" }, dir)).rejects.toThrow("Choose")
    expect(calls.length).toBe(4)
  })
  test("old strict subscription hints fail before auth, loose hints are reported and omitted", async () => {
    const fetchMock = mock(async (_url: string, _init: RequestInit) => imagesResponse(PNG_BASE64))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const load = mock(loadAuth)
    const imagegen = createImagegenTool(undefined, load)
    const request = {
      prompt: "a cat",
      out: "cat.png",
      model: "gpt-image-2.6-flare",
      nativeSize: "3840x2160",
      nativeQuality: "high",
      complexity: "high",
    }
    await expect(imagegen.execute({ ...request, requireNative: true }, dir)).rejects.toThrow("No request sent")
    expect(load).not.toHaveBeenCalled()
    const result = await imagegen.execute(request, dir)
    expect(result.message).toContain("Legacy hints omitted")
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).prompt).toBe("a cat Use a 16:9 aspect ratio.")
    expect(result.nativeSatisfied).toBeFalse()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(Object.keys(JSON.parse(String(fetchMock.mock.calls[0][1].body))).sort()).toEqual(["background", "prompt"])
  })

  test("generates without reference images when images is null", async () => {
    const fetchMock = mock(async (_url: string, _init: RequestInit) => imagesResponse(PNG_BASE64))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const out = "cat.png"
    // Some models fill unused optional arguments with null.
    const args = { prompt: "a cat", out, size: "1254x1254", images: null }

    await imagegen.execute(args, dir)

    expect(await readFile(path.join(dir, out))).toEqual(PNG_BUFFER)
    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/generations")
  })

  test("sends an opaque background when background is null", async () => {
    const fetchMock = mock(async (_url: string, _init: RequestInit) => imagesResponse(PNG_BASE64))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const args = { prompt: "a cat", out: "cat.png", size: "1254x1254", background: null }

    await imagegen.execute(args, dir)

    const [, init] = fetchMock.mock.calls[0]
    expect(JSON.parse(init.body as string).background).toBe("opaque")
  })

  test("rejects more than five reference images without calling the backend", async () => {
    const fetchMock = mock()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const images = ["1.png", "2.png", "3.png", "4.png", "5.png", "6.png"]

    const act = imagegen.execute({ prompt: "a cat", out: "cat.png", size: "1254x1254", images }, dir)

    await expect(act).rejects.toThrow("✖ 6 items, maximum 5.\n  → at images")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("reports a null size as missing", async () => {
    const fetchMock = mock()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const args = { prompt: "a cat", out: "cat.png", size: null }

    const act = imagegen.execute(args, dir)

    await expect(act).rejects.toThrow(`Missing size. Use one of: ${supportedSizes}.`)
  })

  test("rejects an unsupported background without calling the backend", async () => {
    const fetchMock = mock()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const args = { prompt: "a cat", out: "cat.png", size: "1254x1254", background: "auto" }

    const act = imagegen.execute(args, dir)

    await expect(act).rejects.toThrow('✖ Invalid option: expected one of "opaque"|"transparent"\n  → at background')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("rejects a missing prompt without calling the backend", async () => {
    const fetchMock = mock()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool(undefined, loadAuth)
    const args = { out: "cat.png", size: "1254x1254" }

    const act = imagegen.execute(args, dir)

    await expect(act).rejects.toThrow("✖ Invalid input: expected string, received undefined\n  → at prompt")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("sends the request to the baseURL proxy without ChatGPT credentials when the option is set", async () => {
    const fetchMock = mock(async (_url: string, _init: RequestInit) => imagesResponse(PNG_BASE64))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool({ baseURL: "http://127.0.0.1:3457/v1" }, async () => {
      throw new Error("Proxy requests must not load ChatGPT credentials")
    })

    await imagegen.execute({ prompt: "a cat", out: "cat.png", size: "1254x1254" }, dir)

    expect(await readFile(path.join(dir, "cat.png"))).toEqual(PNG_BUFFER)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("http://127.0.0.1:3457/v1/images/generations")
    expect(init.headers).toEqual({ "Content-Type": "application/json", originator: "opencode" })
  })

  test("describes the proxy instead of ChatGPT OAuth when baseURL is set", async () => {
    const imagegen = createImagegenTool({ baseURL: "http://127.0.0.1:3457/v1" }, loadAuth)

    expect(imagegen.description).toContain("the plugin's `baseURL` option")
    expect(imagegen.description).not.toContain("Requires OpenCode to be authenticated")
  })

  test("describes the ChatGPT OAuth requirement when baseURL is not set", async () => {
    const imagegen = createImagegenTool(undefined, loadAuth)

    expect(imagegen.description).toContain("Requires OpenCode to be authenticated with ChatGPT OAuth.")
  })

  test.each(["http://127.0.0.1:3457/v1?x=1", "http://127.0.0.1:3457/v1#frag"])(
    "rejects baseURL %s, which has a query or a fragment, without calling the backend",
    async (baseURL) => {
      const fetchMock = mock()
      globalThis.fetch = fetchMock as unknown as typeof fetch
      const imagegen = createImagegenTool({ baseURL }, loadAuth)

      const act = imagegen.execute({ prompt: "a cat", out: "cat.png", size: "1254x1254" }, dir)

      await expect(act).rejects.toThrow("baseURL must not have a query or a fragment")
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("rejects a baseURL that is not an http(s) URL without calling the backend", async () => {
    const fetchMock = mock()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const imagegen = createImagegenTool({ baseURL: "file:///etc/passwd" }, loadAuth)

    const act = imagegen.execute({ prompt: "a cat", out: "cat.png", size: "1254x1254" }, dir)

    await expect(act).rejects.toThrow("invalid gpt-image-opencode options: ✖ Invalid URL\n  → at baseURL")
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
