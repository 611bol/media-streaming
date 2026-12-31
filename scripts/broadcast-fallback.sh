#!/usr/bin/env bash
# The Broadcast Page's emergency password, for when Interpreters cannot sign in
# because Authentik, Microsoft or the internet is down (ADR 0008).
#
# Run this ON THE SERVER. It needs no internet.
#
#   scripts/broadcast-fallback.sh on       make a new password and print it once
#   scripts/broadcast-fallback.sh off      go back to the normal sign-in
#   scripts/broadcast-fallback.sh status   print the active mode: oauth2 or password
#
# `on` while the fallback is already on replaces the password. The old one stops.
#
# Only a bcrypt hash of the password goes into .env. A lost password cannot be
# read back: run `on` again.
#
# `on` and `off` recreate Caddy, so Listeners lose a few seconds of audio while
# their phones retry. An Interpreter who is Live stays Live.
#
# Another stack: `--env-file FILE` replaces .env, and every other argument after
# the command goes to `docker compose` as it is (-p, -f). Relative paths start
# at the repository root.
set -euo pipefail

usage() {
	echo "usage: $0 on|off|status [--env-file FILE] [docker compose options]" >&2
	exit 2
}

fail() {
	echo "$0: $*" >&2
	exit 1
}

[ $# -ge 1 ] || usage
COMMAND=$1
shift

cd "$(dirname "$0")/.."

ENV_FILE=.env
OPTIONS=()
while [ $# -gt 0 ]; do
	case $1 in
	--env-file)
		[ $# -ge 2 ] || usage
		ENV_FILE=$2
		shift 2
		;;
	*)
		OPTIONS+=("$1")
		shift
		;;
	esac
done
[ -f "$ENV_FILE" ] || fail "$ENV_FILE does not exist"

# Docker Compose prefers an exported value to the one in the file.
unset BROADCAST_AUTH BROADCAST_FALLBACK_HASH

compose() {
	# The odd expansion is for bash 3.2, which calls an empty array unset.
	docker compose --env-file "$ENV_FILE" ${OPTIONS[@]+"${OPTIONS[@]}"} "$@"
}

# Script-scoped so the EXIT trap can clean up under `set -u` in bash 5.2 as
# well as macOS bash 3.2 (`local` variables fall out of scope before EXIT runs
# when `set -e` aborts a function in bash 5.2).
TMP_ENV=""
cleanup_tmp() {
	[ -z "$TMP_ENV" ] || rm -f "$TMP_ENV"
}
trap cleanup_tmp EXIT

# set_mode MODE HASH
#
# Writes both keys in one step, so .env never holds one without the other. The
# copy keeps the file's permissions. Single quotes stop Docker Compose from
# reading each `$` in the hash as the start of a variable.
set_mode() {
	local file quoted=""
	[ -z "$2" ] || quoted="'$2'"
	file=$(readlink -f "$ENV_FILE")
	TMP_ENV=$(mktemp "$file.XXXXXX")
	cp -p "$file" "$TMP_ENV"
	awk -v mode="$1" -v hash="$quoted" '
		function put(key, value) {
			if (!done[key]++) print key "=" value
		}
		/^[ \t]*(export[ \t]+)?BROADCAST_AUTH[ \t]*=/ { put("BROADCAST_AUTH", mode); next }
		/^[ \t]*(export[ \t]+)?BROADCAST_FALLBACK_HASH[ \t]*=/ { put("BROADCAST_FALLBACK_HASH", hash); next }
		{ print }
		END {
			put("BROADCAST_AUTH", mode)
			put("BROADCAST_FALLBACK_HASH", hash)
		}
	' "$file" >"$TMP_ENV"
	mv -f "$TMP_ENV" "$file"
	TMP_ENV=""
}

# Recreates Caddy and nothing else, and waits until it answers. `--no-deps`
# matters: oauth2-proxy cannot start in the outage this script is for.
recreate_caddy() {
	compose up -d --no-deps --force-recreate caddy >&2 || return 1
	local attempt
	for attempt in $(seq 30); do
		if compose exec -T caddy wget -q -O /dev/null http://127.0.0.1:8080/channels.json 2>/dev/null; then
			return 0
		fi
		sleep 1
	done
	return 1
}

case $COMMAND in
on)
	# 16 characters out of 31, which is 79 bits. None of them look alike (no
	# 0/o, 1/l/i), because people read this aloud and type it.
	password=$(head -c 2048 /dev/urandom | LC_ALL=C tr -dc 'a-hjkmnp-z2-9' | cut -c1-16)
	[ ${#password} -eq 16 ] || fail "could not make a password; nothing changed"
	password="${password:0:4}-${password:4:4}-${password:8:4}-${password:12:4}"

	# Caddy's own image makes the hash, so the server needs no other tool. The
	# password goes in on stdin, because arguments show in the process list.
	hash=$(printf '%s\n' "$password" | compose run --rm --no-deps -T caddy caddy hash-password --algorithm bcrypt) ||
		fail "could not hash the password; nothing changed"
	[[ $hash =~ ^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$ ]] || fail "Caddy gave no bcrypt hash; nothing changed"

	set_mode password "$hash"
	recreate_caddy || fail "the fallback is on in $ENV_FILE, but Caddy does not answer. Look at 'docker compose logs caddy', then run 'on' again for a new password."
	echo "The fallback is ON. Give these to the Interpreters. The password is not shown again."
	echo "Username: interpreter"
	echo "Password: $password"
	echo "When the normal sign-in works again, run: $0 off"
	;;
off)
	set_mode oauth2 ""
	recreate_caddy || fail "the fallback is off in $ENV_FILE, but Caddy does not answer. Look at 'docker compose logs caddy', then run 'off' again."
	echo "The fallback is OFF. The password no longer works. Interpreters sign in as usual."
	;;
status)
	# What the running Caddy uses, not what .env asks for.
	compose exec -T caddy printenv BROADCAST_AUTH ||
		fail "Caddy is not running, so neither page is served. Look at 'docker compose logs caddy'."
	;;
*)
	usage
	;;
esac
