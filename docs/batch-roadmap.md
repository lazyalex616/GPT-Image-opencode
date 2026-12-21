# Batch generation and page composition

## Scope

GPT-Image-opencode 0.3 ships the single-image plugin and local image processing.
The 0.4 scheduler in [experiments/batch.ts](../experiments/batch.ts) runs with an
injected worker. It has no provider, account, service, or on-disk storage. The
release package does not import it. The 0.6 layout engine is a design proposal.

## One manifest for both workflows

A series can need 12 illustrations, or just three illustrations reused across 12
pages. The image count determines the number of remote generations. The page
count determines how many local renders to produce.

| Stage           | Input                                                         | Output                                   | On a change                   |
| --------------- | ------------------------------------------------------------- | ---------------------------------------- | ----------------------------- |
| 0.4 plan        | Stable image IDs, prompts, ordered references, output targets | Validated jobs and request budget        | Recompute affected revisions  |
| 0.4 generation  | One job per unique illustration                               | Verified assets keyed by ID and revision | Submit only selected new work |
| 0.4 edits       | Parent revision and edit instructions                         | New revision linked to its parent        | Keep earlier assets available |
| 0.6 composition | Page order, image IDs, text, typography, placement rules      | Editable pages, renders, contact sheet   | Render affected pages locally |

For example, a cover and two article pages can use one illustration. A spelling
correction should cost zero generations. Changing the illustration requires one
new generation and three local renders. Page order must survive out-of-order
completion. Missing images should leave explicit empty slots until resolved.

## 0.4 scheduling experiment

The prototype takes an ordered list of `{id, revision}` records. The caller keeps
prompts and references out of the journal, resolves a job by ID, and returns an
opaque asset ID after validation. One OpenCode invocation owns the rolling pool.
It can reuse the existing sign-in and schema without spawning agents per group.

1. Check IDs and revision matches before making any submissions. A completed
   asset verified by the caller can serve as the pilot when resuming.
2. Start with one image. Open the rest of the pool only after the pilot succeeds.
   A successful image here means a complete, decodable output that passed the
   configured checks. Visual review can be an additional gate in the caller.
3. Default to three concurrent requests with 250 ms between starts and one
   attempt per job. The offline model accepts up to 64 slots for comparisons.
   This is a simulation parameter. Provider capacity remains unverified.
4. Start the next job as soon as a slot frees up. Track receipts in manifest
   order. One slow call only occupies its own slot.
5. Respect a shared cooldown after a confirmed refusal. Honor the longer of
   the requested delay and exponential backoff. The caller can opt into at most
   three total attempts for confirmed refusals. A route or quota hold stops
   dispatch while running calls settle.
6. Cancel waiting work immediately. Forward cancellation to the active calls.
   Preserve completed outputs and mark lost responses as unknown. A provider
   may still finish a submitted request.

| Evidence at restart                           | Decision                                                      |
| --------------------------------------------- | ------------------------------------------------------------- |
| Verified completed asset                      | Reuse it                                                      |
| Missing or invalid previously completed asset | Mark unknown and reconcile                                    |
| Submission started but no final receipt       | Mark unknown and reconcile                                    |
| Queued, cancelled before dispatch, or held    | Permit an explicit resume within the attempt budget           |
| Known rejection                               | Permit an explicit retry of that ID within the attempt budget |
| New request fingerprint for an existing ID    | Require a fresh plan                                          |

A thrown transport exception is ambiguous. Only an explicit refusal _before_
acceptance qualifies for the `limited` outcome. A short or invalid image after
acceptance must never trigger an automatic resubmission. The optional synchronous
checkpoint callback runs before dispatch and after each transition. The caller
must commit each update durably before returning. A failed checkpoint stops
further launches. Wait for outstanding jobs to settle before releasing a plan.

## Reproduce the comparison

Run `bun test experiments/batch.test.ts` or the repository unit suite. The test
uses simulated durations and no images or credentials. Both schedules start
with a 45-second pilot. Then 168 jobs arrive in sequences of seven 45-second
jobs and one 120-second job. Both can occupy 56 slots.

| Schedule                                                 | Synthetic completion time including the pilot |
| -------------------------------------------------------- | --------------------------------------------: |
| Seven workers each waiting for all eight jobs in a group |                                         405 s |
| Rolling pool, refilling each completed slot immediately  |                                         300 s |

The fixed schedule takes three rounds of 120 seconds after the pilot. The
rolling result comes from a virtual clock that advances to each completion.
Both simulations assume zero start interval, no network overhead, no throttling
and no failures. They illustrate how grouping affects idle slots. If every job
takes the same time, the grouping penalty can disappear. Real throughput depends
on account limits, provider queues, image sizes and local resources.

## Before enabling live batches

- Bind a plan to the selected account and route. Validate all destinations,
  reference hashes, permissions, and the full request budget before the pilot.
  Count edits and quality retries against the same budget. Keep a single owner
  for retry decisions.
- Share permits across concurrent sessions on the same route, reclaim abandoned
  permits safely, and bound aggregate memory for reference images and decoding.
  Keep limits conservative until measurements justify higher concurrency.
- Store job fingerprints and receipts locally. Include source image identity,
  prompt, ordered reference digests, selected route, size and background in the
  fingerprint. Keep credentials out of fingerprints, reports and artifacts.
- Reconcile interrupted saves by output digest and actual versioned path. Test
  a crash between dispatch, network response, verified save and final receipt.
- Verify multiple edit branches can reuse the same source without overwriting
  one another. Return a compact summary and optional preview sheet. Keep full
  assets on disk for targeted review.
- Compare low concurrency levels under the same workload. Record completion
  latency, valid outputs per minute, peak memory, throttles, ambiguous results
  and cost where reported. Stop scaling when gains flatten or refusals rise.
