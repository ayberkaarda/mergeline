# syntax=docker/dockerfile:1
# Build context: repository root.
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine AS build
ARG PNPM_VERSION=12.30.1
RUN npm install --global "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/editor/package.json packages/editor/
COPY packages/sync/package.json packages/sync/
COPY packages/inspector/package.json packages/inspector/
RUN pnpm install --frozen-lockfile --filter @mergeline/web...
COPY packages packages
COPY apps/web apps/web
RUN pnpm --filter @mergeline/web build

FROM nginx:1.29-alpine AS runtime
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 \
  CMD wget -q --spider http://127.0.0.1/ || exit 1
