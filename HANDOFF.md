# Current development state

GPT-Image-opencode 0.3.0 combines the stability, native processing and review milestones. OpenCode retains the account and the contextual tool permissions. The Rust process handles local files and receives no provider tokens. The package consists of the bundled server plugin, its neighboring executable and notices. CI builds each platform natively. See CONTRIBUTING.md for reproducible checks.

The generation tool still returns one accepted image per call. Existing callers may submit concurrent requests. No service is installed and the plugin has no independent persistent queue. Default retries are zero. Review thumbnails are subject to host model support. Exact text, anatomy and composition need visual inspection.

Next work is described in docs/batch-roadmap.md. Keep experiments off the release path. Prioritize per-account coordination, persisted idempotent receipts, revision-aware edits and verification of interrupted saves. Reuse assets when only page text changes.
