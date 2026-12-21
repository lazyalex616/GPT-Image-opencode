# Batch generation, version history and page composition

## The released tool

GPT-Image-opencode 0.4.1 provides `gpt_image_batch` on OpenCode V1 and V2.
One call can plan or generate 1–100 PNGs. Use the same batch name and stable
job IDs when resuming. Choose distinct output names for clarity. The native
engine versions collisions and keeps earlier PNG files intact.

```json
{
  "batch": "field-guide",
  "action": "run",
  "concurrency": 3,
  "maxCalls": 1,
  "jobs": [
    { "id": "cover", "prompt": "A blue watercolor landscape", "size": "1024x1536", "out": "cover.png" },
    { "id": "map", "prompt": "An ink drawing of the same valley", "size": "1536x1024", "out": "map.png" }
  ]
}
```

This example authorizes at most one new attempt. Change `maxCalls` to 0 for
local preflight and to 2 to finish both jobs. Repeating the same run after the
first output is signed off reuses it. The tool checks reference bytes, PNG
targets and external directory permissions before starting. It runs one pilot,
then refills each free slot as an image completes. It reports results in input
order even if the call order differs.

A completed image has passed decoding and storage checks. A `review` flag
indicates technical differences such as dimensions or transparency, or an
image attached through manual reconciliation. The pilot lets the batch proceed
when it has a valid saved file. Use `maxCalls: 1` and inspect the first result
before continuing when the art direction needs confirmation. Images require
visual review. Batch mode disables inline thumbnails and automatic redraws.

## Edit and recover

The following are separate tool calls. First edit the cover using its completed
first revision. Fork an alternative from that same revision by giving it a new
ID. Then inspect the history and export a copy of the original without a
provider call.

```json
{
  "batch": "field-guide",
  "jobs": [
    {
      "id": "cover",
      "parent": { "id": "cover", "revision": 1 },
      "prompt": "Keep the framing, change the sky to sunset.",
      "size": "1024x1536",
      "out": "cover.png"
    }
  ]
}
```

```json
{
  "batch": "field-guide",
  "jobs": [
    {
      "id": "alternate",
      "parent": { "id": "cover", "revision": 1 },
      "prompt": "Use a misty morning palette instead.",
      "size": "1024x1536",
      "out": "mist.png"
    }
  ]
}
```

```json
{ "batch": "field-guide", "action": "history", "id": "cover" }
```

```json
{ "batch": "field-guide", "action": "restore", "id": "cover", "revision": 1, "out": "cover-original.png" }
```

- `action` defaults to `run`. Each job requires `id`, `prompt`, `size` and a
  PNG `out`. A job can also supply `model` as a request hint, `background`,
  `images` and a completed `parent` in this batch. Parent images come first.
  A parent must already exist before the call starts. Up to five references
  can be used per job, including its parent. Limits are 12 MiB per image and
  24 MiB per job. Transparency defaults to that of the first reference.
- Job fingerprints cover the selected route, model hint, prompt, size,
  background, parent revision and ordered reference content hashes. Reusing
  the same ID with changed inputs records a new revision. Changing only the
  output filename reuses the original. Use `restore` to export it elsewhere.
- `history` reads the last 100 receipts. For an individual ID supply
  `before: N` to show revisions older than N. History reports the paths
  relative to this project and hides external file locations. It does not
  check file contents until the image is reused.
- `restore` reads the original PNG, verifies the recorded digest and saves it
  under a non-conflicting name. Keep the actual files. The database contains
  receipts and cannot reconstruct a deleted image.

| Status          | Next step                                                                               |
| --------------- | --------------------------------------------------------------------------------------- |
| done, reused    | Use the returned path and review the image.                                             |
| held, cancelled | Resume with the same job list when ready.                                               |
| running         | Check history before starting another call.                                             |
| rejected        | Correct the request or use `retryRejected: true` to explicitly retry a known refusal.   |
| unknown         | Check for an existing output. Never replay automatically.                               |
| unverified      | The original output is missing, unreadable or changed. Recover the original file first. |

If a crash occurred after saving a file but before recording its digest, first
verify that the recovered PNG belongs to the unresolved request. With user
confirmation, attach it with the following local operation. This records a
digest and marks the result for review. The tool cannot prove which request
produced an unsigned file.

```json
{ "batch": "field-guide", "action": "reconcile", "id": "map", "revision": 1, "out": "map.png" }
```

## Limits and privacy

- The plugin option `concurrency` defaults to 3, with a maximum of 8. A call
  can choose a lower limit. To use more than 3, increase both the option and
  the tool argument. The minimum active plugin ceiling applies across batches
  sharing the state database. The single-image tool shares the queue inside
  a plugin instance. The batch lease does not govern other applications.
- A 429 stops new dispatches and starts a shared 60-second hold. Check the
  provider's quota and any longer retry instructions before trying again.
  Authentication errors, lost responses and pilot failures also stop the
  affected run. In-flight submissions may still finish. `calls` counts local
  dispatch attempts, including failures before transmission. Billing may differ.
- The private journal defaults to `~/.local/state/gpt-image-opencode/batch.sqlite`.
  The plugin option `batchStateDir` can select another absolute directory. Use
  one local directory per OS user. The host needs `node:sqlite` support. This
  is a single-machine scheduler. Avoid network shares or syncing a live database.
- The project real path and batch name scope the history. Keep the same project
  location and active sign-in while working. Credentials remain with OpenCode.
  The journal stores fingerprints, IDs, parent links, paths, image digests,
  dimensions and states. Prompts and image bytes stay out of the journal.
  Keep names and IDs free of secrets. OpenCode can retain tool inputs in its
  own session history.
- Resumption requires resubmitting the manifest. A committed submission without
  a receipt becomes unknown on the next run. The application never switches
  accounts or providers to bypass a hold.

## Future page layout

Bind each page slot to an asset ID and revision. A cover and two article pages
can share an illustration. Changing a caption should require zero generations.
Changing that illustration requires one new asset and three local renders.
Preserve the page order and leave explicit placeholders for unresolved jobs.

## Scheduling research

The separate [offline simulator](../experiments/batch.ts) exercises scheduling
tradeoffs. Its test-only limits and retry policy do not configure the released
tool. Run `bun test experiments/batch.test.ts`. A synthetic example starts with
a 45-second pilot, then 168 jobs in sequences of seven 45-second jobs and one
120-second job. At 56 simulated slots, seven fixed groups of eight take
405 seconds including the pilot. The rolling window takes 300 seconds. The
simulation assumes zero start interval, no network overhead, no throttling
and no failures. It measures queue behavior. Actual speed and service limits
require separate measurements.
