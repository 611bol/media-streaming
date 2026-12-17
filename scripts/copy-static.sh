#!/usr/bin/env bash
# Copies the file a page fetches at runtime, rather than imports at build
# time, into Vite's build output. Vite only follows import graphs and
# <script>/<link> tags; it never sees channels.json because the page reaches
# it with `fetch()`, so nothing puts it in dist/ on its own.
#
# The translations no longer need this: the Lingui catalogues are imported,
# so Vite bundles them (see vite.config.ts and lingui.config.ts).
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"

mkdir -p "$DIST/listen"
cp "$ROOT/web/listen/channels.json" "$DIST/listen/channels.json"
