## GPT-Image-opencode 0.5.0

[English guide](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.0/README.md) · [简体中文](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.0/README.zh-CN.md)

This release includes the remaining 0.4.x work. Replace the full `dist` directory with the matching platform build. Keep your existing OAuth login and private batch state.

- Resume file manifests of up to 10,000 jobs in bounded segments. Use a pilot, per-run and cumulative limits, adaptive scheduling, pause, cancellation and shared rate-limit handling. Unknown outcomes stay blocked.
- Reuse named styles and references, edit a historical revision, compare versions, and export several sizes from one verified source.
- Request native size and quality. Strict mode keeps the actual file and stops on an unmet or unconfirmed request. Subscription access cannot guarantee 4K or a named 2.6 variant.
- Inspect still images, GIF timing and sprite grids with `gpt_image_review`. Ask GPT for cutouts and check real alpha. The Rust engine can trim transparent margins and export APNG, frame sequences and sheets.
- Preserve one-shot GIF timing and optionally retime, reverse or export video using an explicitly configured Python interpreter and FFmpeg. No local AI model, GPU or paid API fallback is required.

Verify the archive against `SHA256SUMS`. Source archives alone do not include the platform binary.
