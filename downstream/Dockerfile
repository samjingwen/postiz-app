# AGPL-3.0-only. Downstream build, 2026-12-22.
# The official image supplies the exact ARM64 toolchain, generated stock
# Prisma client and locked dependencies. Never inherit operator configuration.
FROM ghcr.io/gitroomhq/postiz-app:v2.30.0@sha256:143966e2296d3f0fbd3567d7475a3afb511ea299f5424e49271d3bde6e20e8a3 AS upstream

FROM upstream AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    CHECKPOINT_DISABLE=1 \
    PRISMA_GENERATE_SKIP_AUTOINSTALL=1 \
    PRISMA_SCHEMA_ENGINE_BINARY=/root/.cache/prisma/master/173f8d54f8d52e692c7e27e72a88314ec7aeff60/linux-arm64-openssl-3.0.x/schema-engine \
    PRISMA_QUERY_ENGINE_LIBRARY=/app/node_modules/.prisma/client/libquery_engine-linux-arm64-openssl-3.0.x.so.node \
    NODE_OPTIONS=--max-old-space-size=2880 \
    RAYON_NUM_THREADS=2
COPY package.json pnpm-lock.yaml ./
RUN --network=none node -e "const fs=require('fs'),hash=require('crypto').createHash('sha256'); if (process.arch!=='arm64'||hash.update(fs.readFileSync('pnpm-lock.yaml')).digest('hex')!=='c0ff156f1a4606cc655bef3179866471840c60b7fd76c25c0979207f09a82278') throw Error('Review upstream dependencies')"
COPY downstream/delivery.prisma ./downstream/delivery.prisma
RUN --network=none pnpm exec prisma generate --schema downstream/delivery.prisma
COPY libraries/ ./libraries/
COPY apps/ ./apps/
# Run the same Nest entrypoints directly. The two nested pnpm processes
# and cross-env would otherwise occupy memory throughout each compilation.
WORKDIR /app/apps/backend
# No declaration files or incremental build graph are needed for these
# runtime applications. Preserve type checking and the Nest path transformer.
COPY downstream/compiler/tsconfig.release.json ./
RUN --network=none NODE_ENV=production node /app/node_modules/@nestjs/cli/bin/nest.js build --path tsconfig.release.json
WORKDIR /app/apps/orchestrator
COPY downstream/compiler/tsconfig.release.json ./
RUN --network=none NODE_ENV=production node /app/node_modules/@nestjs/cli/bin/nest.js build --path tsconfig.release.json
WORKDIR /app
ENV NEXT_PUBLIC_LOCAL_SOURCE=1
RUN --network=none pnpm run build:frontend

FROM upstream AS runtime
WORKDIR /app
# COPY merges directories. Remove inherited build outputs inside this image
# layer so a retired route or chunk can never be served on the new release.
RUN --network=none node -e "for (const p of ['apps/backend/dist','apps/orchestrator/dist','apps/frontend/.next']) require('fs').rmSync(p,{recursive:true,force:true})"
COPY --from=build /app/apps/ ./apps/
COPY --from=build /app/libraries/ ./libraries/
COPY --from=build /app/node_modules/@postiz/delivery-store/ ./node_modules/@postiz/delivery-store/
COPY source.tar.gz ./apps/frontend/public/source/postiz.tar.gz
COPY package.json LICENSE eslint.config.mjs ./
COPY downstream/ ./downstream/
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION \
      org.opencontainers.image.licenses="AGPL-3.0-only"
