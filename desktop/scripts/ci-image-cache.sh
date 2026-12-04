#!/usr/bin/env bash
# Registry cache for the two Linux runtime images that the Prepare job builds.
#   pull: fetch ghcr.io/<owner>/lume-image-cache-<name>:<key> and retag it to the name
#         prepare-runtime.mjs expects, so the build is skipped on a hit.
#   push: after a build, publish every image that was not a hit under its key.
# The key hashes the Dockerfile plus every file its COPY lines read (and .dockerignore),
# so an image built from different inputs can never be served (the browser image: the files its
# bundles import, see below). Any registry failure is a
# miss and never fails the job: the images are then built exactly as before.
set -uo pipefail
mode="${1:-}"
owner="$(printf '%s' "${GITHUB_REPOSITORY_OWNER:?}" | tr 'A-Z' 'a-z')"
state=.local/image-cache
mkdir -p "$state"

tag_of() { case "$1" in workspace) echo nod-desktop-workspace:experiment ;; browser) echo nod-desktop-browser:experiment ;; esac; }

# The browser image takes only the files worker.ts and bridge.ts import (and the two shell
# scripts) from src, so its key hashes those instead of all of src. browser-image-inputs.mjs
# lists them and fails when its list differs from esbuild's; that failure fails this job.
browser_files="$(node desktop/scripts/browser-image-inputs.mjs)" || {
  echo "::error::could not list the browser image inputs; refusing to key the image on a guess"
  exit 1
}

key_of() {
  # CACHE_VERSION lets a human invalidate every key; linux-amd64 pins the platform.
  case "$1" in
    browser)
      { echo "v2 linux-amd64"; cat Dockerfile.browser .dockerignore
        { printf '%s\n' "$browser_files" src/providers/container-browser/chromium.sh src/providers/container-browser/xvfb.sh
          git ls-files package.json pnpm-lock.yaml pnpm-workspace.yaml patches; } | sort -u | tr '\n' '\0' | xargs -0 sha256sum; } ;;
    workspace)
      { echo "v1 linux-amd64"; cat Dockerfile.workspace .dockerignore
        git ls-files -z src/providers/docker | sort -z | xargs -0 sha256sum; } ;;
  esac | sha256sum | cut -c1-24
}

login() {
  printf '%s' "${GH_TOKEN:-}" | docker login ghcr.io -u "${GITHUB_ACTOR:-lume}" --password-stdin >/dev/null 2>&1 \
    || echo "::warning::ghcr login failed; treating every image as a cache miss"
}

login
for name in workspace browser; do
  tag="$(tag_of "$name")"
  ref="ghcr.io/$owner/lume-image-cache-$name:$(key_of "$name")"
  case "$mode" in
    pull)
      rm -f "$state/$name.hit"
      if docker pull --platform linux/amd64 "$ref" >/dev/null 2>&1 && docker tag "$ref" "$tag"; then
        touch "$state/$name.hit"
        echo "cache HIT  $name  $ref  $(docker image inspect --format '{{.Id}}' "$tag")"
      else
        echo "cache MISS $name  $ref"
      fi ;;
    push)
      if [ -f "$state/$name.hit" ]; then
        echo "cache keep $name (was a hit)"
      elif docker tag "$tag" "$ref" && docker push "$ref" >/dev/null 2>&1; then
        echo "cache PUSHED $name  $ref  $(docker image inspect --format '{{.Id}}' "$tag")"
      else
        echo "::warning::could not push $ref; the next run will build $name again"
      fi ;;
    *) echo "usage: $0 pull|push" >&2; exit 2 ;;
  esac
done
exit 0
