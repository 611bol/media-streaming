#!/bin/sh
# Server CPU and memory during an on-site load test (issue #30).
#
# Run this ON THE SERVER, in its own terminal, while
# scripts/simulate-listeners.ts runs on a different, wired computer. It
# samples every few seconds until Ctrl-C, writes every sample to a CSV file,
# and prints the peak and mean of each column when it stops.
#
#   sh scripts/server-stats.sh [interval-seconds] [output.csv]
#
# Columns:
#   time         ISO-8601, UTC
#   container    a container on this host. docker stats samples every
#                running container on the host, not only this stack's, so
#                read the mediamtx and caddy rows. The transcode's ffmpeg runs
#                inside the mediamtx container, so its CPU is counted there.
#   cpu_percent  docker stats CPU%. 100 means one full core.
#   mem_mib      the container's memory use, in MiB
#   host_load1   the host's 1-minute load average
#   host_mem_used_mib  the host's used memory, in MiB (Linux only, else empty)
#
# It reads only the operating system's own counters. It records nothing about
# who is connected, and it never runs on its own: stop it when the run ends.

set -eu

INTERVAL=${1:-5}
OUT=${2:-server-stats-$(date -u +%Y%m%dT%H%M%SZ).csv}

echo "time,container,cpu_percent,mem_mib,host_load1,host_mem_used_mib" >"$OUT"

summarise() {
	echo
	echo "samples written to $OUT"
	awk -F, 'NR > 1 {
		n[$2]++; cpu[$2] += $3; mem[$2] += $4
		if ($3 > cpuMax[$2]) cpuMax[$2] = $3
		if ($4 > memMax[$2]) memMax[$2] = $4
		if ($5 > loadMax) loadMax = $5
		if ($6 != "" && $6 > hostMemMax) hostMemMax = $6
	}
	END {
		printf "%-20s %10s %10s %12s %12s\n", "container", "cpu% mean", "cpu% peak", "MiB mean", "MiB peak"
		for (c in n) printf "%-20s %10.1f %10.1f %12.1f %12.1f\n", c, cpu[c] / n[c], cpuMax[c], mem[c] / n[c], memMax[c]
		printf "host load1 peak: %s\n", loadMax
		if (hostMemMax != "") printf "host used memory peak: %s MiB\n", hostMemMax
	}' "$OUT"
	exit 0
}
trap summarise INT TERM

# MemUsage looks like "41.2MiB / 7.6GiB". Convert the first figure to MiB.
to_mib() {
	awk '{
		v = $1; u = v; gsub(/[0-9.]/, "", u); gsub(/[^0-9.]/, "", v)
		if (u == "KiB" || u == "kB") v /= 1024
		else if (u == "GiB" || u == "GB") v *= 1024
		else if (u == "B") v /= 1048576
		printf "%.1f", v
	}'
}

echo "sampling every ${INTERVAL}s into $OUT; press Ctrl-C to stop and summarise"
while :; do
	now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	# Linux prints "load average: 0.10, 0.20, 0.30"; macOS uses spaces.
	load=$(uptime | sed 's/.*load average[s]*: *//' | tr ',' ' ' | awk '{ print $1 }')
	hostmem=""
	if command -v free >/dev/null 2>&1; then
		hostmem=$(free -m | awk '/^Mem:/ { print $3 }')
	fi
	docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' |
		while IFS='|' read -r name cpu mem; do
			echo "$now,$name,$(echo "$cpu" | tr -d '%'),$(echo "$mem" | to_mib),$load,$hostmem" >>"$OUT"
		done
	sleep "$INTERVAL"
done
