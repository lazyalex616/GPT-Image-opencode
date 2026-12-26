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
cargo fmt --manifest-path hub/Cargo.toml --check
cargo clippy --locked --release --manifest-path hub/Cargo.toml --all-targets -- -D warnings
cargo test --locked --release --manifest-path hub/Cargo.toml
npm run build
npm run build:hub
npm run test:hub
npm test
npm run test:package
```

The native command and plugin must have matching versions. The JavaScript bundle includes all runtime dependencies. GitHub Actions stages Windows x64 and Linux x64/arm64 archives. Build the two macOS archives separately from the same source revision before packaging. For releases, verify the exact tested commit on main, the platform hashes, and the files within each archive. Publish via GitHub Releases. Never reuse the upstream registry publisher.

For manually authorized live acceptance, set OPENCODE_MODEL to a vision-capable provider/model, optionally set OPENCODE_BIN to the path to the native OpenCode 2 CLI, then use npm run test:e2e. This makes two generation requests if the agent follows the instructions, uses your active login and creates archived sessions. The generated test files stay in a disposable working directory for visual review. CI never does this.

## Independent subscription research

See [Codex experiments](experiments/README.md) for the separate ChatGPT login check, opt-in live image probes and cross-client verification. Only the offline shared-engine test runs in CI.

## npm distribution

Keep the development manifest private. Stage the three files from `packaging/npm` in a disposable build directory alongside the original LICENSE, NOTICE.md, Python requirement files and one `<platform>/dist/` folder from each verified release archive. Check the version against every platform manifest. Always use the fork's `gpt-image-opencode` name. Never publish from the source root.

Use the npm pack file list and preserve POSIX permissions in the final tarball. Engines need mode 0755 even when packing on Windows. Other files use 0644. Test a clean install with scripts disabled and verify the selector, the five tools, the engine version and file hashes before publishing. Verify the public registry integrity and a fresh install after publication. GitHub Releases and npm are separate release channels.

## Verifying macOS checks

The cloud Mac automation checks new or updated pull requests and pushes to the default branch. Compare the tested SHA to the PR head or push commit. Check the actual Darwin architecture, exit codes, test counts, skipped tests and clean working tree. The bot's PR comment must match its run log. A successful trigger alone does not verify a build. Pushes report privately.

The normal cloud Mac is Apple silicon. An arm64 pass does not establish Intel compatibility. For a release, run the checks above on each target architecture, including an x64 runtime for Intel. Set up Python 3.12 with `python/requirements.txt`, run `python -I -B python/test_sprite_gif.py -v` and execute the package tests with the built engine. Use a matching Node runtime and verify the executable architecture before staging a Mac archive.

```sh
set -eu
test "$(uname -s)" = Darwin
arch=$(node -p 'process.arch')
case "$arch" in
  arm64) lipo -verify_arch arm64 dist/gpt-image ;;
  x64) lipo -verify_arch x86_64 dist/gpt-image ;;
  *) exit 1 ;;
esac
version=$(node -p 'require("./package.json").version')
test "$(dist/gpt-image --version)" = "gpt-image $version"
mkdir -p artifacts
tar -czf "artifacts/gpt-image-opencode-${version}-darwin-${arch}.tar.gz" \
  dist package.json README.md README.zh-CN.md LICENSE NOTICE.md engine/README.md \
  docs/batch-roadmap.md CONTRIBUTING.md python/README.md python/requirements.txt \
  python/requirements-flow.txt python/test_sprite_gif.py python/sprite_gif.py
```

For both architectures on an Apple silicon cloud Mac with Rosetta, run `bash scripts/build-macos-release.sh "$(git rev-parse HEAD)"` from a clean checkout. The script checks both targets, including the extracted Hub, and emits separate archives and checksums. Label x64 execution under Rosetta in the release notes.

The manual GitHub workflow covers the three non-Mac platforms only. Wait for both verified Mac packages before publishing the five-platform distribution. Never reuse stale binaries.
