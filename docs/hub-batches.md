# Shared Hub batches

A supported local agent with the installed Hub CLI can start a batch. Another agent on the same computer and OS account can continue it. Give both agents the same private manifest and project directory. Existing OpenCode plugin journals stay separate.

After upgrading to 1.0.2, you can still read older journals with `tasks` or `batch` status. To resume a manifest that labels jobs with `"agent": "codex"`, change the label to your current supported agent, such as `opencode`. Keep the batch ID, ordered jobs and output paths unchanged.

## Try three covers

Save this UTF-8 file as `book.json` in your project and run `gpt-image-hub batch --file book.json`. Use `batch --stdin` for a pipe. Choose a unique batch ID per OS account. Batch and item IDs accept letters, digits, hyphens and underscores up to 96 UTF-8 bytes.

```json
{
  "id": "fox-book",
  "action": "plan",
  "shared": { "prompt": "Cut-paper dioramas. Keep the white fox in a gold scarf." },
  "concurrency": 3,
  "adaptive": true,
  "maxTotalRequests": 5,
  "reviewEvery": 2,
  "jobs": [
    { "id": "dawn", "job": { "mode": "subscription", "prompt": "Watching sunrise", "out": "dawn.png" } },
    { "id": "day", "job": { "mode": "subscription", "prompt": "At a mountain lake", "out": "day.png" } },
    { "id": "night", "job": { "mode": "subscription", "prompt": "Under the stars", "out": "night.png" } }
  ]
}
```

The plan checks options and local inputs without generating. Set `action` to `run` for the first generation. Two images are ready for review before the last starts. To approve each image after inspection, send one object per call to `batch --stdin`.

```json
{ "id": "fox-book", "action": "approve", "item": "dawn", "revision": 1 }
```

Do the same for `day`. Change the manifest action to `resume` and run it again. The last image will also need approval. Use `reviewEvery: 0` for unattended operation. Unmet native requirements still enter review. In-flight items may finish after a pause, cancellation or unmet requirement.

Each nested `job` uses the [single-job schema](../hub/README.md). `shared.images` and optional `shared.referenceRoles` precede item references. Shared and individual images count toward the same limit. Keep a separate output filename per item. A shared reference improves consistency but cannot guarantee the same character.

## Controls and recovery

`gpt-image-hub tasks` lists local batch summaries. Use `batch --stdin` with one of the following objects for details and controls.

| Request                               | Behavior                                                             |
| ------------------------------------- | -------------------------------------------------------------------- |
| `{"id":"fox-book","action":"status"}` | Inspect item IDs, revisions, receipts and history.                   |
| `{"id":"fox-book","action":"pause"}`  | Prevent further submissions. Resume with the full manifest.          |
| `{"id":"fox-book","action":"cancel"}` | Permanently stop new work for that ID. Existing files are preserved. |

To redraw one item, supply its current revision and replacement job. Include the same shared options if you still want them. Keep the new job in the private manifest before continuing. A stale revision number is rejected.

```json
{
  "id": "fox-book",
  "action": "revise",
  "item": "night",
  "revision": 1,
  "shared": { "prompt": "Cut-paper dioramas. Keep the white fox in a gold scarf." },
  "job": { "mode": "subscription", "prompt": "Under the stars with fireflies", "out": "night.png" }
}
```

- Read the returned `state`, including `review`, `limited`, `paused` and `uncertain`. An exit code of zero means the command handled the request. Check `completed` against `total` to verify completion.
- `run` and `resume` compare the ordered IDs, effective options, references, mask and output locations. A changed agent label alone is accepted. Saved files are verified against their digests. Do not reuse a different batch ID for the same work, since this bypasses duplicate prevention.
- The runner writes a durable checkpoint before submission. A lost response, interrupted request, failed save or modified output requires review. Check local images and provider usage before authorizing a new `revise` request. Resuming never replays an uncertain item. `preflightRetries` accepts 0–2 retries before submission only, default 0.
- Before subscription work, the runner checks the official Codex windows, up to once every five minutes during a long run. A confirmed empty shared window pauses the batch with `subscriptionExhausted`. It never switches to a paid API. Missing quota data cannot predict a remaining image count.
- A user-wide pool limits Hub batches to 32 concurrent workers. The default batch concurrency comes from settings (initially 3). Explicit `concurrency` accepts 1–32. Adaptive scheduling starts at up to three, grows after successful jobs and halves after latency spikes. Use `adaptive: false` for a fixed ceiling. Single jobs and the OpenCode plugin's own scheduler are independent.
- `maxTotalRequests` includes revisions. Paid jobs require `--allow-api` for each invocation plus a positive `maxPaidRequests` budget at batch setup. Local request and spending limits also apply. `resume` can raise the batch limits within those settings. Cost calculations use your estimated price per image. Only the provider can confirm actual charges.
- Keep manifests private. The local journal under `~/.local/share/gpt-image-hub/batches` stores IDs, states, counts, hashes and selected image metadata including paths. Keep secrets out of IDs and filenames. Prompts, image contents and keys stay out of the journal. Leave the small lock files in place. Concurrent processes need stable lock paths.
