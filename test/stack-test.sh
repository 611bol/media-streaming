#!/usr/bin/env bash
# Acceptance tests for the running stack.
#
# The Listener-facing seam is the HLS endpoint through Caddy, exactly as a
# Listener reaches it. Everything a Listener or an Interpreter can observe is
# asserted there and nowhere else: an HTTP status, a codec in a playlist.
# Nothing here asserts how MediaMTX is configured internally, so the
# configuration stays free to change.
#
# The reachability checks are the exception, and they are deliberate. Two of
# this ticket's acceptance criteria are about a port rather than about audio:
# the internal RTSP listener must exist, and it must be reachable only from
# the private compose network. Neither is observable at the HLS seam, because
# the point of them is that they are not.

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
# shellcheck source=test/lib.sh
. "$ROOT/test/lib.sh"

PROJECT=mediastreaming-test
NETWORK="${PROJECT}_default"
COMPOSE=(docker compose -p "$PROJECT" -f docker-compose.yml -f test/docker-compose.test.yml)
FFMPEG_IMAGE=$(mediamtx_image)
CHANNEL=mandarin
# The AAC encoding of that same Channel. Not a Channel of its own: it carries
# the same translation, it is absent from the Channel List, and a Listener
# never chooses it by name.
AAC=mandarin-aac
# The other five Channels. `mandarin` above proves the full chain end to
# end; these prove every other Channel gets the same working AAC encoding,
# without repeating the full-chain checks six times over.
OTHER_CHANNELS="cantonese english tagalog indonesian japanese"
# A name that is not one of the six. It must never be publishable.
BOGUS_CHANNEL=notalanguage
LISTEN=http://localhost:18080
TONE=mediastreaming-test-tone
# The media server container, named by the test overlay. Two checks below
# have to look inside it.
SERVER=mediamtx-test

# How many transcode processes the media server is running. The transcode is
# a process with a lifetime, and two of this ticket's acceptance criteria are
# about that lifetime rather than about audio, so they are not observable at
# the Listener seam. This is the same exception the RTSP checks below make.
transcodes_running() {
	docker exec "$SERVER" ps 2>/dev/null | grep -c '[f]fmpeg' | tr -d ' '
}

# The conditions the waits below are waiting for, named so that a wait reads as
# the thing it is waiting for rather than as a loop.
served_playlist() {
	curl -sfL --max-time 3 "$1" | grep -q '#EXTM3U'
}

answers_404() {
	[ "$(curl -sL -o /dev/null -w '%{http_code}' --max-time 3 "$1")" = 404 ]
}

no_transcode_running() {
	[ "$(transcodes_running)" = "0" ]
}

cleanup() {
	docker rm -f "$TONE" >/dev/null 2>&1
	local _ch
	for _ch in $OTHER_CHANNELS; do
		docker rm -f "mediastreaming-test-tone-$_ch" >/dev/null 2>&1
	done
	"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
}
trap cleanup EXIT

# --- bring the stack up ------------------------------------------------

echo "== starting the stack"
if ! "${COMPOSE[@]}" up -d >/dev/null 2>&1; then
	echo "could not start the stack; is another copy already using :8080?" >&2
	"${COMPOSE[@]}" up -d
	exit 1
fi

poll_until 30 curl -sf -o /dev/null --max-time 2 "$LISTEN/channels.json"

# --- with nobody publishing --------------------------------------------

echo
echo "== with no Interpreter publishing"

assert_http_status "an idle Channel is 404, so the Listen Page can say 'not broadcasting'" \
	"$LISTEN/hls/$CHANNEL/index.m3u8" 404

CHANNEL_COUNT=$(curl -s --max-time 5 "$LISTEN/channels.json" | grep -o '"id"' | wc -l | tr -d ' ')
assert_eq "the Channel List still offers six Channels" "$CHANNEL_COUNT" "6"

# The transcode is publisher-driven, so with no Interpreter it must not exist.
# A process left running between services burns CPU for an audience of nobody.
assert_eq "no transcode runs while no Interpreter is Live" "$(transcodes_running)" "0"

# The RTSP listener is internal. Nothing on the host or the LAN may reach it.
PUBLISHED=$("${COMPOSE[@]}" port mediamtx 8554 2>/dev/null)
assert_eq "the RTSP port is published nowhere" "$PUBLISHED" ""

