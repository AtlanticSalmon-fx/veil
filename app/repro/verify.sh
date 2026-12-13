#!/bin/sh
# Runs inside the image: is the official (signed) APK the unsigned one just built, plus a
# signature? Prints the signing certificate, takes the signature off the official APK
# (apk-unsign.mjs) and compares the rest byte for byte.
#   verify.sh <official.apk> <unsigned.apk>
set -eu
official="$1"; built="$2"
echo "Signature of $(basename "$official"):"
# (The line format differs between apksigner versions: "Signer #1 certificate ..." or
# "V3.0 Signer: certificate ...".)
apksigner verify --print-certs "$official" > /tmp/certs.txt
grep -E 'certificate (DN|SHA-256 digest):' /tmp/certs.txt | sed -n '1,2p'
node /usr/local/lib/veil/apk-unsign.mjs "$official" /tmp/official-unsigned.apk
a=$(sha256sum /tmp/official-unsigned.apk | cut -d' ' -f1)
b=$(sha256sum "$built" | cut -d' ' -f1)
echo "official APK without its signature: $a"
echo "APK built from source:              $b"
if [ "$a" = "$b" ]; then
  echo "MATCH: the official APK was built from this source."
else
  echo "DIFFERENT: the official APK is not what this source builds. Entries that differ:"
  node /usr/local/lib/veil/apk-unsign.mjs --diff /tmp/official-unsigned.apk "$built" || true
  exit 1
fi
