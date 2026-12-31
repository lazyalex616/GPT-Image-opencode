# GPT-Image Hub

**English** · [简体中文](README.zh-CN.md)

Generate and edit images in OpenCode using your ChatGPT subscription. Keep the original file, compare revisions, and pick up an interrupted series without sending the same request again.

[Download](https://github.com/lazyalex616/GPT-Image-opencode/releases/latest) · [Batch guide](docs/batch-roadmap.md) · [Rust CLI](engine/README.md) · [Optional animation tools](python/README.md) · [Build and test](CONTRIBUTING.md)

This is an independent MIT fork of [Yuji Hatakeyama's opencode-gpt-imagegen](https://github.com/yuji-hatakeyama/opencode-gpt-imagegen). The OpenCode adapters are TypeScript. A bundled Rust executable handles decoding, validation, saving and export. No local AI model or GPU is required.

**1.2.1** lets a second computer reuse a synced Hub guide while keeping the runtime and client choices local. When GitHub rate limits anonymous checks, Hub can ask the installed GitHub CLI for public release metadata.

**1.2.0** adds [Settings and agent management](desktop/README.md). Search for a client, install its skill, switch it off or remove it. Codex is opt-in. Choose a language, appearance and login behavior. Windows setup EXE and portable builds can update themselves while the manager runs.

**1.1.1** checks filenames before generating an image. A directory or a bare extension in a batch stops the run before the first request. Mixed-case extensions such as .JPG and .WebP work across the plugin and Hub.

**1.1.0** adds a [desktop manager](desktop/README.md) for Windows, macOS and Linux on both Intel/AMD x64 and ARM64. Switch between light, dark and system appearance. The original Windows portable manager remains available.

**1.0.2** starts each scan with no agents selected. Choose the clients you want to install or update. That version excluded Codex and ChatGPT from deployment. Other agents can still use your ChatGPT subscription through the official Codex client. [Upgrading a shared installation](hub/README.md#upgrading-from-101-or-earlier)

**1.0.1** keeps Hub reference images in memory. Interrupting a request while waiting for Codex no longer leaves a reference copy or an empty output file. Update the [Hub CLI](hub/README.md) along with the plugin.

**1.0.0** brings [resumable batches](docs/hub-batches.md) to the shared CLI. The six-page Windows manager handles setup, usage, repairs and verified updates. [See the native image demo](docs/showcase.md). Download the Hub archive to deploy to several agents. The npm package `gpt-image-opencode` installs the OpenCode plugin only.

## Agent manager

Choose an installer for your operating system and CPU in [Releases](https://github.com/lazyalex616/GPT-Image-opencode/releases/latest). Use EXE or MSI on Windows, DMG on macOS, and DEB, RPM or AppImage on Linux. The ZIP on Windows contains the original manager. The Hub tarballs contain the portable CLI.

Open **Accounts** and check your ChatGPT login. In **Agents**, choose the clients you want and install the [shared Skill and CLI](hub/README.md). Then close the manager and ask your agent for an image. The separate OpenCode plugin keeps its own five tools and login.

## Install

For npm, add `gpt-image-opencode@latest` to the OpenCode 2 `plugins` array. The [npm package](https://www.npmjs.com/package/gpt-image-opencode) selects a bundled engine for your platform. Follow step 3 for login. Use just one registration per host.

For a manual installation, use the following steps.

1. Download the archive for your machine from Releases. Choose `win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, `darwin-x64` or `darwin-arm64`. Check the archive against `SHA256SUMS` and unpack it into a permanent directory.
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

### Check the service before a batch

Ask OpenCode to run `gpt_image_review` with `{"mode":"health"}`. The result includes the bundled engine version and hashes, optional executables, storage and active queue limits. `checkLogin: true` explicitly checks for a compatible host credential. The host may only expose a partial tool list. `mode: "capabilities"` lists plugin parameters alongside outcomes observed in the current project and route. It cannot enumerate an account's private server settings. Both checks use zero generation requests.

To test a wide composition, use the following `gpt_image_review` request. Only `probe` uses generation allowance and it requires `maxCalls: 1`. The plugin checks the decoded original.

```json
{
  "mode": "probe",
  "probe": { "format": "png", "aspectRatio": "16:9" },
  "maxCalls": 1,
  "out": "landscape.png"
}
```

A strict batch tries one job per capability group before admitting the rest. An unmet pilot pauses that group across resume. Use `autoReview: true` for an agent-reviewed sample, `maxCorrections` to cap revisions per item and `maxTotalRequests` to include corrections in the batch budget. `action: "review"` lists pending checks. Accept the specific ID and revision or send explicit feedback for a single edit. Originals stay available. [Batch examples](docs/batch-roadmap.md) cover continuation and recovery.

### Editing with a guide or a previous image

- Use `images` and `referenceRoles` for identity, product and layout references. Share a `preset` between related jobs. Describe invariants in `preserve`, requested changes in `changes` and literal text in `text`. An edit inherits transparent pixels from the first source unless overridden. Ask a vision-capable agent to check logos and exact text.
- Supply one matching PNG via `mask` (transparent edit region) or `markup` (annotation). The default appends it as a positioning reference and explains it to GPT. Reserve one of the five reference slots. `guideMode: "native"` sends the experimental field directly. It missed the marked circle in controlled subscription edits. Review the original and output before accepting either path.
- For a short edit sequence opt into `keepEditContext: true`. If the service returns a state, pass the resulting receipt ID as `continueFrom` with the unmodified saved PNG first in `images`. State stays in bounded process memory and expires. Use the same project and ChatGPT connection. Resume by file alone if the state is unavailable. An accepted state does not prove it affected the result.
- For a new native GIF, `motion` describes camera, loop and action. Request `background: "transparent"` if needed. `editGif` sends two or three sampled PNGs (first, middle and last) to generate a new GIF. The tool checks timing, dimensions and actual transparency. Local `sourceGif` processing remains separate.

### Long prompts

A still, native GIF or individual batch job can use **32,000 Unicode code points** across the prompt and its labeled instructions. A 527-character style fits. Aim for 8,000 characters each for style and character, 1,000 per palette entry, 2,000 per exclusion and 4,000 per reference role. These are suggestions. Each field can use the available space in the combined prompt. Palette and exclusion lists accept 64 entries each.

The plugin preserves the content and reports the excess before submitting a request. It counts labels and separators. If the optional ratio instruction would exceed the limit, the subscription request keeps the full user prompt and omits that instruction. An oversized redraw instruction skips that redraw. Each review list (`checkText` or `criteria`) allows 64 items and 8,192 characters in total.

### Still images and edits

```json
{
  "prompt": "Keep the blue hull, folds and lettering. Remove the background.",
  "images": ["boat.png"],
  "referenceRoles": ["Product and exact lettering"],
  "cutout": "shadow",
  "out": "boat-cutout.png",
  "aspectRatio": "16:9",
  "review": true,
  "checkText": ["Harbor"]
}
```

- `aspectRatio` is an optional composition hint for stills. Choose `auto`, `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3` or a custom `W:H` such as `21:9`. If omitted, a local delivery size can supply a shape hint. Use `auto` to leave the framing up to GPT.
- Attach up to five PNG, JPEG or WebP references, at most 12 MiB each and 24 MiB combined. Use one `referenceRoles` entry per input. Share `character`, `style`, `palette` and `avoid` between edits.
- Choose `background: "transparent"` or `alpha: true` for transparency. With a reference, `cutout: "subject"` requests clean edges and `"shadow"` asks GPT to preserve a contact shadow. The receipt distinguishes an alpha channel from actual transparent pixels. Inspect fine hair and translucent edges visually.
- For a separate delivery, choose `resolution` in pixels, `fit` of `contain`, `cover` or `stretch`, and `output_format` of `png`, `jpeg` or `webp` with matching extension. The filename determines the format if omitted. JPEG cannot preserve alpha. Optional `trim` removes fully transparent margins. `export_quality` and `maxBytes` control the local encoder. The source PNG is retained even if export fails.
- `gpt_image_convert` takes `inputs` (up to 16), `outDir` and `format`. Choose `size` or `preset`. Options include `fit`, `quality`, `background`, `maxBytes` and either `trim` or `centerAlpha`. Re-encoding strips source metadata.

### What the subscription controls

The service picks the model, quality and source dimensions. In a paired test, a 3840 × 2160 WebP request returned 1672 × 941 PNG via the subscription and the requested WebP via the separate OpenAI Images API. This plugin uses the subscription. It never falls back to API billing. GIF frame count and timing worked in our tests. Frame dimensions were selected by the service. Always check the returned file.

```json
{
  "prompt": "A watercolor harbor at dawn",
  "aspectRatio": "16:9",
  "requireNative": true,
  "out": "harbor.png"
}
```

`requireNative` checks the source before conversion or redraw. A still ratio allows 1% for rounding. If strict requirements fail, the original stays on disk. Use a separate export for exact delivery dimensions. Existing manifests and journals can still be read. Older non-strict model, quality, complexity and native size hints are omitted with a warning. A strict legacy job can reuse a matching source, but a new unsupported submission is blocked before spending quota. Explicitly configured compatible proxies retain their legacy options.

### Review existing work

`gpt_image_review` accepts up to 16 stills in `inputs` and an optional PNG contact sheet destination `out`. Compare the original and a revision in input order. Identical files are checked by SHA-256. Other signals, including similar composition, blank images, edge contact and possible matte color, are heuristics. Use `mode: "gif"` for timing and motion or `mode: "grid"` to inspect one sprite sheet.

OpenCode 2 can attach a preview up to 256 pixels across to a vision-capable conversation. Set `preview: false` to opt out. V1 and known text-only models receive text. With permission, `review: true` on a generation includes the first two reference thumbnails. Use `checkText` for exact spelling and `criteria` in the review tool for identity, anatomy, logos or continuity. The agent should inspect full-size details before acceptance. There is no automatic OCR or semantic guarantee.

### Resume a series

Save this private manifest as `weather.json`. Named presets can hold character, product and scene references. A job overrides its preset, which overrides the defaults.

```json
{
  "defaults": { "aspectRatio": "1:1", "style": "cut paper", "palette": ["blue", "cream"] },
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

The host shares scheduling and temporary throttling per route in `~/.local/state/gpt-image-opencode/requests.sqlite` or the configured `batchStateDir`. Use a private local directory and separate it for separate accounts. The journal holds technical receipts and temporarily retains original bytes while saving or after a save failure. After successful delivery it clears those bytes. Use `gpt_image_review` with `mode: "history"`, then `{"mode":"recover","receiptId":"…","out":"restored.png"}` for a recoverable original. If an outcome is unknown, inspect the folder and history before considering a new request. Enable `deduplicate: true` to reject simultaneous identical requests in the same project. No background retry service runs.

The default `balanced` profile chooses 1–3 concurrent requests. Set `profile` to `eco` for one and no default previews, `performance` for eight or `adaptive` for a memory-based ceiling up to 32. An explicit `concurrency` overrides this choice. An explicit ceiling up to 32 is available for batch work. The service can rate-limit requests at any level. Automatic redraws require both `redraws` and `maxRedraws`, defaulting to zero and capped at two. Errors with uncertain outcomes never trigger an automatic replay. Existing outputs are preserved under versioned filenames. External directories require host authorization.

The optional `baseURL` proxy receives the prompt and references, never the host's ChatGPT credentials. Leave it unset for direct subscription access. `enginePath` or `GPT_IMAGE_BIN` can point to a matching absolute executable. Set `convert: false` to disable the standalone converter. See [NOTICE](NOTICE.md) for credits.
