#!/usr/bin/env bash
# Type-check tests.
#
# A type error is a maintainer's mistake, caught at edit time, not a fault in
# a running stack. So this seam does not touch Docker Compose and does not
# drive a browser: it installs dependencies from the committed lockfile and
# runs the type checker, on the same shape as config-test.sh — run one
# external tool, capture its output, assert on the outcome.
#
# test/run.sh runs this first, ahead of config-test.sh, so the cheapest and
# fastest check fails first, before a maintainer waits on Docker Compose for
# a typo.
#
# Bun is not assumed to be on the host for THIS seam — so it runs inside the
# same `oven/bun` image docker-compose.yml's `web-build` service uses. A named
# volume over node_modules keeps a repeat run fast without ever writing into
# the checked-out working tree on the host. (test/page-test.ts is a separate,
# later exception to "nothing beyond Docker": see its own header and
# test/run.sh's comment on why it could not do what this script does.)
#
# tsconfig.json's `include` covers both `web/**` and `test/**`, so this one
# run of `tsc --noEmit` catches a typo in the browser test harness
# (test/browser/*.ts, test/page-test.ts, test/assert.ts) exactly as it
# catches one in either page.

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
# shellcheck source=test/lib.sh
. "$ROOT/test/lib.sh"

IMAGE=oven/bun:1

echo "== installing dependencies from bun.lock and type-checking web/"

LOG=$(docker run --rm \
	-v "$ROOT:/app:ro" \
	-v mediastreaming-typecheck-node-modules:/app/node_modules \
	-w /app \
	"$IMAGE" sh -c 'bun install --frozen-lockfile && bun run typecheck' 2>&1)
STATUS=$?

echo "$LOG" | sed 's/^/     | /'
echo

# "packages installed" on a first, uncached run, "installs across ... packages
# (no changes)" on a repeat run against the same node_modules volume — the
# wording differs, so this checks for the type-check step actually running
# rather than one particular install message.
assert_contains "the type checker runs against tsconfig.json" "$LOG" "tsc --noEmit"
assert_eq "the type checker exits clean" "$STATUS" "0"

summary "typecheck-test"
