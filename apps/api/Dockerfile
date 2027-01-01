# Build from the repository root: docker build -f apps/api/Dockerfile .
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
# npm checks the lock file against every workspace, so each manifest has to be there.
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/sdk/package.json packages/sdk/
COPY packages/cli/package.json packages/cli/
RUN npm ci --omit=dev --workspace @shade/api --workspace @shade/shared --no-audit --no-fund && npm cache clean --force

COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api

# Used by STORAGE_DRIVER=local, on a volume shared with the worker.
RUN mkdir -p /data && chown node:node /data
USER node
WORKDIR /app/apps/api
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:${PORT:-${API_PORT:-4000}}/api/health/live || exit 1
# Node runs as PID 1, so it gets SIGTERM and shuts down cleanly.
# Migrations use the same image: node --import tsx src/db/migrate.ts
CMD ["node", "--import", "tsx", "src/index.ts"]
