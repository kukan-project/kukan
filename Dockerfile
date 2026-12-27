# KUKAN — Multi-target Dockerfile
# Build:
#   docker build --target web -t kukan-web .
#   docker build --target worker -t kukan-worker .

# ---- RDS CA bundle ----
# CA bundle the AWS deployment verifies RDS and Aurora against (CDK points
# POSTGRES_SSLROOTCERT at it). The checksum fails the build when AWS changes the
# bundle, rather than letting it change unseen: fetch the new one, check what
# it adds, and bump the digest. Not *.pem: Lambda Web Functions' deploy drops
# those from its zip (ADR-068). ADD --checksum needs the Dockerfile frontend
# 1.6 or later. Its own stage so the images and the Web Function zip take the
# same file.
FROM scratch AS rds-ca
ADD --chmod=644 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
  https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /rds-ca.crt

# ---- Base (what the images run on: upgraded OS) ----
# Pinned by digest for a reproducible, tamper-evident base (Scorecard
# Pinned-Dependencies). The digest below is node 26.15.0 on alpine 3.24.
# Dependabot (docker ecosystem) is configured to bump it as the node:26-alpine
# tag moves, but has not once for this registry: compare `node -v` here with
# the tag's by hand until it does. `apk upgrade` covers the OS packages
# meanwhile; nothing covers node itself, which a scan of the image does not see.
# The other places that name the Node version are listed in docs/node-version.md.
FROM public.ecr.aws/docker/library/node:26-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS base
RUN apk upgrade --no-cache
COPY --from=rds-ca /rds-ca.crt /etc/ssl/rds-ca.crt
WORKDIR /app

# ---- Build base (the machine's own platform) ----
# Install and build produce JavaScript, the same on every platform, so they run
# natively: an arm64 image built on x86_64 would otherwise do them under QEMU.
# Only the stages the image is made of run on the target platform. The same
# image as `base`: bump the two digests together.
FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:26-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS build-base
WORKDIR /app

# ---- Dependencies ----
# pnpm is installed here rather than in `base`, which the images derive from.
# It unpacks ~21 MB that only the build stages use, and a runtime stage built
# on `base` carried it to production — with the node_modules pnpm brings (tar,
# brace-expansion, ip-address), which scanners then report against an image
# that never runs pnpm. A later `rm` would not have helped: the bytes stay in
# the layer that wrote them. The script installs the version and hash that
# `packageManager` names, without corepack (gone from Node 25 on).
FROM build-base AS deps
COPY package.json ./
COPY scripts/install-pnpm.sh scripts/
RUN sh scripts/install-pnpm.sh
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ patches/
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY packages/api/package.json packages/api/
COPY packages/lake/package.json packages/lake/
COPY packages/ui/package.json packages/ui/
COPY packages/queue/package.json packages/queue/
COPY packages/vocabulary/package.json packages/vocabulary/
COPY packages/adapters/search/package.json packages/adapters/search/
COPY packages/adapters/storage/package.json packages/adapters/storage/
COPY packages/adapters/ai/package.json packages/adapters/ai/
COPY packages/adapters/mail/package.json packages/adapters/mail/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
# Native packages for both architectures: the build tools need this machine's
# and the image the target's (pnpm otherwise installs only this machine's).
# Installing both whichever they are keeps this stage and `build` the same for
# every target, so building the other architecture reuses them.
RUN printf '\nsupportedArchitectures:\n  os: [linux]\n  libc: [musl]\n  cpu: [x64, arm64]\n' >> pnpm-workspace.yaml \
  && pnpm install --frozen-lockfile

# ---- Build ----
FROM deps AS build
# Web image brand (ADR-042): --build-arg KUKAN_BRAND=<name> selects
# apps/web/brands/<name>; unset → the default brand. Ignored by the worker.
ARG KUKAN_BRAND
ENV KUKAN_BRAND=${KUKAN_BRAND}
COPY . .
RUN pnpm build --filter='!@kukan/site'

