import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { type CodexImageRequest, requestCodexImage } from "../../src/codex"
import { PNG_BASE64, PNG_BUFFER, pngDataUrl } from "./fixtures"

const fetchOriginal = globalThis.fetch
afterEach(() => {
  globalThis.fetch = fetchOriginal
})

const png = pngDataUrl(PNG_BUFFER)
const changed = pngDataUrl(Buffer.concat([PNG_BUFFER, Buffer.from([1])]))
const auth =
  (accountId?: string, access = "test") =>
  async () => ({ type: "oauth" as const, accountId, access })
function request(id: string, previous?: string, project = "project"): CodexImageRequest {
  return {
    prompt: "fixture",
    size: "1254x1254",
    background: "opaque",
    images: previous ? [png] : [],
    editContext: { project, id, previous },
  }
}
function replies(state: unknown = randomUUID()) {
  const call = mock(async (_url: string, _init: RequestInit) =>
    Response.json({ data: [{ b64_json: PNG_BASE64, encrypted_edit_state: state }] }),
  )
  globalThis.fetch = call as unknown as typeof fetch
  return call
}

test("explicit direct continuation sends only the opaque state paired with the original PNG", async () => {
  const opaque = randomUUID()
  const call = replies(opaque)
  const id = randomUUID()
  const initial = await requestCodexImage({}, auth("one"), request(id))
  expect(initial.editContextReady).toBe(true)
  expect(initial.editContextSent).toBe(false)
  expect(JSON.stringify(initial).includes(opaque)).toBe(false)
  expect(JSON.parse(call.mock.calls[0][1].body as string)).not.toHaveProperty("encrypted_edit_state")
  const second = await requestCodexImage({}, auth("one", "refreshed"), {
    ...request(randomUUID(), id),
    images: [png, changed],
  })
  expect(second.editContextReady).toBe(true)
  expect(second.editContextSent).toBe(true)
  expect(JSON.stringify(second).includes(opaque)).toBe(false)
  const [url, init] = call.mock.calls[1]
  const payload = JSON.parse(init.body as string)
  expect(url.endsWith("/images/edits")).toBe(true)
  expect(payload.encrypted_edit_state === opaque).toBe(true)
  expect(payload.images).toEqual([{ image_url: png }, { image_url: changed }])
  expect(payload).not.toHaveProperty("editContext")
  const ordinary = await requestCodexImage({}, auth("one"), { ...request(randomUUID(), id), editContext: undefined })
  expect(JSON.parse(call.mock.calls[2][1].body as string)).not.toHaveProperty("encrypted_edit_state")
  expect(ordinary).not.toHaveProperty("editContextReady")
  expect(ordinary).not.toHaveProperty("editContextSent")
})

test("rejects wrong project, account, input, proxy and incompatible modes before submission", async () => {
  const call = replies()
  const id = randomUUID()
  await requestCodexImage({}, auth("one"), request(id))
  const original = request(randomUUID(), id)
  const before = mock(() => {})
  const tryRequest = (changes: Partial<CodexImageRequest>, account = auth("one"), baseURL?: string) =>
    expect(requestCodexImage({ baseURL }, account, { ...original, ...changes }, undefined, before)).rejects.toThrow(
      "No request sent",
    )
  await tryRequest({}, auth("different"))
  await tryRequest({}, auth())
  await tryRequest({}, auth("one"), "https://proxy.invalid/v1")
  for (const changes of [
    request(randomUUID(), id, "other"),
    request(randomUUID(), randomUUID()),
    request(id, id),
    request("invalid"),
    { images: [changed, png] },
    { images: [] },
    { images: [png, png, png] },
    { images: ["data:image/jpeg;base64,AAAA"] },
    { mask: png },
    { markup: png },
    { gif: { frame_count: 2, frame_duration_ms: 500 } },
    { outputFormat: "svg" as const },
  ])
    await tryRequest(changes)
  expect(before).not.toHaveBeenCalled()
  expect(call).toHaveBeenCalledTimes(1)
})

test("when no account ID exists continuation is bound to the same access value and expires in ten minutes", async () => {
  const call = replies()
  const id = randomUUID()
  await requestCodexImage({}, auth(), request(id))
  await expect(requestCodexImage({}, auth(undefined, "changed"), request(randomUUID(), id))).rejects.toThrow(
    "unavailable",
  )
  const result = await requestCodexImage({}, auth(), request(randomUUID(), id))
  expect(result.editContextSent).toBe(true)
  const later = Date.now() + 600_001
  const clock = spyOn(Date, "now").mockReturnValue(later)
  try {
    await expect(requestCodexImage({}, auth(), request(randomUUID(), id))).rejects.toThrow("expired")
  } finally {
    clock.mockRestore()
  }
  expect(call).toHaveBeenCalledTimes(2)
})

test("evicts old entries by count and aggregate UTF-8 bytes", async () => {
  const call = replies()
  const ids = Array.from({ length: 9 }, () => randomUUID())
  for (const id of ids) await requestCodexImage({}, auth(), request(id))
  await expect(requestCodexImage({}, auth(), request(randomUUID(), ids[0]))).rejects.toThrow("unavailable")
  expect(call).toHaveBeenCalledTimes(9)
  const large = replies("A".repeat(4 * 1024 * 1024 + 1))
  const first = randomUUID()
  const next = randomUUID()
  await requestCodexImage({}, auth(), request(first, ids[8]))
  await requestCodexImage({}, auth(), request(next))
  await expect(requestCodexImage({}, auth(), request(randomUUID(), first))).rejects.toThrow("unavailable")
  expect(large).toHaveBeenCalledTimes(2)
})

test("an absent or invalid state cannot silently fall back to unpaired edits", async () => {
  for (const state of [null, "", {}, 42]) {
    const id = randomUUID()
    const call = replies(state)
    expect((await requestCodexImage({}, auth(), request(id))).editContextReady).toBe(false)
    await expect(requestCodexImage({}, auth(), request(randomUUID(), id))).rejects.toThrow("unavailable")
    expect(call).toHaveBeenCalledTimes(1)
  }
})
