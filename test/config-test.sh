#!/usr/bin/env bash
# Configuration tests.
#
# MediaMTX exits immediately on a bad config and logs exactly which listeners
# came up, so running the server against the config file is both the lint and
# the assertion that the intended listeners exist. This is the check CLAUDE.md
# already documents, with assertions around it.

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
# shellcheck source=test/lib.sh
. "$ROOT/test/lib.sh"

IMAGE=$(mediamtx_image)

echo "== validating mediamtx.yml against $IMAGE"

# The server runs until killed, so give it a moment and then stop it. A bad
# config exits on its own well inside that window.
LOG=$(docker run --rm --name mediastreaming-config-test \
	-v "$ROOT/mediamtx.yml:/mediamtx.yml:ro" "$IMAGE" 2>&1 &
	sleep 4
	docker stop -t 1 mediastreaming-config-test >/dev/null 2>&1
	wait)

echo "$LOG" | sed 's/^/     | /'
echo

assert_contains "the configuration loads" "$LOG" "configuration loaded from /mediamtx.yml"
assert_contains "the HLS listener comes up, so Listeners can play" "$LOG" "[HLS] started with listener"
assert_contains "the WebRTC listeners come up, so Interpreters can publish" "$LOG" "[WebRTC] started with listeners"
assert_contains "the internal RTSP listener comes up, so the transcode has an input" \
	"$LOG" "[RTSP] started with listeners on :8554 (TCP/RTSP)"

# RTSP is restricted to TCP. Its UDP transport would open an RTP and an RTCP
# listener as well, for a reader that runs inside this same container.
assert_not_contains "RTSP opens no UDP listeners" "$LOG" "(UDP/RTP)"
assert_not_contains "RTSP opens no RTCP listener" "$LOG" "(UDP/RTCP)"

echo
echo "== checking the media server can run a transcode"

# The transcode runs inside MediaMTX, so ffmpeg must be on its PATH, and must
# be able to decode what Interpreters publish and encode what iPhones play.
FFMPEG=$(docker run --rm --entrypoint sh "$IMAGE" -c \
	'ffmpeg -hide_banner -decoders 2>/dev/null | grep -w libopus; ffmpeg -hide_banner -encoders 2>/dev/null | grep -w aac' 2>&1)

assert_contains "the image carries an ffmpeg that decodes Opus" "$FFMPEG" "libopus"
assert_contains "the image carries an ffmpeg that encodes AAC" "$FFMPEG" "aac"

summary "config-test"
