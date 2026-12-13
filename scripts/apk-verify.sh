#!/bin/sh
# Checks that an official Veil APK was built from the source code of its release:
# builds the APK from the tag in the pinned build image, takes the signature off the
# official APK, and compares the two byte for byte. See docs/reproducible-builds.md.
#
#   scripts/apk-verify.sh v0.6.0 [--repo owner/repo] [--apk <file>]
#
#   --repo  whose release to check (default AtlanticSalmon-fx/veil)
#   --apk   an APK you already have (say, the one on your phone) instead of the download
#
# Needs git, curl and Docker, about 4 GB of disk and 5 to 20 minutes.
set -eu
tag=""; repo=AtlanticSalmon-fx/veil; apk=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --apk) apk="$2"; shift 2 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) tag="$1"; shift ;;
  esac
done
case "$tag" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "usage: $0 vX.Y.Z [--repo OWNER/REPO] [--apk FILE]" >&2; exit 2 ;; esac
version="${tag#v}"
if [ -n "$apk" ]; then apk=$(cd "$(dirname "$apk")" && pwd)/$(basename "$apk"); fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"

echo "== Source of $tag"
git -c advice.detachedHead=false clone -q --depth 1 --branch "$tag" "https://github.com/$repo.git" src
git -C src log -1 --format='commit %H%n%ad %s'
[ -f src/app/repro/Dockerfile ] || { echo "$tag was released before reproducible APK builds (they start after v0.5.0)." >&2; exit 1; }

echo "== Official APK"
dl="https://github.com/$repo/releases/download/$tag"
if [ -z "$apk" ]; then
  curl -fsSLo official.apk "$dl/veil-$version.apk"
  apk="$work/official.apk"
fi
gs=""
if curl -fsSLo google-services.json "$dl/veil-$version-google-services.json"; then gs="--google-services $work/google-services.json"
else echo "(this release has no google-services.json: building without push, as it was)"; fi

echo "== Building $tag (this takes a while)"
# shellcheck disable=SC2086
(cd src && sh scripts/apk-build.sh --rev HEAD $gs --update-repo "$repo" "$work/out") >build.log 2>&1 || {
  tail -40 build.log; echo "build failed (log above)" >&2; exit 1; }
image=$(sed -n 's/^image: //p' build.log)

echo "== Comparing"
docker run --rm --platform linux/amd64 --entrypoint sh -v "$apk:/check/official.apk:ro" -v "$work/out:/check/out:ro" \
  "$image" /usr/local/lib/veil/verify.sh /check/official.apk "/check/out/veil-$version-unsigned.apk"
