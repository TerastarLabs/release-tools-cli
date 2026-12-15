#!/usr/bin/env bash
set -euo pipefail

sha=$(git rev-parse HEAD)
stable_tags() {
  git tag --sort=-v:refname "$@" | grep -E '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || true
}

# Git's create-only tag push arbitrates simultaneous green commits.
for attempt in {1..10}; do
  git fetch origin --tags
  tag=$(stable_tags --points-at "$sha" | sed -n '1p')
  if [[ -n "$tag" ]]; then break; fi
  previous=$(stable_tags | sed -n '1p')
  previous=${previous:-v0.0.0}
  tag="${previous%.*}.$(( ${previous##*.} + 1 ))"
  if git push origin "$sha:refs/tags/$tag"; then break; fi
  # Retry only a real collision. Auth and network errors should fail the job.
  git ls-remote --exit-code origin "refs/tags/$tag" >/dev/null
  if [[ "$attempt" == 10 ]]; then exit 1; fi
done

version=${tag#v}
asset="release-tools-$version.tgz"
release=$(gh release view "$tag" --json isDraft,assets 2>/dev/null || true)
if [[ -n "$release" ]] && jq -e '(.isDraft | not)' <<<"$release" >/dev/null; then
  jq -e --arg asset "$asset" 'any(.assets[]; .name == $asset and .size > 0)' <<<"$release" >/dev/null
  echo "$tag already published"
  exit 0
fi

npm ci --no-audit --no-fund
npm pkg set "version=$version"
npm run pack:check
mv artifacts/release-tools.tgz "artifacts/$asset"
(cd artifacts && sha256sum "$asset" >release-tools.sha256)

if [[ -z "$release" ]]; then
  gh release create "$tag" --verify-tag --draft --generate-notes --title "Release Tools CLI $version"
fi
gh release upload "$tag" "artifacts/$asset" artifacts/release-tools.sha256 --clobber
gh release edit "$tag" --draft=false
