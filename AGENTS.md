# GPT-Image-opencode

Use npm 11.10 or later for the lockfile, Bun for the plugin build and unit tests, and stable Rust for the engine. See CONTRIBUTING.md. Keep all paths relative to this repository. Never publish to the upstream npm package.

- src/ contains OpenCode adapters, the five tool schemas, auth, permissions and bounded transport.
- engine/ contains the native image CLI. The engine gets bytes and local paths only.
- tests/unit/ and tests/package.test.mjs are offline. tests/e2e/ needs explicit approval for the real account.
- experiments/ is research only. No experimental provider calls in shipped code.
- Build with npm run build before npm test and npm run test:package. Run npm run typecheck, npm run lint, cargo fmt, clippy and cargo test before publishing. Test the installed archive separately.
- Keep the original MIT notice, avoid private data in fixtures, and never log prompts, auth headers or raw responses in diagnostics. Read HANDOFF.md for the current boundaries.
