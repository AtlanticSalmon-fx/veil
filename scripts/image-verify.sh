#!/bin/sh
# Checks that a published Veil Docker image was built from the source code of its
# release: builds the tag (scripts/image-build.sh) and compares the image ID with the
# published one, for each platform. See docs/reproducible-builds.md.
#
#   scripts/image-verify.sh v0.6.0 [--repo OWNER/REPO] [--platform linux/amd64]
#
# Without --platform, checks both linux/amd64 and linux/arm64 (the other one is built
# emulated, which is slower). Needs git, python3 and Docker with buildx.
set -eu
tag=""; repo=AtlanticSalmon-fx/veil; platforms="linux/amd64 linux/arm64"
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --platform) platforms="$2"; shift 2 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) tag="$1"; shift ;;
  esac
done
case "$tag" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "usage: $0 vX.Y.Z [--repo OWNER/REPO] [--platform linux/amd64]" >&2; exit 2 ;; esac
image="ghcr.io/$(echo "$repo" | tr A-Z a-z):${tag#v}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git -c advice.detachedHead=false clone -q --depth 1 --branch "$tag" "https://github.com/$repo.git" "$work/src"
git -C "$work/src" log -1 --format='source: commit %H (%ad)'
grep -q rewrite-timestamp "$work/src/.github/workflows/image.yml" || {
  echo "$tag was released before reproducible images (they start after v0.5.0)." >&2; exit 1; }

bad=0
for p in $platforms; do
  arch=${p#linux/}
  # Index -> this platform's manifest -> its config digest (the image ID).
  manifest=$(docker buildx imagetools inspect "$image" --raw | python3 -c '
import json, sys
print(next(m["digest"] for m in json.load(sys.stdin)["manifests"]
           if m.get("platform", {}).get("architecture") == sys.argv[1]))' "$arch")
  published=$(docker buildx imagetools inspect "$image@$manifest" --raw | python3 -c '
import json, sys
print(json.load(sys.stdin)["config"]["digest"])')
  echo "== $p: building $tag (several minutes)"
  built=$(cd "$work/src" && sh scripts/image-build.sh --platform "$p" --repo "$repo" --version "$tag")
  echo "published $image ($p): $published"
  echo "built from source:            $built"
  if [ "$published" = "$built" ]; then echo "MATCH"; else echo "DIFFERENT"; bad=1; fi
done
if [ $bad = 0 ]; then echo "The published image is exactly what this source builds."; else exit 1; fi
