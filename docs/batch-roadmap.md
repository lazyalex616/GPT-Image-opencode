# Batch generation and version history

## Subscription controls

Use `requireNative: true` for strict jobs. Before starting concurrent work,
the scheduler tests each capability group separately. It distinguishes still
images and GIFs, generation and editing, composition, background and animation
timing. Legacy settings remain part of the identity of saved jobs. A mismatched original remains available for
review. Its group stays on hold across segment boundaries and resume. Other
groups can proceed. Requests already submitted may still finish. Changing
only the acceptance policy rechecks earlier files and receipts locally,
including receipts created by 0.5.x. A new generation needs an intentional
revision or changed generation inputs.

```json
{
  "batch": "loops",
  "priority": "background",
  "duplicatePolicy": "skip",
  "jobs": [
    {
      "id": "intro",
      "out": "intro.gif",
      "prompt": "A paper boat on water",
      "motion": "Rise and fall gently",
      "frame_count": 8,
      "frame_duration_ms": 100
    },
    { "id": "cover", "out": "cover.png", "prompt": "A paper boat", "aspectRatio": "1:1", "text": ["A voyage"] }
  ]
}
```

Native GIFs use `.gif` and accept 2–16 frames and 20–2000 ms per frame.
Use static references or an earlier GIF parent. GIF edits use two or three
sampled stills. GIF history and restore preserve the original bytes.
Use `overview` for static sources and review animations individually.
Shared briefs also accept `preserve`, `changes` and `text` lists.

Priority defaults to `background` and also accepts `normal` and `interactive`.
Progress reports include settled and active requests, and a segment ETA
estimated from completed service responses. The ETA excludes queue waits
and final local exports. Duplicate policy defaults to `allow`. Use `reject`
to fail preflight or `skip` to name the equivalent job without saving a
second file. Checks include receipts from earlier segments in this batch.

## Optional agent review

Set `autoReview: true` to pause after the first saved sample. Review the
actual file in the host and record a decision. Further segments pause for
pending decisions before another segment can start. This is an agent review
workflow. No local model runs and no correction is submitted automatically.

```json
{
  "batch": "series",
  "autoReview": true,
  "maxCorrections": 1,
  "maxTotalRequests": 3,
  "jobs": [
    { "id": "first", "prompt": "A small boat", "out": "first.png", "aspectRatio": "1:1" },
    { "id": "second", "prompt": "A large boat", "out": "second.png", "aspectRatio": "1:1" }
  ]
}
```

```json
{ "batch": "series", "action": "review" }
```

```json
{
  "batch": "series",
  "action": "review",
  "id": "first",
  "revision": 1,
  "decision": "revise",
  "feedback": "Keep the hull blue, move the sail to the left.",
  "maxCalls": 1
}
```

```json
{ "batch": "series", "action": "review", "id": "first", "revision": 2, "decision": "accept" }
```

Pass the original inline jobs on resume. For a saved manifest, pass the
batch name and the next request allowance. Set `maxCorrections` from 0
(default) to 3 per image. `maxTotalRequests` and `budget` jointly cap new
submissions, including corrections. Revision requires `maxCalls: 1` and the
exact pending revision. With `preferEdit: true` (default), the feedback is
an edit instruction for that source. With `false`, provide the complete new
prompt. Originals are always retained. Unknown submissions cannot be retried
as confirmed refusals. Check the recovery receipt if supplied.

## Quick start

OpenCode V1 and V2 expose `gpt_image_batch`. A batch belongs to the current
project directory. Use stable, non-sensitive batch and job names. Inline calls
accept 1–100 jobs. A local JSON manifest can hold 1–10,000 jobs.

Batch names, job IDs and preset names accept up to 128 Unicode characters.
Spaces inside names and punctuation are welcome. Avoid leading and trailing
whitespace, path separators, control characters and line breaks. IDs stay
case sensitive. Set `aspectRatio` for still composition, or leave it at `auto`.
A custom ratio uses positive integer terms such as `21:9`. Equivalent shapes
can reuse earlier results. Omit the field to infer a shape from `resolution`
when supplied. Use a fixed ratio across local exports to keep the same source.
Old manifest files with a `size` field still work. Do not mix old dimensions
and a new ratio on one job.

Validation distinguishes unreadable UTF-8, invalid JSON and invalid fields.
Job errors use the original zero-based `jobs[i]` position even when processing
only selected IDs. The combined brief limit includes labels, separators and
reference roles. A failed preflight preserves the previous resume cursor.
If another session cancels during a permission check, no new request starts.