if nc -z -w 2 127.0.0.1 8554 >/dev/null 2>&1; then
	_fail "the RTSP port does not answer on the host" "127.0.0.1:8554 accepted a connection"
else
	_pass "the RTSP port does not answer on the host"
fi

# A Channel name outside the enumeration must fail loudly, not create a
# phantom Channel nobody is listening to. There is deliberately no
# `all_others` catch-all in mediamtx.yml for exactly this reason. Publish
# straight to the media server's WHIP port from inside the container, over
# loopback, the same way `path_config` below reaches the control API.
BOGUS_OUT=$(docker exec "$SERVER" wget -qO- --header='Content-Type: application/sdp' \
	--post-data='v=0' "http://127.0.0.1:8889/$BOGUS_CHANNEL/whip" 2>&1)
BOGUS_EXIT=$?
if [ "$BOGUS_EXIT" -ne 0 ]; then
	_pass "a Channel name outside the enumeration cannot be published to"
else
	_fail "a Channel name outside the enumeration cannot be published to" \
		"the WHIP POST to /$BOGUS_CHANNEL/whip succeeded: $BOGUS_OUT"
fi

# An unconfigured path is not merely idle, so MediaMTX answers with an error
# rather than the 404 an idle-but-real Channel gets (the same distinction the
# "encoding of the encoding" check below makes). Assert on the body, not the
# status: what matters is that no playlist ever comes back.
BOGUS_BODY=$(curl -sL --max-time 10 "$LISTEN/hls/$BOGUS_CHANNEL/index.m3u8")
assert_not_contains "a Channel name outside the enumeration serves no playlist" \
	"$BOGUS_BODY" "#EXTM3U"

# --- with a Channel Live ------------------------------------------------

echo
echo "== with a Channel Live"

docker run --rm -d --name "$TONE" --network "$NETWORK" --entrypoint ffmpeg "$FFMPEG_IMAGE" \
	-re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
	-ac 2 -c:a libopus -b:a 32k -t 180 \
	-f whip "http://mediamtx:8889/$CHANNEL/whip" >/dev/null 2>&1

# Wait for the master playlist itself, not merely for a response. MediaMTX
# answers the moment a publisher connects, with a cookie redirect, well before
# the muxer has written a segment. Polling the status alone races that.
LIVE=yes
poll_until 40 served_playlist "$LISTEN/hls/$CHANNEL/index.m3u8" || LIVE=no

# A test tone that never goes Live makes every assertion below fail for the
# same uninformative reason, so say so once and show what the publisher did.
if [ "$LIVE" = no ]; then
	echo "  the test tone never went Live. Publisher output:" >&2
	docker logs "$TONE" 2>&1 | tail -n 15 >&2
fi

MASTER=$(curl -sL --max-time 10 "$LISTEN/hls/$CHANNEL/index.m3u8")
assert_contains "a Live Channel serves a master playlist" "$MASTER" "#EXTM3U"
assert_contains "the Channel is still Opus, unchanged by this work" "$MASTER" 'opus'

VARIANT=$(printf '%s\n' "$MASTER" | tr -d '\r' | grep -v '^#' | grep -v '^$' | tail -n 1)
if [ -z "$VARIANT" ]; then
	_fail "the variant playlist is fetchable" "the master playlist named no variant"
	_fail "the initialisation segment is fetchable, so the muxer produced real output" \
		"the master playlist named no variant"
else
	assert_http_status "the variant playlist is fetchable" \
		"$LISTEN/hls/$CHANNEL/$VARIANT" 200

	INIT=$(curl -sL --max-time 10 "$LISTEN/hls/$CHANNEL/$VARIANT" |
		sed -n 's/.*#EXT-X-MAP:URI="\([^"]*\)".*/\1/p' | head -n 1)
	if [ -z "$INIT" ]; then
		_fail "the initialisation segment is fetchable, so the muxer produced real output" \
			"the variant playlist named no initialisation segment"
	else
		assert_http_status "the initialisation segment is fetchable, so the muxer produced real output" \
			"$LISTEN/hls/$CHANNEL/$INIT" 200
	fi
fi