# ---- Web files (the target's native binaries only) ----
# The standalone output traces both architectures' bindings the deps stage
# installed; keep the target's. Next.js traces the DuckDB .node addon but not
# libduckdb.so (a dynamic dependency), so that is picked out here as well.
FROM build AS web-files
ARG TARGETARCH
RUN target=$(echo "$TARGETARCH" | sed 's/^amd64$/x64/') \
  && cd apps/web/.next/standalone/node_modules/.pnpm \
  && for d in @duckdb+node-bindings-linux-*-musl@* @img+sharp-linuxmusl-*@* @img+sharp-libvips-linuxmusl-*@* \
      node_modules/@duckdb/node-bindings-linux-*-musl node_modules/@img/sharp-linuxmusl-* node_modules/@img/sharp-libvips-linuxmusl-*; do \
      case "$d" in *-"$target"-musl*|*linuxmusl-"$target"*) ;; *) rm -rf "$d" ;; esac; \
    done \
  && mkdir /app/duckdb-lib \
  && cp /app/node_modules/.pnpm/@duckdb+node-bindings-linux-"$target"-musl@*/node_modules/@duckdb/node-bindings-linux-"$target"-musl/libduckdb.so /app/duckdb-lib/

# ---- Web (Next.js standalone) ----
FROM base AS web
WORKDIR /app
# The user comes before the copies so their contents land owned. `chown -R`
# after them rewrites every file it touches into a layer of its own, which had
# this image carrying 235 MB that duplicated what the copies had just written,
# and the worker 369 MB.
#
# The runtime starts `node` and nothing else — the entrypoints below, the ECS
# health checks (wget), and the documented in-container tools all do — so what
# the node image ships for installing things goes. npm's bundled undici carried
# CVE-2026-12151; corepack and the yarn shims are commands that fetch an
# unpinned package manager over the network before they run anything, which is
# a gift to whoever gets a shell here. pnpm is not on this list because it is
# not here: `deps` prepares it, and this stage comes from `base`.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && addgroup -S appgroup && adduser -S appuser -G appgroup && chown appuser:appgroup /app
COPY --chown=appuser:appgroup --from=web-files /app/apps/web/.next/standalone ./
COPY --chown=appuser:appgroup --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --chown=appuser:appgroup --from=build /app/apps/web/public ./apps/web/public
# The entry, which hands Lambda Web Functions' listen address to the server
COPY --chown=appuser:appgroup --from=build /app/apps/web/start.mjs ./apps/web/start.mjs
# DuckDB native bindings for server-side resource queries (ADR-032 Part B):
# libduckdb.so sits in a dedicated directory LD_LIBRARY_PATH points at.
COPY --chown=appuser:appgroup --from=web-files /app/duckdb-lib /app/duckdb-lib/
# The process a resource query runs in (ADR-032). Next bundles @kukan/api from
# source, so the child's own file is not in the standalone output. It sits
# under .pnpm because that is where @duckdb/node-api, its one import, resolves.
COPY --chown=appuser:appgroup --from=build /app/packages/api/dist/services/query/query-child.mjs /app/node_modules/.pnpm/kukan-query-child.mjs
USER appuser
ENV NODE_ENV=production PORT=3000 LD_LIBRARY_PATH=/app/duckdb-lib \
  QUERY_CHILD_ENTRY=/app/node_modules/.pnpm/kukan-query-child.mjs
