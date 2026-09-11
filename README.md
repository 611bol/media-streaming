# LAN Translation Broadcast

Live translation audio for a church, on the building's own LAN. An Interpreter speaks a
translation into the Broadcast Page. Congregation members hear it on their phones through
the Listen Page. Nothing leaves the building, and nothing is stored between services.

Six Channels exist: Mandarin, Cantonese, English, Tagalog, Indonesian, and Japanese.

## Status

The infrastructure works end to end, and **the Broadcast Page is built**. An Interpreter
opens it, picks an audio input, picks a Channel, and goes Live. The page is translated
into all six languages. **The Listen Page does not exist yet**;
`web/listen/index.html` is still a one-line placeholder.

⚠️ **iPhone Listeners still hear nothing, but the whole server side of the remedy exists.**
A Channel is Opus, and Apple's HLS cannot decode Opus. The server now encodes every
Channel a second time as Advanced Audio Coding (AAC), which an iPhone can decode. No page
plays the AAC encoding yet, so no Listener reaches it. See
`docs/issues/ios-opus-playback.md`, and `docs/adr/0006` for why every Listener will play
AAC rather than only iPhones.

## Architecture

Two containers on one private Docker network. **Caddy is the only thing the LAN can
reach.** MediaMTX publishes no Hypertext Transfer Protocol (HTTP) port to the host.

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

MediaMTX also listens on `8554` for Real Time Streaming Protocol (RTSP) over TCP. It is
published nowhere. It is both the input and the output of the AAC transcode, which runs as
an ffmpeg process inside the MediaMTX container. See `docs/adr/0005`.

## Dependencies

You need two things on the server:

- **Docker** with Compose v2.24.4 or newer. The test overlay uses `!override`, which needs
  that version.
- **`mkcert`**, to make the Broadcast Page certificate. Install it with
  `brew install mkcert` on macOS.

The containers carry everything else:

- `caddy:2-alpine` — serves both pages, terminates Transport Layer Security (TLS), proxies
  to MediaMTX.
- `bluenviron/mediamtx:1-ffmpeg` — the media server. The `-ffmpeg` variant is required,
  because the AAC transcode runs inside this container.

The project has no build step, no package manager, and no JavaScript dependencies today.

## Set up a development environment

1. Find the server's LAN Internet Protocol (IP) address. On macOS run
   `ipconfig getifaddr en0`.
2. Create the certificate for the Broadcast Page. `getUserMedia` needs a secure context,
   so this step is mandatory:

   ```sh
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

4. Open the Listen Page at `http://localhost:8080/` and the Broadcast Page at
   `https://localhost:8443/`.

`./web` is a bind mount, so page edits appear at once. `Caddyfile` and `mediamtx.yml` are
read at startup, so a change to either needs `docker compose restart`.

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
./test/run.sh
```

The tests publish on `18080` and `18443` and suffix their container names. So they run
beside a stack that is up for a service. They run one after another, so they never contend
for those ports.

Four scripts run, at four seams. `test/typecheck-test.sh` type-checks `web/` and `test/`.
`test/config-test.sh` runs the media server against `mediamtx.yml`. `test/stack-test.sh`
reads playlists through Caddy, as a phone does. `test/page-test.ts` drives a real browser
at both origins and asserts what a page shows a person. `config-test.sh` and
`stack-test.sh` need Docker and nothing else. `typecheck-test.sh` and `page-test.ts` also
need Bun — the former only inside a container it manages itself, the latter on the host
running `./test/run.sh`, since it drives Docker Compose and the browser's lifecycle
directly (see `test/page-test.ts`'s own header). `page-test.ts` also needs `certs/`, and a
browser image that it fetches once.

Validate a MediaMTX config change alone. The server exits at once on a bad config:

```sh
docker run --rm -v "$PWD/mediamtx.yml:/mediamtx.yml:ro" bluenviron/mediamtx:1-ffmpeg
```

## Deploy

The production server is a Mac on the church LAN with a static IP address.

1. Give the server a static LAN IP address, and set it in `mediamtx.yml` under
   `webrtcAdditionalHosts`. `LAN_IP` overrides that value per machine.
2. Create a `mkcert` certificate for that IP address, as above. Install the `mkcert` root
   on each of the three Interpreter Macs.
3. Run `docker compose up -d`. `restart: unless-stopped` brings the stack back after a
   reboot.
4. Restrict the network so the congregation subnet reaches `8080` only. `8443` and
   `8189/udp` belong to the Interpreter machines.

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
| `docs/adr/0002` | Listeners get plain HTTP, deliberately. Read before you touch TLS. |
| `docs/adr/0003` | WHIP in, LL-HLS out. Why the slower playback transport won. |
| `docs/adr/0004` | Why the Channel list is duplicated by hand. |
| `docs/adr/0005` | RTSP is on again, deliberately. Read before you turn it back off. |
| `docs/adr/0006` | Every Listener plays AAC, Android included. Read before you serve Opus. |
| `docs/research/` | Primary-source research, with citations. |
| `docs/issues/` | Open problems, including the iOS Opus failure. |
