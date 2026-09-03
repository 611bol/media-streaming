# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Live translation audio for a church, on the building's own LAN. An interpreter speaks; the
congregation listens on their phones. Nothing leaves the building.

## Where things are decided

Read these before changing architecture. They exist to stop plausible "fixes" that would
break the design.

| Doc | Decides |
|---|---|
| `CONTEXT.md` | The domain vocabulary. Use these words — Channel, Listener, Interpreter, Floor, Live. |
| `docs/adr/0001` | No database, no accounts. What "stateless" does and does not mean here. |
| `docs/adr/0002` | **Listeners get plain HTTP, deliberately.** Read before touching TLS. |
| `docs/adr/0003` | WHIP in, LL-HLS out. Why the *slower* playback transport won, and why MoQ was rejected. |
| `docs/adr/0004` | Why the Channel list is duplicated by hand instead of read from the API. |
| `docs/adr/0005` | **RTSP is on again, deliberately.** Read before turning it back off. |
| `docs/research/` | Primary-source research behind the above, with citations and an explicit unverified section. |
| `docs/research/codecs.md` | Opus vs AAC. Why ingest has no codec choice, and what to do if iOS can't play Opus. |

## Architecture

Two containers. **Caddy is the only thing the network can reach**; MediaMTX's HTTP ports
are published nowhere and are reachable only over the private compose network.

```
Interpreter Mac ──WHIP/HTTPS──► Caddy :8443 ──► mediamtx:8889   (signalling)
                └──DTLS-SRTP/UDP────────────────► host :8189      (media, direct)

Phone ──────────HTTP──────────► Caddy :8080 ──► mediamtx:8888   (LL-HLS)
```

The split on the top two lines is the thing to understand. **WebRTC signalling is proxied;
WebRTC media is not.** After the SDP exchange the browser sends audio straight to
`8189/udp` over ICE, because Caddy speaks HTTP and media is not HTTP. This is why
`8189/udp` is the one MediaMTX port published to the host, and why `webrtcAdditionalHosts`
must name the server's real LAN IP.

Only the three Interpreter machines need `8443` and `8189/udp`. Listeners need `8080`
alone, so the congregation's subnet should reach nothing else.

MediaMTX also listens on `8554` for RTSP, over TCP only. It is published nowhere. It is
both the input and the output of the Opus → AAC transcode, which runs as an ffmpeg
process inside the MediaMTX container. See ADR 0005, and do not add it to
`docker-compose.yml`.

## The AAC transcode

Apple's HLS cannot decode Opus, so the server encodes a Live Channel a second time as
AAC-LC. `mandarin` is encoded today; the other five are not yet.

```
mandarin ──RTSP──► ffmpeg ──RTSP──► mandarin-aac ──LL-HLS──► iPhone
 (Opus)      (AAC-LC mono 64k)

   `runOnAvailable` on the mandarin path starts that ffmpeg when the
   Interpreter goes Live, and stops it when the Channel stops.
```

Four things about it cost real time if they are got wrong:

- **`runOnAvailable`, not `runOnDemand`.** The trigger is the Interpreter, not a Listener.
  On-demand would hold the first Listener of the service waiting for ffmpeg to start.
- **The trigger belongs to the ingest path alone.** Move it into `pathDefaults`, or onto a
  pattern that matches everything, and the AAC path becoming available triggers a
  transcode of the AAC path. The server then transcodes its own output without end.
- **`overridePublisher` is inverted on the AAC path,** to `true`. There the second
  publisher is the transcode restarting against its own stale session, not a person.
  It stays `false` on every ingest path, where the second publisher is a person.
- **`-aac` paths go in `mediamtx.yml` only, never in `channels.json`.** They are second
  encodings of a Channel, not Channels.

## Gotchas that cost real time

- **`webrtcAdditionalHosts` must be the server's actual LAN IP.** Wrong value fails as a
  silent five-second DTLS timeout: MediaMTX logs a created session, then nothing. It does
  not look like a config error. It is the most common cause of "WebRTC just doesn't
  connect".
- **Editing `Caddyfile` requires `docker compose restart caddy`.** It is read at startup,
  unlike `./web`, which is a bind mount and updates live. A change that appears to have no
  effect is usually this.
