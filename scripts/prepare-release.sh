#!/usr/bin/env bash
set -euo pipefail
# This fork publishes platform archives through GitHub Releases.
test -z "$(git status --porcelain)" || { echo "Working tree is dirty" >&2; exit 1; }
version=$(node -p 'require("./package.json").version')
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"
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
echo "Local checks passed for v$version at $(git rev-parse HEAD). Verify all native artifacts before tagging."
