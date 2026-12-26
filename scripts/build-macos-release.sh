#!/bin/bash
# On the project's Apple silicon cloud Mac, from a clean checkout:
# bash scripts/build-macos-release.sh <full-commit-sha> [private-artifact-directory]
# Produces two native builds. Tests of the Intel binaries use Rosetta.
set -euo pipefail
umask 022

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}
[[ $# -ge 1 && $# -le 2 && $1 =~ ^[0-9a-f]{40}$ ]] ||
  die "Usage: bash scripts/build-macos-release.sh <full-commit-sha> [output-directory]"
sha=$1
out=${2:-/opt/cursor/artifacts}
root=$(git rev-parse --show-toplevel)
check_source() {
  local status
  [[ $(git -C "$root" rev-parse HEAD) == "$sha" ]] || die "HEAD differs from $sha"
  status=$(git -C "$root" status --porcelain --untracked-files=all)
  [[ -z $status ]] || die "Source checkout is dirty"
}
check_source
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || die "Start on Darwin arm64"
[[ $(/usr/bin/arch -x86_64 /usr/sbin/sysctl -in sysctl.proc_translated) == 1 ]] ||
  die "Rosetta is unavailable. Cannot execute and verify x86_64. Nothing will be published."

export PATH="$HOME/.gpt-image-ci/bin:$HOME/.cargo/bin:$HOME/.local/share/mise/shims:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
export COPYFILE_DISABLE=1 NO_COLOR=1
unset CARGO_TARGET_DIR CARGO_BUILD_TARGET RUSTUP_TOOLCHAIN HUB_TEST_DIR GPT_IMAGE_HUB_BIN GPT_IMAGE_TEST_FFMPEG
cd "$root"
version=$(node -p 'require("./package.json").version')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Invalid release version"
[[ $(node -p 'require("./packaging/npm/package.json").version') == "$version" ]] || die "npm version differs"
node_version=$(node --version)
bun_version=$(bun --version)
[[ $node_version == v26.* ]] || die "Expected Node 26"

mkdir -p "$out"
out=$(cd "$out" && pwd -P)
for filename in SHA256SUMS-macos macos-release.txt gpt-image-{opencode,hub}-"$version"-darwin-{arm64,x64}.tar.gz; do
  [[ ! -e $out/$filename && ! -L $out/$filename ]] || die "Existing $filename. Choose a fresh output directory."
done
work=$(mktemp -d "${TMPDIR:-/tmp}/gpt-image-mac.XXXXXXXX")
stage=$work/release
mkdir "$stage" "$work/logs"
summary=$stage/macos-release.txt
note() {
  printf '%s\n' "$*" >>"$summary"
  printf '%s\n' "$*"
}
finish() {
  local code=$?
  if [[ $code -ne 0 ]]; then
    printf 'FAILED (exit %s). Private build directory: %s\n' "$code" "$work" >&2
  else
    rm -rf -- "${work:?}"
  fi
}
trap finish EXIT
note "Commit $sha"
note "Version $version on macOS $(sw_vers -productVersion) arm64. Intel tests use Rosetta."

# Keep command output outside the downloadable directory. No live API or e2e calls.
run() {
  local label=$1
  shift
  printf '[%s] %s\n' "$arch" "$label"
  "$@" >"$logs/$label" 2>&1 || die "$arch $label exited $? (private log $logs/$label)"
}

# Install Intel tools in the disposable build tree, leaving global defaults alone.
intel_tools() {
  local tools=$work/intel file="node-$node_version-darwin-x64.tar.gz"
  mkdir "$tools"
  cd "$tools"
  curl --fail --silent --show-error --location --retry 3 "https://nodejs.org/dist/$node_version/$file" -o "$file"
  curl --fail --silent --show-error --location --retry 3 "https://nodejs.org/dist/$node_version/SHASUMS256.txt" -o hashes
  awk -v file="$file" '$2 == file { print }' hashes | shasum -a 256 -c -
  tar -xzf "$file" --strip-components=1
  export PATH="$tools/bin:$PATH"
  npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --no-save --package-lock=false \
    "@oven/bun-darwin-x64@$bun_version"
  chmod +x "$tools/node_modules/@oven/bun-darwin-x64/bin/bun"
  ln -s "$tools/node_modules/@oven/bun-darwin-x64/bin/bun" "$tools/bin/bun"
  export RUSTUP_HOME="$tools/rustup" RUSTUP_TOOLCHAIN=stable-x86_64-apple-darwin
  rustup toolchain install "$RUSTUP_TOOLCHAIN" --no-self-update --profile minimal --force-non-host --component rustfmt,clippy
  local cargo
  cargo=$(rustup which cargo)
  export PATH="${cargo%/*}:$PATH"
  cd "$src"
}

# Parse all cargo test binaries, including zero-test binaries. Missing results fail closed.
counts() {
  python -I - "$logs" <<'PY'
import pathlib, re, sys
for suite in ("python", "engine", "hub", "bun", "package", "hub-package"):
    text = (pathlib.Path(sys.argv[1]) / suite).read_text(errors="replace")
    def count(pattern):
        return sum(map(int, re.findall(pattern, text, re.M)))
    if suite == "python":
        skipped = count(r"^OK \(skipped=(\d+)\)")
        passed, failed = count(r"^Ran (\d+) tests?") - skipped, 0
    elif suite in ("engine", "hub"):
        passed, skipped, failed = [count(r"^test result: .*?\b(\d+) " + label)
                                   for label in ("passed", "ignored", "failed")]
    elif suite == "bun":
        passed, skipped, failed = [count(r"^\s*(\d+) " + label + r"\b") for label in ("pass", "skip(?:ped)?", "fail")]
    else:
        passed, skipped, failed = [count(r"^(?:ℹ|#) " + label + r" (\d+)") for label in ("pass", "skipped", "fail")]
    if passed <= 0 or failed:
        sys.exit(f"Failed tests or missing {suite} counts")
    print(f"{suite} passed={passed} skipped={skipped} failed={failed}")
PY
}

build() (
  arch=$1
  cpu=$2
  rust_cpu=$3
  src=$work/$arch
  logs=$work/logs/$arch
  mkdir "$logs"
  run clone git clone --quiet --no-checkout "$root" "$src"
  cd "$src"
  run checkout git checkout --quiet --detach "$sha"
  [[ $(git rev-parse HEAD) == "$sha" ]] || die "$arch checkout mismatch"
  export UV_PYTHON_INSTALL_DIR="$work/uv-python"
  interpreter="$HOME/.gpt-image-ci/bin/python"
  if [[ $arch == x64 ]]; then
    # A compound function used with || loses Bash's errexit. Keep this a standalone call.
    printf '[x64] install toolchain (private log %s)\n' "$logs/toolchain"
    intel_tools >"$logs/toolchain" 2>&1
    interpreter=cpython-3.12-macos-x86_64-none
    run python-install uv python install --no-bin "$interpreter"
  fi
  run venv uv venv --python "$interpreter" "$work/python-$arch"
  export PATH="$work/python-$arch/bin:$PATH"
  [[ $(node -p 'process.arch') == "$arch" && $(bun -e 'console.log(process.arch)') == "$arch" ]] ||
    die "$arch Node/Bun architecture mismatch"
  [[ $(node --version) == "$node_version" && $(bun --version) == "$bun_version" ]] || die "$arch tool version mismatch"
  npm_version=$(npm --version)
  [[ $npm_version =~ ^([0-9]+)\.([0-9]+)\. ]] || die "Invalid npm version"
  ((BASH_REMATCH[1] > 11 || (BASH_REMATCH[1] == 11 && BASH_REMATCH[2] >= 10))) || die "Expected npm 11.10 or later"
  [[ $(python -I -c 'import platform, sys; print(platform.machine(), *sys.version_info[:2])') == "$cpu 3 12" ]] ||
    die "$arch Python 3.12 mismatch"
  rustc -vV | grep -Fx "host: $rust_cpu-apple-darwin" >/dev/null || die "$arch Rust host mismatch"
  note "darwin-$arch ($cpu) Node $node_version npm $npm_version Bun $bun_version $(python --version) $(rustc --version)"
  run requirements uv pip install --python "$work/python-$arch/bin/python" --python-platform "$rust_cpu-apple-darwin" \
    --only-binary=:all: -r python/requirements.txt
  run python python -I -B python/test_sprite_gif.py -v
  run install npm ci
  run audit npm audit --omit=dev
  run typecheck npm run typecheck
  run lint npm run lint
  run engine-fmt cargo fmt --manifest-path engine/Cargo.toml --check
  run engine-clippy cargo clippy --locked --manifest-path engine/Cargo.toml --all-targets -- -D warnings
  run engine cargo test --locked --manifest-path engine/Cargo.toml
  run hub-fmt cargo fmt --manifest-path hub/Cargo.toml --check
  run hub-clippy cargo clippy --locked --release --manifest-path hub/Cargo.toml --all-targets -- -D warnings
  run hub cargo test --locked --release --manifest-path hub/Cargo.toml
  run build npm run build
  run build-hub npm run build:hub
  run bun npm test

  hub="artifacts/GPT-Image-Hub-darwin-$arch"
  for binary in dist/gpt-image "$hub/gpt-image" "$hub/gpt-image-hub"; do
    [[ -x $binary && $(lipo -archs "$binary") == "$cpu" ]] || die "$binary is not a thin $cpu executable"
    [[ $("$binary" --version) == "${binary##*/} $version" ]] || die "$binary version mismatch"
  done
  cmp dist/gpt-image "$hub/gpt-image"
  plugin_tar=$stage/gpt-image-opencode-$version-darwin-$arch.tar.gz
  hub_tar=$stage/gpt-image-hub-$version-darwin-$arch.tar.gz
  tar -czf "$plugin_tar" dist package.json README.md README.zh-CN.md LICENSE NOTICE.md engine/README.md \
    docs/batch-roadmap.md CONTRIBUTING.md python/README.md python/requirements.txt python/requirements-flow.txt \
    python/test_sprite_gif.py python/sprite_gif.py
  tar -czf "$hub_tar" -C "$hub" gpt-image-hub gpt-image LICENSE NOTICE.md README.md THIRD-PARTY.txt
  mv dist "$work/dist-$arch"
  tar -xzf "$plugin_tar" dist
  diff -qr "$work/dist-$arch" dist
  export HUB_TEST_DIR="$work/unpacked-$arch"
  mkdir "$HUB_TEST_DIR"
  tar -xzf "$hub_tar" -C "$HUB_TEST_DIR"
  diff -qr "$hub" "$HUB_TEST_DIR"
  run package npm run test:package
  run hub-package npm run test:hub
  totals=$(counts)
  note "$totals"
  status=$(git status --porcelain)
  [[ -z $status ]] || die "$arch checkout changed"
)

build arm64 arm64 aarch64
build x64 x86_64 x86_64
check_source
cd "$stage"
note "All checks passed. Both checkouts clean."
shasum -a 256 gpt-image-*.tar.gz macos-release.txt >SHA256SUMS-macos
shasum -a 256 -c SHA256SUMS-macos
cp ./*.tar.gz macos-release.txt SHA256SUMS-macos "$out/"
cd "$out"
shasum -a 256 -c SHA256SUMS-macos