- **MediaMTX's HLS server issues a `cookieCheck` 302 whose `Location` is prefix-unaware.**
  The `header_down Location` rewrite in the Caddyfile exists for that. Removing it sends
  listeners into the static file server and 404s.
- **`certs/` holds an openssl self-signed placeholder**, generated only so the stack would
  boot. Real use needs a `mkcert` local-CA certificate with its root installed on each
  Interpreter Mac.
- **Adding a language is a two-file edit** — `paths:` in `mediamtx.yml` and
  `web/listen/channels.json`. Nothing enforces agreement; see ADR 0004 for why. A Channel
  that needs iPhone Listeners takes a third edit: its `-aac` path, in `mediamtx.yml` only.
- **ffmpeg's WHIP muxer tries only the first ICE candidate it is offered.** That is why
  `test/docker-compose.test.yml` restricts candidate gathering to `eth0`: an unrestricted
  gather offers `127.0.0.1` first, which inside the publishing container is the publisher
  itself. It fails as the same silent handshake timeout as a wrong `webrtcAdditionalHosts`,
  from a completely different cause.

## Working on this

Validate a MediaMTX config change without disturbing the stack — it exits immediately on a
bad config, and logs exactly which listeners came up:

```sh
docker run --rm -v "$PWD/mediamtx.yml:/mediamtx.yml:ro" bluenviron/mediamtx:1-ffmpeg
```

Or run the whole suite, which does that and then exercises the stack end to end:

```sh
./test/run.sh
```

The tests publish on `18080` and `18443`, and suffix their container names, so they run
beside a stack left up for a service. They need Docker and nothing else.

Push a test tone, when you need a Live Channel but have no interpreter. Its WHIP muxer
rejects mono, so keep `-ac 2`:

```sh
docker run --rm --network media-streaming_default --entrypoint ffmpeg \
  bluenviron/mediamtx:1-ffmpeg -re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -ac 2 -c:a libopus -b:a 32k -t 30 -f whip "http://mediamtx:8889/mandarin/whip"
```

Then confirm it is flowing. A 200 with `CODECS="opus"` means the whole chain works:

```sh
curl -sL http://localhost:8080/hls/mandarin/index.m3u8
```

Latency is a dial, not a constant: `hlsPartDuration` sets the floor at roughly
3 × its value (measured `PART-HOLD-BACK=2.5s` at `hlsPartDuration: 1s`). Lower it for less
lag, raise it if phones stutter on a congested access point. Budget ~53 kbps per Listener.

## State of the work

Infrastructure is built and exercised end to end: WHIP ingest accepted audio-only, LL-HLS
served master → variant → init segment over plain HTTP, MediaMTX confirmed unreachable
from the LAN. `mandarin` also serves an AAC encoding, which `./test/run.sh` exercises from
publish to initialisation segment. The other five Channels are Opus only.

**No client code exists.** `web/broadcast/index.html` and `web/listen/index.html` are
one-line placeholders and there is no JavaScript in the project. Still to build:

- **Broadcast Page** — device picker, then `getUserMedia` with `echoCancellation`,
  `noiseSuppression` and `autoGainControl` all set to `false` (they are tuned for
  conference calls and will pump and duck a sermon), then `RTCPeerConnection` → POST the
  offer to `/<channel>/whip`, keeping the returned session URL to `DELETE` on stop.
  The Channel is chosen from a dropdown and persisted client-side, so a machine comes back
  up on the Channel it was last used for.

  **An occupied Channel cannot be taken.** `overridePublisher: false` is set in
  `mediamtx.yml`, so MediaMTX refuses a second publisher outright — there is no way to
  kick a Live Interpreter from the UI, deliberately or by accident. The page must match
  that: when the selected Channel is already Live, **disable the go-live button** and show
  *"Someone is already broadcasting on this channel. If you wish to broadcast, you have to
  request them to end their session first."*

  To know that before the interpreter clicks, poll `/hls/<channel>/index.m3u8` on this
  same `:8443` origin — 200 means occupied, 404 means free. That route is mirrored into
  the broadcast site in the `Caddyfile` for exactly this, and it needs no control-API
  exposure, so ADR 0004 is untouched. Treat it as **advisory**: the playlist appears
  slightly after a publisher starts and lingers briefly after one drops, so a stale answer
  is possible. The real enforcement is `overridePublisher: false`; the poll only drives
  the UI.

  Deliberate kicking, and any management panel that would toggle Channels or end someone
  else's session, is explicitly **not** a feature. It gets its own ADR if it is ever
  wanted.
