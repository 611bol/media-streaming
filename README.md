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
Interpreter Mac ──WHIP/HTTPS──► Caddy :8443 ──► mediamtx:8889   (signalling)
                └──DTLS-SRTP/UDP────────────────► host :8189      (media, direct)

Phone ──────────HTTP──────────► Caddy :8080 ──► mediamtx:8888   (LL-HLS)
```

WebRTC signalling is proxied. WebRTC media is not. Caddy speaks HTTP, and media is not
HTTP. So `8189/udp` is the one MediaMTX port published to the host.

| Port | Protocol | Who needs it |
|---|---|---|
| `8080` | HTTP | Every congregation phone. Listen Page and LL-HLS. |
| `8443` | HTTPS | The three Interpreter Macs only. Broadcast Page and WHIP. |
| `8189/udp` | DTLS-SRTP | The three Interpreter Macs only. WebRTC media. |

These are the default host ports. `LISTEN_PORT` and `BROADCAST_PORT` in `.env` change the
host side. The container side is fixed.

The server also needs outbound access. Caddy uses the Cloudflare API over HTTPS to get the
certificate. It also checks the DNS-01 challenge record through the public resolvers
`1.1.1.1` and `1.0.0.1` (port 53), because a LAN resolver often cannot see that record.

MediaMTX also listens on `8554` for Real Time Streaming Protocol (RTSP) over TCP. It is
published nowhere. It is both the input and the output of the AAC transcode, which runs as
an ffmpeg process inside the MediaMTX container. See `docs/adr/0005`.

## Dependencies

You need two things on the server:

- **Docker** with Compose v2.24.4 or newer. The test overlay uses `!override`, which needs
  that version.
- **A Cloudflare zone**, for the Broadcast Page hostname and its certificate. A production
  server needs a hostname, an API token and an email address. See the deploy steps.
- **`mkcert`**, only for a development machine that must trust its own test certificate. A
  production server does not need it.

The containers carry everything else:

- `oven/bun:1` — the `web-build` service. It builds both pages with Vite, then exits.
- `caddy:2-alpine` — serves both pages, terminates Transport Layer Security (TLS), proxies
  to MediaMTX.
- `bluenviron/mediamtx:1-ffmpeg` — the media server. The `-ffmpeg` variant is required,
  because the AAC transcode runs inside this container.

The server does not need Bun or Node.js. Docker runs the build. A machine that runs
`bun test` also needs Bun on the host. `.bun-version` pins the exact version.

## Deploy

The production server is a Linux or macOS machine on the church LAN with a static IP
address. Linux is the default. The stack needs the internet once, to pull images and install
build packages. After that, it runs with no internet. The three Interpreter machines are
Macs in both cases.

Do the first-time steps for your server: "Deploy to Linux" or "Deploy to macOS". Then use
the shared sections: "Check the deployment", "Operate the deployment", "Update the
deployment", and "Tune the stream".

### Deploy to Linux

1. Install Docker Engine with the Compose plugin. Follow
   <https://docs.docker.com/engine/install/> for your distribution. Some distribution
   packages, such as `docker.io`, have no Compose plugin. Check the Compose version. It
   must be v2.24.4 or newer:

   ```sh
   docker compose version
   ```

2. Let your user run Docker without `sudo`. Then log out and log in again:

   ```sh
   sudo usermod -aG docker "$USER"
   ```

3. Give the server a static LAN IP address. Set it in the router as a DHCP reservation, or
   on the server. Find the address. The command lists every address, so pick the LAN one:

   ```sh
   hostname -I
   ```

4. Clone the repository on the server:

   ```sh
   git clone https://github.com/611bol/media-streaming.git
   cd media-streaming
   ```

5. Copy the example settings file to `.env`. Restrict it to your user, because it holds the
   Cloudflare token. `.env` is git-ignored:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

   Edit `.env`. Every key has a comment in `.env.example`. Set `LAN_IP` to the address from
   the previous step. A wrong value causes a silent five-second DTLS timeout. See "Gotchas
   that cost real time". Docker Compose stops and names the key when a required key is empty.
   Set `BROADCAST_HOST`, `CF_API_TOKEN` and `ACME_EMAIL` as the next step explains.
6. Prepare the Broadcast Page hostname and certificate. Caddy gets a Let's Encrypt
   certificate by itself over the DNS-01 challenge through Cloudflare, and renews it. No
   `mkcert` root is needed on the Interpreter Macs. Do these steps once:

   - In Cloudflare, add an `A` record for `BROADCAST_HOST` that points at the server's LAN
     IP address. Set it to "DNS only" (grey cloud). The Cloudflare proxy cannot reach a
     private address.
   - Create a Cloudflare API token with only `Zone:DNS:Edit` and `Zone:Zone:Read`, limited
     to that one zone. Put it in `CF_API_TOKEN` in `.env`.
   - Put the hostname in `BROADCAST_HOST` and your email in `ACME_EMAIL`.

   The first start gets the certificate. This takes up to a minute. The Listen Page stays
   plain HTTP. See ADR 0002.
7. Build and start the stack:

   ```sh
   docker compose up -d
   ```

   `web-build` runs first, then exits. Caddy starts after it. `restart: unless-stopped`
   restarts `caddy` and `mediamtx` after a reboot.
8. Start Docker at boot. Without this, the stack does not return after a reboot:

    ```sh
    sudo systemctl enable --now docker
    ```

9. Restrict the network so the congregation subnet reaches `8080` only. `8443` and
    `8189/udp` belong to the Interpreter Macs. **`ufw` and `firewalld` rules do not filter
    ports that Docker publishes.** Docker adds its own `iptables` rules first. Restrict at
    the router or the switch. Or use the `DOCKER-USER` chain, as in
    <https://docs.docker.com/engine/network/packet-filtering-firewalls/>.

If a bind mount fails with "Permission denied" on a system with SELinux, such as Fedora or
RHEL, add `:z` to the mount in `docker-compose.yml`. For example, use
`./Caddyfile:/etc/caddy/Caddyfile:ro,z`.

### Deploy to macOS

The server is a Mac. It runs Docker Desktop.

1. Install Docker Desktop. Check the Compose version.
   It must be v2.24.4 or newer:

   ```sh
   docker compose version
   ```

2. Give the server a static LAN IP address. Set it in the router as a DHCP reservation, or
   on the Mac. Find the address:

   ```sh
   ipconfig getifaddr en0
   ```

3. Clone the repository on the server:

   ```sh
   git clone https://github.com/611bol/media-streaming.git
   cd media-streaming
   ```

4. Copy the example settings file to `.env`. Restrict it to your user, because it holds the
   Cloudflare token. `.env` is git-ignored:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

   Edit `.env`. Every key has a comment in `.env.example`. Set `LAN_IP` to the address from
   the previous step. A wrong value causes a silent five-second DTLS timeout. See "Gotchas
   that cost real time". Docker Compose stops and names the key when a required key is empty.
   Set `BROADCAST_HOST`, `CF_API_TOKEN` and `ACME_EMAIL` as the next step explains.
5. Prepare the Broadcast Page hostname and certificate. Caddy gets a Let's Encrypt
   certificate by itself over the DNS-01 challenge through Cloudflare, and renews it. No
   `mkcert` root is needed on the Interpreter Macs. Do these steps once:

   - In Cloudflare, add an `A` record for `BROADCAST_HOST` that points at the server's LAN
     IP address. Set it to "DNS only" (grey cloud). The Cloudflare proxy cannot reach a
     private address.
   - Create a Cloudflare API token with only `Zone:DNS:Edit` and `Zone:Zone:Read`, limited
     to that one zone. Put it in `CF_API_TOKEN` in `.env`.
   - Put the hostname in `BROADCAST_HOST` and your email in `ACME_EMAIL`.

   The first start gets the certificate. This takes up to a minute. The Listen Page stays
   plain HTTP. See ADR 0002.
6. Build and start the stack:

   ```sh
   docker compose up -d
   ```

   `web-build` runs first, then exits. Caddy starts after it. `restart: unless-stopped`
   restarts `caddy` and `mediamtx` after a reboot.
7. Set Docker Desktop to start at login. Without this, the stack does not return after a
   reboot until somebody logs in.
8. Open the macOS firewall for Docker, if the firewall is on. Restrict the network so the
   congregation subnet reaches `8080` only. `8443` and `8189/udp` belong to the Interpreter
   Macs.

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
   curl -sI http://192.168.1.50:8080/
   ```

