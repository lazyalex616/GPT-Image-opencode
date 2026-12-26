# Contributing to GPT-Image Hub

This fork maintains its own distribution. Describe the user-visible effect and provide an offline regression test. Preserve upstream attribution. Keep platform differences in adapters and paths. New retries must distinguish a known rejection from an uncertain outcome.

Use Node 26, npm 11.10+, Bun, stable Rust with rustfmt and Clippy, and a C compiler for the bundled WebP encoder. Run from the checkout root.

```sh
npm ci
npm audit --omit=dev
npm run typecheck
npm run lint
cargo fmt --manifest-path engine/Cargo.toml --check
cargo clippy --locked --manifest-path engine/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path engine/Cargo.toml
npm run build
npm test
npm run test:package
```

The native command and plugin must have matching versions. The JavaScript bundle includes all runtime dependencies. The five native CI jobs stage platform archives. For releases, verify the exact tested commit on main, the platform hashes, and the files within each archive. Publish via GitHub Releases. Never reuse the upstream registry publisher.

For manually authorized live acceptance, set OPENCODE_MODEL to a vision-capable provider/model, optionally set OPENCODE_BIN to the path to the native OpenCode 2 CLI, then use npm run test:e2e. This makes two generation requests if the agent follows the instructions, uses your active login and creates archived sessions. The generated test files stay in a disposable working directory for visual review. CI never does this.

## Verifying macOS checks

Use the project’s cloud Mac automation on pull requests and default branch pushes. Verify the tested commit against the PR head or push SHA. Check the actual Darwin architecture, command exit statuses, test counts, skipped tests and final working tree. The bot's PR comment and the private run must agree. A successful trigger alone does not verify a build. Pushes report privately.

A Mac run validates the architecture that it actually executed. Keep separate evidence for Intel and Apple silicon when preparing a release. Never publish a missing, stale or untested binary as part of a new multi-platform package.

## npm distribution

Keep the development manifest private. Stage the three files from `packaging/npm` in a disposable build directory alongside the original LICENSE, NOTICE.md, Python requirement files and one `<platform>/dist/` folder from each verified release archive. Check the version against every platform manifest. Always use the fork's `gpt-image-opencode` name. Never publish from the source root.

Use the npm pack file list and preserve POSIX permissions in the final tarball. Engines need mode 0755 even when packing on Windows. Other files use 0644. Test a clean install with scripts disabled and verify the selector, the five tools, the engine version and file hashes before publishing. Verify the public registry integrity and a fresh install after publication. GitHub Releases and npm are separate release channels.