- **Listen Page** — read `channels.json`, attach `hls.js` to `/hls/<channel>/index.m3u8`,
  and distinguish the **two** failure states that are actually distinguishable: "not
  broadcasting" (the Interpreter has not started, or has dropped — these are the same 404
  and cannot be told apart, see ADR 0004) and "this phone is offline". Show a retry
  countdown and a manual retry button. Back off 2s → 4s → 8s → 15s and hold at 15s;
  never stop retrying while the page is open. A manual retry **resets the backoff to 2s**,
  because a tap means someone is watching and expects the next attempt to be prompt.

**OBS is a debugging tool here, not a production publisher** (settled; ADR 0002). It has
no audio-only output mode, so its WHIP output always carries a video track. That makes it
fine for proving the ingest path is up, and misleading for anything else: an OBS test does
not exercise the audio-only stream shape, the per-Listener bandwidth budget, or the
codec set that production actually uses. For those, use the ffmpeg test tone above.

⚠️ **The Channel itself is Opus, and Apple's HLS does not support Opus. Confirmed on
hardware.** The AAC transcode above answers this, and `mandarin` is served in AAC today.
The Listen Page does not exist yet, so no iPhone reaches that encoding in practice.
Tested on a real iPhone running **iOS 26.6**: native playback fails with
`MEDIA_ERR_DECODE`, and the device reports no Opus support
(`canPlayType('audio/mp4; codecs="opus"')` → empty) while AAC returns `probably`.
**iPhone Listeners currently hear nothing at all**, foreground or background. Reaching
them requires a server-side Opus → AAC transcode; see `docs/research/codecs.md`.
Apple's own Media Engineer:
"Opus audio is only supported beginning in iOS 17, and only in MP4 files... Opus is not
listed as a supported codec in either the Guidelines or the Tech Specs." MediaMTX will
happily mux Opus into LL-HLS and warns about none of this. WHIP ingest can only deliver
Opus or G.711, so there is no publish-side fix — closing this means transcoding to AAC.
See `docs/issues/ios-opus-playback.md` for the full result and the remedy.

**Background audio on iOS is a solved problem, and does not need a native app.** HTML5
`<audio>`/`<video>` media elements keep playing when Safari is backgrounded or the screen
locks, with Now Playing controls. What iOS suspends is the *Web Audio API* and *WebRTC* —
different mechanisms. So the Listen Page should attach a real `<audio>` element and let
Safari play HLS natively, rather than driving playback through a library on iOS.

## Agent skills

### Issue tracker

Issues live as GitHub issues in `611bol/media-streaming`, managed with the `gh` CLI.
See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles, each label string equal to its name.
See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root.
See `docs/agents/domain.md`.

<!-- rtk-instructions v2 -->
# RTK (Rust Token Killer) - Token-Optimized Commands

## Golden Rule

**Always prefix commands with `rtk`**. If RTK has a dedicated filter, it uses it. If not, it passes through unchanged. This means RTK is always safe to use.

**Important**: Even in command chains with `&&`, use `rtk`:
```bash
# ❌ Wrong
git add . && git commit -m "msg" && git push

# ✅ Correct
rtk git add . && rtk git commit -m "msg" && rtk git push
```

## RTK Commands by Workflow

### Build & Compile (80-90% savings)
```bash
rtk cargo build         # Cargo build output
rtk cargo check         # Cargo check output
rtk cargo clippy        # Clippy warnings grouped by file (80%)
rtk tsc                 # TypeScript errors grouped by file/code (83%)
rtk lint                # ESLint/Biome violations grouped (84%)
rtk prettier --check    # Files needing format only (70%)
rtk next build          # Next.js build with route metrics (87%)
```

