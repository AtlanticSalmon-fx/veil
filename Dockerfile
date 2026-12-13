# Veil, self-hosted (docs/self-host.md): the same server as on Cloudflare, run by
# workerd, Cloudflare's open-source Workers runtime. Everything it keeps is in /data.
#
#   docker build -t veil .
#   docker run -p 8787:8787 -v veil-data:/data -e VEIL_ADMINS=<your account ID> veil
#
# Put it behind a reverse proxy that terminates HTTPS (passkeys need HTTPS) and set
# VEIL_TRUST_PROXY=1; selfhost/docker-compose.yml does both with Caddy.

# Stages 1 and 2 make files that are the same on every CPU, so they run on the
# builder's own platform; only stage 3 is per platform (linux/amd64, linux/arm64).
#
# Reproducible (docs/reproducible-builds.md): base images are pinned by digest, and
# image.yml builds with SOURCE_DATE_EPOCH and rewrite-timestamp, so the same tag gives
# the same image (scripts/image-verify.sh checks a published one).

# ---- 1. the web app, the bundled Worker, and workerd's config for it ----
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Paths inside the config are absolute: build where the image runs it (/app).
RUN npx vite build && node scripts/selfhost.mjs build --out /app --no-config

# ---- 2. patch the config (scripts/selfhost-config.py, needs pycapnp) ----
FROM --platform=$BUILDPLATFORM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS config
RUN pip install --no-cache-dir pycapnp==2.2.4
COPY --from=build /app /app
COPY --from=build /src/node_modules/workerd/workerd.capnp /src/scripts/selfhost-config.py /build/
RUN mkdir -p /build/imports/capnp \
  && cp "$(python -c 'import capnp, os; print(os.path.dirname(capnp.__file__))')/c++.capnp" /build/imports/capnp/ \
  && python /build/selfhost-config.py /app/workerd.bin /app/veil.bin --schema /build/workerd.capnp --imports /build/imports \
       --data-dir /data --listen "0.0.0.0:8787" --vars "$(cat /app/settings.txt)"

# ---- 3. run: workerd on a distroless base, as a non-root user ----
# Keep this tag the same as the workerd version in package.json, with its digest:
#   docker buildx imagetools inspect cloudflare/workerd:<version> | grep -m1 Digest
FROM docker.io/cloudflare/workerd:1.20261209.1@sha256:e6d00f5242e74261ba8a0a245778321d930e6da61a3ac81cb1b3b0d24c10bdce
COPY --from=config /app/veil.bin /app/veil.bin
COPY --from=build /app/app/dist /app/app/dist
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/workerd", "serve", "-b", "/app/veil.bin", "--experimental"]
CMD []
