#!/usr/bin/env bash
# Acceptance tests for what a page shows a person.
#
# The other two scripts test the server. config-test.sh runs the media server
# against the configuration file, and stack-test.sh reads playlists through
# Caddy exactly as a phone does. Neither can reach this ticket's subject: curl
# sees a playlist, and a Listener sees words on a screen. So this script drives
# a real browser against the same running stack, and asserts what is rendered.
#
# It is one seam and only one. Both pages are exercised here — the Listen Page
# on the Listener's plain-HTTP origin, and the Broadcast Page on the
# Interpreter's HTTPS origin — so that neither page's tests are shaped entirely
# around the other's.
#
# The browser is a tool this script drives, not a framework the suite adopts.
# test/lib.sh still holds the assertion vocabulary, test/run.sh is still the
# runner, and the assertions below still read as sentences about Listeners and
# Interpreters. What the browser sees arrives here as `key=value` lines from
# test/browser/probes.mjs, and is asserted with the same helpers everything
# else uses.

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
# shellcheck source=test/lib.sh
. "$ROOT/test/lib.sh"

# The same project, overlay, container names and moved-aside ports the stack
# tests use, so this script cannot disturb a stack left up for a service.
# test/run.sh runs the scripts one after another, so they never contend.
PROJECT=mediastreaming-test
NETWORK="${PROJECT}_default"
COMPOSE=(docker compose -p "$PROJECT" -f docker-compose.yml -f test/docker-compose.test.yml)

# A box with a browser in it. The image is used for its Chromium binary and its
# Node, and nothing is installed at test time: test/browser/cdp.mjs drives the
# browser over the DevTools Protocol with no dependencies at all.
BROWSER_IMAGE=mcr.microsoft.com/playwright:v1.49.1-noble

# The origins as a probe reaches them from inside the private compose network,
# by service name, exactly as stack-test.sh reaches `mediamtx`. Nothing has to
# be published to the host for a browser to reach a page.
LISTEN_ORIGIN=http://caddy:8080
BROADCAST_ORIGIN=https://caddy:8443

# The Listener origin as this script reaches it, for the curl-shaped waits.
LISTEN=http://localhost:18080

cleanup() {
	"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
}
trap cleanup EXIT

# --- the certificate has to exist before anything else can work ---------
#
# `certs/` is not in version control, so a fresh checkout has none. Caddy then
# refuses to start at all, and every assertion in this file fails at once for a
# reason that looks nothing like its cause. Say it here instead.

if [ ! -f "$ROOT/certs/broadcast.crt" ] || [ ! -f "$ROOT/certs/broadcast.key" ]; then
	echo "page-test: certs/broadcast.crt and certs/broadcast.key are missing." >&2
	echo "  Caddy will not start without them, and the Broadcast Page is HTTPS only." >&2
	echo "  certs/ is deliberately not in version control, so a fresh checkout has none." >&2
	echo "  Generate a local-CA certificate with mkcert, or a placeholder with:" >&2
	echo "    openssl req -x509 -newkey rsa:2048 -nodes -days 825 \\" >&2
	echo "      -keyout certs/broadcast.key -out certs/broadcast.crt -subj '/CN=broadcast.local'" >&2
	exit 1
fi

# --- the browser image -------------------------------------------------

if ! docker image inspect "$BROWSER_IMAGE" >/dev/null 2>&1; then
	echo "== fetching the browser image (once; it is large)"
	if ! docker pull "$BROWSER_IMAGE"; then
		echo "page-test: could not fetch $BROWSER_IMAGE." >&2
		exit 1
	fi
fi

# run_probe <name> [argument ...]
#
# Runs one probe in a browser on the compose network and prints what it saw.
# The probe's own diagnostics go to stderr and are shown; only `key=value`
# lines reach stdout.
run_probe() {
	docker run --rm --init --network "$NETWORK" \
		-v "$ROOT/test/browser:/probe:ro" \
		-e "LISTEN_ORIGIN=$LISTEN_ORIGIN" \
		-e "BROADCAST_ORIGIN=$BROADCAST_ORIGIN" \
		"$BROWSER_IMAGE" node /probe/probes.mjs "$@"
}

# probe_value <output> <key>
probe_value() {
	printf '%s\n' "$1" | sed -n "s/^$2=//p" | head -n 1
}

# --- bring the stack up -------------------------------------------------

echo "== starting the stack"
if ! "${COMPOSE[@]}" up -d >/dev/null 2>&1; then
	echo "could not start the stack; is another copy already using :8080?" >&2
	"${COMPOSE[@]}" up -d
	exit 1
fi

poll_until 30 curl -sf -o /dev/null --max-time 2 "$LISTEN/channels.json"

# --- the Listener's page ------------------------------------------------

echo
echo "== what a Listener sees"

LISTENER_SAW=$(run_probe "a Listener opens the Listen Page" 2>&1)
printf '%s\n' "$LISTENER_SAW" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_contains "a Listener reaching the Listen Page is shown a page, not an error" \
	"$(probe_value "$LISTENER_SAW" title)" "Listen"
assert_contains "the Listen Page renders words a Listener can read" \
	"$(probe_value "$LISTENER_SAW" text)" "Listen"

# --- the Interpreter's page ---------------------------------------------

echo
echo "== what an Interpreter sees"

INTERPRETER_SAW=$(run_probe "an Interpreter opens the Broadcast Page" 2>&1)
printf '%s\n' "$INTERPRETER_SAW" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_contains "an Interpreter reaching the Broadcast Page over HTTPS is shown a page" \
	"$(probe_value "$INTERPRETER_SAW" title)" "Broadcast"
assert_contains "the Broadcast Page renders words an Interpreter can read" \
	"$(probe_value "$INTERPRETER_SAW" text)" "Broadcast"

# The page cannot ask for a microphone outside a secure context, so a page that
# loads but is insecure would fail later as a puzzle about getUserMedia.
assert_eq "the Broadcast Page is a secure context, so it may ask for a microphone" \
	"$(probe_value "$INTERPRETER_SAW" secureContext)" "true"

summary "page-test"
