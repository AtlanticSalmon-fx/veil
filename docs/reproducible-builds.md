# Checking Veil's builds against the source

English · [简体中文](reproducible-builds.zh-CN.md)

An encrypted chat is only as trustworthy as the code that actually runs. Reading the source on GitHub helps only if what you install is built from that source. Veil's builds are **reproducible**: building the same release again, on any computer, gives the same files byte for byte. So you do not have to take anyone's word for it. Build it yourself and compare.

| What | How it is checked | Script |
|---|---|---|
| The Android APK in each Release | Rebuild it from the tag in a pinned build environment; the official APK minus its signature must equal it byte for byte | `scripts/apk-verify.sh` |
| The web app a Veil server sends | Build the same version; every file the server sends must equal the build, and its pages must load the same scripts | `scripts/web-verify.mjs` |
| The self-hosting Docker image (`ghcr.io/atlanticsalmon-fx/veil`) | Rebuild it from the tag; the image ID must equal the published one | `scripts/image-verify.sh` |

Reproducible from the first release after v0.5.0. Older releases were built before this and cannot be checked this way.

**How we keep it so.** Every pull request builds the APK, the web app and the Docker image twice, on two different machines (Ubuntu 24.04 and 22.04, another directory, time zone, umask and number of CPUs), and fails if the two differ (`app.yml` jobs "正式版可复现", workflow "Reproducible builds"). Each release runs the same check against what it publishes: the APK is signed only after the unsigned build is made, and the release fails if removing the signature does not give that build back; the Docker image workflow rebuilds the image and compares.

## The Android APK

You need git, curl and Docker (Docker Desktop on a Mac or Windows works), about 4 GB of free disk, and 5 to 20 minutes.

```sh
git clone https://github.com/AtlanticSalmon-fx/veil.git && cd veil
git checkout v0.6.0                      # the version you want to check
sh scripts/apk-verify.sh v0.6.0
```

It clones the tag again into a temporary folder, downloads `veil-0.6.0.apk` from the Release, builds the APK from the source, and compares:

```
Signature of official.apk:
V3.0 Signer: certificate DN: CN=Veil, O=Veil
V3.0 Signer: certificate SHA-256 digest: 63e20e03516858c2ff7c55baac178e969e4b64eb7cf11a3ca10dddf932e02857
official APK without its signature: 3c1f…
APK built from source:              3c1f…
MATCH: the official APK was built from this source.
```

To check the APK that is actually on your phone, copy it off first (for example `adb shell pm path chat.veil.app`, then `adb pull` that path) and pass it with `--apk`:

```sh
sh scripts/apk-verify.sh v0.6.0 --apk base.apk
```

Also check the certificate line: `63:E2:0E:03:51:68:58:C2:FF:7C:55:BA:AC:17:8E:96:9E:4B:64:EB:7C:F1:1A:3C:A1:0D:DD:F9:32:E0:28:57` is the official signing key (also in `src/server/android.ts` and [app/README.md](../app/README.md)). Android only installs updates signed with the same key, so once you have checked one APK, later updates come from the same publisher.

### How it works

- **One pinned build environment.** [`app/repro/Dockerfile`](../app/repro/Dockerfile) fixes everything that can change the output: the JDK (by image digest), Node (by file hash), the Android SDK manager (by file hash), and the build tools and platform it installs (by a hash of their installed contents, so a package Google changes later stops the build rather than quietly changing the APK). Gradle (by hash, in `gradle-wrapper.properties`) and the libraries (exact versions in `app/package-lock.json` and the Gradle files) are pinned by the source itself. The image is always `linux/amd64`, because the Android build tools only exist for x86-64 Linux; on an ARM computer Docker runs it emulated, which is slower but gives the same result.
- **The same inputs.** [`scripts/apk-build.sh`](../scripts/apk-build.sh) feeds the build only the committed files of the revision (`git archive`), unpacked at the same path inside the container. The release build adds exactly two things, both public: the repository name the app checks for updates (`AtlanticSalmon-fx/veil`), and the Firebase settings for push notifications, `google-services.json`. That file is not a secret: everything in it is inside every APK anyway. Each Release carries it as `veil-<version>-google-services.json`, and `apk-verify.sh` downloads it.
- **Nothing about the build machine in the APK.** No Git commit record (`vcsInfo`), and no dependency list (Google encrypts it for Play, so no one else could check it).
- **Sign afterwards.** Gradle makes an unsigned APK; the release workflow then signs it with `apksigner`, which only inserts an "APK Signing Block" before the zip's central directory, after a few zero bytes that make it start on a 4096-byte page (v2 and v3 signatures; the app needs Android 8 or newer, so there is no v1 signature inside the files). [`app/repro/apk-unsign.mjs`](../app/repro/apk-unsign.mjs) removes the zeros and the block again. It is about 100 lines with no dependencies, so you can read exactly what the comparison does.

