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
LISTEN=http://localhost:18080
TONE=mediastreaming-test-tone

cleanup() {
	docker rm -f "$TONE" >/dev/null 2>&1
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

for _ in $(seq 30); do
	if curl -sf -o /dev/null --max-time 2 "$LISTEN/channels.json"; then break; fi
	sleep 1
done

# --- with nobody publishing --------------------------------------------

echo
echo "== with no Interpreter publishing"

assert_http_status "an idle Channel is 404, so the Listen Page can say 'not broadcasting'" \
	"$LISTEN/hls/$CHANNEL/index.m3u8" 404

CHANNEL_COUNT=$(curl -s --max-time 5 "$LISTEN/channels.json" | grep -o '"id"' | wc -l | tr -d ' ')
assert_eq "the Channel List still offers six Channels" "$CHANNEL_COUNT" "6"

# The RTSP listener is internal. Nothing on the host or the LAN may reach it.
PUBLISHED=$("${COMPOSE[@]}" port mediamtx 8554 2>/dev/null)
assert_eq "the RTSP port is published nowhere" "$PUBLISHED" ""

if nc -z -w 2 127.0.0.1 8554 >/dev/null 2>&1; then
	_fail "the RTSP port does not answer on the host" "127.0.0.1:8554 accepted a connection"
else
	_pass "the RTSP port does not answer on the host"
fi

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
LIVE=no
for _ in $(seq 40); do
	if curl -sfL --max-time 3 "$LISTEN/hls/$CHANNEL/index.m3u8" | grep -q '#EXTM3U'; then
		LIVE=yes
		break
	fi
	sleep 1
done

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

summary "stack-test"
