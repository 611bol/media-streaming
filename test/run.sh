#!/usr/bin/env bash
# Runs every test. Requires Docker.
#
#   ./test/run.sh
#
# The stack tests and the page tests publish on ports 18080 and 18443, and name
# their containers with a -test suffix, so they can run beside a stack left up
# for a service. They run one after another, so they never contend for those.
#
# The page tests need a browser image as well as Docker. It is large, and it is
# fetched once on the first run. The type-check test needs an `oven/bun` image,
# also fetched once; nothing else here needs Bun, or anything else, on the host.
#
# The type-check test runs first: it is the cheapest and fastest of the four,
# so a maintainer's typo is reported before anything waits on Docker Compose.

set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

FAILED=0
"$ROOT/test/typecheck-test.sh" || FAILED=1
echo
"$ROOT/test/config-test.sh" || FAILED=1
echo
"$ROOT/test/stack-test.sh" || FAILED=1
echo
"$ROOT/test/page-test.sh" || FAILED=1

exit "$FAILED"
