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

# The Channel this script publishes on from the page, and the one it occupies
# with somebody else's publisher. They are different Channels so that the two
# scenarios cannot interfere with each other.
FREE_CHANNEL=mandarin
OCCUPIED_CHANNEL=cantonese

FFMPEG_IMAGE=$(mediamtx_image)
TONE=mediastreaming-page-test-tone

# The Channel List, read from the file that is the Channel List, so that this
# script cannot drift from it. ADR 0004: it is hand-authored, and it is the
# only source of what Channels exist.
CHANNEL_LIST=$(sed -n 's/.*"id": *"\([^"]*\)".*/\1/p' "$ROOT/web/listen/channels.json" | paste -sd, -)

# The interface languages both pages carry: the six languages the congregation
# reads. Six, not seven — English is one of the Channels.
INTERFACE_LANGUAGES=en,zh-Hans,zh-Hant,tl,id,ja

# A fragment of the occupied-Channel message in Japanese. Asserting that the
# message is not in English is not enough on its own: a blank message would
# pass that and fail an Interpreter.
OCCUPIED_MESSAGE_JA=すでに

cleanup() {
	docker rm -f "$TONE" >/dev/null 2>&1
	"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
}
trap cleanup EXIT

# The condition the waits below wait for, named so that a wait reads as the
# thing it is waiting for rather than as a loop.
served_playlist() {
	curl -sfL --max-time 3 "$1" | grep -q '#EXTM3U'
}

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

# --- the controls an Interpreter is offered ------------------------------

echo
echo "== the controls on the Broadcast Page"

CONTROLS=$(run_probe "an Interpreter looks at the controls")

# The Channel dropdown offers the Channels the Channel List names, and no
# others. An Interpreter cannot invent a Channel by mistyping, and the AAC
# encodings are not Channels and must never be offered as one.
assert_eq "the Channel dropdown offers exactly the Channels the Channel List names" \
	"$(probe_value "$CONTROLS" channels)" "$CHANNEL_LIST"
assert_not_contains "the Channel dropdown does not offer an encoding as a Channel" \
	"$(probe_value "$CONTROLS" channels)" "-aac"

# The Interpreter must be able to pick the input fed from the mixer, named as
# their machine names it. The browser here has one fake device.
if [ "$(probe_value "$CONTROLS" inputCount)" -ge 1 ] 2>/dev/null; then
	_pass "the page offers the machine's audio inputs"
else
	_fail "the page offers the machine's audio inputs" \
		"the input dropdown was empty; the page may not have been granted a microphone"
fi
assert_not_contains "the audio inputs are named as the machine names them, not by identifier" \
	"$(probe_value "$CONTROLS" inputLabels)" "default-"

# Confirming that an input is receiving sound, before going Live, prevents a
# whole service broadcast into silence. See the note in probes.mjs for why this
# asserts that the meter keeps reading rather than that its reading is loud:
# the headless browser's fake microphone cannot be heard from here, and a meter
# that has stopped reading is the failure that actually matters.
assert_eq "the level meter keeps reading the input, so a live input never looks dead" \
	"$(probe_value "$CONTROLS" levelIsRead)" "true"

# Nothing is occupied here, so the button an Interpreter came to press must be
# pressable. The occupied case is asserted further down; this is the other half
# of it, and without it a page that disabled the button always would pass.
assert_eq "the go-live button is enabled on a free Channel" \
	"$(probe_value "$CONTROLS" goLiveDisabled)" "false"

# --- an Interpreter goes Live --------------------------------------------

echo
echo "== an Interpreter goes Live and then stops"

LIVE_RUN=$(run_probe "an Interpreter goes Live and then stops" "$FREE_CHANNEL")

assert_eq "an Interpreter can go Live on a free Channel from the page alone" \
	"$(probe_value "$LIVE_RUN" channelWentLive)" "true"
assert_contains "the page says plainly that the Interpreter is Live" \
	"$(probe_value "$LIVE_RUN" saysLive)" "You are live"

