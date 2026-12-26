import type { Input, Job, Plan } from "./batch-manifest"
import { isGif } from "./batch-media"
import type { Point, Progress, Store } from "./batch-store"

export function reviewSpec(job: Job) {
  const {
    aspectRatio,
    size,
    nativeSize,
    nativeQuality,
    model,
    frame_count,
    frame_duration_ms,
    complexity,
    background,
    requireNative,
  } = job
  return JSON.stringify({
    aspectRatio,
    size,
    nativeSize,
    nativeQuality,
    model,
    frame_count,
    frame_duration_ms,
    complexity,
    background,
    requireNative,
  })
}

export function correction(args: Input, prior: Progress | undefined, store: Store): Plan {
  if (!prior || !args.id || !args.revision || !args.feedback || args.maxCalls !== 1 || args.localOnly)
    throw new Error("Revision requires a pending ID, revision number, feedback and maxCalls:1")
  const config = JSON.parse(prior.config)
  const original: Point = { id: args.id, revision: args.revision }
  const approval = store.approval(prior.sha, original)
  const row = store.lookup(original)
  if (!config.autoReview || approval?.state !== "pending" || row?.state !== "done")
    throw new Error("No pending review for this revision")
  if (approval.attempts >= config.maxCorrections || prior.submitted >= prior.budget)
    throw new Error("Correction or total submission budget exhausted")
  if (approval.next) {
    const previous = store.lookup({ id: args.id, revision: approval.next })
    if (previous?.state !== "rejected" || !args.retryRejected)
      throw new Error("Earlier correction unresolved or not explicitly authorized for retry")
  }
  const prefer = args.preferEdit ?? config.preferEdit
  const spec = JSON.parse(approval.spec)
  if (isGif(row.file) && !spec.frame_count) spec.frame_count = 9
  const job: Job = {
    ...spec,
    id: args.id,
    out: row.file,
    prompt: args.feedback,
    ...(prefer ? { parent: original } : {}),
  }
  return {
    jobs: [job],
    labels: [`revision ${args.id}`],
    priority: args.priority ?? config.priority,
    duplicatePolicy: "allow",
    autoReview: true,
    rework: `correction-${args.id}-${args.revision}`,
    progress: { ...prior, state: "running" },
  }
}
