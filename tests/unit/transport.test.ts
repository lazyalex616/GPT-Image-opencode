import { afterEach, describe, expect, mock, test } from "bun:test"
import { type CodexImageRequest, ImageRequestError, requestCodexImage } from "../../src/codex"

const auth = async () => ({ type: "oauth" as const, access: "mock-access" })
const request: CodexImageRequest = { prompt: "a landscape", size: "1672x941", background: "opaque", images: [] }
const proxy = { baseURL: "https://fixture.invalid/v1", omitDefaults: true }
const png = "data:image/png;base64,AAAA"
const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})
function intercept(reply: () => Response = () => Response.json({ data: [{ b64_json: "AAAA" }] })) {
  const call = mock(async (_url: string, _init: RequestInit) => reply())
  globalThis.fetch = call as unknown as typeof fetch
  return call
}
async function failure(promise: Promise<unknown>) {
  try {
    await promise
  } catch (e) {
    if (e instanceof ImageRequestError) return e
    throw e
  }
  throw new Error("expected a structured failure")
}

describe("subscription Images protocol", () => {
  test("subscription always omits backend defaults, proxy can opt out", async () => {
    const call = intercept()
    await requestCodexImage({ omitDefaults: false }, auth, request)
    await requestCodexImage({ omitDefaults: true, baseURL: "https://fixture.invalid/v1" }, auth, request)
    const [first, second] = call.mock.calls.map(([, init]) => JSON.parse(init.body as string))
    expect(first.prompt).toBe("a landscape Use a 16:9 aspect ratio.")
    expect(Object.keys(first).sort()).toEqual(["background", "prompt"])
    expect(second.prompt).toContain("1672 pixels")
    expect(Object.keys(second).sort()).toEqual(["background", "prompt"])
  })
  test("never sends unsupported controls or a structured fallback size on subscription", async () => {
    const call = intercept()
    const load = mock(auth)
    for (const old of [
      { model: "gpt-image-2.6-sunburst" },
      { nativeSize: "3840x2160" },
      { nativeQuality: "max" },
      { complexity: "low" as const },
      { outputFormat: "svg" as const },
    ]) {
      expect(await failure(requestCodexImage({}, load, { ...request, ...old }))).toMatchObject({
        kind: "invalid_request",
        outcome: "not_sent",
      })
    }
    expect(load).not.toHaveBeenCalled()
    const prompt = "a".repeat(32000)
    await requestCodexImage({}, auth, { ...request, prompt })
    expect(JSON.parse(String(call.mock.calls[0][1].body))).toEqual({ prompt, background: "opaque" })
    const gif = { frame_count: 5, frame_duration_ms: 120 }
    await requestCodexImage({}, auth, { ...request, gif })
    expect(JSON.parse(String(call.mock.calls[1][1].body))).toEqual({
      prompt: request.prompt,
      background: "opaque",
      output_format: "gif",
      ...gif,
    })
  })
  test.each(["xhigh", "max"])(
    "proxy passes explicit %s hints and separates conflicting response evidence",
    async (quality) => {
      const generationId = "47cd50a5-6336-42bd-a8ea-a1273fd98bdb"
      const call = intercept(() =>
        Response.json(
          {
            model: "gpt-image-2-codex",
            quality: "auto",
            data: [
              {
                b64_json: "AAAA",
                generation_id: generationId,
                encrypted_edit_state: "opaque-private",
                image_metadata: {
                  model: "gpt-image-2",
                  quality: "medium",
                  width: 1672,
                  height: 941,
                  output_format: "png",
                  background: "opaque",
                  revised_prompt: "sensitive",
                },
              },
            ],
            usage: { output_tokens: 14 },
          },
          { headers: { "x-request-id": "req_test_15" } },
        ),
      )
      const model = "gpt-image-2.6-sunburst"
      const result = await requestCodexImage(proxy, auth, {
        ...request,
        model,
        nativeQuality: quality,
        nativeSize: "3840x2160",
        complexity: "high",
      })
      expect(JSON.parse(call.mock.calls[0][1].body as string)).toMatchObject({
        model,
        quality,
        complexity: "high",
        size: "3840x2160",
      })
      expect(result).toEqual({
        base64: "AAAA",
        requestedModel: model,
        requestedQuality: quality,
        requestedSize: "3840x2160",
        reportedModel: "gpt-image-2",
        reportedSize: "1672x941",
        quality: "medium",
        reportedFormat: "png",
        reportedBackground: "opaque",
        generationId,
        requestId: "req_test_15",
        metadataConflict: true,
        hasEditState: true,
        metadataFields: ["model", "quality", "size", "output_format", "background", "generation_id"],
        outputTokens: 14,
      })
      expect(call).toHaveBeenCalledTimes(1)
    },
  )
  test("does not retain arbitrary keys, values or edit state", async () => {
    const secret = "sensitive data"
    intercept(() =>
      Response.json(
        {
          data: [
            {
              b64_json: "AAAA",
              encrypted_edit_state: secret,
              generation_id: secret,
              image_metadata: {
                quality: secret,
                model: secret,
                size: secret,
                background: secret,
                output_format: secret,
                [secret]: secret,
              },
            },
          ],
          usage: { output_tokens: -1 },
          request_id: secret,
        },
        { headers: { "x-request-id": secret } },
      ),
    )
    expect(await requestCodexImage({}, auth, request)).toEqual({ base64: "AAAA", hasEditState: true })
  })
  test.each(["mask", "markup"] as const)("sends a single explicit %s on edits only", async (key) => {
    const call = intercept()
    await requestCodexImage({}, auth, { ...request, images: [png], [key]: png })
    const [url, init] = call.mock.calls[0]
    expect(url.endsWith("/images/edits")).toBe(true)
    expect(JSON.parse(init.body as string)).toEqual({
      background: "opaque",
      prompt: expect.any(String),
      images: [{ image_url: png }],
      [key]: { image_url: png },
    })
  })
  test("proxy validates native GIF dimensions independently of still image sizes", async () => {
    const call = intercept()
    const gif = { frame_count: 9, frame_duration_ms: 200 }
    for (const nativeSize of ["16x16", "307x511", "2048x2048"]) {
      await requestCodexImage(proxy, auth, { ...request, nativeSize, gif })
      const last = call.mock.calls.at(-1)
      expect(JSON.parse(last?.[1].body as string)).toEqual({
        size: nativeSize,
        prompt: request.prompt,
        background: "opaque",
        output_format: "gif",
        ...gif,
      })
    }
    for (const nativeSize of ["15x16", "16x2049", "3840x2160", "21x", "32x33x44", "32xNaN"]) {
      expect(await failure(requestCodexImage(proxy, auth, { ...request, nativeSize, gif }))).toMatchObject({
        kind: "invalid_request",
        outcome: "not_sent",
      })
    }
    expect(await failure(requestCodexImage(proxy, auth, { ...request, nativeSize: "16x16" }))).toMatchObject({
      kind: "invalid_request",
      outcome: "not_sent",
    })
    expect(call).toHaveBeenCalledTimes(3)
  })
  test("proxy forwards an explicit SVG request without conflating it with the reported format", async () => {
    const call = intercept(() => Response.json({ data: [{ b64_json: "AAAA" }], output_format: "png" }))
    const result = await requestCodexImage(proxy, auth, { ...request, outputFormat: "svg" })
    expect(JSON.parse(call.mock.calls[0][1].body as string).output_format).toBe("svg")
    expect(result.reportedFormat).toBe("png")
    expect(call).toHaveBeenCalledTimes(1)
  })
  test("rejects invalid hints and edit combinations before authorization", async () => {
    const load = mock(auth)
    const call = intercept()
    for (const input of [
      { model: "fictional" },
      { nativeSize: "fictional" },
      { nativeQuality: "fictional" },
      { mask: png },
      { markup: png, mask: png, images: [png] },
      { images: [png], markup: "https://fixture.invalid/image.png" },
      { images: [png], mask: png, gif: { frame_count: 2, frame_duration_ms: 100 } },
      { gif: { frame_count: 2, frame_duration_ms: 100 }, outputFormat: "svg" as const },
    ])
      expect(await failure(requestCodexImage({}, load, { ...request, ...input }))).toMatchObject({
        kind: "invalid_request",
        outcome: "not_sent",
      })
    expect(load).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })
})