# --- the AAC encoding of that same Channel ------------------------------
#
# The Channel is Opus, and Apple's HLS cannot decode Opus, so iPhone Listeners
# hear silence. The server therefore encodes the Live Channel a second time as
# AAC. Everything below is asserted at the Listener seam, because that is where
# an iPhone meets it.

# The transcode starts when the Channel becomes available, so its playlist
# appears a little after the Channel's own. Poll for the playlist itself, for
# the same reason the Opus poll above does.
poll_until 40 served_playlist "$LISTEN/hls/$AAC/index.m3u8"

AAC_MASTER=$(curl -sL --max-time 20 "$LISTEN/hls/$AAC/index.m3u8")
assert_contains "the AAC encoding serves a master playlist" "$AAC_MASTER" "#EXTM3U"
assert_contains "the AAC encoding declares AAC-LC, which an iPhone can decode" \
	"$AAC_MASTER" "mp4a.40.2"
assert_not_contains "the AAC encoding carries no Opus" "$AAC_MASTER" "opus"

AAC_VARIANT=$(printf '%s\n' "$AAC_MASTER" | tr -d '\r' | grep -v '^#' | grep -v '^$' | tail -n 1)
if [ -z "$AAC_VARIANT" ]; then
	_fail "the AAC variant playlist is fetchable" "the master playlist named no variant"
	_fail "the AAC initialisation segment is fetchable, so the muxer produced real output" \
		"the master playlist named no variant"
else
	assert_http_status "the AAC variant playlist is fetchable" \
		"$LISTEN/hls/$AAC/$AAC_VARIANT" 200

	AAC_INIT=$(curl -sL --max-time 10 "$LISTEN/hls/$AAC/$AAC_VARIANT" |
		sed -n 's/.*#EXT-X-MAP:URI="\([^"]*\)".*/\1/p' | head -n 1)
	if [ -z "$AAC_INIT" ]; then
		_fail "the AAC initialisation segment is fetchable, so the muxer produced real output" \
			"the variant playlist named no initialisation segment"
	else
		assert_http_status "the AAC initialisation segment is fetchable, so the muxer produced real output" \
			"$LISTEN/hls/$AAC/$AAC_INIT" 200
	fi
fi

# Exactly one. The trigger that starts the transcode is attached to the
# Channel and to nothing else. Were it attached globally, or by a pattern, the
# AAC path becoming available would start a transcode of the AAC path, whose
# output would start another, without end.
assert_eq "exactly one transcode runs, so nothing transcodes its own output" \
	"$(transcodes_running)" "1"

# The same fact from the outside: an encoding of the encoding does not exist.
# Its path is not configured at all, which MediaMTX answers with an error
# rather than the 404 an idle Channel gets, so assert on the body instead of
# the status: what matters is that no playlist comes back.
RECURSED=$(curl -sL --max-time 10 "$LISTEN/hls/$AAC-aac/index.m3u8")
assert_not_contains "an encoding of the encoding is not served" "$RECURSED" "#EXTM3U"

# The internal RTSP listener has to be present and carrying a Live Channel,
# and has to stay unreachable from anywhere else. Reading it from a container
# on the compose network is the only way to observe that pair of facts.
PROBE=$(docker run --rm --network "$NETWORK" --entrypoint ffprobe "$FFMPEG_IMAGE" \
	-v error -rtsp_transport tcp -show_entries stream=codec_name -of csv=p=0 \
	"rtsp://mediamtx:8554/$CHANNEL" 2>&1)
assert_contains "a Live Channel is readable over RTSP from inside the private network" \
	"$PROBE" "opus"

# ... and not from outside it. This is the half that matters: the media
# server must stay unreachable to everything except Caddy and its own
# processes, and this change added a port.
PROBE_HOST=$(docker run --rm --entrypoint ffprobe "$FFMPEG_IMAGE" \
	-v error -rtsp_transport tcp -rw_timeout 5000000 \
	-show_entries stream=codec_name -of csv=p=0 \
	"rtsp://host.docker.internal:8554/$CHANNEL" 2>&1)
assert_not_contains "a Live Channel is NOT readable over RTSP from off the private network" \
	"$PROBE_HOST" "opus"

