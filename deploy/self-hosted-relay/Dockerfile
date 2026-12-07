# Self-hosted Cindy relay (device-link relay + private Agent-Net) in a single container.
# Build from the repository root after bundling both single-file ESM targets:
#   pnpm --filter @cindy/device-link-relay bundle
#   pnpm --filter @cindy/agent-net-relay bundle
#   docker build -f deploy/self-hosted-relay/Dockerfile -t cindy-relay:local .
FROM --platform=$BUILDPLATFORM node:24.22.1-bookworm-slim AS prep
RUN mkdir -p /data && chmod 0700 /data

FROM node:24.22.1-bookworm-slim

WORKDIR /opt/cindy-relay

COPY --chown=node:node packages/device-link-relay/dist/relay.mjs /opt/cindy-relay/relay.mjs
COPY --chown=node:node packages/agent-net-relay/dist/relay.mjs /opt/cindy-relay/agent-net.mjs
COPY --chown=node:node deploy/self-hosted-relay/entrypoint.mjs /opt/cindy-relay/entrypoint.mjs
COPY --from=prep --chown=node:node /data /var/lib/cindy-relay

ENV DATA_DIR=/var/lib/cindy-relay \
    HTTP_HOST=0.0.0.0 \
    HTTP_PORT=8080 \
    UDP_HOST=0.0.0.0 \
    UDP_PORT=3479 \
    TRUSTED_PROXIES=127.0.0.0/8,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16

VOLUME ["/var/lib/cindy-relay"]

EXPOSE 8080
EXPOSE 3479/udp

USER node

ENTRYPOINT ["node", "/opt/cindy-relay/entrypoint.mjs"]
