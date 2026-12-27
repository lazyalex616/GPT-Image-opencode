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

The native command and plugin must have matching versions. The JavaScript bundle includes all runtime dependencies. The [release workflow](.github/workflows/release.yml) builds all six platforms on GitHub-hosted runners. Never reuse the upstream registry publisher.

## Desktop and release builds

Install the [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/) for local development. After the root build and `npm run build:hub`, run the following from the repository root.

```sh
npm ci --prefix desktop/app
npm test --prefix desktop/app
node --test scripts/release-assets.test.mjs
node scripts/stage-desktop.mjs
cd desktop/app
npm run tauri -- build --ci --no-bundle -- --locked
cargo test --manifest-path src-tauri/Cargo.toml --locked --release
```

The staging step copies the tested tools and notices beside the desktop project. It checks the Rust host, Node CPU and version before bundling. Run `npm run tauri -- dev` inside `desktop/app` after staging to work on the UI.

1. Update the version across the root, npm distribution, native crates, desktop project and lockfiles. Keep the Windows assembly and plugin health check in sync.
2. Choose **Build and release** under Actions and clear **publish** for a rehearsal. Feature branches always run without publishing. Apple Silicon uses the hosted macOS 26 image by default. A manual dispatch can also select the hosted macOS 15 image if the queue is full. Each native runner builds its own CLI, plugin and installers. Downloads stay under the run for ten days.
3. Push the matching stable tag (for example `v1.1.0`) or dispatch from main with **publish** enabled. The release job requires all six verified platform folders and exactly 24 files. It rechecks SHA256 before upload, compares GitHub digests, then publishes one draft as latest. Existing releases are protected. Inspect a partial draft and its checksums before retrying a failed upload.
4. Sign only in trusted release builds. Set both `WINDOWS_CERTIFICATE` (base64 PFX) and `WINDOWS_CERTIFICATE_PASSWORD` as Actions secrets. For Developer ID signing and notarization set `APPLE_CERTIFICATE` (base64 P12), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` (app-specific password) and `APPLE_TEAM_ID`. Omit all values for unsigned Windows and ad-hoc macOS tests. Partial signing configuration fails the build.

For manually authorized live acceptance, set OPENCODE_MODEL to a vision-capable provider/model, optionally set OPENCODE_BIN to the path to the native OpenCode 2 CLI, then use npm run test:e2e. This makes two generation requests if the agent follows the instructions, uses your active login and creates archived sessions. The generated test files stay in a disposable working directory for visual review. CI never does this.

## Apple Silicon capacity fallback

**Build and release** starts five native jobs and dispatches a separate Apple Silicon worker at the same ref. The parent checks the exact commit. A Mac that starts work owns its result. Build failures, test failures, manual cancellations and missing packages stop publication.

If no machine takes the job within five minutes, the parent cancels the unassigned worker and checks again that no steps ran. An explicit GitHub capacity cancellation also qualifies. The recovery job uses a checksum-pinned Grok Build CLI and the repository's native ARM64 macOS environment. Configure the Actions secret `GROK_BUILD_API_KEY` with access to the CLI and cloud agents. The cloud environment needs Rust stable, Node 26, Bun, Xcode tools and permission to push temporary branches on the selected repository. Renew the key before its configured expiry. No personal workstation participates.

The Mac runs `scripts/cloud-apple.sh` on the requested commit. It publishes a one-use Git tree under `cursor/hub-return-<ticket>` with only the DMG, portable CLI, plugin and a checksum file. The parent compares the commit with the authenticated CLI receipt, checks the source parent, ticket, inventory and SHA256s, then retires the ref with a lease. The temporary branch is visible in public repositories. No signing credentials go to the cloud agent. If Developer ID signing is configured, a production build stops on unavailable GitHub capacity instead of silently switching to ad-hoc signatures.

| Manual route | Behavior                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------- |
| normal       | Try GitHub first. Clear **publish** for artifacts only.                                             |
| verify       | Use normal routing. Upload to a unique draft, compare all GitHub digests and remove the test draft. |
| rehearse     | Simulate missing GitHub capacity and test Grok with the same draft checks.                          |
| apple-worker | Internal child job. Only builds the Apple Silicon artifact.                                         |

To investigate a failure, inspect the child run or the cloud job ID in the parent log. Rerun failed jobs after correcting credentials or availability. Do not upload replacement files by hand.

## Independent subscription research

See [Codex experiments](experiments/README.md) for the separate ChatGPT login check, opt-in live image probes and cross-client verification. Only the offline shared-engine test runs in CI.

## npm distribution

Keep the development manifest private. Stage the three files from `packaging/npm` in a disposable build directory alongside the original LICENSE, NOTICE.md, Python requirement files and one `<platform>/dist/` folder from each verified release archive. Check the version against every platform manifest. Always use the fork's `gpt-image-opencode` name. Never publish from the source root.

Use the npm pack file list and preserve POSIX permissions in the final tarball. Engines need mode 0755 even when packing on Windows. Other files use 0644. Test a clean install with scripts disabled and verify the selector, the five tools, the engine version and file hashes before publishing. Verify the public registry integrity and a fresh install after publication. GitHub Releases and npm are separate release channels.

## Verifying macOS checks

The cloud Mac automation checks new or updated pull requests and pushes to the default branch. Compare the tested SHA to the PR head or push commit. Check the actual Darwin architecture, exit codes, test counts, skipped tests and clean working tree. The bot's PR comment must match its run log. A successful trigger alone does not verify a build. Pushes report privately.

For optional independent checks, the normal cloud Mac is Apple silicon. The two GitHub-hosted release jobs run each architecture natively. An arm64 pass does not establish Intel compatibility. For a release, run the checks above on each target architecture, including an x64 runtime for Intel. Set up Python 3.12 with `python/requirements.txt`, run `python -I -B python/test_sprite_gif.py -v` and execute the package tests with the built engine. Use a matching Node runtime and verify the executable architecture before staging a Mac archive.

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
