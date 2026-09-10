#!/usr/bin/env bash
# Copies the files a page fetches at runtime, rather than imports at build
# time, into Vite's build output. Vite only follows import graphs and
# <script>/<link> tags; it never sees these because the page reaches them
# with `fetch()` (messages.json, channels.json) or a runtime-built <script
# src>` (the vendored hls.js), so nothing puts them in dist/ on its own.
#
# web/shared/ stays the one source directory both pages read (ADR 0004).
# messages.json is copied ONCE here, to dist/shared/, and served on both
# origins by the Caddyfile's existing /shared/* route — the same single-file
# shape as before Vite. Nothing here duplicates it.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"

mkdir -p "$DIST/shared" "$DIST/listen"
cp "$ROOT/web/shared/messages.json" "$DIST/shared/messages.json"
cp "$ROOT/web/listen/channels.json" "$DIST/listen/channels.json"
cp -r "$ROOT/web/listen/vendor" "$DIST/listen/vendor"