# The transcode is started by the Interpreter going Live. This proves it fires
# for a browser publisher and not only for the ffmpeg test tone.
assert_eq "the AAC encoding appears once a browser publisher is Live" \
	"$(probe_value "$LIVE_RUN" aacEncodingAppeared)" "true"

assert_eq "stopping ends the Channel, so Listeners are told the translation stopped" \
	"$(probe_value "$LIVE_RUN" channelStopped)" "true"

# --- an Interpreter meets an occupied Channel -----------------------------
#
# The server refuses a second publisher outright, so the page must refuse
# before the button is pressed rather than produce a confusing failure at the
# worst possible moment. The other publisher here stops on its own, so the page
# has to notice both the start and the end with no reload and no coordination.

echo
echo "== an Interpreter meets an occupied Channel"

docker run --rm -d --name "$TONE" --network "$NETWORK" --entrypoint ffmpeg "$FFMPEG_IMAGE" \
	-re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
	-ac 2 -c:a libopus -b:a 32k -t 40 \
	-f whip "http://mediamtx:8889/$OCCUPIED_CHANNEL/whip" >/dev/null 2>&1

if ! poll_until 40 served_playlist "$LISTEN/hls/$OCCUPIED_CHANNEL/index.m3u8"; then
	echo "  the test tone never went Live. Publisher output:" >&2
	docker logs "$TONE" 2>&1 | tail -n 15 >&2
fi

OCCUPIED=$(run_probe "an Interpreter meets an occupied Channel" "$OCCUPIED_CHANNEL")

assert_eq "the go-live button is disabled on an occupied Channel" \
	"$(probe_value "$OCCUPIED" goLiveDisabledWhenOccupied)" "true"

# The wording is required, not a matter of taste. It has to say what to do.
assert_contains "an occupied Channel says who is broadcasting and what to do about it" \
	"$(probe_value "$OCCUPIED" occupiedMessageEn)" \
	"Someone is already broadcasting on this channel. If you wish to broadcast, you have to request them to end their session first."

# The same message in the Interpreter's own language. An emergency must not
# also be a reading test.
assert_not_contains "the occupied message appears in the selected language, not in English" \
	"$(probe_value "$OCCUPIED" occupiedMessageJa)" "Someone is already broadcasting"
assert_contains "the occupied message is translated rather than left blank" \
	"$(probe_value "$OCCUPIED" occupiedMessageJa)" "$OCCUPIED_MESSAGE_JA"

# Kicking is not a feature, anywhere. A control that ends somebody else's
# session must not exist, even disabled, even hidden behind a confirmation.
assert_not_contains "the page offers no way to displace a Live Interpreter" \
	"$(probe_value "$OCCUPIED" controlsWhileOccupied)" "override"
assert_not_contains "the page offers no way to force a Channel" \
	"$(probe_value "$OCCUPIED" controlsWhileOccupied)" "force"

assert_eq "the occupied state clears on its own once the other Interpreter stops" \
	"$(probe_value "$OCCUPIED" occupiedStateCleared)" "true"

docker rm -f "$TONE" >/dev/null 2>&1

# --- the machine remembers how it was left --------------------------------

echo
echo "== an Interpreter returns to a machine they have used before"

RETURNED=$(run_probe "an Interpreter returns to the page they used last" japanese ja)

assert_eq "reopening the page selects the Channel used last" \
	"$(probe_value "$RETURNED" rememberedChannel)" "japanese"
assert_eq "reopening the page keeps the interface language chosen last" \
	"$(probe_value "$RETURNED" rememberedLanguage)" "ja"

# --- the translations are complete ----------------------------------------
#
# A language missing a message must fail here rather than fall back silently in
# front of an Interpreter who reads no English.

echo
echo "== the translations"

TRANSLATIONS=$(run_probe "every interface language carries every message")

assert_eq "every interface language carries every message the pages can show" \
	"$(probe_value "$TRANSLATIONS" missing)" "none"
assert_eq "the interface languages are the six the congregation reads" \
	"$(probe_value "$TRANSLATIONS" languages)" "$INTERFACE_LANGUAGES"

summary "page-test"