4. Check that MediaMTX is not reachable. Both commands must fail to connect:

   ```sh
   curl -m 3 http://192.168.1.50:8888/
   curl -m 3 http://192.168.1.50:9997/
   ```

5. Push the test tone from "Verify the stack". Then open `http://192.168.1.50:8080/` on a
   phone, tap the language, and listen. Test on an iPhone as well as an Android phone.
6. On an Interpreter Mac, open `https://<BROADCAST_HOST>:8443/`, with your own hostname and
   `BROADCAST_PORT`. The browser must show no certificate warning, and the Mac needs no
   `mkcert` root. Go Live on a Channel, and check that a phone hears it.

### Add the church's logo

The Listen Page shows the church's logo in a band at the top. The logo is optional. With no
logo, the page shows no band, and the stack starts as usual. The Broadcast Page never shows
a logo.

1. Make a folder named `branding` beside `.env`. It is git-ignored, because each church
   supplies its own logo:

   ```sh
   mkdir -p branding
   ```

2. Put the logo in it as `branding/logo.svg` or `branding/logo.png`. An SVG wins when both
   are there.
3. Optionally, add a logo for phones in dark mode, as `branding/logo-dark.svg` or
   `branding/logo-dark.png`. Without one, the page shows the light logo on a light tile.
   A dark logo with no light logo gives no band.
