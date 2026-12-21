# 0.6 research plan

Historical proposal for the 0.5 series. See [0.6 delivery](releases-0.6.0.md) for actual features and [0.7 research](roadmap-0.7.md) for experiments and remaining limits.

## Release priorities

1. Use a fault matrix for cancellation, lost acknowledgements, process exits, read-only state, missing references and concurrent sessions. Every send must have one durable receipt or an explicit unknown outcome. A replay test must spend zero requests unless the operator explicitly authorizes a new revision.
2. Recheck the supported subscription routes after quota renews. Run a single controlled edit with a 3840 × 2160 original first. Record the requested size, quality and model beside the decoded original dimensions and server labels. Stop on throttling, a missing receipt, or an unexpected route. Never infer a model from appearance or file size. Do not probe automatically at startup.
3. Compare ChatGPT Images with thinking, the supported Codex tool and the direct image route only where the user has access. Confirm native GIF output by decoding every frame. Check transparency on the actual source. No browser credential extraction or silent provider changes.
4. Improve the cost of using the plugin on small laptops. Benchmark peak working set at concurrency 1 and 3, cap previews across large jobs, and stream local reads where possible. Keep the one-image path free of external interpreters.
5. Explore GPT-authored multilingual posters and a proofing loop. Use reference roles, exact text, original file review and bounded edits. Defer local layout engines, AI upscaling and model downloads.

## Evidence and open questions

[OpenAI's announcement](https://openai.com/index/introducing-images-2-6/) covers Images 2.6 on ChatGPT and Codex and describes named variants in the API. The [ChatGPT guide](https://help.openai.com/en/articles/11084440-images-in-chatgpt) describes thinking mode. Neither establishes deterministic variant selection or 4K delivery for subscription plugins. A [Codex issue](https://github.com/openai/codex/issues/59890) records a related observation.

In two historical subscription samples the same Sunburst, high quality, 3840 × 2160 request yielded 1672 × 941, medium quality and `gpt-image-2-codex`. Test new evidence before changing those limits. For any other subscription, require explicit proof that the image renderer uses OpenAI and that its native response can be verified independently of the chat model.
