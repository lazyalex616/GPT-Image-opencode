import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { existsSync } from "node:fs"

import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { buildSavedMessage, saveGeneratedImage } from "../../src/output-image"
import { PNG_BASE64, PNG_BUFFER } from "./fixtures"

let dir: string

function useTempDirectory(): void {
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "out-image-")))
  })

  afterEach(async () => {
    mock.restore()
    await rm(dir, { recursive: true, force: true })
  })
}

describe("native non-overwrite paths", () => {
  useTempDirectory()

  test("allows one winner per name when many concurrent writers target the same file", async () => {
    const files = await Promise.all(Array.from({ length: 12 }, () => saveGeneratedImage("图.jpg.png", dir, PNG_BASE64)))
    const expected = Array.from({ length: 12 }, (_, i) => path.join(dir, `图.jpg${i ? `-v${i + 1}` : ""}.png`))
    expect(new Set(files.map((r) => r.savedPath))).toEqual(new Set(expected))
    for (const file of files) expect(await readFile(file.savedPath)).toEqual(PNG_BUFFER)
  })

  test("preserves the requested name and fills the first gap", async () => {
    for (const name of ["my.photo.png", "my.photo-v2.png", "my.photo-v4.png"])
      await writeFile(path.join(dir, name), "existing")
    const result = await saveGeneratedImage("my.photo.png", dir, PNG_BASE64)
    expect(result.savedPath).toBe(path.join(dir, "my.photo-v3.png"))
    expect(await readFile(path.join(dir, "my.photo.png"), "utf8")).toBe("existing")
  })

  test("rejects invalid base64, malformed or incomplete PNGs without a partial output", async () => {
    for (const value of [
      "",
      `${PNG_BASE64}!`,
      Buffer.from("not an image").toString("base64"),
      PNG_BUFFER.subarray(0, 24).toString("base64"),
    ]) {
      await expect(saveGeneratedImage("bad.png", dir, value)).rejects.toThrow()
      expect(existsSync(path.join(dir, "bad.png"))).toBe(false)
    }
  })
})

describe("buildSavedMessage", () => {
  const size = { width: 1672, height: 941 }

  test("reports the path and pixel size without a version note when the path was not changed", () => {
    const p = "/tmp/image.png"
    expect(buildSavedMessage(p, p, size)).toBe(`Generated image saved to ${p}. The image is 1672x941 pixels.`)
  })

  test("explains versioning and reports the backend details (#166)", () => {
    const saved = "/tmp/image-v2.png"
    const requested = "/tmp/image.png"

    const message = buildSavedMessage(saved, requested, size, { quality: "low", outputTokens: 515 })

    expect(message).toBe(
      `Generated image saved to ${saved} (the requested path ${requested} already existed; ` +
        "the new image was versioned to avoid overwriting it). The image is 1672x941 pixels (quality: low, output_tokens: 515).",
    )
  })

  test.each([
    {
      name: "quality before output tokens",
      details: { quality: "low", outputTokens: 515 },
      expected: "The image is 1672x941 pixels (quality: low, output_tokens: 515).",
    },
    {
      name: "quality alone",
      details: { quality: "medium" },
      expected: "The image is 1672x941 pixels (quality: medium).",
    },
    {
      name: "output tokens alone",
      details: { outputTokens: 515 },
      expected: "The image is 1672x941 pixels (output_tokens: 515).",
    },
    {
      name: "zero output tokens when quality is empty",
      details: { quality: "", outputTokens: 0 },
      expected: "The image is 1672x941 pixels (output_tokens: 0).",
    },
    { name: "no details", details: {}, expected: "The image is 1672x941 pixels." },
  ])("reports $name in the saved message (#166)", ({ details, expected }) => {
    const saved = "/tmp/image.png"

    const message = buildSavedMessage(saved, saved, size, details)

    expect(message).toBe(`Generated image saved to ${saved}. ${expected}`)
  })
})

describe("saveGeneratedImage", () => {
  useTempDirectory()

  test("writes the decoded image to the requested path", async () => {
    const out = "image.png"
    const result = await saveGeneratedImage(out, dir, PNG_BASE64)
    expect(result.savedPath).toBe(path.join(dir, "image.png"))
    expect(result.versioned).toBe(false)
    const written = await readFile(result.savedPath)
    expect(written.equals(PNG_BUFFER)).toBe(true)
  })

  test("reports the pixel size read from the PNG in the message", async () => {
    // PNG_BASE64 is a 1x1 image.
    const result = await saveGeneratedImage("image.png", dir, PNG_BASE64)
    expect(result.message).toBe(`Generated image saved to ${result.savedPath}. The image is 1x1 pixels.`)
  })

  test("resolves a relative path against the context directory", async () => {
    const result = await saveGeneratedImage("nested/image.png", dir, PNG_BASE64)
    expect(result.savedPath).toBe(path.join(dir, "nested", "image.png"))
    expect(existsSync(result.savedPath)).toBe(true)
  })

  test("honors an absolute output path verbatim", async () => {
    const abs = path.join(dir, "absolute.png")
    const result = await saveGeneratedImage(abs, "/some/other/ctx", PNG_BASE64)
    expect(result.savedPath).toBe(abs)
  })

  test("creates missing parent directories", async () => {
    const result = await saveGeneratedImage("a/b/c/image.png", dir, PNG_BASE64)
    expect(existsSync(result.savedPath)).toBe(true)
  })

  test("versions the output instead of overwriting an existing file", async () => {
    const first = await saveGeneratedImage("image.png", dir, PNG_BASE64)
    const second = await saveGeneratedImage("image.png", dir, PNG_BASE64)
    expect(second.savedPath).toBe(path.join(dir, "image-v2.png"))
    expect(second.versioned).toBe(true)
    expect(second.message).toBe(
      `Generated image saved to ${second.savedPath} (the requested path ${first.savedPath} already existed; ` +
        "the new image was versioned to avoid overwriting it). The image is 1x1 pixels.",
    )
    // The original file is left untouched.
    expect(existsSync(first.savedPath)).toBe(true)
  })

  test("the Rust writer accepts an existing output directory (#121)", async () => {
    const result = await saveGeneratedImage("image.png", dir, PNG_BASE64)
    expect(await readFile(result.savedPath)).toEqual(PNG_BUFFER)
  })

  test("fails when a file occupies the output directory path", async () => {
    await writeFile(path.join(dir, "occupied"), "existing")
    await expect(saveGeneratedImage("occupied/image.png", dir, PNG_BASE64)).rejects.toThrow()
    expect(await readFile(path.join(dir, "occupied"), "utf8")).toBe("existing")
  })
})
