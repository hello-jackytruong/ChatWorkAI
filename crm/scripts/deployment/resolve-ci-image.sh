#!/usr/bin/env bash
set -euo pipefail

# Print an immutable reference only after the trusted workflow and registry both agree.
# Any lookup or verification failure sends the caller through normal push CI.
before="${1:?Missing previous CRM revision}"
revision="$(git rev-parse HEAD)"
[[ "$revision" == "$GITHUB_SHA" && "$before" =~ ^[0-9a-f]{40}$ && "$before" != "$(printf '%040d' 0)" ]] || exit 1
[[ "$GITHUB_REPOSITORY_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ID" =~ ^[0-9]+$ ]] || exit 1
tree="$(git rev-parse 'HEAD^{tree}')"
workflow=.github/workflows/crm-production.yml
resolver="${BASH_SOURCE[0]#./}"
package="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')/zalocrm"
repo="repos/$GITHUB_REPOSITORY"

# Require the exact merged PR. The workflow API reports the PR head, rather than
# the synthetic merge commit checked out by the runner.
pr="$(gh api "$repo/commits/$revision/pulls" --jq "
  [.[] | select(.base.ref == \"crm\" and .merged_at != null and
    .merge_commit_sha == \"$revision\" and .base.repo.id == $GITHUB_REPOSITORY_ID and
    .head.repo.id == $GITHUB_REPOSITORY_ID) | [.number, .head.sha]]
  | if length == 1 then .[0] | @tsv else empty end")"
[[ -n "$pr" ]] || exit 1
IFS=$'\t' read -r pr_number head <<< "$pr"
[[ "$pr_number" =~ ^[0-9]+$ && "$head" =~ ^[0-9a-f]{40}$ ]] || exit 1

# The first deployment of a changed workflow or candidate resolver always
# goes through the full gate, even when its own PR produced an image.
for file in "$workflow" "$resolver"; do
  previous_blob="$(gh api --method GET "$repo/contents/$file" -f ref="$before" --jq '.sha')"
  [[ "$previous_blob" == "$(git rev-parse "HEAD:$file")" ]] || exit 1
done

workflow_id="$(gh api "$repo/actions/runs/$GITHUB_RUN_ID" --jq '.workflow_id')"
[[ "$workflow_id" =~ ^[0-9]+$ ]] || exit 1
runs="$(gh api --method GET "$repo/actions/workflows/$workflow_id/runs" -f event=pull_request \
  -f head_sha="$head" -f status=success -F per_page=3 --jq "
  .workflow_runs[] | select(.event == \"pull_request\" and .status == \"completed\" and
    .conclusion == \"success\" and .path == \"$workflow\" and .workflow_id == $workflow_id and
    .head_sha == \"$head\" and .repository.id == $GITHUB_REPOSITORY_ID and
    .head_repository.id == $GITHUB_REPOSITORY_ID) | [.id, .run_attempt] | @tsv")"

while IFS=$'\t' read -r run attempt; do
  [[ "$run" =~ ^[0-9]+$ && "$attempt" =~ ^[0-9]+$ ]] || continue
  tag="$package:pr-$run-$attempt"
  digest="$(docker buildx imagetools inspect --format '{{.Manifest.Digest}}' "$tag")" || continue
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || continue
  image="$package@$digest"

  # Read the label from the immutable digest, then verify the GitHub-signed source.
  source="$(docker buildx imagetools inspect --format '{{json .Image}}' "$image" |
    jq -er 'select(.os == "linux" and .architecture == "amd64") | .config.Labels["org.opencontainers.image.revision"]')" || continue
  [[ "$source" =~ ^[0-9a-f]{40}$ ]] || continue
  source_tree="$(gh api "$repo/git/commits/$source" --jq "
    select(.parents | length == 2 and .[1].sha == \"$head\") | .tree.sha")" || continue
  if [[ "$source_tree" != "$tree" ]]; then
    printf 'PR CI run %s did not build the final CRM tree.\n' "$run" >&2
    continue
  fi

  ref="refs/pull/$pr_number/merge"
  gh attestation verify "oci://$image" --repo "$GITHUB_REPOSITORY" \
    --cert-identity "https://github.com/$GITHUB_REPOSITORY/$workflow@$ref" \
    --source-ref "$ref" --source-digest "$source" --signer-digest "$source" \
    --deny-self-hosted-runners >/dev/null || continue

  # Retain a release tag so pruning old PR tags cannot orphan this release.
  release="$package:sha-$revision"
  docker buildx imagetools create --prefer-index=false --tag "$release" "$image" >&2 || exit 1
  release_digest="$(docker buildx imagetools inspect --format '{{.Manifest.Digest}}' "$release")" || exit 1
  [[ "$release_digest" == "$digest" ]] || exit 1
  printf '%s\n' "$image"
  exit 0
done <<< "$runs"

exit 1
