# syntax=docker/dockerfile:1.7
# VIDYORA — one image with the API server (backend/) and both static frontends (website/, portal/).
#
# Build context layout:
#   main context  = the backend repo (or this workspace): backend/, scripts/ ...
#   "frontend"    = the frontend repo (or this workspace): website/, portal/
#
# From the two GitHub repos cloned side by side (vidyora_backend/ + vidyora_frontend/), inside vidyora_backend/:
#   docker compose build                                           # uses additional_contexts (see docker-compose.yml)
#   docker build --build-context frontend=../vidyora_frontend -t vidyora .
# From the single workspace (backend/, website/, portal/ are siblings):
#   docker build --build-context frontend=. -t vidyora .           # or: FRONTEND_DIR=. docker compose build
# BuildKit is required for --build-context (default in Docker 23+).

ARG NODE_IMAGE=node:22-bookworm-slim

# ---------- 1) production dependencies only (no native modules: node:sqlite is built in) ----------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---------- 2) runtime ----------
FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.title="VIDYORA" \
      org.opencontainers.image.description="VIDYORA API server + website + portal"

# NODE_ENV=production: Secure cookies, HSTS, no demo seed, APP_ENCRYPTION_KEY required.
# TRUST_PROXY: the container only sees nginx (on the host, via the Docker bridge) — trust loopback + private
# networks so req.ip / req.protocol come from X-Forwarded-For / X-Forwarded-Proto (rate limits, CSRF origin, cookies).
ENV NODE_ENV=production \
    PORT=5000 \
    TRUST_PROXY=loopback,uniquelocal \
    DB_PATH=/app/backend/data/vidyora.db \
    UPLOADS_DIR=/app/backend/uploads \
    BACKUP_DIR=/app/backend/backups \
    WEBSITE_DIR=/app/website \
    PORTAL_DIR=/app/portal \
    NPM_CONFIG_UPDATE_NOTIFIER=false

WORKDIR /app

# Application code is owned by root and read-only for the runtime user.
COPY --from=deps /app/backend/node_modules ./backend/node_modules
COPY backend/package.json backend/package-lock.json ./backend/
COPY backend/src ./backend/src
COPY backend/.env.example ./backend/.env.example
COPY scripts/backup-db.sh ./scripts/backup-db.sh
COPY --from=frontend website ./website
COPY --from=frontend portal ./portal

# Writable state (mount volumes here). The image's "node" user (uid 1000) runs the server.
RUN mkdir -p backend/data backend/uploads backend/backups \
 && chown node:node backend/data backend/uploads backend/backups \
 && chmod 700 backend/data backend/uploads backend/backups \
 && chmod 755 scripts/backup-db.sh

USER node
WORKDIR /app/backend
VOLUME ["/app/backend/data", "/app/backend/uploads"]
EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/api/v1/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# node directly (not npm) so SIGTERM reaches the server and it shuts down cleanly.
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
