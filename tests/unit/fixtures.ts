import path from "node:path"

// Exercise the same native process as installed builds, with no network or host profile.
process.env.GPT_IMAGE_BIN ??= path.resolve(
  process.env.CARGO_TARGET_DIR ?? "engine/target",
  "release",
  process.platform === "win32" ? "gpt-image.exe" : "gpt-image",
)

// Complete, CRC-checked 1x1 transparent PNG.
export const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=="

export const PNG_BUFFER = Buffer.from(PNG_BASE64, "base64")

export function pngDataUrl(buf: Buffer): string {
  return `data:image/png;base64,${buf.toString("base64")}`
}
