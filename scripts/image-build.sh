#!/bin/sh
# Builds the self-hosting Docker image the way image.yml publishes it, and prints its
# image ID (the digest of the image config, which covers every layer's contents, the
# settings and the history). The same tag gives the same ID on any computer: base images
# are pinned by digest (Dockerfile), the BuildKit version is pinned here and in image.yml,
# and every timestamp is the commit's time. See docs/reproducible-builds.md.
#
#   scripts/image-build.sh [--rev REV] [--platform linux/amd64] [--repo OWNER/REPO] [--version vX.Y.Z] [--out FILE]
#
#   --rev       what to build (default HEAD); only committed files are used
#   --platform  linux/amd64 (default) or linux/arm64
#   --repo, --version   the labels image.yml puts on it (default AtlanticSalmon-fx/veil and
#               the version in package.json); they are part of the image
#   --out       also keep the image, as an OCI archive (docker load does not take these
#               directly; see the document)
#
# Needs git and Docker with buildx. Creates a builder named veil-repro the first time.
set -eu
rev=HEAD; platform=linux/amd64; repo=AtlanticSalmon-fx/veil; version=""; out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --rev) rev="$2"; shift 2 ;;
    --platform) platform="$2"; shift 2 ;;
    --repo) repo="$2"; shift 2 ;;
    --version) version="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
root=$(git rev-parse --show-toplevel)
[ -n "$version" ] || version="v$(git -C "$root" show "$rev:package.json" | sed -n 's/^  "version": "\(.*\)",$/\1/p')"
# Keep in step with image.yml (setup-buildx-action's driver-opts).
BUILDKIT=moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/src"
git -C "$root" archive "$rev" | tar -x -C "$work/src"
epoch=$(git -C "$root" log -1 --format=%ct "$rev")

if ! docker buildx inspect veil-repro > /dev/null 2>&1; then
  docker buildx create --name veil-repro --driver docker-container --driver-opt "image=$BUILDKIT" > /dev/null
fi
docker buildx build --builder veil-repro --platform "$platform" \
  --build-arg SOURCE_DATE_EPOCH="$epoch" \
  --label "org.opencontainers.image.source=https://github.com/$repo" \
  --label "org.opencontainers.image.version=$version" \
  --label "org.opencontainers.image.licenses=AGPL-3.0-only" \
  --provenance=false --sbom=false \
  --output "type=oci,dest=$work/image.tar,rewrite-timestamp=true" \
  --metadata-file "$work/meta.json" "$work/src" >&2
if [ -n "$out" ]; then cp "$work/image.tar" "$out"; fi
id=$(tr -d ' \n' < "$work/meta.json" | sed -n 's/.*"containerimage.config.digest":"\(sha256:[0-9a-f]*\)".*/\1/p')
[ -n "$id" ] || { echo "no config digest in the build's metadata" >&2; exit 1; }
echo "$id"
