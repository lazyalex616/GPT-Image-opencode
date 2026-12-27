#!/usr/bin/env bash
set -euo pipefail
[[ $TICKET =~ ^[a-f0-9]{32}$ && $COMMIT =~ ^[a-f0-9]{40}$ && $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
branch="cursor/hub-return-$TICKET"
git fetch --no-tags origin "refs/heads/$branch"
[[ "$(git rev-parse FETCH_HEAD)" == "$COMMIT" ]]
[[ "$(git show -s --format=%P "$COMMIT")" == "$GITHUB_SHA" ]]
[[ "$(git show -s --format=%s "$COMMIT")" == "Apple Silicon build $TICKET" ]]
names=("gpt-image-hub-$VERSION-darwin-arm64.dmg" "gpt-image-hub-$VERSION-darwin-arm64.tar.gz" "gpt-image-opencode-$VERSION-darwin-arm64.tar.gz")
diff <(printf '100644 blob %s\n' SHA256SUMS "${names[@]}") <(git ls-tree "$COMMIT" | awk '{print $1,$2,$4}' )
mkdir apple
for name in SHA256SUMS "${names[@]}"; do
  git cat-file blob "$COMMIT:$name" > "apple/$name"
  test -s "apple/$name"
done
(cd apple && sha256sum ./gpt-image-* | diff - SHA256SUMS)
mv apple/SHA256SUMS "$RUNNER_TEMP/cloud-checksums"
git push --force-with-lease="refs/heads/$branch:$COMMIT" origin ":refs/heads/$branch"
