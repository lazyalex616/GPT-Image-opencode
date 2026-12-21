# GPT-Image-opencode

**English** · [简体中文](README.zh-CN.md)

Generate and edit images in OpenCode using your ChatGPT subscription. Keep the original file, compare revisions, and pick up an interrupted series without sending the same request again.

[Download](https://github.com/lazyalex616/GPT-Image-opencode/releases/latest) · [Batch guide](docs/batch-roadmap.md) · [Rust CLI](engine/README.md) · [Optional animation tools](python/README.md) · [Build and test](CONTRIBUTING.md)

This is an independent MIT fork of [Yuji Hatakeyama's opencode-gpt-imagegen](https://github.com/yuji-hatakeyama/opencode-gpt-imagegen). The OpenCode adapters are TypeScript. A bundled Rust executable handles decoding, validation, saving and export. No local AI model or GPU is required.

## Install

For npm, add `gpt-image-opencode@latest` to the OpenCode 2 `plugins` array. The [npm package](https://www.npmjs.com/package/gpt-image-opencode) includes all five platform builds. Follow step 3 for login. Use just one registration per host.

For a manual installation, use the following steps.

1. Download the archive for your machine from Releases. Choose `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64` or `darwin-arm64`. Check the archive against `SHA256SUMS` and unpack it into a permanent directory.
2. In your OpenCode 2 `opencode.jsonc`, replace the original `opencode-gpt-imagegen@latest` entry with the plugin below. Keep your other plugins and settings. Point `package` at the extracted `dist` directory. Remove duplicate registrations of `gpt_imagegen` and `gpt_imagegen_gif` from that configuration.
3. In `/connect`, choose OpenAI and a Codex browser or device code login with image access. Some OpenCode versions label these methods “legacy”. Token sharing alone does not provide this access. Reload OpenCode and check `opencode plugin list` for `gpt-image-opencode`.

```json
{
  "plugins": [
    {
      "package": "./installed/gpt-image-opencode/dist",
      "options": { "concurrency": 3, "maxRedraws": 0, "timeoutMs": 300000 }
    }
  ]
}
```

Start with a request like “Draw a folded paper boat with a transparent background. Save boat.png and check that the background pixels are actually transparent.” One generation uses subscription allowance. The plugin never switches to a paid API or a different image provider on failure.

## Tools

| Tool                | Example                                                                       |
| ------------------- | ----------------------------------------------------------------------------- |
| `gpt_imagegen`      | Edit the boat photo. Keep the lettering and remove the background.            |
| `gpt_image_batch`   | Make four seasonal covers with the same boat. Change just the winter version. |
| `gpt_image_review`  | Compare the originals side by side, flag duplicates and check the logo.       |
| `gpt_imagegen_gif`  | Ask GPT for a looping GIF of the boat rocking on water.                       |
| `gpt_image_convert` | Export a copy at 320 × 180 WebP, under 80 KB.                                 |

### Long prompts in 0.5.1

A still, native GIF or individual batch job can use **32,000 Unicode code points** across the prompt and its labeled instructions. A 527-character style fits. Aim for 8,000 characters each for style and character, 1,000 per palette entry, 2,000 per exclusion and 4,000 per reference role. These are suggestions. Each field can use the available space in the combined prompt. Palette and exclusion lists accept 64 entries each.

The plugin preserves the content and reports the excess before submitting a request. It counts labels and separators. When its optional size sentence would exceed the limit, only the structured size parameter is sent alongside the full prompt. An oversized redraw instruction skips that redraw. Each review list (`checkText` or `criteria`) allows 64 items and 8,192 characters in total.

### Still images and edits

```json
{
  "prompt": "Keep the blue hull, folds and lettering. Remove the background.",
  "images": ["boat.png"],
  "referenceRoles": ["Product and exact lettering"],
  "cutout": "shadow",
  "out": "boat-cutout.png",
  "size": "1672x941",
  "review": true,
  "checkText": ["Harbor"]
}
```

- `size` is a composition hint. Omit it when supplying `nativeSize` or `resolution` to infer the closest shape. Dimensions accept `x`, `X` and `×` with optional spaces. Choose `1254x1254`, `1536x1024`, `1024x1536`, `1448x1086`, `1086x1448`, `1672x941` or `941x1672`.
- Attach up to five PNG, JPEG or WebP references, at most 12 MiB each and 24 MiB combined. Use one `referenceRoles` entry per input. Share `character`, `style`, `palette` and `avoid` between edits.
- Choose `background: "transparent"` or `alpha: true` for transparency. With a reference, `cutout: "subject"` requests clean edges and `"shadow"` asks GPT to preserve a contact shadow. The receipt distinguishes an alpha channel from actual transparent pixels. Inspect fine hair and translucent edges visually.
- For a separate delivery, choose `resolution` in pixels, `fit` of `contain`, `cover` or `stretch`, and `output_format` of `png`, `jpeg` or `webp` with matching extension. The filename determines the format if omitted. JPEG cannot preserve alpha. Optional `trim` removes fully transparent margins. `export_quality` and `maxBytes` control the local encoder. The source PNG is retained even if export fails.
- `gpt_image_convert` takes `inputs` (up to 16), `outDir` and `format`. Choose `size` or `preset`. Options include `fit`, `quality`, `background`, `maxBytes` and either `trim` or `centerAlpha`. Re-encoding strips source metadata.

### Request native pixels and verify the result

```json
{
  "prompt": "A watercolor harbor at dawn",
  "size": "1672x941",
  "nativeSize": "3840x2160",
  "nativeQuality": "high",
  "model": "gpt-image-2.6-sunburst",
  "requireNative": true,
  "out": "harbor.png"
}
```

The subscription service decides which model, size and quality it returns. In tests, a 3840 × 2160 Sunburst request returned 1672 × 941, medium quality, labeled `gpt-image-2-codex`. That label does not identify a particular 2.6 variant. A local 4K export is always labeled as a conversion.

`nativeSize` overrides the shape hint. Both edges must be multiples of 16, at most 3840 pixels, aspect ratio up to 3:1, with 655,360 to 8,294,400 pixels in total. `nativeQuality` accepts low, medium or high. Model hints include `gpt-image-2`, `gpt-image-2.6` and its `-sunburst` and `-flare` variants. Omit the model if you care only about pixels. With `requireNative`, unmet or unconfirmed requirements set `nativeSatisfied` to false. The actual source stays on disk and no conversion or retry follows.

### Review existing work

`gpt_image_review` accepts up to 16 stills in `inputs` and an optional PNG contact sheet destination `out`. Compare the original and a revision in input order. Identical files are checked by SHA-256. Other signals, including similar composition, blank images, edge contact and possible matte color, are heuristics. Use `mode: "gif"` for timing and motion or `mode: "grid"` to inspect one sprite sheet.

OpenCode 2 can attach a preview up to 256 pixels across to a vision-capable conversation. Set `preview: false` to opt out. V1 and known text-only models receive text. With permission, `review: true` on a generation includes the first two reference thumbnails. Use `checkText` for exact spelling and `criteria` in the review tool for identity, anatomy, logos or continuity. The agent should inspect full-size details before acceptance. There is no automatic OCR or semantic guarantee.

### Resume a series

Save this private manifest as `weather.json`. Named presets can hold character, product and scene references. A job overrides its preset, which overrides the defaults.

```json
{
  "defaults": { "size": "1254x1254", "style": "cut paper", "palette": ["blue", "cream"] },
  "presets": { "boat": { "images": ["boat.png"], "referenceRoles": ["Preserve the boat and name"] } },
  "jobs": [
    { "id": "rain", "preset": "boat", "prompt": "A rainy crossing", "out": "rain.png" },
    { "id": "snow", "preset": "boat", "prompt": "A snowy crossing", "out": "snow.png" }
  ]
}
```

Run `{"batch":"weather","manifest":"weather.json","maxCalls":0}` for preflight. Change `maxCalls` to 1 for a pilot. Continue with `{"batch":"weather","action":"resume","maxCalls":1}`. File manifests support up to 10,000 jobs, with at most 100 jobs per segment. Inline requests support 100 jobs. Each file run needs an explicit request cap. Use `budget` for the plan, `select` for particular IDs, `rework` for a named revision, and `parent` to branch from a saved revision.

Use `status`, `pause`, `resume` or `cancel` to control scheduling. Pausing does not unsend requests. Use `history`, `restore`, `overview` and `localOnly` to inspect, recover and re-export without generation. Keep source files and private manifests. See [recovery and examples](docs/batch-roadmap.md).

### Native GIFs and optional exports

```json
{
  "prompt": "A small paper boat rocking gently on water. Fixed camera, seamless loop.",
  "out": "boat.gif",
  "frame_count": 10,
  "frame_duration_ms": 100
}
```

A prompt requests a native GIF, optionally using still `images`. Request 2–16 frames at 20–2000 ms per frame. All frames are decoded before the original bytes are saved. Availability varies by account. A failed request never starts an alternate generation.

Grids can have up to 240 rows or columns and 256 cells total. Select 2–240 frames. Frame lists accept spaces, leading zeros and English or Chinese commas. For an explicit local job, use `inputs` in order or `sheet` with `cols` and `rows`. Try `autoGrid: true` for separated cells. Ambiguous sheets need manual coordinates. `centerAlpha` recenters visible pixels and can remove intentional movement. Choose `once` or `loop`. Rust exports GIF, WebP, APNG, a PNG `sheet` or a `sequence` directory with timing metadata.

[Optional Python tools](python/README.md) support `sourceGif`, `speed`, `playback`, `stabilize`, `maxBytes` and optical flow. Configure an absolute `pythonPath`. For MP4 and WebM, also set `ffmpegPath` to a trusted installed executable. No executable is downloaded by the plugin. Resampling a GIF preserves its duration by default. Interpolated frames are estimates. For example, `{"sourceGif":"boat.gif","out":"smooth.webp","interpolate":6,"fps":60,"width":512}` requests 60 fps playback. GIF delays have 10 ms granularity and some players stretch short frames. Prefer WebP for high frame rates. Reported frame rates describe the encoded file.

## Limits and privacy

Default concurrency is 3. Keep it at 1–3 on small laptops. An explicit ceiling up to 32 is available for batch work. The service can rate-limit requests at any level. Automatic redraws require both `redraws` and `maxRedraws`, defaulting to zero and capped at two. Errors with uncertain outcomes never trigger an automatic replay. Existing outputs are preserved under versioned filenames. External directories require host authorization.

The optional `baseURL` proxy receives the prompt and references, never the host's ChatGPT credentials. Leave it unset for direct subscription access. `enginePath` or `GPT_IMAGE_BIN` can point to a matching absolute executable. Set `convert: false` to disable the standalone converter. See [NOTICE](NOTICE.md) for credits.
