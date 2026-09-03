#!/usr/bin/env bash
# Assertion helpers shared by the test scripts.
#
# There is deliberately no test framework here. The project's established
# verification is a curl against the HLS endpoint through Caddy, and these
# helpers are that same check with a pass/fail counter around it.

TESTS_RUN=0
TESTS_FAILED=0

# The media server image, read from docker-compose.yml so a test can never
# assert against a different image from the one production runs.
mediamtx_image() {
	sed -n 's/^ *image: *\(bluenviron\/mediamtx.*\)$/\1/p' "$ROOT/docker-compose.yml" | head -n 1
}

_pass() {
	TESTS_RUN=$((TESTS_RUN + 1))
	printf '  ok   %s\n' "$1"
}

_fail() {
	TESTS_RUN=$((TESTS_RUN + 1))
	TESTS_FAILED=$((TESTS_FAILED + 1))
	printf '  FAIL %s\n' "$1"
	if [ -n "${2:-}" ]; then
		printf '       %s\n' "$2"
	fi
}

# assert_contains <name> <haystack> <needle>
assert_contains() {
	case "$2" in
	*"$3"*) _pass "$1" ;;
	*) _fail "$1" "expected to find: $3" ;;
	esac
}

# assert_not_contains <name> <haystack> <needle>
assert_not_contains() {
	case "$2" in
	*"$3"*) _fail "$1" "expected NOT to find: $3" ;;
	*) _pass "$1" ;;
	esac
}

# assert_eq <name> <actual> <expected>
assert_eq() {
	if [ "$2" = "$3" ]; then
		_pass "$1"
	else
		_fail "$1" "expected '$3', got '$2'"
	fi
}

# poll_until <seconds> <command> [args...]
#
# Runs the command once a second until it succeeds, or the seconds run out.
# Returns 0 if it succeeded, 1 if it never did.
#
# Every wait in these tests is a wait for the server to catch up, never a fixed
# delay: a publisher is accepted before its playlist exists, and a stopped
# publisher holds its Channel until the session times out. Sleeping a guessed
# number of seconds instead would either race the server or waste the
# difference on every run.
poll_until() {
	local seconds="$1"
	shift
	local _attempt
	for _attempt in $(seq "$seconds"); do
		if "$@"; then return 0; fi
		sleep 1
	done
	return 1
}

# assert_http_status <name> <url> <expected-status>
assert_http_status() {
	local actual
	actual=$(curl -sL -o /dev/null -w '%{http_code}' --max-time 10 "$2" || echo 000)
	assert_eq "$1" "$actual" "$3"
}

summary() {
	printf '\n%s: %d run, %d failed\n' "$1" "$TESTS_RUN" "$TESTS_FAILED"
	[ "$TESTS_FAILED" -eq 0 ]
}