# DuckDB downloads extensions from the internet on first use (ADR-043 layer 2).
# Fetch them at build time: a closed-network deployment (LGWAN and similar) has
# no egress, and even with egress the first query would stall on the download.
ENV DUCKDB_EXTENSION_DIRECTORY=/app/duckdb-extensions
# Next.js standalone hoists packages under .pnpm, so resolve from there.
WORKDIR /app/node_modules/.pnpm/node_modules
RUN node --input-type=module -e "const {DuckDBInstance} = await import('@duckdb/node-api'); const i = await DuckDBInstance.create(':memory:', {extension_directory: process.env.DUCKDB_EXTENSION_DIRECTORY}); const c = await i.connect(); for (const e of ['httpfs','aws','sqlite','ducklake']) { await c.run('INSTALL ' + e); await c.run('LOAD ' + e) }"
WORKDIR /app
EXPOSE 3000
# start.mjs decides where Next listens (0.0.0.0 here)
CMD ["node", "apps/web/start.mjs"]

# ---- Worker production dependencies (prod-only, isolated node_modules) ----
# `pnpm deploy --prod` resolves just the worker's production dependencies into a
# self-contained node_modules, excluding devDependencies. --no-optional drops
# better-auth's optional `vitest` peer, which otherwise drags vite/esbuild/jsdom
# (and dozens of CVEs) into the runtime image even in prod mode. --legacy is
# required for deploy with inject-workspace-packages disabled.
#
# --no-optional also drops the platform binaries that ship as optional
# dependencies: DuckDB's binding (@duckdb/node-bindings-*), without which
# DuckLake (ADR-043 layer 2) throws on the first ingest, and sharp's
# (@img/sharp-* — the module plus libvips), without which the worker throws on
# boot because summarize.ts imports sharp at the top level (ADR-053). The deps
# stage installed them for both architectures, so copy the target's back in
# rather than widening the flag.
FROM build AS worker-deps
ARG TARGETARCH
RUN target=$(echo "$TARGETARCH" | sed 's/^amd64$/x64/') \
  && pnpm --filter @kukan/worker deploy --prod --no-optional --legacy /app/worker-deploy \
  && mkdir -p /app/worker-deploy/node_modules/.pnpm/node_modules/@duckdb \
  && cp -RL /app/node_modules/.pnpm/node_modules/@duckdb/node-bindings-linux-"$target"-musl \
    /app/worker-deploy/node_modules/.pnpm/node_modules/@duckdb/ \
  && mkdir -p /app/worker-deploy/node_modules/.pnpm/node_modules/@img \
  && cp -RL /app/node_modules/.pnpm/node_modules/@img/sharp-linuxmusl-"$target" \
    /app/node_modules/.pnpm/node_modules/@img/sharp-libvips-linuxmusl-"$target" \
    /app/worker-deploy/node_modules/.pnpm/node_modules/@img/

# ---- Worker (tsup bundle — workspace packages are bundled, npm deps are external) ----
FROM base AS worker
WORKDIR /app
# See the web stage for both halves: nothing that installs stays, and the user
# is created before the copies rather than chowning them afterwards.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && addgroup -S appgroup && adduser -S appuser -G appgroup && chown appuser:appgroup /app
# Reads the metadata embedded in files (ADR-081); Archive::Zip is what it opens
# DOCX, XLSX and PPTX with. Run once here: without either, the worker goes on
# and only logs that nothing is read
RUN apk add --no-cache exiftool perl-archive-zip \
  && exiftool -ver && perl -MArchive::Zip -e 1
COPY --chown=appuser:appgroup --from=worker-deps /app/worker-deploy/node_modules ./node_modules
COPY --chown=appuser:appgroup --from=build /app/apps/worker/dist ./apps/worker/dist
# The query process the summary's sample rows read through (ADR-053), beside
# the bundle where the query service looks; @duckdb/node-api resolves from here
COPY --chown=appuser:appgroup --from=build /app/packages/api/dist/services/query/query-child.mjs ./apps/worker/dist/query-child.mjs
COPY --chown=appuser:appgroup --from=build /app/apps/worker/package.json ./apps/worker/
COPY --chown=appuser:appgroup --from=build /app/packages/db/drizzle ./apps/worker/drizzle
USER appuser
# DuckDB downloads extensions from the internet on first use (ADR-043 layer 2).
# Fetch them at build time: a closed-network deployment (LGWAN and similar) has
# no egress, and even with egress the first ingest would stall on the download.
ENV DUCKDB_EXTENSION_DIRECTORY=/app/duckdb-extensions
RUN node --input-type=module -e "const {DuckDBInstance} = await import('@duckdb/node-api'); const i = await DuckDBInstance.create(':memory:', {extension_directory: process.env.DUCKDB_EXTENSION_DIRECTORY}); const c = await i.connect(); for (const e of ['httpfs','aws','sqlite','ducklake']) { await c.run('INSTALL ' + e); await c.run('LOAD ' + e) }"
ENV NODE_ENV=production HEALTH_PORT=8080
EXPOSE 8080
CMD ["node", "apps/worker/dist/index.js"]

