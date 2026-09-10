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
#
# It must be a Chromium built WITH proprietary codecs. Every Listener plays the
# AAC encoding (ADR 0006), and a Chromium built without them cannot decode AAC
# at all — `canPlayType('audio/mp4; codecs="mp4a.40.2"')` answers with an empty
# string, and the Listen Page's "audio actually plays" assertions then fail for
# a reason that has nothing to do with the page. Alpine builds its Chromium
# package with them; the Playwright image, which this suite used first, does
# not. That is the whole reason for this image and not that one.
BROWSER_IMAGE=zenika/alpine-chrome:124-with-node
# The browser binary inside that image. cdp.mjs would find it anyway; naming it
# here keeps the image and its binary a single decision.
BROWSER_BINARY=/usr/bin/chromium-browser
# That image carries Node 20, whose global WebSocket is behind a flag. cdp.mjs
# speaks the DevTools Protocol over one.
NODE_FLAGS=--experimental-websocket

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

# The Channels the Listener's half of this script uses. They are all different
# from the two above, and from each other, so that no scenario can be reading
# the leftovers of another one.
HEARD_CHANNEL=english
HEARD_OTHER_CHANNEL=tagalog
IDLE_CHANNEL=indonesian
OFFLINE_CHANNEL=japanese
# The Channel an Interpreter starts and stops on while a Listener waits. It is
# the one the Broadcast Page tests above have already finished with.
STARTS_AND_STOPS_CHANNEL=mandarin
# The Channel the stale-tap scenario further below uses, once the scenario
# above has itself finished with it.
STALE_TAP_CHANNEL=mandarin

FFMPEG_IMAGE=$(mediamtx_image)
TONE=mediastreaming-page-test-tone

# A test tone on a Channel, so that a Channel is Live without an interpreter.
# The WHIP muxer rejects mono, hence `-ac 2`.
#
#   start_tone <container-name> <channel> <seconds>
start_tone() {
	docker run --rm -d --name "$1" --network "$NETWORK" --entrypoint ffmpeg "$FFMPEG_IMAGE" \
		-re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
		-ac 2 -c:a libopus -b:a 32k -t "$3" \
		-f whip "http://mediamtx:8889/$2/whip" >/dev/null 2>&1
}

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

# The same, for the two messages a Listener meets when there is no audio. A
# blank message would pass "not in English" and fail a congregation member.
NOT_BROADCASTING_JA=まだ始まって
PHONE_OFFLINE_JA=接続していません

cleanup() {
	docker rm -f "$TONE" "$TONE-heard" "$TONE-other" "$TONE-startstop" "$TONE-staletap" >/dev/null 2>&1
	rm -f "$PROBE_OUTPUT"
	"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
}
PROBE_OUTPUT=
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

# run_probe <name> [argument ...] [-- <name> [argument ...] ...]
#
# Runs one or more scenarios in ONE browser process on the compose network and
# prints what each saw. Several scenario names separated by a literal `--`
# share one Chromium launch (test/browser/probes.mjs); this is how this script
# boots far fewer Chromium instances than it has scenarios. Grouping a
# scenario with the next one is safe only when both use default launch
# options and no shell-driven stack change (starting or stopping a test tone,
# waiting for a playlist to appear or disappear) is needed between them —
# where such a change IS needed, or where a scenario needs the browser's real,
# non-default autoplay policy, it stays in its own call, exactly as every
# scenario did before batching existed. probes.mjs refuses, loudly and before
# launching anything, a batch that mixes scenarios wanting different launch
# options.
#
# The probe's own diagnostics go to stderr and are shown; only `key=value`
# lines, and one `# scenario: NAME` marker line ahead of each scenario's own
# lines, reach stdout. Read one scenario's slice back out with
# scenario_output, below.
run_probe() {
	docker run --rm --init --network "$NETWORK" \
		-v "$ROOT/test/browser:/probe:ro" \
		-e "LISTEN_ORIGIN=$LISTEN_ORIGIN" \
		-e "BROADCAST_ORIGIN=$BROADCAST_ORIGIN" \
		-e "CHROME_PATH=$BROWSER_BINARY" \
		-e NODE_NO_WARNINGS=1 \
		--entrypoint node \
		"$BROWSER_IMAGE" "$NODE_FLAGS" /probe/probes.mjs "$@"
}

