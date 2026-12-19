# syntax=docker/dockerfile:1
# Build context: repository root.
ARG NODE_VERSION=22
# Must equal the channel in rust-toolchain.toml (checked below), so rustup uses the image's
# compiler instead of resolving another patch release.
ARG RUST_VERSION=1.99.1

# The Mergeline CRDT, compiled from Rust to WebAssembly for the lab's second engine and the
# benchmark page.
FROM rust:${RUST_VERSION}-slim-bookworm AS wasm
# Must match the wasm-bindgen crate in Cargo.lock; the checksums belong to this version.
ARG WASM_BINDGEN_VERSION=0.2.130
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
  case "${TARGETARCH:-amd64}" in \
    amd64) arch=x86_64; sum=9687f3bb551b9f66f37ed32a40d7913a00f7962db653054e56857bc306c3227f ;; \
    arm64) arch=aarch64; sum=99ffc93ce80081b91632e2b539b782821a8f3439ab0fddc645287462b2f55d3d ;; \
    *) echo "No wasm-bindgen build for ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  name="wasm-bindgen-${WASM_BINDGEN_VERSION}-${arch}-unknown-linux-musl"; \
  curl -fsSL -o /tmp/wasm-bindgen.tar.gz \
    "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${WASM_BINDGEN_VERSION}/${name}.tar.gz"; \
  echo "${sum}  /tmp/wasm-bindgen.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/wasm-bindgen.tar.gz -C /tmp; \
  install "/tmp/${name}/wasm-bindgen" /usr/local/bin/wasm-bindgen; \
  rm -rf /tmp/wasm-bindgen.tar.gz "/tmp/${name}"
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
RUN grep -qx "channel = \"${RUST_VERSION}\"" rust-toolchain.toml \
  || { echo "rust-toolchain.toml does not pin Rust ${RUST_VERSION}" >&2; exit 1; }
COPY crates crates
RUN cargo build --release --locked --target wasm32-unknown-unknown -p mergeline-crdt-wasm \
  && wasm-bindgen --target web --out-dir /out --out-name mergeline_crdt \
    target/wasm32-unknown-unknown/release/mergeline_crdt_wasm.wasm

FROM node:${NODE_VERSION}-alpine AS build
ARG PNPM_VERSION=12.30.1
RUN npm install --global "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/crdt-wasm/package.json packages/crdt-wasm/
COPY packages/editor/package.json packages/editor/
COPY packages/sync/package.json packages/sync/
COPY packages/inspector/package.json packages/inspector/
RUN pnpm install --frozen-lockfile --filter @mergeline/web...
COPY packages packages
COPY apps/web apps/web
COPY --from=wasm /out packages/crdt-wasm/dist/wasm
RUN pnpm --filter @mergeline/web build

FROM nginx:1.29-alpine AS runtime
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 \
  CMD wget -q --spider http://127.0.0.1/ || exit 1
