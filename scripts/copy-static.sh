#!/usr/bin/env bash
# Copies the files a page fetches at runtime, rather than imports at build
# time, into Vite's build output. Vite only follows import graphs and
# <script>/<link> tags; it never sees these because the page reaches them
# with `fetch()` (messages.json, channels.json), so nothing puts them in
# dist/ on its own.
#
# web/shared/ stays the one source directory both pages read (ADR 0004).
# Caddy serves the single copy of messages.json from dist/shared/ at /shared/
# and the Channel List from dist/listen/ at /channels.json.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"

mkdir -p "$DIST/shared" "$DIST/listen"
cp "$ROOT/web/shared/messages.json" "$DIST/shared/messages.json"
cp "$ROOT/web/listen/channels.json" "$DIST/listen/channels.json"
