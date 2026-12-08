# PrintBridge Client — container image
#
# Pure JavaScript — no native dependencies. Includes cups-client (`lp`) so a
# CUPS queue works as well as a raw device or a network printer.
#
#   docker build -t printbridge-client .
#
# Usually run with docker compose: see docker-compose.example.yml.

FROM node:24-alpine

# cups-client provides `lp`/`lpstat`, used when PRINTER_NAME is set instead of
# PRINTER_DEVICE / PRINTER_HOST. It's a couple hundred KB, so it's always included.
RUN apk add --no-cache cups-client tzdata

WORKDIR /app

# node-windows is an optional dependency (Windows service installer only).
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --omit=optional \
  && npm cache clean --force

COPY . .

# Archive + temp dirs. Mount a volume over /app/archive to persist printed
# message history across container restarts/rebuilds.
RUN mkdir -p /app/archive /tmp/printbridge && chown -R 1000:1000 /tmp/printbridge

ENV TEMP_DIR=/tmp/printbridge
ENV ARCHIVE_DIR=/app/archive
ENV NODE_ENV=production

# Non-root by default, reusing the `node` user/group (uid/gid 1000) that the
# base image already provides — adding a new one at 1000 fails since it's
# taken. Raw device access (/dev/usb/lp0 etc.) is owned by a specific group
# on the host — see docs/docker-setup.md for how to join it with
# `--group-add` at `docker run` time, or run as root if you'd rather not deal
# with group IDs (fine for a single-purpose printer box).
RUN chown -R node:node /app
USER node

# Healthy while the client is running and the server answers its polls: the
# client touches $TEMP_DIR/heartbeat each time. (A printer that's switched
# off doesn't make it unhealthy — its messages just wait on the server.)
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD test -n "$(find "$TEMP_DIR/heartbeat" -mmin -2 2>/dev/null)" || exit 1

CMD ["node", "client.js"]
