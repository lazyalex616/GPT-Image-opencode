# GPT-Image Hub preview

Run a single image job without an OpenCode server. The Rust CLI, portable skill, Windows desktop and optional OpenCode tool all use the same plan. The existing five OpenCode tools still use their own subscription session and support batches, history and conversions.

## Quick start

On Windows, keep the three executables together and open **GPT-Image-Hub-Desktop.exe**. Choose **账号连接** to check the current Codex login or configure an API project key. Use **图像创作** for generation or editing. **Agent 接入** detects local commands and can export the skill. No resident service or local AI model is required.

In a terminal, run `gpt-image-hub status` and then `gpt-image-hub login` if needed. Use `.\gpt-image-hub.exe` from a Windows folder or `./gpt-image-hub` on Linux and macOS. Use an installed official Codex CLI with image generation, animation and device login support. Set `CODEX_BIN` to a trusted absolute path if it is outside PATH. The login action runs the official device flow in a terminal. A different existing Codex account type is left alone. The app never imports OpenCode credentials. Status checks local credential presence and Codex account type. It does not make an image request or verify available credits.

Save a UTF-8 file named `job.json` and run `gpt-image-hub plan --file job.json`. Use `gpt-image-hub generate --file job.json` to generate once. Both commands also accept a JSON object piped to `--stdin`. Paths are relative to the working directory. Keep job files private.

```json
{
  "prompt": "An orange paper lantern swinging gently",
  "out": "lantern.gif",
  "frame_count": 4,
  "frame_duration_ms": 150,
  "background": "transparent"
}
```

| Mode                     | Route                                                                | Example                                                          |
| ------------------------ | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `subscription` (default) | Official Codex app-server using ChatGPT sign-in                      | PNG or native animated GIF, optional references and transparency |
| `auto`                   | Subscription for ordinary jobs. API when precise settings require it | Exact 3840×2160, named model or WebP                             |
| `api`                    | OpenAI Images API for every job                                      | Generation or edits with explicit project billing                |

Paid generation requires `--allow-api` for that invocation. The desktop asks before submission. A failed subscription job never triggers a second API request. If a job times out, check the local files and provider usage before deciding on another attempt.

```json
{
  "mode": "auto",
  "model": "gpt-image-2.6-flare",
  "size": "3840x2160",
  "quality": "high",
  "prompt": "A paper sailboat on a rose-colored lake",
  "out": "lake.webp"
}
```

- `prompt` and `out` are required. Use PNG or GIF with either route. JPEG, WebP and a static subset of SVG require the API. `aspectRatio` is a composition hint such as `16:9`. Use `size` instead for exact pixels. Keep the combined prompt within 32,000 characters.
- Optional `images` accepts 1–5 selected PNG, JPEG or WebP stills, up to 12 MiB each and 24 MiB combined. An edit sends those original bytes, including any embedded metadata, to the chosen provider. The skill and desktop do not upload directories.
- Choose `background` as `auto`, `opaque` or `transparent`. JPEG cannot preserve transparency. GIF accepts 2–16 frames with 20–2000 ms per frame in 10 ms increments. The local GIF decoder supports edges up to 2048 pixels. Actual frame sizes and project permissions remain subject to provider limits.
- API controls include `quality`, `complexity` (2.6 only), `output_compression` for JPEG/WebP, and named GPT Image 2, 2.5 or 2.6 models. The default paid model is `gpt-image-2.6-sunburst`. Enter `gpt-image-hub models` to query the project's image model catalog. The CLI accepts only supported model aliases. Check the [Images guide](https://developers.openai.com/api/docs/guides/image-generation) for provider limits.
- Use the path returned in the JSON receipt. Existing files get a new sibling with a suffix like `-v2`. The native image is decoded and checked before saving, without resizing or interpolation. The receipt distinguishes measured properties from `reported` API metadata. Check `satisfied` and `unconfirmed` before claiming a match. A subscription result does not identify the underlying model.

## Credentials and agents

Store the project key from the Windows window or pipe it from a secret manager to `gpt-image-hub key set --stdin`. Windows Credential Manager protects the current user's saved key. Replacement requires `--replace`. On any platform a secret manager can inject `GPT_IMAGE_HUB_API_KEY` for one process, taking precedence over stored credentials. The Hub ignores generic `OPENAI_API_KEY`. The API client sends HTTPS directly to api.openai.com and does not follow redirects. Neither a key nor billing authorization belongs in a job file.

Use `gpt-image-hub skill install --target shared` for an unmanaged `~/.agents/skills` directory. Use `gpt-image-hub skill export --dir staging` for managed registries and other clients. The exported directory contains the instructions and native executables for this platform. Register it according to the client’s rules. Existing folders are preserved.

To enable the optional OpenCode tool in a build from this branch, set `GPT_IMAGE_HUB_BIN` in the host environment to the trusted, absolute Hub executable path before startup. The sixth tool `gpt_image_hub` defaults to `action: "plan"`. Use `action: "generate"` for one request. Paid access additionally requires host setting `GPT_IMAGE_HUB_ALLOW_API=1` and an explicitly authorized `allowApi: true` on the tool call. Project options cannot enable it.

## Build from source

From the repository root run `npm run build`, `npm run build:hub` and `npm run test:hub`. The portable output is under `artifacts/GPT-Image-Hub-<platform>-<arch>`. Windows builds include a .NET Framework 4.8 desktop preview. The other targets build the two native binaries. Keep the package together and use trusted builds. This preview is separate from the published npm package.