### Test (60-99% savings)
```bash
rtk cargo test          # Cargo test failures only (90%)
rtk go test             # Go test failures only (90%)
rtk jest                # Jest failures only (99.5%)
rtk vitest              # Vitest failures only (99.5%)
rtk playwright test     # Playwright failures only (94%)
rtk pytest              # Python test failures only (90%)
rtk rake test           # Ruby test failures only (90%)
rtk rspec               # RSpec test failures only (60%)
rtk test <cmd>          # Generic test wrapper - failures only
```

### Git (59-80% savings)
```bash
rtk git status          # Compact status
rtk git log             # Compact log (works with all git flags)
rtk git diff            # Compact diff (80%)
rtk git show            # Compact show (80%)
rtk git add             # Ultra-compact confirmations (59%)
rtk git commit          # Ultra-compact confirmations (59%)
rtk git push            # Ultra-compact confirmations
rtk git pull            # Ultra-compact confirmations
rtk git branch          # Compact branch list
rtk git fetch           # Compact fetch
rtk git stash           # Compact stash
rtk git worktree        # Compact worktree
```

Note: Git passthrough works for ALL subcommands, even those not explicitly listed.

### GitHub (26-87% savings)
```bash
rtk gh pr view <num>    # Compact PR view (87%)
rtk gh pr checks        # Compact PR checks (79%)
rtk gh run list         # Compact workflow runs (82%)
rtk gh issue list       # Compact issue list (80%)
rtk gh api              # Compact API responses (26%)
```

### JavaScript/TypeScript Tooling (70-90% savings)
```bash
rtk pnpm list           # Compact dependency tree (70%)
rtk pnpm outdated       # Compact outdated packages (80%)
rtk pnpm install        # Compact install output (90%)
rtk npm run <script>    # Compact npm script output
rtk npx <cmd>           # Compact npx command output
rtk prisma              # Prisma without ASCII art (88%)
rtk uv run <cmd>        # Compact uv project command output
```

### Files & Search (60-75% savings)
```bash
rtk ls <path>           # Tree format, compact (65%)
rtk read <file>         # Code reading with filtering (60%)
rtk grep <pattern>      # Search grouped by file (75%). Format flags (-c, -l, -L, -o, -Z) run raw.
rtk find <pattern>      # Find grouped by directory (70%)
```

### Analysis & Debug (70-90% savings)
```bash
rtk err <cmd>           # Filter errors only from any command
rtk log <file>          # Deduplicated logs with counts
rtk json <file>         # JSON structure without values
rtk deps                # Dependency overview
rtk env                 # Environment variables compact
rtk summary <cmd>       # Smart summary of command output
rtk diff                # Ultra-compact diffs
```

### Infrastructure (85% savings)
```bash
rtk docker ps           # Compact container list
rtk docker images       # Compact image list
rtk docker logs <c>     # Deduplicated logs
rtk kubectl get         # Compact resource list
rtk kubectl logs        # Deduplicated pod logs
```

### Network (65-70% savings)
```bash
rtk curl <url>          # Compact HTTP responses (70%)
rtk wget <url>          # Compact download output (65%)
```

### Meta Commands
```bash
rtk gain                # View token savings statistics
rtk gain --history      # View command history with savings
rtk discover            # Analyze Claude Code sessions for missed RTK usage
rtk proxy <cmd>         # Run command without filtering (for debugging)
rtk init                # Add RTK instructions to CLAUDE.md
rtk init --global       # Add RTK to ~/.claude/CLAUDE.md
```

## Token Savings Overview

| Category | Commands | Typical Savings |
|----------|----------|-----------------|
| Tests | vitest, playwright, cargo test | 90-99% |
| Build | next, tsc, lint, prettier | 70-87% |
| Git | status, log, diff, add, commit | 59-80% |
| GitHub | gh pr, gh run, gh issue | 26-87% |
| Package Managers | pnpm, npm, npx | 70-90% |
| Files | ls, read, grep, find | 60-75% |
| Infrastructure | docker, kubectl | 85% |
| Network | curl, wget | 65-70% |

Overall average: **60-90% token reduction** on common development operations.
<!-- /rtk-instructions -->