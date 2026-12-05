# Alpine pinned: the floating `node:24-alpine` moved to Alpine 3.25, which no longer ships the
# PostgreSQL 16 client the api image needs (servers run postgres:16). api and web share one OS
# release. Moving on is a /luke-deps toolchain decision, not a tag drift.
FROM node:24-alpine3.24 AS base
# A tripwire, not a setting: nothing derives a day or a time from the process time zone — every one
# is computed in a named zone, so a zone a host would inject changes nothing. The one exception is
# the compiled `fix-allday-event-dates` script, which refuses to run unless started with an explicit
# `TZ=Europe/Rome` on its own command line.
ENV TZ=UTC
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

# ── Build stage ──────────────────────────────────────────────────────────────
FROM base AS builder
WORKDIR /app

# Copy full workspace (pnpm symlinks require the entire tree)
COPY . .

RUN pnpm install --frozen-lockfile

# @luke/db first: its `build` runs `prisma generate` and then compiles the
# generated source, and every package below reads Prisma types through its
# `dist`. TypeScript needs those declarations to exist before tsc runs.
RUN pnpm --filter @luke/db build

# Build shared packages first, then the API
RUN pnpm --filter @luke/core build
RUN pnpm --filter @luke/nav build
RUN pnpm --filter @luke/calendar build
RUN pnpm --filter @luke/api build

# ── Production dependencies ───────────────────────────────────────────────────
# The builder installed the whole workspace's toolchain — TypeScript, vitest,
# ESLint and every advisory against them — and none of it runs here. This stage
# installs again, into an empty tree, only @luke/api and the workspace packages
# it depends on, production dependencies only: the same lockfile, served from the
# store the builder filled.
#
# Two steps because pnpm runs the workspace root's own lifecycle scripts even
# under `--filter`: `prepare` is husky and `postinstall` regenerates the Prisma
# client, development steps whose tools are devDependencies and are absent
# here. So the install runs no script at all, and `pnpm rebuild` then runs the
# dependencies' build scripts alone — argon2, Prisma's engines, protobufjs —
# under `allowBuilds`.
#
# The runner takes every `node_modules` from here and nothing else from here.
# tools/scripts/check-image-runtime.ts, run by CI's `images` job and by the
# release before each push, fails on any store entry the production closure
# does not reach.
FROM builder AS deps-prod
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules \
 && pnpm install --frozen-lockfile --prod --prefer-offline --ignore-scripts --filter '@luke/api...' \
 && pnpm rebuild --filter '@luke/api...'

# ── Runtime stage ─────────────────────────────────────────────────────────────
FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production

# postgresql16-client: pg_dump/pg_restore for the backup/restore feature (maintenance.backup router).
# Version pinned to 16 to match the `postgres:16-alpine` service in docker-compose.prod.yml.
RUN apk add --no-cache postgresql16-client

# APP_VERSION is the release identity, injected at build time by release.yml from the provenance
# gate's normalized tag (e.g. 3.0.0-rc.1). No default on purpose: the API persists it in every
# backup, so an image built without it must carry none (empty → null), not a made-up "dev".
ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION

# Workspace manifests (needed for pnpm resolution at runtime)
COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./

# Root node_modules (shared deps + pnpm virtual store), production only
COPY --from=deps-prod /app/node_modules ./node_modules

# @luke/core — only the compiled dist is needed at runtime
COPY --from=builder /app/packages/core/package.json ./packages/core/package.json
COPY --from=builder /app/packages/core/dist          ./packages/core/dist
COPY --from=deps-prod /app/packages/core/node_modules  ./packages/core/node_modules

# @luke/db — the Prisma client, plus the schema and migrations `prisma migrate
# deploy` reads at boot. `prisma.config.ts` is what points the CLI at both, and
# the CLI itself resolves out of this package's node_modules.
COPY --from=builder /app/packages/db/package.json     ./packages/db/package.json
COPY --from=builder /app/packages/db/dist             ./packages/db/dist
COPY --from=builder /app/packages/db/prisma           ./packages/db/prisma
COPY --from=builder /app/packages/db/prisma.config.ts ./packages/db/prisma.config.ts
COPY --from=deps-prod /app/packages/db/node_modules     ./packages/db/node_modules

# @luke/nav — NAV sync runtime
COPY --from=builder /app/packages/nav/package.json ./packages/nav/package.json
COPY --from=builder /app/packages/nav/dist          ./packages/nav/dist
COPY --from=deps-prod /app/packages/nav/node_modules  ./packages/nav/node_modules

# @luke/calendar — calendar export runtime
COPY --from=builder /app/packages/calendar/package.json ./packages/calendar/package.json
COPY --from=builder /app/packages/calendar/dist          ./packages/calendar/dist
COPY --from=deps-prod /app/packages/calendar/node_modules  ./packages/calendar/node_modules

# @luke/api — compiled output + the domain seed + runtime deps. The schema and
# the migrations are @luke/db's now; `prisma/` here is the seed and its data.
COPY --from=builder /app/apps/api/package.json    ./apps/api/package.json
COPY --from=builder /app/apps/api/dist            ./apps/api/dist
COPY --from=builder /app/apps/api/prisma          ./apps/api/prisma
COPY --from=deps-prod /app/apps/api/node_modules    ./apps/api/node_modules

# Email templates (plain text — tsc does not copy non-TS files)
COPY --from=builder /app/apps/api/src/templates   ./apps/api/dist/templates

# One-shot admin scripts (db:* in package.json) — compiled like the rest of
# the app (see tsconfig.scripts.json), not run via tsx against raw source.
COPY --from=builder /app/apps/api/dist-scripts    ./apps/api/dist-scripts

# Entrypoint script
COPY apps/api/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

WORKDIR /app/apps/api
EXPOSE 3001

ENTRYPOINT ["/entrypoint.sh"]