# --- publisher override, by path role -----------------------------------
#
# The two roles want opposite answers, and getting them the wrong way round is
# silent. On a Channel the second publisher is a person, so refusing them
# keeps a Live Interpreter from being cut off mid-sentence. On the AAC path
# the second publisher is the transcode restarting against its own stale
# session, so refusing it would leave the Interpreter Live while every
# Listener heard silence.
#
# Asserted against the running server's effective configuration, over the
# control API from inside the container. That is one step short of proving the
# behaviour, which has a ticket of its own; this catches the two values being
# swapped.
path_config() {
	docker exec "$SERVER" wget -qO- "http://127.0.0.1:9997/v3/config/paths/get/$1" 2>/dev/null
}

# The ingest side is configured as one regular-expression path, not six
# literal ones (see mediamtx.yml), so `config/paths/get` has to be asked for
# by that pattern — the config key — rather than by a Channel name like
# "mandarin", which is not itself a key and 404s.
INGEST_PATTERN='~^(mandarin|cantonese|english|tagalog|indonesian|japanese)$'
INGEST_CONFIG=$(path_config "$INGEST_PATTERN")
AAC_CONFIG=$(path_config "$AAC")

assert_contains "an Interpreter cannot be displaced on their Channel" \
	"$INGEST_CONFIG" '"overridePublisher":false'
assert_contains "the transcode can retake its own AAC path after a restart" \
	"$AAC_CONFIG" '"overridePublisher":true'

# --- every other Channel also gets a working AAC encoding ---------------
#
# `mandarin` above proves the full chain: master playlist, codec, variant
# playlist, and a fetchable initialisation segment. Proving that six times
# over would triple this script's run time for no more confidence, so every
# other Channel proves its AAC master playlist declares AAC-LC and that the
# variant playlist it names is fetchable — enough to show each Channel's own
# transcode is running and producing real output, not just that one is.

echo
echo "== every other Channel also gets a working AAC encoding"

for ch in $OTHER_CHANNELS; do
	docker run --rm -d --name "mediastreaming-test-tone-$ch" --network "$NETWORK" --entrypoint ffmpeg "$FFMPEG_IMAGE" \
		-re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
		-ac 2 -c:a libopus -b:a 32k -t 120 \
		-f whip "http://mediamtx:8889/$ch/whip" >/dev/null 2>&1
done

for ch in $OTHER_CHANNELS; do
	poll_until 40 served_playlist "$LISTEN/hls/$ch-aac/index.m3u8"

	CH_MASTER=$(curl -sL --max-time 20 "$LISTEN/hls/$ch-aac/index.m3u8")
	assert_contains "the $ch Channel's AAC encoding declares AAC-LC, which an iPhone can decode" \
		"$CH_MASTER" "mp4a.40.2"

	CH_VARIANT=$(printf '%s\n' "$CH_MASTER" | tr -d '\r' | grep -v '^#' | grep -v '^$' | tail -n 1)
	if [ -z "$CH_VARIANT" ]; then
		_fail "the $ch Channel's AAC variant playlist is fetchable" "the master playlist named no variant"
	else
		assert_http_status "the $ch Channel's AAC variant playlist is fetchable" \
			"$LISTEN/hls/$ch-aac/$CH_VARIANT" 200
	fi
done

# --- after every Interpreter stops ---------------------------------------
#
# The transcode's lifetime is the Interpreter's, not a Listener's. When a
# Channel stops, the process it started must stop with it. All six Channels
# are Live at this point, so this is six transcodes winding down, not one.

echo
echo "== after every Interpreter stops"

docker stop -t 5 "$TONE" >/dev/null 2>&1
for ch in $OTHER_CHANNELS; do
	docker stop -t 5 "mediastreaming-test-tone-$ch" >/dev/null 2>&1
done

# The publishers are killed rather than asked to leave, so MediaMTX waits out
# the WebRTC session before each Channel goes away. Poll for that.
poll_until 60 answers_404 "$LISTEN/hls/$CHANNEL/index.m3u8"

assert_http_status "a stopped Channel is 404 again, so 'not broadcasting' still reads correctly" \
	"$LISTEN/hls/$CHANNEL/index.m3u8" 404

# Give the hooks a moment to reap the processes they started.
poll_until 20 no_transcode_running
assert_eq "every transcode stops with its Interpreter" "$(transcodes_running)" "0"

summary "stack-test"
