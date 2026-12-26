---

name: gpt-image-hub
description: Generate or edit images, draw transparent PNGs, make native looping GIFs, or request a specific GPT Image model or native 4K using GPT-Image Hub. Use for GPT 画图、生图、改图、透明图、原生动图 and exact image output requests.
---

# GPT-Image Hub

Use the local CLI from this skill. Keep the original files and send image requests from the agent. The Windows manager is for installation, accounts and usage only. Do not ask for account secrets. Use the user's existing local ChatGPT sign-in.

1. A portable export includes `bin/gpt-image-hub` beside this guide (`.exe` on Windows). If present, use that executable.
2. For a manager deployment read `~/.local/share/gpt-image-hub/active.txt` as plain text. Require exactly 64 lowercase hex digits. Use `~/.local/share/gpt-image-hub/runtime/<those digits>/gpt-image-hub` (`.exe` on Windows). Resolve `~` to the current user's home. Do not execute the contents of the text file. The companion `gpt-image` binary is in the same directory.
3. If the runtime is missing or invalid, suggest **Agent 部署** in GPT-Image Hub. Never download or replace the client on your own. Run from the user's project directory.

## Image jobs

1. Choose one prompt, a local `out` path and optional approved still references in `images`. Use absolute paths when the working directory is uncertain. Send one UTF-8 JSON object on stdin to `gpt-image-hub plan --stdin`. Planning does not contact a provider.
2. Default to `subscription` for PNG or native GIF. Set `aspectRatio` as a composition hint, for example `16:9`. Use `background: "transparent"` for cutouts. For GIF, use 2–16 frames and delays of 20–2000 ms in 10 ms increments. No local interpolation is implied.
3. Use `auto` for a specific model, exact native size, quality, complexity, JPEG, WebP or SVG. Read `paid` and `route` from the plan before running. A resized copy can be produced locally with the companion `gpt-image convert` command if requested. Label it as a local export.
4. Send the same object to `gpt-image-hub generate --stdin`. Add `--allow-api` only with explicit user authorization for paid API use. Do not read, request or write secrets in chat. Sign-in and API configuration belong in the user's own terminal or the desktop app.
5. Report the actual path, dimensions and any unmet requirements in the receipt. Check the original visually when relevant. Never repeat an uncertain request or change billing routes after failure.

Subscription example

```json
{
  "prompt": "A red paper lantern swaying gently in a seamless loop",
  "out": "lantern.gif",
  "frame_count": 5,
  "frame_duration_ms": 120
}
```

Paid native WebP example

```json
{
  "mode": "auto",
  "model": "gpt-image-2.6-sunburst",
  "size": "3840x2160",
  "quality": "high",
  "prompt": "A sunrise above a snowy ridge",
  "out": "ridge.webp"
}
```

Use `status` for connection state and `quota` for subscription usage and local counts. Shared usage percentages cannot be converted into remaining images. `models` explicitly queries the OpenAI API catalog. A catalog entry does not guarantee access to every option. In OpenCode keep using the existing plugin for batches, history and local conversions.
