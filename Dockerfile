# syntax=docker/dockerfile:1

FROM node:22-slim AS portal-builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY portal/web ./portal/web
RUN npm run build:portal

FROM rust:1.88-slim-bookworm AS rust-builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev ca-certificates && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY migrations ./migrations
COPY defaults ./defaults
RUN cargo build --release --locked

FROM debian:bookworm-slim AS runtime
ARG TARGETARCH
ARG SINGBOX_VERSION=1.14.6
ARG MIHOMO_VERSION=v1.19.34

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      gzip \
      tar \
      tzdata \
    && rm -rf /var/lib/apt/lists/*

# Install sing-box (for on-demand .srs compilation and `sing-box check`)
RUN set -eux; \
    curl -fsSL "https://github.com/SagerNet/sing-box/releases/download/v${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-linux-${TARGETARCH}.tar.gz" \
      | tar -xz -C /tmp; \
    mv "/tmp/sing-box-${SINGBOX_VERSION}-linux-${TARGETARCH}/sing-box" /usr/local/bin/sing-box; \
    chmod +x /usr/local/bin/sing-box; \
    rm -rf "/tmp/sing-box-${SINGBOX_VERSION}-linux-${TARGETARCH}"; \
    /usr/local/bin/sing-box version

# Install mihomo (for instant `mihomo -t` config verification)
RUN set -eux; \
    if [ "${TARGETARCH}" = "amd64" ]; then \
      ASSET="mihomo-linux-amd64-compatible-${MIHOMO_VERSION}.gz"; \
    else \
      ASSET="mihomo-linux-${TARGETARCH}-${MIHOMO_VERSION}.gz"; \
    fi; \
    curl -fsSL "https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/${ASSET}" \
      | gzip -d > /usr/local/bin/mihomo; \
    chmod +x /usr/local/bin/mihomo; \
    /usr/local/bin/mihomo -v

RUN useradd -r -u 10001 -m -d /app subworker \
    && mkdir -p /data /app/portal/dist/ui \
    && chown -R subworker:subworker /data /app

WORKDIR /app
COPY --from=rust-builder --chown=subworker:subworker /app/target/release/sub-worker /usr/local/bin/sub-worker
COPY --from=portal-builder --chown=subworker:subworker /app/portal/dist/ui /app/portal/dist/ui
COPY --chown=subworker:subworker defaults /app/defaults

ENV PORT=8080 \
    DATA_DIR=/data \
    STATIC_DIR=/app/portal/dist/ui \
    DEFAULTS_DIR=/app/defaults \
    SINGBOX_BIN=/usr/local/bin/sing-box \
    MIHOMO_BIN=/usr/local/bin/mihomo \
    RUST_LOG=sub_worker=info,tower_http=info

USER subworker
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/sub-worker"]
