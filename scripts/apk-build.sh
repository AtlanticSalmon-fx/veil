#!/bin/sh
# Builds the unsigned release APK the official one is made from, in the pinned build image
# (app/repro/Dockerfile). Same source and same inputs give the same file, byte for byte,
# on any computer with Docker. See docs/reproducible-builds.md.
#
#   scripts/apk-build.sh [--rev <git revision>] [--google-services <file>] [--update-repo <owner/repo>] <out dir>
#
#   --rev              what to build (default HEAD); only committed files are used
#   --google-services  Firebase settings for push; the official APK has them, and each Release
#                      carries the exact file (veil-<version>-google-services.json)
#   --update-repo      where the app looks for new versions; the official APK: AtlanticSalmon-fx/veil
#
# Needs git and Docker. The image is built from the revision's own app/repro, so an old tag
# builds with the environment it was released with.
set -eu
rev=HEAD; gs=""; repo=""; out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --rev) rev="$2"; shift 2 ;;
    --google-services) gs="$2"; shift 2 ;;
    --update-repo) repo="$2"; shift 2 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) out="$1"; shift ;;
  esac
done
[ -n "$out" ] || { echo "usage: $0 [--rev REV] [--google-services FILE] [--update-repo OWNER/REPO] OUT_DIR" >&2; exit 2; }
root=$(git rev-parse --show-toplevel)
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/in" "$work/image"
if [ -n "$gs" ]; then cp "$gs" "$work/in/google-services.json"; fi
git -C "$root" archive "$rev" app/repro | tar -x -C "$work/image"

tag="veil-apk-builder:$(git -C "$root" rev-parse --short=12 "$rev:app/repro")"
docker build --platform linux/amd64 -t "$tag" "$work/image/app/repro"
# APK_BUILD_DOCKER_ARGS: extra options for docker run (app.yml builds once with fewer CPUs
# and another time zone, to show these make no difference).
# shellcheck disable=SC2086
git -C "$root" archive --format=tar "$rev" | docker run --rm -i --platform linux/amd64 ${APK_BUILD_DOCKER_ARGS:-} \
  -e VEIL_UPDATE_REPO="$repo" -v "$work/in:/in:ro" -v "$out:/out" "$tag"
echo "image: $tag"
