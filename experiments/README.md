# GPT-Image Hub experiments

These probes are outside the distribution. The plugin, the npm entry point and CI never run a live probe automatically.

## ChatGPT through the official Codex client

This experiment uses the [Codex app-server protocol](https://learn.chatgpt.com/docs/app-server) over stdio. Codex owns the login, account store and refresh. The probe starts a private process with ChatGPT authentication required. It does not open an HTTP listener for generation, read credential files, pass through an API key, call a private HTTP endpoint or start OpenCode. The [third-party token-sharing preview](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) excludes image generation. A generic OAuth sign-in alone is insufficient.

Use a trusted, installed Codex executable on PATH or set `CODEX_BIN` to its absolute path. Run from the repository root with Node 26. Run `npm run build` before testing images.

| Command                                                  | What it does                                                                                                                                                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node experiments/codex-subscription.mjs status`         | Ask the existing Codex profile for its account type. Never print account identity.                                                                                                           |
| `node experiments/codex-subscription.mjs login-preview`  | Start a managed sign-in with an empty temporary home and cancel it without showing or storing the one-time code. On occupied or Windows-reserved callback ports try the managed device flow. |
| `node experiments/codex-subscription.mjs png --one-turn` | Spend subscription allowance on a single ephemeral turn asking for a transparent PNG.                                                                                                        |
| `node experiments/codex-subscription.mjs gif --one-turn` | Request four frames at 150 ms each with the experimental animation flag scoped to this process.                                                                                              |

An existing ChatGPT login is required for the last two commands. For first use, complete the [official Codex sign-in](https://developers.openai.com/codex/auth) directly in Codex. Where localhost callbacks are blocked, use `codex login --device-auth` if enabled. A desktop client can hand off to the same managed flow via `account/login/start`, wait for `account/login/completed`, then confirm `account/read`. Cancel a pending login by its login ID. Do not reuse a login URL, persist device codes or accept a sign-in token in an agent prompt.

The tested CLI exposes the image tool through a model turn. It has no direct image RPC. The client checks the thread and turn, counts image calls and validates the completed artifact through the same Rust binary used by the plugin. It preserves the exact encoded bytes in a private temporary working directory. A timeout, missing bytes or multiple calls fail the probe without resubmitting. Inspect existing results before any manual retry. One turn is a test boundary, not a guaranteed server-side spending cap.

On Windows with Codex CLI 0.180.0-alpha.5.1, an existing ChatGPT session produced a transparent 1254 × 1254 PNG and a 440 × 440 GIF with four distinct 150 ms frames. A fresh profile obtained a device authorization challenge after the callback failed with Windows error 10013. The challenge was canceled before user approval, so this run did not test a fresh token exchange. This validates a route independent of OpenCode with an installed Codex client. Availability can change by account and client build.

## Interoperability

`bun test experiments/shared-engine.test.ts` uses a simulated OpenCode host and a mock PNG response. A separate process consumes the image bytes through the packaged Rust CLI without credentials. The test also checks project boundaries and verifies that the original is unchanged. For live interoperability, the PNG and GIF from the two probes were given to an isolated OpenCode client for local conversion and motion review. The 320 × 180 WebP export preserved transparency. Both originals remained unchanged.
