# Caddy with the Cloudflare DNS module, so the Broadcast Page can get a
# Let's Encrypt certificate over the DNS-01 challenge. See ADR 0002.
FROM caddy:2-builder-alpine AS builder
RUN xcaddy build --with github.com/caddy-dns/cloudflare

FROM caddy:2-alpine
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
