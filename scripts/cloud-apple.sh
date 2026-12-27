#!/usr/bin/env bash
# Run on Grok Build's dedicated macOS environment. Nothing is pushed until all checks pass.
set -euo pipefail
sha=$1
ticket=$2
[[ $sha =~ ^[a-f0-9]{40}$ && $ticket =~ ^[a-f0-9]{32}$ ]]
[[ "$(uname -sm)" == "Darwin arm64" && "$(git rev-parse HEAD)" == "$sha" ]]
[[ -z "$(git status --porcelain)" ]]
export PATH="$HOME/.gpt-image-ci/bin:$HOME/.local/share/mise/shims:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
export CI=true COPYFILE_DISABLE=1 APPLE_SIGNING_IDENTITY=- CARGO_INCREMENTAL=0
unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
[[ "$(node -p process.arch)" == arm64 && "$(node --version)" == v26.* ]]
rustc -vV | grep -Fx 'host: aarch64-apple-darwin'
version=$(node -p 'require("./package.json").version')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
npm ci --no-audit
npm ci --prefix desktop/app --no-audit
npm run typecheck
npm run lint
npm test --prefix desktop/app
for crate in engine hub; do
  cargo fmt --manifest-path "$crate/Cargo.toml" --check
  cargo test --locked --release --manifest-path "$crate/Cargo.toml"
done
npm run build
npm run build:hub
npm test
npm run test:package
node scripts/stage-desktop.mjs darwin-arm64
(
  cd desktop/app
  cargo fmt --manifest-path src-tauri/Cargo.toml --check
  npm run tauri -- build --ci --no-bundle -- --locked
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml
  npm run tauri -- bundle --ci --bundles dmg
)
node scripts/collect-desktop.mjs
work=$(mktemp -d)
out="$work/return"
export HUB_TEST_DIR="$work/check"
mkdir "$out" "$HUB_TEST_DIR"
base="gpt-image-hub-$version-darwin-arm64"
cp "artifacts/$base.dmg" "$out/"
tar -czf "$out/$base.tar.gz" -C artifacts/GPT-Image-Hub-darwin-arm64 gpt-image-hub gpt-image LICENSE NOTICE.md README.md THIRD-PARTY.txt
tar -xzf "$out/$base.tar.gz" -C "$HUB_TEST_DIR"
npm run test:hub
tar -czf "$out/gpt-image-opencode-$version-darwin-arm64.tar.gz" dist package.json README.md README.zh-CN.md LICENSE NOTICE.md engine/README.md docs/batch-roadmap.md CONTRIBUTING.md python/README.md python/requirements.txt python/requirements-flow.txt python/test_sprite_gif.py python/sprite_gif.py
[[ -z "$(git status --porcelain)" && "$(git rev-parse HEAD)" == "$sha" ]]
(cd "$out" && shasum -a 256 ./*.dmg ./*.tar.gz > SHA256SUMS)
# An isolated git tree avoids editing the checkout or transporting a GitHub credential.
tree=$(for f in "$out"/*; do
  printf '100644 blob %s\t%s\n' "$(git hash-object -w "$f")" "${f##*/}"
done | git mktree)
commit=$(git -c user.name="GPT Image CI" -c user.email=ci@localhost commit-tree "$tree" -p "$sha" -m "Apple Silicon build $ticket")
git push origin "$commit:refs/heads/cursor/hub-return-$ticket"
echo "HUB_RETURN $ticket $commit"
