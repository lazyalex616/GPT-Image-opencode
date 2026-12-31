# GPT-Image Hub

Install the tools once, then ask your local agent to generate or edit an image. You can close the manager when setup is complete. The Rust CLI checks requests, routes them through the selected account and verifies saved files. The existing five OpenCode tools keep their own subscription session and support batches, history and conversions.

## Quick start

1. Choose the desktop installer for your CPU from [Releases](https://github.com/lazyalex616/GPT-Image-opencode/releases/latest). The Windows ZIP includes the original manager (`GPT-Image-Hub-Desktop.exe`). Keep all three executables together. On macOS and Linux, the Hub tarball contains just the CLI and engine. Under **Accounts / 账号连接**, check your existing ChatGPT login. Subscription access uses the official Codex client. API access is optional.
2. Open **Agents / Agent 部署**. All checkboxes start clear. Select the clients you want, then click **Install / 安装所选** or **Update / 更新所选**. All compatible agents that read the same directory may see the skill. Existing sessions stay open.
3. In a new agent chat, ask “Use GPT-Image Hub to draw an orange lantern as a transparent PNG and save it as lantern.png.” The client needs permission to run local commands. **已部署** means the files are present. The host controls skill discovery, trust and tool use.
4. **Usage / 额度与用量** shows the plan, remaining percentages and reset times that the official client reports. [Pro images count against shared usage](https://help.openai.com/en/articles/11084440-images-in-chatgpt). The shared allowance is rolling out to Plus. There is no reliable conversion to a number of images. Statistics only count files saved through this Hub since counting was installed. The counters contain a local date and totals, with no prompts, paths or identifiers.

## Series and native checks

See [Shared Hub batches](../docs/hub-batches.md) for planning, review, recovery and per-item revisions. Use `tasks` for summaries and `settings` to read preferences. Pipe the full modified JSON to `settings --stdin` to save it. Configure estimated US cents per paid image and a per-batch budget. The guard uses your estimate. Only the provider can confirm final charges. Consent is never saved.

Use `capabilities` to check provider support and local evidence without generating. `verifySize` (for example `3840x2160`) and `verifyModel` add acceptance checks. A subscription job retains the original when checks fail. Only a reported image model counts as evidence. Inspect `satisfied`, `unconfirmed`, GIF `loopPlays` (zero is infinite), frame delays, transparency and PNG `diagnostics.clearRatio`.

Use `exactText` for literal lines and inspect spelling visually. Bind each reference using `referenceRoles`, such as character, scene or palette. For paid still edits only, supply a PNG `mask` matching the first image. Fully clear pixels indicate the edit area. See the [Images edits reference](https://developers.openai.com/api/reference/resources/images/methods/edit/).

Set `agent` to a supported client ID to label successful saves. Local counters cover weeks starting Monday, calendar months, failures, preflight retries, estimated US cents, unpriced saves and observed subscription features. Earlier 0.7 totals remain readable. Detailed history starts at upgrade.

## Deployment

List profiles with `agents scan`. A command, an application and a configuration directory are distinct signals. A configuration directory alone cannot launch a command. Discovery uses the bundled global skills table from [Vercel Skills](https://github.com/vercel-labs/skills), with CLI aliases and lookup paths informed by [Orca](https://github.com/stablyai/orca) and [T3 Code](https://github.com/pingdotgg/t3code). To refresh the table, update the pinned source in `scripts/sync-agents.mjs` and run it with Node after installing desktop dependencies.

Pipe `{"id":"claude","operation":"disable"}` to `gpt-image-hub agents manage --stdin`. Operations are `install`, `enable`, `disable` and `uninstall`. These manage the Hub integration for that agent. Some applications share a skills directory, so disabled clients may still show the guide. The CLI checks the agent ID on labeled image jobs. The agent application itself stays installed.

Read desktop preferences with `desktop preferences`. To save, pass `language`, `theme`, `autoStart`, `silent` and `autoUpdate` to `desktop save --stdin`. Language is shared with the CLI. Other image defaults are preserved.

Use `agents repair --stdin` with selected targets to restore managed files. `agents update` checks GitHub. On Windows use `agents update --apply` to activate a verified build alongside the old one. `agents uninstall --confirm` removes owned skill files and managed registrations where applicable. Account data, user files, externally managed registry entries and immutable runtimes remain available.

[WorkBuddy](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Skills-Market) supports importing skill packages. For WorkBuddy and Doubao Work, export and import a skill in a compatible local client. Check local executable support separately. Discovery alone cannot verify an account or permission to run commands.

Run `gpt-image-hub agents scan` for a read-only inventory. For example, pipe `{"targets":["opencode","cursor"]}` into `gpt-image-hub agents deploy --stdin`. Check the result for each selected ID. A client must be detected and support deployment. Use `gpt-image-hub quota` to refresh account and local usage without requesting an image.

- OpenCode, Cursor, Grok Build, Gemini CLI, Qwen Code and Copilot CLI can discover the shared guide at `~/.agents/skills/gpt-image-hub`. For Claude Code and TRAE CN, selecting the client links its dedicated folder to the same source. Other clients can require manual import. **Export skill / 导出技能包** creates a directory and a Windows ZIP with the guide, binaries and notices. No credential is included. Verify local command support and the client's package rules before import.
- One runtime is installed per user under `~/.local/share/gpt-image-hub/runtime/<digest>`. The command reads the user's existing Codex session or the separate Hub key. The installer verifies the runtime before switching `active.txt`. Previous runtimes stay available to running commands. External edits and other same-name skills block replacement.

### Upgrading from 1.0.1 or earlier

Codex is off by default. Starting with 1.2.0, you can install a private Codex guide explicitly. ChatGPT remains outside the deployment list. The official Codex client still handles subscription sign-in and image requests for supported agents. Hub retains your account, generated images and batch history.

An older manager may include Codex in its automatic update request. If that update fails, extract the latest Hub archive, open the new manager, and select the supported agents again. Keep the shared skill directory in place for clients that use it. Existing sessions may retain the previous skill until a new chat starts.

- With a compatible version-1 registry, Hub registers the skill for OpenCode on this machine. The visibility engine excludes Codex. Hub can migrate its own unmodified single-machine registration. It leaves custom entries alone.
- Without a registry, Hub checks for an existing Codex profile in `CODEX_HOME` or `~/.codex`. It disables only the absolute path to the shared Hub `SKILL.md` in that profile. A conflicting entry, including an explicit manual enablement, stops deployment. Hub does not create a Codex profile.
- Other clients may discover the skill by reading the shared directory, even if you did not select them. If you install Codex later or use a separate profile, check its skill visibility settings.

## Command-line jobs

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

Paid generation requires `--allow-api` for that invocation. The Skill requires explicit user authorization for paid calls. A failed subscription job never triggers a second API request. If a job times out, check the local files and provider usage before deciding on another attempt.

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
- Optional `images` accepts 1–5 selected PNG, JPEG or WebP stills, up to 12 MiB each and 24 MiB combined. An edit sends those original bytes, including any embedded metadata, to the chosen provider. Only the selected references are included.
- Choose `background` as `auto`, `opaque` or `transparent`. JPEG cannot preserve transparency. GIF accepts 2–16 frames with 20–2000 ms per frame in 10 ms increments. The local GIF decoder supports edges up to 2048 pixels. Actual frame sizes and project permissions remain subject to provider limits.
- API controls include `quality`, `complexity` (2.6 only), `output_compression` for JPEG/WebP, and named GPT Image 2, 2.5 or 2.6 models. The default paid model is `gpt-image-2.6-sunburst`. Enter `gpt-image-hub models` to query the project's image model catalog. The CLI accepts only supported model aliases. Check the [Images guide](https://developers.openai.com/api/docs/guides/image-generation) for provider limits.
- Use the path returned in the JSON receipt. Existing files get a new sibling with a suffix like `-v2`. The native image is decoded and checked before saving, without resizing or interpolation. The receipt distinguishes measured properties from `reported` API metadata. Check `satisfied` and `unconfirmed` before claiming a match. A subscription result does not identify the underlying model.

## Credentials and agents

Store the project key from the Windows manager or pipe it from a secret manager to `gpt-image-hub key set --stdin`. Windows Credential Manager protects the current user's saved key. Replacement requires `--replace`. On any platform a secret manager can inject `GPT_IMAGE_HUB_API_KEY` for one process, taking precedence over stored credentials. The Hub ignores generic `OPENAI_API_KEY`. The API client sends HTTPS directly to api.openai.com and does not follow redirects. Neither a key nor billing authorization belongs in a job file.

For a self-contained installation without managed updates, use `gpt-image-hub skill install --target shared` for an unmanaged `~/.agents/skills` directory. Use `gpt-image-hub skill export --dir staging` for managed registries and other clients. The exported directory contains the instructions and native executables for this platform. Register it according to the client’s rules. Existing folders are preserved.

To enable the optional OpenCode tool in a build from this branch, set `GPT_IMAGE_HUB_BIN` in the host environment to the trusted, absolute Hub executable path before startup. The sixth tool `gpt_image_hub` defaults to `action: "plan"`. Use `action: "generate"` for one request. Paid access additionally requires host setting `GPT_IMAGE_HUB_ALLOW_API=1` and an explicitly authorized `allowApi: true` on the tool call. Project options cannot enable it.

## Build from source

From the repository root run `npm run build`, `npm run build:hub` and `npm run test:hub`. The portable output is under `artifacts/GPT-Image-Hub-<platform>-<arch>`. Windows builds include a .NET Framework 4.8 desktop manager. The other targets build the two native binaries. Keep the package together and use trusted builds. This download is separate from the published npm package.
