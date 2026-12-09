# syntax=docker/dockerfile:1
# Hardened multi-stage build: non-root, no build tools / npm / curl in the
# final image, system Chromium from Debian security updates, no secrets.

ARG NODE_IMAGE=node:24-trixie-slim

# ---- deps -----------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=1 NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
# --ignore-scripts: no third-party install hooks run in the build.
RUN npm ci --ignore-scripts --no-audit --no-fund

# ---- build ----------------------------------------------------------------
FROM ${NODE_IMAGE} AS builder
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=1 NEXT_TELEMETRY_DISABLED=1 NEXT_OUTPUT=standalone
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---- runtime --------------------------------------------------------------
FROM ${NODE_IMAGE} AS runner
WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-dejavu-core fonts-noto-color-emoji \
 && apt-get clean && rm -rf /var/lib/apt/lists/* \
 # The runtime only needs `node`: drop npm/npx/corepack (handy tools for an attacker).
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn*

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    # Chromium's own sandbox needs user namespaces, which Docker's default
    # seccomp profile blocks. The rendered HTML is inert (escaped input, JS off,
    # network blocked); the container itself is the boundary. See SECURITY_AUDIT.md.
    CHROMIUM_NO_SANDBOX=1 \
    HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.chromium \
    XDG_CACHE_HOME=/tmp/.chromium

# App files are owned by root and read-only for the runtime user.
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server.js"]
