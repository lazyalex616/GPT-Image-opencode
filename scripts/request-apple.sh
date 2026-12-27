#!/usr/bin/env bash
# Run in a clean, public checkout. Do not pass the GitHub token to Grok.
set -euo pipefail
cli="$RUNNER_TEMP/grok"
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" && -z "$(git status --porcelain)" ]]
if [[ "$GITHUB_REF_TYPE" == tag ]]; then
  # The CLI requires a remote branch as its launch context. The worker checks out the exact tag SHA.
  git clone -q --depth 1 --branch main "https://github.com/$GITHUB_REPOSITORY.git" "$RUNNER_TEMP/launch"
  cd "$RUNNER_TEMP/launch"
fi
ticket=$(openssl rand -hex 16)
echo "ticket=$ticket" >> "$GITHUB_OUTPUT"
prompt="Build the Apple Silicon desktop release for lazyalex616/GPT-Image-opencode. Terminal only. Verify Darwin arm64, fetch origin $GITHUB_SHA and checkout that exact commit detached. Run bash scripts/cloud-apple.sh $GITHUB_SHA $ticket exactly once with logs outside the checkout, wait for completion. The script is authorized to push the three packages and checksum list on the dedicated temporary cursor/hub-return-$ticket branch only. No edits, other pushes, PR, credentials or live requests. On success return exactly the final HUB_RETURN line. On failure report the exit code and failing step and stop."
"$cli" --trust cloud send --model composer-2.5 --message "$prompt" --format text > "$RUNNER_TEMP/start.txt"
id=$(grep -Eo 'bc-[a-f0-9-]{36}' "$RUNNER_TEMP/start.txt" | head -1)
[[ $id =~ ^bc-[a-f0-9-]{36}$ ]]
echo "Waiting for $id"
for _ in {1..90}; do
  sleep 30
  "$cli" cloud get "$id" --format json > "$RUNNER_TEMP/status.json" || continue
  case $(jq -r .status "$RUNNER_TEMP/status.json") in
    FINISHED)
      "$cli" cloud transcript "$id" --stdout > "$RUNNER_TEMP/receipt.jsonl" || continue
      commit=$(jq -r 'select(.role=="assistant")|.message.content[]?|select(.type=="text")|.text' "$RUNNER_TEMP/receipt.jsonl" | sed -nE "s/.*HUB_RETURN $ticket ([0-9a-f]{40}).*/\\1/p" | tail -1)
      [[ $commit =~ ^[0-9a-f]{40}$ ]] || { echo "::error::No signed-in build receipt from $id"; exit 1; }
      echo "commit=$commit" >> "$GITHUB_OUTPUT"
      exit 0 ;;
    FAILED|ERROR|CANCELLED|STOPPED|KILLED) echo "::error::Cloud job $id stopped"; exit 1 ;;
  esac
done
echo "::error::Grok Build did not finish in 45 minutes"
exit 1