describe("streamed responses", () => {
  test("handles fragmented JSON keys, split UTF-8 and an escaped slash in an image spanning many pages", async () => {
    const expected = "0123456789+/".repeat(80000)
    const text = `{"data":[{${" ".repeat(65520)}"b64_json":"${expected.replace("/", "\\/")}","revised_prompt":"${"景".repeat(48000)}"}],"model":"gpt-image-2-codex"}`
    const bytes = new TextEncoder().encode(text)
    let offset = 0
    intercept(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              const width = offset < 200 ? 1 : 3939
              c.enqueue(bytes.subarray(offset, offset + width))
              offset += width
              if (offset >= bytes.length) c.close()
            },
          }),
        ),
    )
    const result = await requestCodexImage({}, auth, request)
    expect(result.reportedModel).toBe("gpt-image-2-codex")
    expect(result.base64).toBe(expected)
  })
  test.each([
    '{"data":[{"b64_json":"AAAA"}]',
    '{"data":[{"b64_json":"AA\nAA"}]}',
    '{"data":[{"b64_json":"AA\\qAA"}]}',
    '{"nested":{"b64_json":"AAAA"},"data":[]}',
  ])("rejects incomplete, malformed or misplaced payloads %#", async (value) => {
    const call = intercept(() => new Response(value, { headers: { "x-request-id": "req_abc" } }))
    expect(await failure(requestCodexImage({}, auth, request))).toMatchObject({
      kind: "response",
      outcome: "unknown",
      requestId: "req_abc",
    })
    expect(call).toHaveBeenCalledTimes(1)
  })
  test("retains only presence of a large encrypted edit state", async () => {
    intercept(() => Response.json({ data: [{ encrypted_edit_state: "Z".repeat(3 * 1024 * 1024), b64_json: "AAAA" }] }))
    expect(await requestCodexImage({}, auth, request)).toEqual({ base64: "AAAA", hasEditState: true })
  })
  test("stops at the decoded byte cap even without a content-length", async () => {
    const block = new Uint8Array(1024 * 1024).fill(65)
    const cancel = mock(() => {})
    intercept(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"'))
            },
            pull(c) {
              c.enqueue(block)
            },
            cancel,
          }),
        ),
    )
    const error = await failure(requestCodexImage({}, auth, request))
    expect(error.message).toContain("exceeds 46 MiB")
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

