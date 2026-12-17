# Caddy with two Cloudflare modules:
# - caddy-dns/cloudflare: the Broadcast Page gets a Let's Encrypt certificate
#   over the DNS-01 challenge. See ADR 0002.
# - caddy-cloudflare-ip: `trusted_proxies cloudflare` in the Caddyfile's
#   `servers` block (module http.ip_sources.cloudflare). It has no release
#   tags, so it is pinned to a commit.
# Every version is pinned, so a rebuild next year gives the same Caddy. Change
# them together, and run `bun test` after.
FROM caddy:2.11.4-builder-alpine AS builder
RUN xcaddy build \
	--with github.com/caddy-dns/cloudflare@v0.2.4 \
	--with github.com/WeidiDeng/caddy-cloudflare-ip@f53b62aa13cb7ad79c8b47aacc3f2f03989b67e5

FROM caddy:2.11.4-alpine
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
