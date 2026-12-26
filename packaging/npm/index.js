// Each release loads its own sibling executable and optional animation helper.
const releases = {
  "win32-arm64": () => import("./win32-arm64/dist/index.js"),
  "win32-x64": () => import("./win32-x64/dist/index.js"),
  "linux-x64": () => import("./linux-x64/dist/index.js"),
  "linux-arm64": () => import("./linux-arm64/dist/index.js"),
  "darwin-x64": () => import("./darwin-x64/dist/index.js"),
  "darwin-arm64": () => import("./darwin-arm64/dist/index.js"),
}

const platform = `${process.platform}-${process.arch}`
const load = releases[platform]
if (!load)
  throw new Error(
    `gpt-image-opencode: unsupported platform ${platform}. Supported: ${Object.keys(releases).join(", ")}.`,
  )

export default {
  id: "gpt-image-opencode",
  async setup(...args) {
    return (await load()).default.setup(...args)
  },
  async server(...args) {
    return (await load()).default.server(...args)
  },
}
