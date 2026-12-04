# LAN Translation Broadcast

Live translation audio for a church, on the building's own LAN. An Interpreter speaks a
translation into the Broadcast Page. Congregation members hear it on their phones through
the Listen Page. Nothing leaves the building, and nothing is stored between services.

Six Channels exist: Mandarin, Cantonese, English, Tagalog, Indonesian, and Japanese.

## Status

The infrastructure works end to end. **Both pages are built.**

- The Broadcast Page: an Interpreter opens it, picks an audio input, picks a Channel, and
  goes Live.
- The Listen Page: a Listener opens one plain-HTTP address, taps a language, and hears the
  translation.

Both pages are translated into all six languages.

⚠️ **The AAC remedy for iPhone is not yet confirmed on a real iPhone.** A Channel is Opus,
and Apple's HLS cannot decode Opus. The server encodes every Channel a second time as
Advanced Audio Coding (AAC). The Listen Page plays the AAC encoding on every device. The
browser tests prove that an AAC-capable browser plays it. Test on an iPhone in the building
before the first service. See `docs/issues/ios-opus-playback.md`, and `docs/adr/0006` for
why every Listener plays AAC.

## Architecture

Two long-running containers on one private Docker network. **Caddy is the only thing the
LAN can reach.** MediaMTX publishes no Hypertext Transfer Protocol (HTTP) port to the host.
A third container, `web-build`, builds the pages once and then exits.

```
Interpreter Mac ──WHIP/HTTPS──► Caddy :443 ──► mediamtx:8889   (signalling)
                └──DTLS-SRTP/UDP────────────────► host :8189      (media, direct)

Phone ──────────HTTPS─────────► Caddy :443 ──► mediamtx:8888   (LL-HLS)
```

WebRTC signalling is proxied. WebRTC media is not. Caddy speaks HTTP, and media is not
HTTP. So `8189/udp` is the one MediaMTX port published to the host.

| Port | Protocol | Who needs it |
|---|---|---|
| `443/tcp` | HTTPS | Listen Page at `/`, Interpreter Page at `/interpreter`, LL-HLS, and WHIP. |
| `8189/udp` | DTLS-SRTP | The three Interpreter Macs only. WebRTC media. |

Both pages and WHIP are reachable from any subnet allowed to connect to port 443.

MediaMTX also listens on `8554` for Real Time Streaming Protocol (RTSP) over TCP. It is
published nowhere. It is both the input and the output of the AAC transcode, which runs as
an ffmpeg process inside the MediaMTX container. See `docs/adr/0005`.

## Dependencies

Install Docker on the server. Local development also uses `mkcert`.

- **Docker** with Compose v2.24.4 or newer. The production and test overlays
  use `!override`.
- **`mkcert`**, to make a local HTTPS certificate. On Linux, install it from your
  package manager or from its releases page. On macOS, run `brew install mkcert`.

The containers carry everything else:

- `oven/bun:1` — the `web-build` service. It builds both pages with Vite, then exits.
- Caddy serves both pages and proxies to MediaMTX. Development uses `caddy:2-alpine`.
  Production builds the Cloudflare DNS module into Caddy using the `Dockerfile`.
- `bluenviron/mediamtx:1-ffmpeg` — the media server. The `-ffmpeg` variant is required,
  because the AAC transcode runs inside this container.

The server does not need Bun or Node.js. Docker runs the build. A machine that runs
`bun test` also needs Bun on the host. `.bun-version` pins the exact version.

## Set up a development environment

Use the base `docker-compose.yml` with a local certificate. Cloudflare credentials are
only needed for the production overlay.

1. Find the server's LAN Internet Protocol (IP) address. On Linux run `hostname -I`. On
   macOS run `ipconfig getifaddr en0`.
2. Create the HTTPS certificate for both pages:

   ```sh
   mkdir -p certs
   mkcert -install
   mkcert -cert-file certs/broadcast.crt -key-file certs/broadcast.key \
     192.168.1.50 localhost 127.0.0.1
   ```

   Use your own IP address in place of `192.168.1.50`. `certs/` is git-ignored, so every
   machine makes its own.
3. Start the stack. Pass your LAN IP address in `LAN_IP`:

   ```sh
   LAN_IP=192.168.1.50 docker compose up -d
   ```

   The first start pulls the images and builds the pages. This takes a few minutes.
4. Open the Listen Page at `https://localhost/` and the Interpreter Page at
   `https://localhost/interpreter`.

`web-build` mounts the source read-only and compiles it into `web_dist`. Caddy serves
the built output. To see a page edit, rebuild:

```sh
docker compose up -d --force-recreate web-build caddy
```

`Caddyfile` and `mediamtx.yml` are read at startup. After a change to `Caddyfile`, run
`docker compose restart caddy`. After a change to `mediamtx.yml`, run
`docker compose restart mediamtx`.

To type-check without Docker Compose, run `bun install` and then `bun run typecheck`.

## Verify the stack

Push a test tone, when you need a Live Channel but have no Interpreter. The WHIP muxer
rejects mono audio, so keep `-ac 2`:

```sh
docker run --rm --network media-streaming_default --entrypoint ffmpeg \
  bluenviron/mediamtx:1-ffmpeg -re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -ac 2 -c:a libopus -b:a 32k -t 30 -f whip "http://mediamtx:8889/mandarin/whip"
```

Then read the playlist. A 200 with `CODECS="opus"` proves the whole chain works:

```sh
curl -sL https://localhost/hls/mandarin/index.m3u8
```

Run the full suite. It validates the config, then exercises the stack end to end:

```sh
bun test
```

The Docker-backed tests publish HTTPS on loopback port `18443` and suffix
their container names. So they run beside a stack that is up for a service. `bun:test`
runs every file serially in one process, so they never contend for those ports — never run
this suite with `--shard`/`--parallel` (see CLAUDE.md's gotcha list).

Five files run, at five seams, all `bun:test`. `test/typecheck.test.ts` type-checks `web/`
and `test/`. `test/config.test.ts` runs the media server against `mediamtx.yml`.
`test/stack.test.ts` reads playlists through Caddy, as a phone does. `test/page.test.ts`
drives a real browser, over `Bun.WebView`, for whatever needs real audio decode.
`test/page-ui.test.ts` drives the same two pages over HappyDOM for everything else — see
`docs/adr/0007-bun-webview-and-happydom-for-the-browser-seam.md` for why the browser-driving
seam is two files. Every seam needs Bun on the host now (`.bun-version` pins the exact
version). The tests that start Caddy need `certs/`. `test/page.test.ts` also needs the
pinned browser image it starts once.

Validate a MediaMTX config change alone. The server exits at once on a bad config:

```sh
docker run --rm -v "$PWD/mediamtx.yml:/mediamtx.yml:ro" bluenviron/mediamtx:1-ffmpeg
```

## Deploy to production with Cloudflare DNS-01

Use a Linux or macOS server with Docker Compose and a static LAN IP. Choose a hostname
under a domain whose public DNS is managed by Cloudflare, such as `interpret.example.com`.

1. Configure LAN DNS so that the hostname resolves to the server's LAN IP on the
   congregation and Interpreter networks. The public Cloudflare zone is used to publish
   the ACME challenge TXT record. DNS-01 can issue a certificate for a site that is
   reachable only on the LAN. [Let's Encrypt DNS-01 documentation](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge)
2. Create a Cloudflare API token scoped to that zone with **Zone:Zone Read** and
   **Zone:DNS Edit**. [Cloudflare module token permissions](https://github.com/caddy-dns/cloudflare#configuration)
3. In the repository on the server, create `.env` from [`.env.example`](.env.example).
   Set `SITE_HOST` to the hostname without a scheme or port, `LAN_IP` to the server's
   static LAN IP, and `CLOUDFLARE_API_TOKEN` to the token. `.env` is Git-ignored.
4. Select the production Compose files and start the stack:

   ```sh
   export COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml
   docker compose up -d --build
   docker compose logs -f caddy
   ```

   Use the same `COMPOSE_FILE` setting in each shell that runs production commands.
   Caddy obtains and renews the Let's Encrypt certificate using the Cloudflare API.
   Allow outbound access to Cloudflare, Let's Encrypt, and public DNS for issuance and
   renewal. Keep the `caddy_data` volume to preserve certificates and ACME state.
5. Allow LAN clients to reach `443/tcp` and the Interpreter Macs to reach `8189/udp`.
   Configure the LAN firewall accordingly and enable Docker startup on reboot.

### Check the deployment

1. Check that `caddy` and `mediamtx` are `Up`. `web-build` shows `Exited (0)`. This is
   correct:

   ```sh
   docker compose ps -a
   ```

2. Check that MediaMTX loaded the configuration and opened the listeners:

   ```sh
   docker compose logs mediamtx
   ```

3. Check that Caddy serves the Listen Page, from the server itself and then from a phone:

   ```sh
   curl -fsSI https://interpret.example.com/
   curl -fsSI https://interpret.example.com/interpreter
   ```

4. Check that MediaMTX is not reachable. Both commands must fail to connect:

   ```sh
   curl -m 3 http://192.168.1.50:8888/
   curl -m 3 http://192.168.1.50:9997/
   ```

5. Open the production hostname at `/interpreter` on an Interpreter Mac and go Live on
   a Channel. On a phone connected to the LAN, open the same hostname at `/`, choose
   that Channel, and check that you hear it. Both pages should open without a certificate
   warning.

### Operate the deployment

| Task | Command |
|---|---|
| Show container state | `docker compose ps -a` |
| Follow the media server log | `docker compose logs -f mediamtx` |
| Follow the web server log | `docker compose logs -f caddy` |
| Stop the stack | `docker compose down` |
| Start the stack again | `docker compose up -d` |
| Restart after a `mediamtx.yml` change | `docker compose restart mediamtx` |
| Restart after a `Caddyfile` change | `docker compose restart caddy` |

`docker compose down` keeps named volumes. Adding `-v` deletes both `web_dist` and
`caddy_data`, including Caddy's certificate and ACME state.

If Listeners on iPhones hear silence, search the media server log for
`runOnAvailable command exited`. A transcode that died writes that line and names its
Channel.

### Update the deployment

1. Pull the new code:

   ```sh
   git pull
   ```

2. Rebuild the pages and recreate the web containers. A plain `docker compose up -d` does
   not rebuild `web-build`'s output:

   ```sh
   docker compose up -d --build --force-recreate web-build caddy
   ```

3. If `mediamtx.yml` changed, restart the media server. This ends every Live Channel for a
   few seconds, so do it between services:

   ```sh
   docker compose restart mediamtx
   ```

4. If a new image version is needed, pull it first:

   ```sh
   docker compose pull --ignore-buildable
   docker compose up -d
   ```

### Tune the stream

Latency is a dial, not a constant. `hlsPartDuration` in `mediamtx.yml` sets the floor at
about three times its value. Lower it for less lag. Raise it if phones stutter on a busy
access point.

Budget about 53 kilobits per second for each Listener.

## Add a language

A new language is a two-file edit, and `mediamtx.yml` is touched twice. Nothing enforces
agreement between the two files, so do all three steps:

1. Add the name to the ingest pattern's alternation in `mediamtx.yml`, so the Channel may
   be published to and gets its AAC encoding from the one shared transcode command.
2. Add a matching `<id>-aac` path in `mediamtx.yml`, so that encoding has somewhere to
   land. It is not a Channel, so it goes nowhere else.
3. Add the entry to `web/listen/channels.json`.

`docs/adr/0004` explains why the list is duplicated by hand.
`docs/issues/adding-languages.md` gives the full procedure.

## Gotchas that cost real time

- **`webrtcAdditionalHosts` must be the server's real LAN IP address.** A wrong value fails
  as a silent five-second DTLS timeout. MediaMTX logs a created session, then logs nothing.
  It does not look like a config error. It is the most common cause of "WebRTC just does
  not connect".
- **An edit to `Caddyfile` needs `docker compose restart caddy`.** A change with no visible
  effect is usually this.
- **Do not remove the `header_down Location` rewrite in the `Caddyfile`.** MediaMTX sends a
  `cookieCheck` 302 whose `Location` is prefix-unaware. Without the rewrite, Listeners land
  in the static file server and get a 404.
- **An occupied Channel cannot be taken.** `overridePublisher: false` makes MediaMTX refuse
  a second publisher. The recovery window after a browser crash is about 30 seconds.
- **OBS is a debugging tool here, not a production publisher.** It has no audio-only output
  mode, so its WHIP output always carries a video track. Use the ffmpeg test tone instead.

## Where things are decided

Read these before you change the architecture. They exist to stop plausible "fixes" that
would break the design.

| Doc | Decides |
|---|---|
| `CONTEXT.md` | The domain vocabulary. Use these words — Channel, Listener, Interpreter, Floor, Live. |
| `CLAUDE.md` | Working instructions for agents, and the long form of this README. |
| `docs/adr/0001` | No database, no accounts. |
| `docs/adr/0002` | Records the previous split-port setup and the move to shared HTTPS. |
| `docs/adr/0003` | WHIP in, LL-HLS out. Why the slower playback transport won. |
| `docs/adr/0004` | Why the Channel list is duplicated by hand. |
| `docs/adr/0005` | RTSP is on again, deliberately. Read before you turn it back off. |
| `docs/adr/0006` | Every Listener plays AAC, Android included. Read before you serve Opus. |
| `docs/research/` | Primary-source research, with citations. |
| `docs/issues/` | Open problems, including the iOS Opus failure. |
