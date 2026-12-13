# The environment the official Android APK is built in (docs/reproducible-builds.md).
# Everything that can change what comes out is pinned here: the JDK (by image digest),
# Node, and the Android SDK packages (by file hash). Anyone can build this image and
# get the same APK, byte for byte, apart from the signature.
#
# Use it through scripts/apk-build.sh and scripts/apk-verify.sh, not directly.
#
# The Android build tools only exist for x86-64 Linux, so this is always linux/amd64
# (on an ARM computer, Docker runs it emulated: slower, same result).
FROM --platform=linux/amd64 docker.io/library/eclipse-temurin:21-jdk-noble@sha256:43151467884a80872f6b3683c08969a8d07188ce3d0c357da52bb7e931c350c1

# Tools only (they never touch what goes into the APK), so they are not pinned.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip xz-utils \
  && rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION=24.24.0
ARG NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
RUN curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
  && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
  && mkdir /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm /tmp/node.tar.xz

# Android SDK packages. The SDK manager comes as a pinned file; the packages it installs
# are then checked against a hash of their contents (sdk-check.sh), so a package Google
# changes later stops the build instead of changing the APK. Keep BUILD_TOOLS the same as
# buildToolsVersion in android/variables.gradle, and PLATFORM the one compileSdk names.
ENV ANDROID_HOME=/opt/android-sdk
ARG CMDLINE_TOOLS_ZIP=commandlinetools-linux-17093898_latest.zip
ARG CMDLINE_TOOLS_SHA256=c71a5ad028f8cd0ed744b0876beb0007f93d082a7ba3e215685bb2b6420da9d3
ARG BUILD_TOOLS=37.0.0
ARG BUILD_TOOLS_TREE=915265ad1f0805f0d600301ce52ee6681fde1e567868f3c8dff1648709b0e456
ARG PLATFORM=android-37.0
ARG PLATFORM_TREE=aa6b4379444732890334d4bc3cfd5ac24fc7306925eb577872cc15d59e76c562
COPY sdk-check.sh /usr/local/lib/veil/
RUN curl -fsSLo /tmp/tools.zip "https://dl.google.com/android/repository/${CMDLINE_TOOLS_ZIP}" \
  && echo "${CMDLINE_TOOLS_SHA256}  /tmp/tools.zip" | sha256sum -c - \
  && mkdir -p "$ANDROID_HOME/cmdline-tools" && unzip -q /tmp/tools.zip -d /tmp/tools \
  && mv /tmp/tools/cmdline-tools "$ANDROID_HOME/cmdline-tools/latest" && rm -rf /tmp/tools /tmp/tools.zip \
  && yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --licenses > /dev/null \
  && "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --channel=0 "build-tools;${BUILD_TOOLS}" "platforms;${PLATFORM}" > /dev/null \
  && sh /usr/local/lib/veil/sdk-check.sh "build-tools/${BUILD_TOOLS}" "${BUILD_TOOLS_TREE}" \
     "platforms/${PLATFORM}" "${PLATFORM_TREE}"

ENV PATH=/opt/node/bin:${ANDROID_HOME}/build-tools/${BUILD_TOOLS}:${PATH} \
    LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=UTC \
    GRADLE_OPTS=-Dorg.gradle.daemon=false
COPY build.sh apk-unsign.mjs verify.sh /usr/local/lib/veil/
WORKDIR /build
ENTRYPOINT ["sh", "/usr/local/lib/veil/build.sh"]
