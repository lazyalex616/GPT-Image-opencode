import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { writeImage } from "../../src/engine"
import { readReferenceImages } from "../../src/input-image"
import { pngDataUrl as dataUrl, PNG_BUFFER as PNG } from "./fixtures"

let dir: string

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "input-image-")))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("readReferenceImages", () => {
  test("returns an empty array when given undefined", async () => {
    expect(await readReferenceImages(undefined, dir)).toEqual([])
  })

  test("returns an empty array when given an empty list", async () => {
    expect(await readReferenceImages([], dir)).toEqual([])
  })

  test("encodes a PNG as a base64 data URL with the detected MIME type", async () => {
    await writeFile(path.join(dir, "ref.png"), PNG)
    expect(await readReferenceImages(["ref.png"], dir)).toEqual([dataUrl(PNG)])
  })

  test.each(["jpeg", "webp"])("detects the true MIME for a complete %s file", async (format) => {
    const out = path.join(dir, `example.${format}`)
    await writeImage({}, ["convert", "--input", "-", "--out", out], PNG)
    expect((await readReferenceImages([out], dir))[0]).toStartWith(`data:image/${format};base64,`)
  })

  test.each(["GIF89a", "BM", "RIFF0000WEBP", "truncated"])(
    "blocks unsupported or truncated images (%s)",
    async (value) => {
      await writeFile(path.join(dir, "bad.png"), value)
      await expect(readReferenceImages(["bad.png"], dir)).rejects.toThrow("Expected a valid static PNG")
    },
  )

  test("resolves relative paths against the context directory", async () => {
    await writeFile(path.join(dir, "ref.png"), PNG)
    const abs = path.join(dir, "ref.png")
    const [viaRelative] = await readReferenceImages(["ref.png"], dir)
    const [viaAbsolute] = await readReferenceImages([abs], dir)
    expect(viaRelative).toBe(viaAbsolute)
  })

  test("preserves the input order across multiple images", async () => {
    const png2 = await writeImage(
      {},
      ["convert", "--input", "-", "--size", "2x3", "--out", path.join(dir, "other.png")],
      PNG,
    )
    await writeFile(path.join(dir, "first.png"), PNG)
    const second = await readFile(png2.path)
    await writeFile(path.join(dir, "second.png"), second)
    expect(await readReferenceImages(["first.png", "second.png"], dir)).toEqual([dataUrl(PNG), dataUrl(second)])
  })

  test("throws when a file is not a recognized image", async () => {
    const abs = path.join(dir, "notes.txt")
    await writeFile(abs, "this is plain text, not an image")
    await expect(readReferenceImages(["notes.txt"], dir)).rejects.toThrow("Expected a valid static PNG")
  })

  // One bad path fails the whole call — the opposite of auth.ts, which
  // deliberately swallows read errors. Pin that contract so a future change can't silently drop a missing reference.
  test("rejects the whole call when any path is missing", async () => {
    await writeFile(path.join(dir, "present.png"), PNG)
    await expect(readReferenceImages(["present.png", "missing.png"], dir)).rejects.toThrow()
  })
})
