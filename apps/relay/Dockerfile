# syntax=docker/dockerfile:1
# Build context: repository root.
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine AS base
ARG PNPM_VERSION=12.30.1
RUN npm install --global "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/relay/package.json apps/relay/
COPY packages/sync/package.json packages/sync/

FROM base AS build
RUN pnpm install --frozen-lockfile --filter @mergeline/relay...
COPY packages/sync packages/sync
COPY apps/relay apps/relay
RUN pnpm --filter @mergeline/sync build && pnpm --filter @mergeline/relay build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter @mergeline/relay...

FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning \
    PORT=8787 \
    SQLITE_PATH=/data/mergeline.db
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/relay/node_modules ./apps/relay/node_modules
COPY --from=prod-deps /app/packages/sync/node_modules ./packages/sync/node_modules
COPY --from=build /app/packages/sync/package.json ./packages/sync/
COPY --from=build /app/packages/sync/dist ./packages/sync/dist
COPY --from=build /app/apps/relay/package.json ./apps/relay/
COPY --from=build /app/apps/relay/dist ./apps/relay/dist
RUN mkdir -p /data && chown node:node /data
USER node
WORKDIR /app/apps/relay
EXPOSE 8787
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=10 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Resolve workspace packages to their compiled output instead of TypeScript sources.
CMD ["node", "--conditions=mergeline-dist", "dist/index.js"]
