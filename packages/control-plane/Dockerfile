# syntax=docker/dockerfile:1
#
# The control plane as a container: the Node host (src/node/main.ts) bundled
# by `build:node`, the D1 migrations it applies at boot, and the litestream
# binary the entrypoint uses to restore the global store from a replica.
#
# Build from the repository root so the shared package and the migrations
# are in the context:
#   docker build -f packages/control-plane/Dockerfile -t open-inspect-control-plane .
#
# The `beams` target is the same image plus Teleport's `tsh` and `tbot`, which
# SANDBOX_PROVIDER=beams shells out to (docs/BEAMS_SANDBOX_PROVIDER.md). The
# default target leaves them out, so no other deployment carries ~200 MB of
# Teleport binaries:
#   docker build -f packages/control-plane/Dockerfile --target beams \
#     -t open-inspect-control-plane:beams .
# TELEPORT_VERSION and the two checksums move together; the checksums are the
# `.sha256` files cdn.teleport.dev publishes beside each tarball.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/control-plane/package.json packages/control-plane/
# --ignore-scripts: the root package's prepare script installs git hooks
# through husky, which a workspace-scoped install does not bring along.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --workspace=@open-inspect/shared --workspace=@open-inspect/control-plane
COPY packages/shared/ packages/shared/
COPY packages/control-plane/ packages/control-plane/
# Contracts the control plane shares with the sandbox runtime, imported by path.
COPY packages/sandbox-runtime/src/sandbox_runtime/*.json packages/sandbox-runtime/src/sandbox_runtime/
RUN npm run build -w @open-inspect/shared \
    && npm run build:node -w @open-inspect/control-plane

FROM litestream/litestream:0.3.13 AS litestream

# Debian's trust store, built here so the runtime image gets the bundle without
# the toolchain that generates it: ca-certificates pulls in openssl and libssl3,
# which nothing at runtime uses.
FROM node:24-slim AS certs
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Teleport's client binaries, fetched and checked here so curl stays out of the
# runtime image. Only the `beams` target below copies anything from this stage,
# so BuildKit skips it for the default target.
#
# Teleport v19: a bot as the shared identity (docs/BEAMS_SANDBOX_PROVIDER.md)
# needs v19 tsh and tbot, and v18 tctl can't create such a bot. Keep it at or
# below the cluster's version. TELEPORT_DOWNLOAD_BASE serves a build from
# somewhere other than the CDN; the checksum is verified either way.
FROM certs AS teleport
ARG TARGETARCH
ARG TELEPORT_DOWNLOAD_BASE=https://cdn.teleport.dev
ARG TELEPORT_VERSION=19.0.0
ARG TELEPORT_SHA256_ARM64=18602cd32ada3603037fbd8b29f6599d02336c31340e899c39b9dd33b41a99e8
ARG TELEPORT_SHA256_AMD64=ecb21e60659fd9516938e53711922af5c3f39f96173471cce0c705e69c6a65ff
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      arm64) sha256="$TELEPORT_SHA256_ARM64" ;; \
      amd64) sha256="$TELEPORT_SHA256_AMD64" ;; \
      *) echo "no Teleport build is pinned for architecture '$TARGETARCH'" >&2; exit 1 ;; \
    esac; \
    tarball="teleport-v${TELEPORT_VERSION}-linux-${TARGETARCH}-bin.tar.gz"; \
    curl -fsSL --proto '=https' -o "/tmp/$tarball" "$TELEPORT_DOWNLOAD_BASE/$tarball"; \
    echo "$sha256  /tmp/$tarball" | sha256sum -c -; \
    tar -xzf "/tmp/$tarball" -C /tmp teleport/tsh teleport/tbot; \
    install -m 755 /tmp/teleport/tsh /tmp/teleport/tbot /usr/local/bin/; \
    rm -rf /tmp/teleport "/tmp/$tarball"

FROM node:24-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data
# The bundle and the migrations sit where they sit in the repository, so the
# host's default migrations path resolves without MIGRATIONS_DIR being set.
WORKDIR /app
# node:24-slim carries no CA bundle, and Node does not need one: it verifies
# against the roots compiled into it. Litestream is a Go binary and uses the
# system store, so without this it cannot verify any TLS endpoint -- which
# means the restore-on-empty-volume path fails against real S3 and works only
# against a plain-http local object store, the one case the compose stack and
# the smoke cover. Taken from the stage above rather than from the litestream
# image, whose own bundle is frozen at that pinned tag.
COPY --from=certs /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=build /app/packages/control-plane/dist/node/main.js packages/control-plane/dist/node/main.js
COPY terraform/d1/migrations/ terraform/d1/migrations/
COPY --chmod=755 packages/control-plane/docker/entrypoint.sh /app/entrypoint.sh
COPY packages/control-plane/docker/litestream.yml /etc/litestream.yml
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node", "/app/packages/control-plane/dist/node/main.js"]

# The runtime plus tsh and tbot, for SANDBOX_PROVIDER=beams. The same image
# also runs the tbot sidecar on ECS (terraform/modules/aws-control-plane-ecs),
# so the sidecar and the control plane always carry the same tbot.
#
# TELEPORT_TOOLS_VERSION=off stops tsh's managed client-tools updates: without
# it, tsh re-executes itself as whatever version the cluster advertises,
# downloading that binary into ~/.tsh at runtime instead of running the one
# checked above.
FROM runtime AS beams
COPY --from=teleport /usr/local/bin/tsh /usr/local/bin/tbot /usr/local/bin/
ENV TELEPORT_TOOLS_VERSION=off
# Fails the build, rather than the first sandbox launch, if a binary cannot run
# here (a missing shared library, the wrong architecture).
RUN tsh version --client && tbot version

# The default target, unchanged: the runtime without Teleport. Last, because a
# build without --target produces the final stage.
FROM runtime
