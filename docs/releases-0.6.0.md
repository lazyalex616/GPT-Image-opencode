# GPT-Image-opencode 0.6.0

This release combines the reliability work planned for 0.5.x with native generation and editing in 0.6. It keeps five OpenCode tools and the existing ChatGPT Images route.

- Check `gpt_image_review` with `mode: "health"` or `"capabilities"` before spending quota. Compare request hints with server labels and measured originals. Only an explicit review probe with `maxCalls: 1` can generate an image.
- Run one strict pilot per capability group. A mismatch holds the rest of that group across resume. Share cooldowns and concurrency across local sessions. Review a sample, approve or revise it and bound the entire batch including corrections.
- Recover a received image after a save failure from the private local journal. Unknown submissions remain visible. The plugin never repeats them automatically.
- Use exact text, preservation instructions, visual guides and short-lived opt-in edit state. Generate native GIF batches, check actual transparency and timing, or use sampled reference frames from an earlier GIF.
- Choose eco, balanced, performance or adaptive resource settings. The Rust engine uses less memory for common PNG inputs. No new model downloads, GPU requirements or automatic paid API fallback.

### What the subscription actually returned

In one controlled series, omitted model, fictitious model, invalid size and a Sunburst 4K request all yielded 1672 × 941 PNGs labeled `gpt-image-2-codex`. Neither Image 2.6 selection nor native 4K was confirmed. A 512 × 512 GIF request returned 440 × 440 with all four frames and 560 ms. SVG returned a PNG. In regional edits, an extra visual guide was more reliable than sending a native field alone. Review edits visually.

Use the archive for your platform and check SHA256SUMS, or install `gpt-image-opencode@0.6.0` from npm. Enable one copy only. The English and Chinese guides include the inspection, recovery and privacy settings.