4. Optionally, set `CHURCH_NAME` in `.env`. It is the logo's text alternative for screen
   readers. If it is empty, the logo counts as decoration.
5. Apply a change to `CHURCH_NAME`. A change to a logo file needs no restart:

   ```sh
   docker compose up -d caddy
   ```

6. Check what the Listen Page sees. `logo` is `null` when no logo is there:

   ```sh
   curl -s http://192.168.1.50:8080/branding.json
   ```

Caddy serves only those four file names from the folder, and only on the Listen origin.
Anything else in `branding/` stays private. If you delete the folder and make it again,
run `docker compose restart caddy`, because the old mount still points at the deleted
folder.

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

`docker compose down` keeps the volumes. Do not add `-v`. It deletes `web_dist`, so the
next start rebuilds the pages and needs the internet.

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
   docker compose up -d --force-recreate web-build caddy
   ```

3. If `mediamtx.yml` changed, restart the media server. This ends every Live Channel for a
   few seconds, so do it between services:

   ```sh
   docker compose restart mediamtx
   ```

4. If a new image version is needed, pull it first:

   ```sh
   docker compose pull
   docker compose up -d
   ```

### Tune the stream

Latency is a dial, not a constant. `hlsPartDuration` in `mediamtx.yml` sets the floor at
about three times its value. Lower it for less lag. Raise it if phones stutter on a busy
access point.

Budget about 53 kilobits per second for each Listener.

## Set up a development environment

1. Find the server's LAN Internet Protocol (IP) address. On Linux run `hostname -I`. On
   macOS run `ipconfig getifaddr en0`.
2. Create a placeholder certificate for the Broadcast Page. The development stack does not
   use Let's Encrypt. It uses the test overlay, which has a self-signed certificate and no
   hostname. `getUserMedia` needs a secure context, so this step is mandatory:

   ```sh
   mkcert -install
   mkcert -cert-file certs/broadcast.crt -key-file certs/broadcast.key \
     192.168.1.50 localhost 127.0.0.1
   ```

   Use your own IP address in place of `192.168.1.50`. `certs/` is git-ignored, so every
   machine makes its own.
3. Start the stack with the test overlay under a dedicated project name
   (`-p mediastreaming-test`), so it never shares production's default project
   or Let's Encrypt `caddy_data` volume. It reads `test/test.env`, not your `.env`:

   ```sh
   docker compose -p mediastreaming-test --env-file test/test.env \
     -f docker-compose.yml -f test/docker-compose.test.yml up -d
   ```

   The first start pulls the images, builds Caddy and builds the pages. This takes a few
   minutes.
4. Open the Listen Page at `http://localhost:18080/` and the Broadcast Page at
   `https://localhost:18443/`.

