# GPT-Image-opencode

Generate and edit images with an existing ChatGPT connection in OpenCode. The Rust engine validates every generated PNG, preserves earlier versions and handles local exports. A vision-capable OpenCode 2 agent can review a small preview before handing over the file.

[Releases](https://github.com/lazyalex616/GPT-Image-opencode/releases) · [CLI](engine/README.md) · [Batch research](docs/batch-roadmap.md) · [Contributing](CONTRIBUTING.md)

## 安装

1. 从 GitHub Releases 下载适合本机的压缩包，核对 SHA256SUMS 后解压到固定目录。Windows 选 win32-x64，Linux 选 linux-x64 或 linux-arm64，macOS 选 darwin-arm64 或 darwin-x64。
2. 在 OpenCode 2 的 `opencode.jsonc` 中，把原来的 `opencode-gpt-imagegen@latest` 替换为下方的本地插件目录，保留其他配置。示例路径相对于配置文件。请保留 `dist/index.js` 和同目录的 `gpt-image` 或 `gpt-image.exe`。
3. 使用现有 OpenAI 连接，选择支持图像接口的 Codex browser 或 device code 登录方式。重新加载后用 `opencode plugin list` 确认 `gpt-image-opencode` 已启用。不要让两个插件同时注册 `gpt_imagegen`。

```json
{
  "plugins": [{ "package": "./installed/gpt-image-opencode/dist", "options": { "concurrency": 3, "maxRedraws": 0 } }]
}
```

## 可以这样说

- 画一把青绿色茶壶贴纸，橙色壶嘴，透明底，正中写 TEA。画完检查实际文字、壶嘴方向和边缘。
- 参考刚才那张图，把字改成「茶」，保留形状和颜色。对比原图和成品缩略图，指出偏差，保留两个版本。
- 把这两张图本地导成 320×180 的透明 WebP，完整保留主体，每张不超过 80 KB。

生成和重画会使用所选服务的额度。转换、压缩和校验在本机完成。开启缩略图后，图片会进入当前对话模型的上下文，模型可能与画图账号属于不同服务。处理私密图片时可将 `preview` 设为 `false`。文字、构图和人物细节由支持视觉的 Agent 核对。小字应查看原图，必要时只在授权次数内修正。

## Tools

| Tool                | Contract                                                                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gpt_imagegen`      | Required `prompt`, `out` ending in .png, and `size`. Optional `images` (up to five), `background` opaque or transparent, `review`, `checkText`, and `redraws`. The result includes the actual output path, dimensions, transparency, per-attempt findings and reported quality and usage when available. |
| `gpt_image_convert` | Local conversion of 1–16 `inputs` into `outDir` as `png`, `jpeg` or `webp`. Use `size` or `preset`, `fit` (cover, contain or stretch), `background`, `quality` and `maxBytes`. Files are individually versioned. Check the list of failures on partial success.                                          |

The original seven size hints are 1254x1254, 1536x1024, 1024x1536, 1448x1086, 1086x1448, 1672x941 and 941x1672. The subscription backend chooses its output. Only the aspect and size request in the prompt guide it. A 4K preset produces a local resize. It makes no claim of native 4K generation.

Static PNG, JPEG and WebP references are fully decoded before upload. The plugin permits 12 MiB per input and 24 MiB total for a generation. Native limits include 16,777,216 pixels per file. A request with references uses the edits route. During conversion the re-encoded image omits source metadata. An original generated image retains its exact bytes.

## Review and reliability

- On OpenCode 2 the agent gets a thumbnail up to 256 px for known vision models. Set `preview: true` for unknown vision capabilities or `false` to disable. Known text-only models and the V1 adapter get text only. Explicit `review: true` adds at most the first two reference thumbnails for comparison. `checkText` gives the agent exact strings for visual review. The engine has no OCR model.
- The engine checks completeness, decoded size and actual transparent pixels. A mismatch beyond one pixel or unexpected transparency can trigger bounded redraws. Both plugin option `maxRedraws` and request `redraws` must permit them. Each defaults to zero and the lower value wins, up to two. Each attempt gets its own file. Visual corrections are directed by the agent and count toward the user's overall budget.
- One plugin instance runs up to `concurrency` tasks (1–8, default 3) with 96 waiting slots. Waiting calls are cancellable. The HTTP timeout `timeoutMs` defaults to 180000 per attempt. No automatic replay of an unknown outcome, a transport failure, a malformed image, or a rate limit. Check for saved files before resubmitting.
- Independent writers use collision-safe names from the requested name through `-v999`. No silent file replacement. Keep trusted local directories for source and output. The host controls external directory access.
- The optional `baseURL` proxy must implement the Codex image routes and is sent the prompt and reference data without ChatGPT credentials. No automatic fallback. Install only trusted builds. Engine overrides via `enginePath` or `GPT_IMAGE_BIN` must be absolute. Disable local tool registration with `convert: false`.

## Milestones

| Version      | Delivery                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| 0.1          | OpenCode V1/V2 adapter, Rust validation and atomic publication, cancellation, bounded transport and error handling |
| 0.2          | Local image CLI, batch conversion, compression, metadata removal on export, presets and thumbnails                 |
| 0.3          | Vision review, reference comparison, text checklist, bounded technical redraws, platform archives                  |
| 0.4 research | Offline scheduler, revision and recovery design. The release has no live manifest-driven generation tool.          |

This independent MIT fork builds on [Yuji Hatakeyama's opencode-gpt-imagegen](https://github.com/yuji-hatakeyama/opencode-gpt-imagegen). Its npm package and version series are separate from this distribution. See [NOTICE.md](NOTICE.md).
