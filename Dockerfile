# syntax=docker/dockerfile:1

FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY harness ./harness
COPY web ./web

RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    REM_PORT=4321 \
    REM_BIND_HOST=0.0.0.0 \
    REM_CACHE_DIR=/data/cache \
    REM_CONFIG_DIR=/data/config \
    CLAUDE_CONFIG_DIR=/data/claude \
    CODEX_HOME=/data/codex

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install -g @anthropic-ai/claude-code@2.1.337 @openai/codex@0.175.0 && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/harness ./harness
COPY --from=builder /app/web ./web

RUN mkdir -p /data/cache /data/config /data/claude /data/codex && \
    ln -s /data/claude /home/node/.claude && \
    ln -s /data/codex /home/node/.codex && \
    chown -R node:node /app /data /home/node/.claude /home/node/.codex

USER node
EXPOSE 4321
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.REM_PORT || 4321) + '/api/health').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "dist/cli.js", "web", "--no-open"]
