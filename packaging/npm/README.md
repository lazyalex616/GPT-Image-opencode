# GPT-Image-opencode

Generate and edit images with your ChatGPT subscription in OpenCode. Keep originals, resume batches, compare revisions and export stills or animations locally.

[Full guide](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.1/README.md) · [Chinese guide](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.1/README.zh-CN.md) · [Release archives](https://github.com/lazyalex616/GPT-Image-opencode/releases/tag/v0.5.1)

## Install in OpenCode 2

Add `gpt-image-opencode@latest` to the `plugins` array in `opencode.jsonc`. Keep other unrelated entries. If migrating from `opencode-gpt-imagegen` or a local build, replace its entry and disable any separate plugin registering the same tool names.

```json
{
  "plugins": ["gpt-image-opencode@latest"]
}
```

Reload OpenCode and verify `gpt-image-opencode` in `opencode plugin list`. For generation, use `/connect` with an OpenAI Codex browser or device code login that has image access. Token sharing alone does not grant image access. Generation and edits consume subscription allowance. Model, quality, native resolution and native GIF availability depend on the service.

The npm package bundles the five v0.5.1 builds: Windows x64, Linux x64/arm64 (glibc), and macOS x64/arm64. The plugin selects the build for the running process. No install script, additional binary download, Rust toolchain or local GPU is required.

## Tools

- `gpt_imagegen` generates a still or edits it using up to five references. Ask for a transparent cutout or set `requireNative` to verify the actual response before converting.
- `gpt_image_batch` processes a series and keeps a local journal. Use `maxCalls: 0` to preflight, then `maxCalls: 1` for a pilot. Keep the original PNGs and [review uncertain submissions](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.1/docs/batch-roadmap.md) before continuing.
- `gpt_image_review` compares existing stills, checks GIF timing and inspects sprite grids locally. Review flags are hints.
- `gpt_image_convert` exports PNG, JPEG and WebP at exact dimensions. A resized 4K export does not establish native 4K resolution.
- `gpt_imagegen_gif` requests a native GIF or assembles local frames. [Optional Python tools](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.1/python/README.md) add GIF retiming and optical-flow interpolation. Set `pythonPath` to an isolated interpreter and `ffmpegPath` to a local FFmpeg executable for video export.

## New in 0.5.1

Long style and character descriptions share a 32,000-character budget with the prompt. Batch preflight now shows where validation failed and preserves prior progress. Python accepts resized still sequences. Sprite sheets with up to 240 selected frames can be read back.

For local processing only, try asking OpenCode to compare two existing images or convert a PNG into a 320 × 180 WebP. Generation sends prompts and references to the configured image service. Set the plugin option `preview: false` to omit preview thumbnails from conversation results.

Independent MIT fork maintained by [lazyalex616](https://github.com/lazyalex616/GPT-Image-opencode), based on [Yuji Hatakeyama's opencode-gpt-imagegen](https://github.com/yuji-hatakeyama/opencode-gpt-imagegen). See LICENSE, NOTICE.md and each platform's dist/THIRD-PARTY.txt.
