#!/bin/sh
# Runs inside the image (Dockerfile): builds the unsigned release APK.
#   stdin            the source, as a tar of the repository (git archive)
#   /in/google-services.json   optional: Firebase settings for push (the official build has them)
#   /out             where veil-<version>-unsigned.apk goes
#   VEIL_UPDATE_REPO owner/repo the app checks for new versions ("" = never)
# The source is always unpacked at the same path, and nothing from the computer that runs
# this reaches the build but these inputs.
set -eu
src=/build/veil
rm -rf "$src" && mkdir -p "$src"
tar -x -C "$src"
cd "$src"

version=$(node -p "require('./package.json').version")
code=$(node -p "const [a,b,c]='$version'.split('-')[0].split('.').map(Number); a*1000000+b*1000+c")
# The web page knows it is inside the app by this (web/app.ts).
node -e "const f='app/capacitor.config.json',c=JSON.parse(require('fs').readFileSync(f));c.appendUserAgent='VeilApp/$version';require('fs').writeFileSync(f,JSON.stringify(c,null,2)+'\\n')"

cd app
npm ci --no-audit --no-fund
npx cap sync android
if [ -f /in/google-services.json ]; then cp /in/google-services.json android/app/google-services.json; fi

cd android
./gradlew --no-daemon --console=plain assembleRelease \
  -PveilVersionName="$version" -PveilVersionCode="$code" -PveilUpdateRepo="${VEIL_UPDATE_REPO:-}"
out="/out/veil-$version-unsigned.apk"
cp app/build/outputs/apk/release/app-release-unsigned.apk "$out"
sha256sum "$out" | sed 's#/out/##'