`web/` is not a bind mount. The `web-build` service compiles it into the `web_dist` volume,
and Caddy serves only that. To see a page edit, rebuild:

```sh
docker compose -p mediastreaming-test --env-file test/test.env \
  -f docker-compose.yml -f test/docker-compose.test.yml up -d --force-recreate web-build caddy
```

`Caddyfile` and `mediamtx.yml` are read at startup. After a change to `Caddyfile`, run
`docker compose -p mediastreaming-test restart caddy`. After a change to `mediamtx.yml`, run
`docker compose -p mediastreaming-test restart mediamtx`.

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
curl -sL http://localhost:8080/hls/mandarin/index.m3u8
```

Run the full suite. It validates the config, then exercises the stack end to end:

```sh
bun test
```

Each automated test stack runs in its own isolated Docker Compose project with auto-named
containers and OS-assigned ephemeral loopback ports (for both Caddy and Chrome DevTools),
so the suite runs safely beside a stack that is up for a service, across concurrent
worktrees, and under `--shard`/`--parallel` (keeping `test/page-ui.test.ts` in its own
`bun test` process because HappyDOM installs DOM globals). Manual local-preview runs with
`test/docker-compose.test.yml` still default to host ports `18080` and `18443`.

Clean up orphaned Docker test containers, forgotten manual test-overlay stacks, or stale
test Caddy images on demand:

```sh
bun run test:clean              # reap test stacks and containers whose owner PID is dead
bun run test:clean --worktree   # also tear down all labeled test stacks in this worktree (including manual overlay runs)
bun run test:clean --all        # tear down every mediastreaming.test=true stack, container, network, and volume
bun run test:clean --images     # prune unused media-streaming-caddy:test-* tags (keeps this worktree's tag unless --all; never removes :cloudflare)
```

Flags combine (for example, `bun run test:clean --worktree --images` or `bun run test:clean --all --images`). Production containers, non-test volumes, and `media-streaming-caddy:cloudflare` are never touched; any Compose project that mixes test-labeled and unlabeled resources is refused with a warning.

Seven files run, at seven seams, all `bun:test`, in `package.json` `"test"` order.
`test/typecheck.test.ts` type-checks `web/`, `test/`, and `scripts/`.
`test/config.test.ts` runs the media server against `mediamtx.yml`.
`test/teardown.test.ts` verifies interrupt-safe signal handlers and crash-safe detached
reaper teardown. `test/clean.test.ts` verifies `bun run test:clean` and its safety
guarantees. `test/stack.test.ts` reads playlists through Caddy, as a phone does.
`test/page.test.ts` drives a real browser, over `Bun.WebView`, for whatever needs real
audio decode. `test/page-ui.test.ts` drives the same two pages over HappyDOM for
everything else — see `docs/adr/0007-bun-webview-and-happydom-for-the-browser-seam.md`
for why the browser-driving seam is two files. Every seam needs Bun on the host now
(`.bun-version` pins the exact version). `test/page.test.ts` also needs `certs/`, and the
pinned browser image it starts once.

Validate a MediaMTX config change alone. The server exits at once on a bad config:

```sh
docker run --rm -v "$PWD/mediamtx.yml:/mediamtx.yml:ro" bluenviron/mediamtx:1-ffmpeg
```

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
| `docs/adr/0002` | Listeners get plain HTTP, deliberately. Read before you touch TLS. |
| `docs/adr/0003` | WHIP in, LL-HLS out. Why the slower playback transport won. |
| `docs/adr/0004` | Why the Channel list is duplicated by hand. |
| `docs/adr/0005` | RTSP is on again, deliberately. Read before you turn it back off. |
| `docs/adr/0006` | Every Listener plays AAC, Android included. Read before you serve Opus. |
| `docs/research/` | Primary-source research, with citations. |
| `docs/issues/` | Open problems, including the iOS Opus failure. |
