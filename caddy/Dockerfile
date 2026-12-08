# Caddy with the Cloudflare DNS module, so the Broadcast Page can get a
# Let's Encrypt certificate over the DNS-01 challenge. See ADR 0002.
# Every version is pinned, so a rebuild next year gives the same Caddy. Change
# the three together, and run `bun test` after.
FROM caddy:2.11.4-builder-alpine AS builder
RUN xcaddy build --with github.com/caddy-dns/cloudflare@v0.2.4

FROM caddy:2.11.4-alpine
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
