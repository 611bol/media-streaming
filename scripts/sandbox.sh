#!/usr/bin/env bash
# Starts or deletes the local Authentik sandbox (test/docker-compose.authentik.yml).
#
#   scripts/sandbox.sh up     start the sandbox, or apply an edited blueprint
#   scripts/sandbox.sh down   stop it and delete its data
set -euo pipefail

cd "$(dirname "$0")/.."

compose() {
	docker compose --project-directory . --env-file test/test.env -f test/docker-compose.authentik.yml "$@"
}

case "${1:-}" in
up)
	compose run --rm sandbox || {
		compose logs --no-log-prefix --tail 30 authentik-blueprint
		exit 1
	}
	;;
down)
	compose --profile sandbox down -v
	;;
*)
	echo "usage: $0 up|down" >&2
	exit 2
	;;
esac