Start with a pilot. A zero budget for this call (`maxCalls: 0`) preflights the
segment without generation, export or updating the progress cursor. With
`maxCalls: 1`, inspect the first PNG before requesting the rest.

```json
{
  "batch": "field-guide",
  "action": "run",
  "maxCalls": 1,
  "defaults": { "aspectRatio": "2:3", "palette": ["sage", "ochre"] },
  "presets": {
    "chapter": { "style": "watercolor", "avoid": ["lettering"] },
    "map": { "style": "fine ink lines", "aspectRatio": "3:2" }
  },
  "jobs": [
    { "id": "cover", "preset": "chapter", "prompt": "A river valley", "out": "cover.png" },
    { "id": "trail", "preset": "map", "prompt": "A mountain pass", "out": "trail.webp", "resolution": "1200x800" }
  ]
}
```

Repeat the call with the same jobs and a higher `maxCalls` to reuse verified
outputs and finish missing work. The first **new** image in each segment runs
alone. Once its source file passes decoding and storage checks, the remaining
slots can fill. A review flag signals technical or visual issues. Inspect the
actual art before approving it. Batch generation has no automatic redraws.

## Long series

Supply a UTF-8 JSON file up to 16 MiB. Its root is an array of jobs or an object
with `jobs`, optional `defaults` and optional `presets`. Paths resolve against
the OpenCode project, including paths in the file. Use a private location for
files containing prompts. External paths require the host's permission.

Each of the following examples represents a separate tool call.

```json
{ "batch": "catalog", "manifest": "catalog.json", "segmentSize": 80, "maxCalls": 20, "budget": 240, "pageSize": 10 }
```

```json
{ "batch": "catalog", "action": "status" }
```

```json
{ "batch": "catalog", "action": "resume", "maxCalls": 40, "pageSize": 10 }
```

- A file run or resume **requires** `maxCalls` from 0 to 100. This is an upper
  bound on new submissions in one invocation. `budget` caps cumulative submissions
  for the current plan. Rejected and uncertain attempts consume that budget.
  A changed manifest, selection or rework label starts a new plan. Keep the same
  identifiers to benefit from earlier receipts. These are request counts,
  independent of the provider's billing.
- One invocation handles one segment of at most 100 selected jobs. `offset` is
  zero-based within the selection. Resume uses the saved cursor and checks the
  file digest. When a file changes, review it and explicitly use `run` again.
  For inline plans, pass the original jobs, defaults and presets on resume.
- `status` shows cursor, submission count, active budget and history totals.
  The cursor tracks processed entries. A rejected or unknown entry can still
  need attention after the cursor advances. `totals` includes previous revisions.
- From another session in the same project, use `pause` to stop new requests
  while submitted ones finish. Use `cancel` to also signal active requests.
  Cancellation cannot guarantee that the server stopped processing a request.
  Resume after the active invocation returns.
- `page` starts at 1. `pageSize` is 1–100. For a run these fields limit only
  the visible results. To limit actual work, use `segmentSize` and `maxCalls`.
  The system keeps no background worker alive after a call.

## Shared settings and local exports

Merge precedence is `defaults` → named `preset` → job. Up to 100 named presets
can be defined. Lists are replaced together. Missing preset names fail validation.
Use `character`, `style`, `palette`, `avoid`, `images` and `referenceRoles` to share
instructions across pages. Assign one role per reference in order, including any
parent revision as image 1. Up to five reference images are allowed, with
12 MiB per reference and 24 MiB total per job.

```json
{
  "batch": "cards",
  "defaults": { "aspectRatio": "1:1", "output_format": "webp", "resolution": "512x512", "fit": "contain" },
  "presets": {
    "speaker": {
      "character": "Blue tabletop speaker",
      "images": ["speaker.png"],
      "referenceRoles": ["Preserve the exact product shape"],
      "cutout": "shadow"
    }
  },
  "jobs": [
    {
      "id": "front",
      "preset": "speaker",
      "prompt": "Front view",
      "out": "front.webp",
      "trim": true,
      "exports": [{ "out": "front-icon.png", "resolution": "96x96", "trim": true }]
    }
  ]
}
```

- `aspectRatio` is a composition hint. The subscription chooses the actual
  dimensions, model and quality. `requireNative` keeps the source and blocks
  conversion if validation fails. Unsupported strict legacy requirements
  hold a new submission. Previous verified results can still be reused.
- `background` or `alpha` selects transparency. Edits inherit the first reference's
  transparency by default. `cutout` accepts `subject` or `shadow` and requires
  a reference and transparent output. JPEG cannot preserve transparency.
