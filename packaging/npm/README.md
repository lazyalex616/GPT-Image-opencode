# GPT-Image Hub

Generate and edit images with your ChatGPT subscription in OpenCode. Keep originals, resume batches, compare revisions and export stills or animations locally.

[Full guide](https://github.com/lazyalex616/GPT-Image-opencode/blob/v1.2.2/README.md) · [Chinese guide](https://github.com/lazyalex616/GPT-Image-opencode/blob/v1.2.2/README.zh-CN.md) · [Release archives](https://github.com/lazyalex616/GPT-Image-opencode/releases/tag/v1.2.2)

## Install in OpenCode 2

Add `gpt-image-opencode@latest` to the `plugins` array in `opencode.jsonc`. Keep other unrelated entries. If migrating from `opencode-gpt-imagegen` or a local build, replace its entry and disable any separate plugin registering the same tool names.

```json
{
  "plugins": ["gpt-image-opencode@latest"]
}
```

Reload OpenCode and verify `gpt-image-opencode` in `opencode plugin list`. For generation, use `/connect` with an OpenAI Codex browser or device code login that has image access. Token sharing alone does not grant image access. Generation and edits consume subscription allowance. Model, quality, native resolution and native GIF availability depend on the service.

The npm package bundles the six v1.2.2 builds for Windows x64/arm64, Linux x64/arm64 (glibc), and macOS x64/arm64. The plugin selects the build for the running process. No install script, additional binary download, Rust toolchain or local GPU is required.

## Tools

- `gpt_imagegen` generates a still or edits it using up to five references. Ask for a transparent cutout or set `requireNative` to verify the actual response before converting.
- `gpt_image_batch` processes a series and keeps a local journal. Use `maxCalls: 0` to preflight, then `maxCalls: 1` for a pilot. Keep the original PNGs and [review uncertain submissions](https://github.com/lazyalex616/GPT-Image-opencode/blob/v1.2.2/docs/batch-roadmap.md) before continuing.
- `gpt_image_review` compares existing stills, checks GIF timing and inspects sprite grids locally. Review flags are hints.
- `gpt_image_convert` exports PNG, JPEG and WebP at exact dimensions. A resized 4K export does not establish native 4K resolution.
- `gpt_imagegen_gif` requests a native GIF or assembles local frames. [Optional Python tools](https://github.com/lazyalex616/GPT-Image-opencode/blob/v1.2.2/python/README.md) add GIF retiming and optical-flow interpolation. Set `pythonPath` to an isolated interpreter and `ffmpegPath` to a local FFmpeg executable for video export.

## New in 1.2.2

The Windows desktop updater releases its old process as soon as the replacement starts, including silent updates in the tray.

## New in 1.2.1

A second computer can use a synced Hub guide and install its own runtime. Each computer keeps its own agent choices.

## New in 1.2.0

The companion desktop app adds per-agent controls, language and theme preferences, optional startup in the tray and verified Windows updates. This npm package continues to install the OpenCode plugin separately.

## New in 1.1.1

The plugin checks filenames before submitting a generation or starting a batch. Directory paths and bare extensions are rejected. Mixed-case extensions work for all supported formats. The Hub bridge checks the planned output format against the filename before sending a request.

## Desktop manager

The separate Hub manager now starts every scan with no agents selected. Codex is an optional target. ChatGPT remains outside the deployment list. You can still sign in through the official Codex client to use your subscription from supported agents. If the old manager cannot update, open the new version and select your agents again.

## Reference handling in 1.0.1

Hub keeps reference images in memory and waits for a validated result before staging an output file. Install the matching Hub CLI to get these fixes when using the optional bridge.

## Hub 1.0 features

The optional Hub bridge accepts reference roles, literal text, native verification and paid edit masks. The separate Hub CLI supports shared resumable batches and review. Subscription jobs use composition ratios. The renderer picks the source pixels. For cross-agent setup, get the separate [GPT-Image Hub download](https://github.com/lazyalex616/GPT-Image-opencode/releases/tag/v1.2.2). The desktop manager deploys the Skill and CLI and reports usage. Point `GPT_IMAGE_HUB_BIN` at the trusted absolute CLI path before starting OpenCode to opt in to the additional `gpt_image_hub` tool. Existing installations keep five tools. The [Hub guide](https://github.com/lazyalex616/GPT-Image-opencode/blob/v1.2.2/hub/README.md) explains subscription and optional paid access.

## Review and recovery

Ask for a health or capabilities check with `gpt_image_review`. Only its explicit `probe` mode spends generation quota. Strict native batches test each combination before expanding. Use reference guides, exact text, agent review, budgeted revisions and animated GIF batches. The subscription selects the renderer and source pixels. The local journal holds received originals until saved and supports recovery after output failures.

For local processing only, try asking OpenCode to compare two existing images or convert a PNG into a 320 × 180 WebP. Generation sends prompts and references to the configured image service. Set the plugin option `preview: false` to omit preview thumbnails from conversation results.

Independent MIT fork maintained by [lazyalex616](https://github.com/lazyalex616/GPT-Image-opencode), based on [Yuji Hatakeyama's opencode-gpt-imagegen](https://github.com/yuji-hatakeyama/opencode-gpt-imagegen). See LICENSE, NOTICE.md and each platform's dist/THIRD-PARTY.txt.
