# syntax=docker/dockerfile:1
#
# PrintBridge server: API, SMTP ingestion and the web UI, in one image.
#
# The build context is the REPO ROOT, because the web UI is built from
# frontend/ in the first stage:
#
#   docker compose build server              (docker-compose.yml sets this up)
#   docker build -f server/Dockerfile .      (by hand, from the repo root)
#
# What goes into the context is limited by the root .dockerignore.

# ── 1. Web UI ────────────────────────────────────────────────────────────────
FROM node:24-alpine AS web
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
# vite.config.ts writes the build to ../server/public, i.e. /src/server/public.
RUN npm run build

# ── 2. Server dependencies ───────────────────────────────────────────────────
FROM node:24-alpine AS deps
WORKDIR /app
# Build tools only matter if a native module (better-sqlite3, sharp) has no
# prebuilt binary for this platform. They stay in this stage, not the image.
RUN apk add --no-cache python3 make g++
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ── 3. Final image ───────────────────────────────────────────────────────────
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production

# Fixed IDs: the data volume belongs to 100:101 and must keep matching. If a
# future base image takes either ID, this line fails the build loudly.
# Only /app/data is writable by the app; the code stays owned by root.
RUN addgroup -S -g 101 printbridge \
 && adduser -S -u 100 -G printbridge printbridge \
 && mkdir -p /app/data/uploads /app/data/db \
 && chown -R printbridge:printbridge /app/data

COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./
COPY server/src ./src
COPY server/scripts ./scripts
COPY --from=web /src/server/public ./public

USER printbridge
EXPOSE 3000 2525

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1

# Last, so a new version number or commit doesn't invalidate the layers above.
ARG APP_VERSION=dev
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="PrintBridge server" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.source="https://github.com/maxcheese3/ReceiptPrinterClub"
ENV APP_VERSION=${APP_VERSION}

CMD ["node", "src/index.js"]
