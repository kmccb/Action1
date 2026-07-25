# Build the PWA and the API, then run the compiled API (which serves both).
#
# Note: this image has not been built in CI yet — see docs/setup.md. The build it
# performs is exactly `pnpm build` at the repo root, which is verified, plus a
# production-only dependency install in the runtime stage.

FROM node:22-bookworm-slim AS build

# better-sqlite3 ships prebuilt binaries but falls back to compiling from source.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable

WORKDIR /app

# Manifests first so a source-only change reuses the dependency layer.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/mobile/package.json apps/mobile/
RUN pnpm install --frozen-lockfile

COPY packages/shared packages/shared
COPY apps/api apps/api
COPY apps/mobile apps/mobile
COPY endpoint-scripts endpoint-scripts

RUN pnpm --filter @a1m/shared build \
    && pnpm --filter @a1m/mobile build \
    && pnpm --filter @a1m/api build

FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable

ENV NODE_ENV=production
WORKDIR /app

# Production dependencies only. packages/shared has to be present with its build
# output, because the API resolves it as a workspace dependency.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
RUN pnpm install --prod --frozen-lockfile --filter @a1m/api... \
    && pnpm store prune

# Compiled server, the built PWA, and the PowerShell the API reads at dispatch
# time. The script paths are resolved relative to the compiled files, so this
# layout has to mirror the repo's.
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/mobile/dist apps/mobile/dist
COPY endpoint-scripts endpoint-scripts

RUN mkdir -p /data && chown -R node:node /data /app
USER node

VOLUME ["/data"]
EXPOSE 8787

WORKDIR /app/apps/api
CMD ["node", "dist/server.js"]