If the comparison fails, the script lists which files inside the APK differ. Please [report it](https://github.com/AtlanticSalmon-fx/veil/security/advisories/new) with the version and that output.

To build an APK without checking anything, for example from your own fork: `sh scripts/apk-build.sh [--rev v0.6.0] [--google-services file] [--update-repo owner/repo] out/`. It writes an unsigned `out/veil-<version>-unsigned.apk`, which you sign with your own key.

## The web app on a server

A Veil server sends its web app to every browser. You can check that a server sends exactly the web app of a release:

```sh
git clone https://github.com/AtlanticSalmon-fx/veil.git && cd veil
git checkout v0.6.0        # the version the server runs: it is shown at the bottom of the admin panel
npm ci && npm run build
node scripts/web-verify.mjs https://chat.example.com
```

```
/: same scripts and links
/about: same scripts and links
80 files compared byte for byte

MATCH: the server sends exactly the web app this source builds.
```

It fetches every file of the build from the server (the scripts, styles, the service worker that keeps the app offline, icons) and compares each byte for byte. The two pages, `/` and `/about`, are changed by the server on purpose (the language, and the site's own address in the link-preview tags: `src/server/page.ts`), so for those it compares everything that can run code: every `<script>` and the code inside it, `<link>`, `<base>`, `<iframe>`, `<object>`, `<embed>`, `<form>`, `<meta http-equiv>`, every `on…=` attribute and `javascript:` link.

Node 22 or newer is needed for the build. Servers on Cloudflare and self-hosted servers (Docker) send the same files.

**What this can and cannot tell you.** It shows what the server sent to you, at that moment. A server that sends a modified page only to one person, or only once, would not be caught by someone else's check. This is the limit of every web-based encrypted chat (see the [threat model](threat-model.md)), and it is why deploying Veil yourself matters: then the operator is you. The check is most useful to the person who runs the server, or to members who want to confirm, now and then, that their team's server runs an unmodified release. The service worker keeps the checked version on your device and only installs a new one when the server announces a new build.

## The Docker image

You need git, python3 and Docker with buildx (included in Docker Desktop and in the Docker packages for Linux).

```sh
git clone https://github.com/AtlanticSalmon-fx/veil.git && cd veil
git checkout v0.6.0
sh scripts/image-verify.sh v0.6.0                       # both platforms
sh scripts/image-verify.sh v0.6.0 --platform linux/amd64  # just one
```

```
== linux/amd64: building v0.6.0 (several minutes)
published ghcr.io/atlanticsalmon-fx/veil:0.6.0 (linux/amd64): sha256:56d8…
built from source:            sha256:56d8…
MATCH
```

The image ID is the digest of the image's configuration, which names the digest of every layer's uncompressed contents, so equal IDs mean equal files. What makes it repeatable: the base images in the [Dockerfile](../Dockerfile) are pinned by digest, the BuildKit version is pinned (in `scripts/image-build.sh` and `image.yml`), and every timestamp in the image is the release commit's time (`SOURCE_DATE_EPOCH` with `rewrite-timestamp`). `image-verify.sh` creates a buildx builder called `veil-repro` the first time; `docker buildx rm veil-repro` removes it.

The image you run is identified by the same ID: `docker image inspect --format '{{.Id}}' ghcr.io/atlanticsalmon-fx/veil:0.6.0` should print it (with Docker's classic image store; with the containerd image store, Docker shows the manifest digest instead, which `docker buildx imagetools inspect` lists per platform).

## For maintainers

- **Updating the Android build environment.** When Capacitor or the Android Gradle plugin needs a newer SDK, change `BUILD_TOOLS` / `PLATFORM` in `app/repro/Dockerfile` together with `buildToolsVersion` / `compileSdkVersion` in `app/android/variables.gradle`, and set the two `*_TREE` hashes to zeros. The "正式版可复现" job then fails and prints the new hashes; put those in. Updating the JDK image or Node is the same: new digest or hash in the Dockerfile.
- **Updating workerd.** The last `FROM` in the Dockerfile has the workerd version and its digest; `node scripts/selfhost.mjs build` fails until the version matches `package.json`, and the comment above the line says how to look up the digest.
- **When a double build differs**, the job lists what differs: for the APK, the files inside it (`apk-unsign.mjs --diff`); for the web app, the files in `dist/`. The usual causes are something that records the time, the build path, or the order in which files were found.
- Releases before reproducible builds (v0.5.0 and older) were signed by Gradle on the runner, with Google's dependency block included, so they cannot be checked.
