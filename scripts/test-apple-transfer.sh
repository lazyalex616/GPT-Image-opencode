#!/usr/bin/env bash
# No account or network. Test the same receiver used after a cloud build.
set -euo pipefail
receiver="$PWD/scripts/receive-apple.sh"
export RUNNER_TEMP
RUNNER_TEMP=$(mktemp -d)
trap 'rm -rf "$RUNNER_TEMP"' EXIT
cd "$RUNNER_TEMP"
git init -q --bare remote
git init -q work
cd work
git config user.name Test
git config user.email test@localhost
git remote add origin ../remote
git commit -qm base --allow-empty
export GITHUB_SHA VERSION=1.2.3 TICKET=abac1234abac1234abac1234abac1234
GITHUB_SHA=$(git rev-parse HEAD)
branch="cursor/hub-return-$TICKET"
for name in hub-1.2.3-darwin-arm64.dmg hub-1.2.3-darwin-arm64.tar.gz opencode-1.2.3-darwin-arm64.tar.gz; do
  echo "$name" > "gpt-image-$name"
done
sha256sum ./gpt-image-* > SHA256SUMS
git add SHA256SUMS gpt-image-*
export COMMIT
COMMIT=$(git commit-tree "$(git write-tree)" -p "$GITHUB_SHA" -m "Apple Silicon build $TICKET")
git push -q origin "$COMMIT:refs/heads/$branch"
if COMMIT=$GITHUB_SHA bash "$receiver"; then exit 1; fi
if GITHUB_SHA=$COMMIT bash "$receiver"; then exit 1; fi
if VERSION=1.2.4 bash "$receiver"; then exit 1; fi
git ls-remote --exit-code origin "refs/heads/$branch"
bash "$receiver"
files=(apple/*)
test "${#files[@]}" = 3
for file in gpt-image-*; do cmp "$file" "apple/$file"; done
test -z "$(git ls-remote origin "refs/heads/$branch")"
echo "Verified receipt, parent, names, bytes and branch retirement."