# scenario_output <batch-output> <scenario-name>
#
# The slice of a (possibly batched) run_probe call that belongs to one named
# scenario, found by the "# scenario: NAME" marker probes.mjs prints ahead of
# each scenario's own lines. Needed only because a batched call can report the
# same key name from more than one scenario (both "a Listener opens the
# Listen Page" and "an Interpreter opens the Broadcast Page" report `title`,
# for example); reading the right slice first keeps probe_value unambiguous.
# A solo run_probe call has exactly one slice, so this is safe to use
# everywhere run_probe is.
scenario_output() {
	printf '%s\n' "$1" | awk -v marker="# scenario: $2" '
		$0 == marker { found=1; next }
		/^# scenario: / { if (found) exit }
		found { print }
	'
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

# --- the Listener's page, the Interpreter's page, its controls, and a full
#     go-live-then-stop cycle --------------------------------------------
#
# These four scenarios share one Chromium process: none needs a non-default
# launch option, and nothing shell-driven has to happen to the stack between
# any two of them (see run_probe's own comment on the rule).

BATCH1=$(run_probe \
	"a Listener opens the Listen Page" -- \
	"an Interpreter opens the Broadcast Page" -- \
	"an Interpreter looks at the controls" -- \
	"an Interpreter goes Live and then stops" "$FREE_CHANNEL" \
	2>&1)

echo
echo "== what a Listener sees"

LISTENER_SAW=$(scenario_output "$BATCH1" "a Listener opens the Listen Page")
printf '%s\n' "$LISTENER_SAW" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_contains "a Listener reaching the Listen Page is shown a page, not an error" \
	"$(probe_value "$LISTENER_SAW" title)" "Listen"
assert_contains "the Listen Page renders words a Listener can read" \
	"$(probe_value "$LISTENER_SAW" text)" "Listen"

# The Channel List is the only source of what Channels exist, per ADR 0004. The
# page renders what it names, and an encoding is not a Channel.
assert_eq "the Listen Page offers exactly the Channels the Channel List names" \
	"$(probe_value "$LISTENER_SAW" channels)" "$CHANNEL_LIST"
assert_not_contains "the Listen Page does not offer an encoding as a Channel" \
	"$(probe_value "$LISTENER_SAW" channels)" "-aac"

# Each Channel in its own script as well as in English, so that a Listener who
# reads no English recognises their language at a glance.
assert_contains "each Channel is labelled in its own script" \
	"$(probe_value "$LISTENER_SAW" channelLabels)" "普通话"
assert_contains "each Channel is labelled in English as well" \
	"$(probe_value "$LISTENER_SAW" channelLabels)" "Mandarin"

# A Listener chooses a language and nothing else. These words are the whole
# vocabulary this page must never use.
for word in aac opus codec stream encoding; do
	assert_not_contains "the word '$word' appears nowhere a Listener can see" \
		"$(probe_value "$LISTENER_SAW" text)" "$word"
done

# Opening the page during prayer must not broadcast into the room.
assert_eq "the page makes no sound until a Channel is chosen" \
	"$(probe_value "$LISTENER_SAW" silentBeforeAnyChoice)" "true"

# The page reads the hand-authored Channel List and asks the server nothing
# about which Channels exist.
assert_contains "the page reads the Channel List" \
	"$(probe_value "$LISTENER_SAW" asked)" "/channels.json"
assert_not_contains "the page asks the server nothing about which Channels exist" \
	"$(probe_value "$LISTENER_SAW" asked)" "/v3/"

# Every asset the page needs is served from the building's own LAN. A page that
# needs a route out of the building to play a stream inside it is broken by
# design.
assert_not_contains "the page loads nothing from the internet" \
	"$(probe_value "$LISTENER_SAW" asked)" "://cdn"
assert_not_contains "the page loads nothing from outside its own origin" \
	"$(probe_value "$LISTENER_SAW" asked)" "https://"

# --- the Interpreter's page ---------------------------------------------

echo
echo "== what an Interpreter sees"

INTERPRETER_SAW=$(scenario_output "$BATCH1" "an Interpreter opens the Broadcast Page")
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

CONTROLS=$(scenario_output "$BATCH1" "an Interpreter looks at the controls")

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

LIVE_RUN=$(scenario_output "$BATCH1" "an Interpreter goes Live and then stops")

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

# --- a Listener hears the translation --------------------------------------
#
# The whole point of the Listen Page, asserted in a browser rather than inferred
# from a playlist: a Listener taps their language and audio actually plays.

echo
echo "== a Listener taps a language and hears it"

start_tone "$TONE-heard" "$HEARD_CHANNEL" 180
start_tone "$TONE-other" "$HEARD_OTHER_CHANNEL" 180

for ch in "$HEARD_CHANNEL" "$HEARD_OTHER_CHANNEL"; do
	if ! poll_until 60 served_playlist "$LISTEN/hls/$ch-aac/index.m3u8"; then
		echo "  the test tone on $ch never reached its AAC encoding." >&2
		docker logs "$TONE-heard" 2>&1 | tail -n 15 >&2
	fi
done

# These two share one Chromium process: both are already run back-to-back
# against the same two already-started test tones, with no shell action
# needed between them — the first candidate this rule was written for.
BATCH2=$(run_probe \
	"a Listener picks a Channel and hears it" "$HEARD_CHANNEL" "$HEARD_OTHER_CHANNEL" -- \
	"a Listener's browser hedges on native HLS support" "$HEARD_CHANNEL" \
	2>&1)

HEARD=$(scenario_output "$BATCH2" "a Listener picks a Channel and hears it")
printf '%s\n' "$HEARD" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_eq "choosing a Channel with an Interpreter publishing plays audio" \
	"$(probe_value "$HEARD" audioIsPlaying)" "true"
assert_contains "the page says which translation the Listener is hearing" \
	"$(probe_value "$HEARD" saysListening)" "English"

# Every Listener plays the AAC encoding, on every device (ADR 0006), and
# liveness is read from the Interpreter's own path. Both are visible in what the
# page asked the network for, and in nothing else: a media element driven
# through a player library reports a `blob:` source.
assert_contains "the encoding played is the Channel's AAC encoding" \
	"$(probe_value "$HEARD" playedEncodings)" "/hls/$HEARD_CHANNEL-aac/index.m3u8"
assert_contains "liveness is read from the Interpreter's own path" \
	"$(probe_value "$HEARD" playedEncodings)" "/hls/$HEARD_CHANNEL/index.m3u8"
assert_eq "no Listener is served the Opus encoding" \
	"$(probe_value "$HEARD" opusSegmentsFetched)" "false"

# Choosing a Channel is choosing a language, which is the point of this page for
# a Listener who reads nothing else.
assert_eq "choosing a Channel puts the page into that Channel's language" \
	"$(probe_value "$HEARD" pageLanguage)" "en"

assert_eq "changing Channel switches the audio" \
	"$(probe_value "$HEARD" audioIsPlayingAfterChange)" "true"
assert_eq "changing Channel needs no reload" \
	"$(probe_value "$HEARD" sameVisitAfterChange)" "true"

# A browser that hedges "maybe" rather than answering "probably" or "" must
# still hear it, by falling to the player library instead of a raw <audio src>
# the browser cannot actually parse.
HEDGED=$(scenario_output "$BATCH2" "a Listener's browser hedges on native HLS support")
printf '%s\n' "$HEDGED" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_eq "a browser that only hedges support still gets real audio" \
	"$(probe_value "$HEDGED" audioIsPlaying)" "true"
assert_eq "a hedging browser is served through the player library, not raw HLS" \
	"$(probe_value "$HEDGED" wentThroughLibrary)" "true"

# An explicit choice is respected from then on, rather than being overwritten
# the next time the Listener changes Channel.
assert_eq "an explicit language choice survives a Channel change" \
	"$(probe_value "$HEARD" languageAfterChangingChannel)" "ja"

docker rm -f "$TONE-heard" "$TONE-other" >/dev/null 2>&1

# --- the two failure states --------------------------------------------------
#
# They call for opposite responses — wait, or go and fix your phone — so a page
# that shows one message for both sends people to the wrong remedy during a
# service, when nobody can ask for help.

# These two share one Chromium process: both use default launch options and
# neither needs a shell-driven stack change before the other.
BATCH3=$(run_probe \
	"a Listener waits for a Channel that is not Live" "$IDLE_CHANNEL" -- \
	"a Listener's phone loses the network" "$OFFLINE_CHANNEL" \
	2>&1)

echo
echo "== a Listener meets a Channel that is not Live"

WAITED=$(scenario_output "$BATCH3" "a Listener waits for a Channel that is not Live")
printf '%s\n' "$WAITED" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_contains "an idle Channel says the translation has not started" \
	"$(probe_value "$WAITED" notBroadcastingMessage)" \
	"The translation has not started yet."
assert_eq "a Listener is offered a way to try immediately" \
	"$(probe_value "$WAITED" retryOffered)" "true"

# The numbers in the spec and the numbers in the page cannot drift apart.
assert_eq "the countdown runs 2, 4, 8, 15, and then holds at 15" \
	"$(probe_value "$WAITED" countdowns)" "2,4,8,15,15"
assert_eq "a manual retry resets the countdown to two seconds" \
	"$(probe_value "$WAITED" countdownAfterManualRetry)" "2"

assert_not_contains "the message appears in the Listener's language, not in English" \
	"$(probe_value "$WAITED" notBroadcastingMessageJa)" "The translation has not started"
assert_contains "the message is translated rather than left blank" \
	"$(probe_value "$WAITED" notBroadcastingMessageJa)" "$NOT_BROADCASTING_JA"

echo
echo "== a Listener's own phone is offline"

OFFLINE=$(scenario_output "$BATCH3" "a Listener's phone loses the network")
printf '%s\n' "$OFFLINE" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_contains "a phone that cannot reach the server says so" \
	"$(probe_value "$OFFLINE" offlineMessage)" "This phone is not connected"
# The two must never be merged into one "something went wrong".
assert_not_contains "the offline message is not the not-broadcasting message" \
	"$(probe_value "$OFFLINE" offlineMessage)" "The translation has not started"
assert_not_contains "the offline message appears in the Listener's language" \
	"$(probe_value "$OFFLINE" offlineMessageJa)" "This phone is not connected"
assert_contains "the offline message is translated rather than left blank" \
	"$(probe_value "$OFFLINE" offlineMessageJa)" "$PHONE_OFFLINE_JA"

assert_eq "a phone rejoining the network recovers with no tap" \
	"$(probe_value "$OFFLINE" recoveredWhenNetworkReturned)" "true"
assert_contains "a recovered phone is told the truth about the Channel" \
	"$(probe_value "$OFFLINE" notBroadcastingMessage)" "The translation has not started yet."

# --- an Interpreter starts and stops while a Listener waits ------------------
#
# Neither transition may need the Listener to touch anything. The probe runs
# beside this script and says when it is waiting, so that the publisher starts
# on the probe's readiness rather than on a guessed number of seconds.

echo
echo "== an Interpreter starts and stops while a Listener waits"

PROBE_OUTPUT=$(mktemp)
run_probe "a Listener waits through an Interpreter starting and stopping" \
	"$STARTS_AND_STOPS_CHANNEL" >"$PROBE_OUTPUT" 2>&1 &
PROBE=$!

probe_reported() {
	grep -q "^$1=true" "$PROBE_OUTPUT"
}

if poll_until 90 probe_reported waitingForInterpreter; then
	start_tone "$TONE-startstop" "$STARTS_AND_STOPS_CHANNEL" 300
	# Once the Listener is hearing it, the Interpreter drops. The publisher is
	# killed rather than asked to leave, which is the worse of the two cases: the
	# Channel is held until the session times out.
	if poll_until 120 probe_reported startedWithNoAction; then
		docker rm -f "$TONE-startstop" >/dev/null 2>&1
	fi
fi

wait "$PROBE"
STARTED_AND_STOPPED=$(cat "$PROBE_OUTPUT")
printf '%s\n' "$STARTED_AND_STOPPED" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_eq "an Interpreter starting moves a waiting page to playing, with no tap" \
	"$(probe_value "$STARTED_AND_STOPPED" startedWithNoAction)" "true"
assert_eq "an Interpreter stopping moves a playing page to 'not broadcasting'" \
	"$(probe_value "$STARTED_AND_STOPPED" stoppedWithNoAction)" "true"
assert_contains "a Listener is told the translation stopped, in plain words" \
	"$(probe_value "$STARTED_AND_STOPPED" messageAfterStopping)" \
	"The translation has not started yet."

# --- a stale tap meets a browser that refuses to autoplay -----------------
#
# Every probe above runs with the autoplay check disabled (test/browser/cdp.mjs),
# because click() cannot earn real user activation and most probes do not need
# it. This scenario is the exception: it proves what happens on a real browser,
# where starting audible playback from a background timer, with no gesture
# behind it, is refused — not a bug in this page, a restriction every browser
# enforces. The page has to say so, and one tap has to recover instantly.

echo
echo "== a Listener's browser blocks autoplay, then one tap starts it"

STALE_TAP_OUTPUT=$(mktemp)
run_probe "a Listener's browser refuses to autoplay when the Interpreter arrives" \
	"$STALE_TAP_CHANNEL" >"$STALE_TAP_OUTPUT" 2>&1 &
STALE_TAP_PID=$!

if poll_until 90 grep -q '^waitingForInterpreter=true$' "$STALE_TAP_OUTPUT"; then
	start_tone "$TONE-staletap" "$STALE_TAP_CHANNEL" 60
fi

wait "$STALE_TAP_PID"
docker rm -f "$TONE-staletap" >/dev/null 2>&1
STALE_TAP=$(cat "$STALE_TAP_OUTPUT")
rm -f "$STALE_TAP_OUTPUT"
printf '%s\n' "$STALE_TAP" | grep -v '^[a-zA-Z]*=' | sed 's/^/     | /'

assert_eq "a browser that refuses autoplay is told so, not left claiming it is playing" \
	"$(probe_value "$STALE_TAP" stateWhenLive)" "blocked"
assert_eq "nothing is actually sounding while blocked" \
	"$(probe_value "$STALE_TAP" playingWhenLive)" "false"
assert_eq "one tap on the offered button starts real playback, with no reconnect wait" \
	"$(probe_value "$STALE_TAP" startedAfterTap)" "true"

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