# ---- Web Function (Lambda Web Functions, ADR-068) ----
# The web as a zip for Web Functions, which run Amazon Linux 2023 on arm64:
# glibc, where the images are musl. Built only when asked for
# (`--target web-function`, from the CDK asset of a `webCompute: 'web-function'`
# site); the image targets above never reach these stages.
#
# The install again with the glibc arm64 binaries beside the musl ones, so the
# standalone trace carries them. On the build platform, like `deps`.
FROM deps AS web-function-deps
RUN sed -i 's/^  libc: \[musl\]$/  libc: [musl, glibc]/' pnpm-workspace.yaml \
  && grep -q 'libc: \[musl, glibc\]' pnpm-workspace.yaml \
  && pnpm install --frozen-lockfile

FROM web-function-deps AS web-function-build
ARG KUKAN_BRAND
ENV KUKAN_BRAND=${KUKAN_BRAND}
COPY . .
RUN pnpm build --filter='@kukan/web...'

# Laid out as the image's /app, under what will be /var/task, keeping only
# the glibc arm64 binaries. Next.js traces the DuckDB addon but not
# libduckdb.so, which goes beside it: duckdb.node looks there ($ORIGIN), so no
# LD_LIBRARY_PATH. File work only, on the build platform.
FROM build-base AS web-function-files
WORKDIR /out
COPY --from=web-function-build /app/apps/web/.next/standalone ./
# Not .next/static nor the ibisOffice build: CloudFront serves those from S3
# (web-function-static, below), and they would take 200 MB of the 512
COPY --from=web-function-build /app/apps/web/public ./apps/web/public
RUN rm -rf apps/web/public/vendor/ibis-office
COPY --from=web-function-build /app/apps/web/start.mjs ./apps/web/start.mjs
COPY --from=web-function-build /app/packages/api/dist/services/query/query-child.mjs ./node_modules/.pnpm/kukan-query-child.mjs
COPY --from=rds-ca /rds-ca.crt ./rds-ca.crt
RUN --mount=type=bind,from=web-function-build,source=/app/node_modules/.pnpm,target=/pnpm \
  cd node_modules/.pnpm \
  && for d in @duckdb+node-bindings-linux-* @img+sharp-* \
      node_modules/@duckdb/node-bindings-linux-* node_modules/@img/sharp-*; do \
      case "$d" in *linux-arm64|*linux-arm64@*) ;; *) rm -rf "$d" ;; esac; \
    done \
  && find /out -type l | while read -r link; do [ -e "$link" ] || rm "$link"; done \
  && cp /pnpm/@duckdb+node-bindings-linux-arm64@*/node_modules/@duckdb/node-bindings-linux-arm64/libduckdb.so \
    @duckdb+node-bindings-linux-arm64@*/node_modules/@duckdb/node-bindings-linux-arm64/

# Just the DuckDB packages, so the install below is cached while they stay
# the same, whatever else in the app or its brand changes
FROM build-base AS web-function-duckdb
RUN --mount=type=bind,from=web-function-files,source=/out/node_modules/.pnpm,target=/pnpm \
  mkdir -p /duckdb/.pnpm/node_modules \
  && cp -a /pnpm/@duckdb+* /duckdb/.pnpm/ \
  && cp -a /pnpm/node_modules/@duckdb /duckdb/.pnpm/node_modules/

