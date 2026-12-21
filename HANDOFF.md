# Current development state

GPT-Image-opencode 0.4.1 combines the batch and animation milestones. The four tools are documented in README.md. Production scheduling uses src/batch.ts and the SQLite receipt store. The experimental scheduler is a simulation only. See docs/batch-roadmap.md for recovery rules and future composition work.

Use the matching bundled Rust executable. The optional Python entry is copied to dist at build time. Run the tests in CONTRIBUTING.md and python/README.md. Set GPT_IMAGE_TEST_PYTHON to an absolute virtual environment interpreter with the flow dependencies to include the packaged Python integration test.

Report the backend model label separately from the request hint. Test an actual GIF by decoding its frames. Visual review, encoded timing and physical playback represent different checks. For future work investigate automatic grid recognition, motion artifact detection, shared style planning and independent page composition. Keep private environments, image data and receipts out of public artifacts.