describe("safe failure details", () => {
  test.each(["image_gen", "imagegen_premium"])("combines %s quota reset with Retry-After", async (limitId) => {
    const resetAt = Math.ceil(Date.now() / 1000) * 1000 + 120_000
    const call = intercept(() =>
      Response.json(
        {
          error: { limit_id: limitId, resets_at: resetAt / 1000, message: "private upstream text" },
        },
        { status: 429, headers: { "retry-after": "5", "x-request-id": "req_test" } },
      ),
    )
    const error = await failure(requestCodexImage({}, auth, request))
    expect(error).toMatchObject({
      kind: "quota",
      outcome: "rejected",
      status: 429,
      limitId,
      resetAt,
      requestId: "req_test",
    })
    expect(error.retryAfterMs).toBeGreaterThan(5000)
    expect(error.message).toContain(new Date(resetAt).toISOString())
    expect(JSON.stringify(error) + error.message).not.toContain("private")
    expect(call).toHaveBeenCalledTimes(1)
  })
  test("parses scoped window metadata without exposing names outside the image quota allow-list", async () => {
    intercept(() =>
      Response.json(
        {
          detail: {
            limit_name: "imagegen_premium",
            rate_limit: { primary_window: { reset_after_seconds: 77 } },
            request_id: "req_window",
          },
        },
        { status: 429 },
      ),
    )
    expect(await failure(requestCodexImage({}, auth, request))).toMatchObject({
      kind: "quota",
      limitId: "imagegen_premium",
      requestId: "req_window",
      retryAfterMs: 77000,
    })
    intercept(() => Response.json({ error: { limit_id: "private", resets_at: 1e20 } }, { status: 429 }))
    const failureInfo = await failure(requestCodexImage({}, auth, request))
    expect(failureInfo.kind).toBe("rate_limit")
    expect(failureInfo.limitId).toBeUndefined()
    expect(failureInfo.resetAt).toBeUndefined()
  })
  test("honors a relative reset and a later HTTP date", async () => {
    const resetAt = Math.ceil(Date.now() / 1000) * 1000 + 180_000
    intercept(() =>
      Response.json(
        { error: { type: "usage_limit_reached", resets_in_seconds: 3 } },
        { status: 429, headers: { "retry-after": new Date(resetAt).toUTCString() } },
      ),
    )
    expect(await failure(requestCodexImage({}, auth, request))).toMatchObject({ kind: "quota", resetAt })
    intercept(() => Response.json({ error: { resets_in_seconds: 125 } }, { status: 429 }))
    expect(await failure(requestCodexImage({}, auth, request))).toMatchObject({
      kind: "rate_limit",
      retryAfterMs: 125000,
    })
  })
  test("preserves the known HTTP status when an error body stalls or exceeds the limit", async () => {
    for (const body of ["x".repeat(40000), new ReadableStream<Uint8Array>()]) {
      intercept(() => new Response(body, { status: 429, headers: { "retry-after": "15" } }))
      expect(await failure(requestCodexImage({ timeoutMs: 30 }, auth, request))).toMatchObject({
        kind: "rate_limit",
        status: 429,
        retryAfterMs: 15000,
        outcome: "rejected",
      })
    }
  })
  test("a credential timeout is known not to have sent an image request", async () => {
    const call = intercept()
    const error = await failure(requestCodexImage({ timeoutMs: 30 }, () => new Promise(() => {}), request))
    expect(error).toMatchObject({ kind: "timeout", outcome: "not_sent" })
    expect(call).not.toHaveBeenCalled()
  })
  test("distinguishes authorization, rejection, server and transport errors without automatic replay", async () => {
    const load = mock(async () => {
      throw new Error("private login")
    })
    const call = intercept(() => {
      throw new Error("private connection")
    })
    const credentials = await failure(requestCodexImage({}, load, request))
    expect(credentials).toMatchObject({ kind: "auth", outcome: "not_sent" })
    expect(credentials.message).not.toContain("private")
    const network = await failure(requestCodexImage({}, auth, request))
    expect(network).toMatchObject({ kind: "network", outcome: "unknown" })
    expect(network.message).not.toContain("private")
    expect(call).toHaveBeenCalledTimes(1)
    for (const [status, kind, outcome] of [
      [400, "invalid_request", "rejected"],
      [401, "auth", "rejected"],
      [500, "server", "unknown"],
      [504, "timeout", "unknown"],
    ] as const) {
      const http = intercept(() => new Response("private rejection", { status }))
      const failureInfo = await failure(requestCodexImage({}, auth, request))
      expect(failureInfo).toMatchObject({ kind, status, outcome })
      expect(failureInfo.message).not.toContain("private")
      expect(http).toHaveBeenCalledTimes(1)
    }
  })
})
