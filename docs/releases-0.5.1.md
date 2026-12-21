## GPT-Image-opencode 0.5.1

[English](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.1/README.md) · [简体中文](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.5.1/README.zh-CN.md) · [npm](https://www.npmjs.com/package/gpt-image-opencode)

- A shared 32,000-character prompt budget replaces the 500-character field cap for stills, native GIFs and batch jobs. Long instructions stay intact. Diagnostics show field lengths and excess without quoting the prompt.
- Batch preflight distinguishes encoding, JSON and field errors, preserves the last valid resume position and honors cancellation during permission checks. Ambiguous submissions remain visible for review.
- Dimensions accept `x`, `X` or `×`. A native or delivery size can supply the missing shape hint. Still exports infer the format from the extension. Transparent JPEG and explicit format mismatches still fail before submission.
- Reopen a 16 × 15 sprite sheet, use spaced or zero-padded frame lists and resize equal-sized Python inputs directly. Transparent centering also works with the optional Python engine.
- Keep one plugin entry. For manual installations replace the whole platform build. Existing source images and batch receipts remain usable.
