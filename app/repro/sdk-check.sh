#!/bin/sh
# sdk-check.sh <dir under $ANDROID_HOME> <sha256> [<dir> <sha256> ...]
# A hash of everything an installed SDK package contains (file names, modes and contents;
# not package.xml, which is the SDK manager's own record), compared with the pinned one.
# Checks every package given before failing, so one run shows every hash that changed.
set -eu
bad=0
while [ $# -ge 2 ]; do
  dir="$1"; want="$2"; shift 2
  got=$(cd "$ANDROID_HOME/$dir" && find . -type f ! -name package.xml | LC_ALL=C sort | while IFS= read -r f; do
    printf '%s %s %s\n' "$(stat -c %a "$f")" "$(sha256sum "$f" | cut -d' ' -f1)" "$f"
  done | sha256sum | cut -d' ' -f1)
  if [ "$got" = "$want" ]; then echo "$dir: ok"
  else echo "$dir: contents hash $got, expected $want (the package changed, or the pin needs updating)" >&2; bad=1; fi
done
exit $bad
