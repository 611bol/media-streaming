# Load test: the server under 50, 100, and 300 concurrent Listeners

**Issue:** #30 (part of #37)
**Status:** the tools are built and the small automated pass runs in `bun test`. The
on-site measurement is **not done yet**. A person must run it on the real server.

## Why

MediaMTX publishes no CPU cost for each session. The ~50-Listener planning number is
bandwidth arithmetic, not a measurement. Nobody has measured what the Opus → AAC
transcode and LL-HLS for many Listeners cost on the church's own server. This run
answers that question with the server's own CPU and memory counters.

It measures the **server only**. It does not measure the church's Wi-Fi. It does not
measure playback quality on a phone (buffering, join time, drift).

## The tools

| File | Runs on | Does |
|---|---|---|
| `scripts/simulate-listeners.ts` | a wired computer, not the server | Simulates N Listeners. Each one fetches the master playlist, the variant playlist, the init segment, then loops on blocking playlist reloads and parts, as an LL-HLS player does. No browser, no audio decode. |
| `scripts/server-stats.sh` | the server | Samples `docker stats` (CPU and memory per container) and the host load every few seconds into a CSV. Prints mean and peak on Ctrl-C. |

The transcode's ffmpeg runs inside the `mediamtx` container. So the `mediamtx` row of
`server-stats.sh` includes the transcode. The `caddy` row is the HTTP serving in front.

`test/stack.test.ts` ("many Listeners at once") runs the same simulator with 20 Listeners
for 10 seconds against the test stack. It is a regression check: every request must get
a 2xx answer, and every Listener must receive audio. It does not give a capacity number,
because the test stack runs on a developer's machine, not on the server.

### Privacy

Neither tool reports or stores anything about real Listeners. The simulator's Listener
count is the number you give it. Nothing runs on its own: stop both tools when the run
ends. Do not leave `server-stats.sh` running as a monitor (ADR 0001).

## Before the run

1. Choose a time with no service. The run loads the real server.
2. Connect a computer to the server's network with a **cable**. Do not use Wi-Fi. Wi-Fi
   would measure the access point, not the server.
3. Install Bun on that computer, at the version in `.bun-version`. Clone this repository.
4. Find the server's LAN address. It is `LAN_IP` in the server's `.env`.
5. On the wired computer, make sure the Listen Page answers:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' http://<LAN_IP>:8080/channels.json
   ```

   Expect `200`.
6. On the wired computer, raise the open-file limit. 300 Listeners hold about 300
   connections:

   ```sh
   ulimit -n 4096
   ```

## Make a Channel Live

The transcode starts only when a Channel is Live. So one Channel must be Live for the
whole run. Use one of these:

- An Interpreter on the Broadcast Page, on `mandarin`, unmuted, with some sound.
- The ffmpeg test tone, run **on the server itself** over the private compose network
  (`:8443` now requires a sign-in, so ffmpeg does not publish through Caddy):

  ```sh
  docker run --rm --network media-streaming_default --entrypoint ffmpeg \
    bluenviron/mediamtx:1-ffmpeg -re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
    -ac 2 -c:a libopus -b:a 32k -t 3600 -f whip "http://mediamtx:8889/mandarin/whip"
  ```

Make sure the AAC encoding answers before you start. Expect `200`:

```sh
curl -sL -o /dev/null -w '%{http_code}\n' http://<LAN_IP>:8080/hls/mandarin-aac/index.m3u8
```

## The run

Do these steps for 50, then 100, then 300 Listeners. Wait one minute between runs, so the
server is idle at the start of each one.

1. On the server, start the sampler. Give the file a name with the Listener count:

   ```sh
   sh scripts/server-stats.sh 5 stats-50.csv
   ```

2. Let it sample for 30 seconds with no load. This is the baseline: one Live Channel, one
   transcode, no Listeners. If the test tone runs on the server itself, its ffmpeg is load
   on the measured server too. So the baseline row includes the test tone's load, and so
   does every other row.
3. On the wired computer, start the simulator:

   ```sh
   BUN_CONFIG_MAX_HTTP_REQUESTS=1024 bun scripts/simulate-listeners.ts \
     --url http://<LAN_IP>:8080 --listeners 50 --seconds 300 --ramp 30 | tee sim-50.txt
   ```

   `BUN_CONFIG_MAX_HTTP_REQUESTS` lets Bun hold more than 256 requests open at once. Each
   Listener holds about one, so 300 Listeners need it.
4. Wait for the simulator to stop (about 330 seconds). It prints a summary.
5. On the server, press Ctrl-C on the sampler. It prints the mean and peak per container.
6. Write both summaries in the results table below.

Options of the simulator:

| Option | Default | Meaning |
|---|---|---|
| `--url` | required | The Listen origin, `http://<LAN_IP>:8080`. |
| `--listeners` | required | How many simulated Listeners. |
| `--channel` | `mandarin` | The Channel. Its `-aac` encoding is played, as every Listener plays it (ADR 0006). |
| `--seconds` | `300` | How long each Listener listens. |
| `--ramp` | `30` | Listeners start spread over this many seconds, as a congregation joins. |
| `--json` | off | Print the full report as JSON instead of the summary. |

The simulator exits with `0` when every request got a 2xx answer, and `1` when one did
not. A failure line names the Listener number, the request kind, the status (or
`no answer` after 10 seconds), and the path.

### Optional: all six Channels Live

A service can have six Channels Live, which is six transcodes. To measure that, make all
six Channels Live, and run the simulator once for each Channel at the same time, with the
Listeners divided between them. Record it as a separate row.

## Results

Fill this in on site. Do not tick #30's acceptance criteria until these rows hold real
numbers.

Server hardware (CPU model, cores, RAM): ________________
Operating system and Docker version: ________________
Date and who ran it: ________________
Live Channels during the run: ________________

| Listeners | failures | Listeners with no audio | traffic per Listener (kbit/s) | playlist reload p95 (ms) | `mediamtx` CPU% mean / peak | `mediamtx` MiB peak | `caddy` CPU% mean / peak | `caddy` MiB peak | host load1 peak |
|---|---|---|---|---|---|---|---|---|---|
| 0 (baseline) | — | — | — | — | | | | | |
| 50 | | | | | | | | | |
| 100 | | | | | | | | | |
| 300 | | | | | | | | | |

`docker stats` shows 100% as one full core. Write the number as it prints.

Notes (anything unusual: a failure, a stall, a container restart):

## What the test stack showed (not a capacity number)

On a developer's Mac, against the Docker test stack, with one Channel Live:

| Listeners | seconds | requests | failures | traffic per Listener | playlist reload p50 / p95 |
|---|---|---|---|---|---|
| 20 | 10 | 764 | 0 | 91 kbit/s | 735 / 887 ms |
| 200 | 20 | 13 444 | 0 | 81 kbit/s | 744 / 916 ms |

The playlist reload time is mostly the wait for the next part (`hlsPartDuration` is
0.8 s), not slowness. A blocking reload answers when the next part exists.

The traffic per Listener is about 80 to 90 kbit/s. These two rows divided each Listener's
bytes by the whole run, ramp included, so they are slightly low. The simulator now divides
by each Listener's own listening time. That is more than the ~53 kbit/s in
`CLAUDE.md`, which was measured on the Opus encoding at 32 kbit/s. Every Listener now
plays AAC at 64 kbit/s (ADR 0006). Use the on-site number to correct the budget.

## Run it again after the latency work

A shorter `hlsPartDuration` gives each Listener more playlist and part requests each
second. After the latency work in #37 changes it, do the 300-Listener run again and add a
row with the new value.
