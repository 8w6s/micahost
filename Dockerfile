# Micahost production image — one container, two processes:
#   Astro SSR web (dist/server/entry.mjs, :4321) + Elysia API/schedulers
#   (server/index.ts, :3001), supervised by deploy/docker/entrypoint.sh.
# SQLite DB + backup artifacts live on the /data volume (never in image).
# Runbook: docs/production-deploy.md. Reverse proxy/TLS: docker-compose.yml
# (Caddy). This image publishes no ports by itself in compose; web/API bind
# 0.0.0.0 inside the container network only.
#
# Base pin: tag + digest (round7; dependabot docker ecosystem proposes
# digest bumps). A bare tag would let a re-pushed 1.4-slim silently
# change the runtime under every panel build.
ARG BUN_IMAGE=oven/bun:1.4-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643

# ---- build: full deps + astro build ----
FROM ${BUN_IMAGE} AS build
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY astro.config.mjs tsconfig.json ./
COPY src ./src
COPY server ./server
COPY public ./public
COPY eggs ./eggs
RUN bun run build

# ---- prod deps only ----
FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --production --frozen-lockfile --ignore-scripts

# ---- runtime ----
FROM ${BUN_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4321 \
    MICAHOST_API_HOST=0.0.0.0 \
    MICAHOST_API_PORT=3001 \
    MICAHOST_API_ALLOW_PUBLIC=1 \
    MICAHOST_DB=/data/micahost.sqlite \
    MICAHOST_BACKUP_DIR=/data/backups/files \
    MICAHOST_LOG_FORMAT=json \
    HOME=/tmp
WORKDIR /app
# ca-certificates for outbound HTTPS (SePay/OVH/Modrinth); tini not needed,
# entrypoint forwards signals and exits when either process dies.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 micahost \
 && useradd --system --uid 10001 --gid micahost --home-dir /app --shell /usr/sbin/nologin micahost \
 && mkdir -p /data/backups/files \
 && chown -R micahost:micahost /data
COPY --from=deps --chown=micahost:micahost /app/node_modules ./node_modules
COPY --from=build --chown=micahost:micahost /app/dist ./dist
COPY --chown=micahost:micahost package.json ./
COPY --chown=micahost:micahost server ./server
COPY --chown=micahost:micahost eggs ./eggs
COPY --chown=micahost:micahost scripts ./scripts
COPY --chown=micahost:micahost agent ./agent
COPY --chown=micahost:micahost deploy/docker/entrypoint.sh /usr/local/bin/micahost-entrypoint
# Tests/fixtures/dev tooling never ship; keep the image lean and the
# surface small. Ops scripts that stay: check-env, rotate-secrets,
# smoke-prod. The overnight dev loop and host-only generators go.
RUN find server scripts agent \( -name '*.test.ts' -o -name '*.spec.ts' \) -delete \
 && rm -f scripts/overnight.ts scripts/icon-preview.ts \
      scripts/generate-schema.ts scripts/pin-images.ts \
      agent/smoke-test.ts agent/acceptance-test.ts \
 && chmod 0755 /usr/local/bin/micahost-entrypoint
USER micahost
VOLUME ["/data"]
EXPOSE 4321 3001
# Public /health returns counts only; degraded still answers 200, DB-dead
# answers 503 — exactly the container-health semantics we want.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3001/health >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/micahost-entrypoint"]