- Local delivery settings are `resolution`, `fit`, `output_format`, `export_quality`,
  `maxBytes` and `trim`. The format can also be inferred from the output extension.
  Each job can request up to eight additional `exports`. Trim removes fully
  transparent outside rows and columns before resizing.
- Still generation always saves a PNG source first. Local derivatives have independent
  receipts. Changing only delivery settings can reuse the original. Set
  `localOnly: true` to guarantee zero new remote calls when exporting. A failed
  local conversion leaves the source available. Earlier files are never overwritten.

## Review, edit and recover

```json
{ "batch": "field-guide", "action": "overview", "out": "contact.png", "cols": 4, "page": 1, "pageSize": 16 }
```

The Rust contact sheet uses each asset's latest completed source. Its default
page size is 16. Use `select` to order specific IDs. A vision-capable host may
receive one thumbnail. Identical files are flagged by digest. A perceptual hash
distance up to four bits and mean RGB differences up to eight per channel flag
possible similarities on the same page. Review these manually. Nothing is
deleted or regenerated by the check.

Use `select` on a run to process only named IDs. Add a stable `rework` string
to request a fresh take. Repeating the same label and inputs reuses that take.
Changing prompts, reference contents, style, model hints or parent revision
creates a new revision. Changing only the output filename reuses the original.

```json
{
  "batch": "field-guide",
  "jobs": [
    {
      "id": "cover",
      "parent": { "id": "cover", "revision": 1 },
      "prompt": "Change the sky to sunset.",
      "aspectRatio": "2:3",
      "out": "cover.png"
    }
  ]
}
```

Use a new ID with the same parent to create a branch. The parent must already
be signed off before the segment starts. For history, `before: N` filters the
specified ID to revisions earlier than N.

```json
{ "batch": "field-guide", "action": "history", "id": "cover" }
```

```json
{ "batch": "field-guide", "action": "restore", "id": "cover", "revision": 1, "out": "cover-original.png" }
```

| Status                   | Next step                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------ |
| done, reused             | Use the returned path and review the image.                                          |
| held, cancelled, notSent | Resume when ready. Fix local settings if needed.                                     |
| running                  | Check status before starting another call.                                           |
| rejected                 | Correct the request or explicitly use `retryRejected: true` for a confirmed refusal. |
| unknown                  | Check for an existing output. Never automatically replay the request.                |
| unverified               | The original is missing, unreadable or changed. Recover it first.                    |
| exportPending            | Retry local export with `localOnly: true`.                                           |

If a crash occurred after saving a PNG but before recording the digest, confirm
that the recovered file belongs to the unresolved request. Attach it locally
with `reconcile`. The result is marked for review because the tool cannot
determine which request produced an unsigned file.

```json
{ "batch": "field-guide", "action": "reconcile", "id": "cover", "revision": 2, "out": "cover-v2.png" }
```

## Limits and privacy

- Balanced mode selects 1–3 concurrent requests. Higher limits up to 32 require
  a higher plugin ceiling and an explicit batch concurrency or the performance
  or adaptive profile. The minimum active plugin ceiling
  applies to batches sharing a database. Start small. A healthy rolling pool
  doubles its window after enough successful calls. After a significant latency
  spike exceeding twice the recent baseline, it halves the window and spaces
  launches. `startIntervalMs` adds a minimum slot interval.
- A 429 stops new dispatches. The shared cooldown uses positive `Retry-After`
  values or 60 seconds when absent or invalid. For the first five minutes after
  the hold, new slots are spaced by at least 750 ms. No automatic resubmission,
  account switching or paid fallback occurs.
- The private journal defaults to `~/.local/state/gpt-image-opencode/batch.sqlite`.
  `batchStateDir` can select another absolute directory. Use one local directory
  per OS user. The host needs `node:sqlite` support. This is a single-machine
  scheduler. Avoid network shares and syncing a live database.
- The journal holds fingerprints, identifiers, parent links, file paths,
  manifest digest and position, budgets, image digests and statuses. Keep names,
  rework labels and IDs free of secrets. Prompts, credentials and image bytes
  stay out of the journal. OpenCode may retain tool inputs in its own history.
  Keep the original PNGs and GIFs. A receipt cannot reconstruct a deleted file.

## Future page composition

Bind page slots to stable asset IDs and revisions. Several pages can share
one illustration. A spelling correction should only render text locally. A
new illustration should only require generating its changed asset. The separate
[offline simulator](../experiments/batch.ts) studies scheduling tradeoffs.
Its synthetic limits and retries do not configure the released tool.