# DuckDB fetches extensions on first use, and a Web Function has neither the
# IPv4 egress nor a writable code directory for that (as the images, above).
# Installed by the binding that loads them, so on arm64 glibc: a Debian image
# for its glibc and Node (Web Functions bring their own Node). The slim image
# has no CA bundle for the download; Alpine's sits at the path Debian's would.
# Not `aws`: a Web Function's credentials are in its environment, which the
# lake reads without it (`s3SettingsFromEnv`), and its 72 MB would not fit.
FROM --platform=linux/arm64 public.ecr.aws/docker/library/node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS web-function-extensions
COPY --from=build-base /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=web-function-duckdb /duckdb /app/node_modules
ENV DUCKDB_EXTENSION_DIRECTORY=/duckdb-extensions
WORKDIR /app/node_modules/.pnpm/node_modules
RUN node --input-type=module -e "const {DuckDBInstance} = await import('@duckdb/node-api'); const i = await DuckDBInstance.create(':memory:', {extension_directory: process.env.DUCKDB_EXTENSION_DIRECTORY}); const c = await i.connect(); for (const e of ['httpfs','sqlite','ducklake']) { await c.run('INSTALL ' + e); await c.run('LOAD ' + e) }"

# Zipped on the build platform, keeping pnpm's symlinks (-y). Web Functions
# take at most 512 MB unzipped, not adjustable: fail here rather than at the
# deploy (504 MB with the static files in it, on DuckDB 2.0).
FROM build-base AS web-function-zip
RUN apk add --no-cache zip
COPY --from=web-function-files /out /out
COPY --from=web-function-extensions /duckdb-extensions /out/duckdb-extensions
RUN size=$(du -sm /out | cut -f1) \
  && echo "web-function: ${size} MB unzipped" \
  && if [ "$size" -gt 512 ]; then echo 'over the 512 MB Web Functions take' >&2; exit 1; fi \
  && cd /out && zip -qry -X /web-function.zip .

FROM scratch AS web-function
COPY --from=web-function-zip /web-function.zip /

# Takes nothing that differs by brand, so the brands share it in Docker's cache.
FROM build-base AS web-function-wasm
RUN apk add --no-cache brotli
COPY --from=web-function-build /app/apps/web/.next/static/media/*.wasm /wasm/_next/static/media/
COPY --from=web-function-build /app/apps/web/public/vendor/ibis-office /wasm/vendor/ibis-office
RUN cd /wasm \
  && find . -type f ! -name '*.wasm' -delete \
  && find . -type f | xargs -P 2 -I{} sh -c 'brotli -q 9 -w 24 -o "$1.br" "$1" && mv "$1.br" "$1"' _ {}

# What a Web Function site's CloudFront serves from S3 rather than from the
# function, at the paths it is requested under: Next's hashed files and the
# ibisOffice build, versioned by directory (ADR-065). The same build as the
# zip's, so the hashes are the ones its pages name.
FROM build-base AS web-function-static-files
COPY --from=web-function-build /app/apps/web/.next/static /out/_next/static
COPY --from=web-function-build /app/apps/web/public/vendor/ibis-office /out/vendor/ibis-office
COPY --from=web-function-wasm /wasm /wasm
# Only what is compressed: any other .wasm still ships, as it is
RUN cd /wasm && find . -type f | while read -r file; do rm "/out/$file" || exit 1; done

FROM scratch AS web-function-static
COPY --from=web-function-static-files /out /

# The .wasm files among them, compressed under their own names, for S3 to hold
# with `Content-Encoding: br`: CloudFront compresses nothing over 10 MB, and
# these are 99 MB (ibisOffice) and 34 MB (DuckDB) as they are, a quarter of it
# compressed.
FROM scratch AS web-function-static-wasm
COPY --from=web-function-wasm /wasm /
