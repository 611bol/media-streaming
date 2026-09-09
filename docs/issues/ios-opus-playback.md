# Verify (and probably fix) iOS playback: the stream is Opus, Apple HLS is AAC

**Labels:** blocker, listen-page, needs-real-device
**Relates to:** ADR 0003 (WHIP in, LL-HLS out)

## VERDICT: confirmed. iOS cannot play this stream.

Tested 2026-09-01 on a real iPhone, **iOS 26.6** — i.e. current, not a legacy device.

| Test | Result |
|---|---|
| Native `<audio>` playback | **FAIL** — `error code 3: Media failed to decode` |
| `canPlayType('audio/mp4; codecs="opus"')` | **empty** (= no) |
| `canPlayType('audio/mp4; codecs="mp4a.40.2"')` | `probably` |
| `ManagedMediaSource` | `true` |
| `MediaSource` | `false` |
| `isSecureContext` | `false` — playback over plain HTTP is fine, as ADR 0002 says |

Two caveats on the run, neither of which changes the verdict:

- The browser was **Chrome for iOS** (`CriOS/152`), not Safari. On iOS every browser is
  WebKit over the same AVFoundation decoders, so the codec result holds — but a 30-second
  re-run in Safari proper is worth doing for the record.
- The hls.js section reported only `manifest parsed`, which is **not** a pass — the page as
  first written did not listen for actual playback there. Given `canPlayType` reports no
  Opus support, hls.js via ManagedMediaSource uses the same platform decoders and will not
  have produced audio. The page has since been fixed to report real playback.

**Action: build the Opus → AAC transcode sidecar and serve AAC to everyone**, per the
recommendation in [`docs/research/codecs.md`](../research/codecs.md). This is no longer
contingent.

## The problem

The whole chain is Opus. WHIP ingest can carry **only** Opus or G.711 — that is a WebRTC
constraint, not a MediaMTX one — and MediaMTX forwards without re-encoding, so the LL-HLS
output is Opus too. `curl -sL http://localhost:8080/hls/mandarin/index.m3u8` returning
`CODECS="opus"` is the documented sign of success in CLAUDE.md.

Apple does not support Opus in HLS. From an Apple Media Engineer on the developer forums:

> "So far as I am aware, Opus audio is only supported beginning in iOS 17, and only in MP4
> files. According to the Authoring Guidelines you should also supply AAC to maintain
> compatibility with older versions. Please note that Opus is not listed as a supported
> codec in either the Guidelines or the Tech Specs."

MediaMTX's own HLS docs list Opus, FLAC and AAC as supported and say nothing about client
compatibility — so the server will produce a stream it considers valid and iOS will not
play it.

**If this holds, iPhone Listeners hear nothing at all** — not a degraded experience, not a
background-audio limitation, silence. It is untested because there is no client code yet,
and `docs/research/mediamtx.md` explicitly flagged iOS Safari as "not tested here."

It also weakens a load-bearing line in ADR 0003, which justifies LL-HLS partly on: *"iOS.
The congregation will include iPhones. WHEP has open Safari bugs; HLS is native there."*
HLS is native there **for AAC**.

## This does not reopen the transport choice

**LL-HLS stays.** Transport and codec are orthogonal: LL-HLS is how audio is delivered,
Opus-vs-AAC is what rides inside it. Every option below keeps LL-HLS — the transcode
sidecar publishes AAC *over LL-HLS*, and even the native-app option plays LL-HLS with its
own decoder. Nothing here brings WHEP or MoQ back; the other three justifications in
ADR 0003 (roaming survival, no per-Listener server state, spec finality) are all
codec-independent and unaffected.

What is in question is one supporting bullet in ADR 0003 — "iOS... HLS is native there" —
which is true for AAC and not for Opus.

## Step 1 — verify before building anything

Ten minutes. Do not build a transcode pipeline on the strength of a forum post.
`web/listen/codec-test.html` performed the whole test; it was a diagnostic page, not part
of the product. **It has since been removed.** The answer it gave is recorded here and in
ADR 0006, and the Listen Page now plays the AAC encoding on every device. The steps below
are kept as the record of how the answer was reached; rebuild the page from this file if
the question is ever reopened.

1. `docker compose up -d`, and note the server's LAN IP.
2. Push the test tone from CLAUDE.md to `mandarin`, extending `-t 30` to `-t 1800` so the
   stream is still up while you walk to a phone.
3. **Server-side sanity check first:**
   `curl -sL http://localhost:8080/hls/mandarin/index.m3u8` — expect 200 and
   `CODECS="opus"`. If this fails, stop; the problem is upstream of any device.
4. **Control:** open `http://<LAN-IP>:8080/codec-test.html` on **Android Chrome or a
   desktop browser** and confirm it plays. This proves the stream is good, so a later
   iPhone failure is attributable to iOS rather than to a broken stream. Skipping this
   step is how you spend a weekend fixing the wrong thing.
5. **The actual test:** open the same URL on a real iPhone on the same LAN.
6. Record the iOS version and what each of the page's three sections reports.
7. For the real error text, tether the iPhone to a Mac and use Safari →
   Develop → [iPhone] → Web Inspector.

   **Expect code 3, not code 4.** This was written expecting
   `MEDIA_ERR_SRC_NOT_SUPPORTED` (code 4), and the actual iOS result above was
   `MEDIA_ERR_DECODE` (code 3). Code 4 turns out to have a different and much more
   common cause on this stack — see
   [`hls-playback-dies-on-rapid-replay.md`](hls-playback-dies-on-rapid-replay.md) — so
   reading a code 4 as "this device cannot decode the codec" will send you after the
   wrong fault.

Test on the **oldest** iPhone anyone in the congregation plausibly still uses, not the
newest — Opus-in-MP4 only arrived in iOS 17, and HLS is not MP4 anyway.

### Simulators cannot answer this

**Do not use the iOS Simulator.** It does not share a real device's media stack — VideoToolbox
is unavailable there, and media that works in the Simulator is known to fail on real
hardware and vice versa. Because the Simulator runs on macOS and leans on the host's
frameworks, it can return a **false pass** (macOS decodes something iOS will not) as
easily as a false fail. Either way the result is not evidence.

Two acceptable substitutes if no iPhone is to hand, in order:

- **Borrow one.** This is a church; there will be dozens on a Sunday. This is the only
  authoritative answer.
- **Safari on macOS** as a weak proxy. It is WebKit over AVFoundation, so a *failure*
  there is strong evidence iOS will fail too. A *pass* is inconclusive, because macOS
  supports codecs iOS does not — which is exactly the trap the Simulator falls into.

## Step 2 — if it fails, transcode to AAC

There is no publish-side fix: WHIP cannot deliver AAC. Options, roughly in order:

- **Transcode Opus → AAC and serve AAC to everyone.** *(recommended)* An ffmpeg sidecar
  reads each Live Channel from MediaMTX and republishes an AAC path. One output codec for
  all platforms; Chrome plays AAC-in-HLS without complaint. Costs a third container
  (breaking the deliberate two-container shape), CPU per Live Channel — cheap for audio —
  and some added latency that eats into the 2-5s budget.

  **The sidecar is server-side**, a third container on the private compose network
  alongside MediaMTX and Caddy. Nothing on the LAN reaches it; it talks to MediaMTX by
  service name, exactly as Caddy does:

  ```
  Interpreter ──WHIP──► Caddy:8443 ──► mediamtx  path: mandarin       (Opus, ingest)
                                          │
                          transcoder ◄────┘  reads mandarin
                              └──publishes──► mediamtx  path: mandarin-aac  (AAC, mono)
                                                            │
  Phone ──────HTTP──────► Caddy:8080 ──────────────────────►┘  /hls/mandarin-aac/…
  ```

  Note this means **12 paths in `mediamtx.yml`** — six Opus ingest, six AAC output — but
  `channels.json` stays at **six**, because it names Channels and not codecs. The Listen
  Page derives the URL. ADR 0004's hand-maintenance burden does not double.

  **Client-side transcoding is not an option**, and it is worth knowing why: you could
  decode Opus in WASM in the browser, but the decoded audio then has to reach the speakers
  through the Web Audio API — which iOS suspends the moment the screen locks. That trades
  the codec problem for the background-audio problem this whole line of investigation
  exists to avoid.
- **Serve both**, Opus for Chrome and AAC for iOS. Avoids a quality loss for Android but
  doubles the paths and gives every Channel two names, which ADR 0004's hand-authored
  `channels.json` will have to model.
- **Native app** with a bundled Opus decoder. Note this resurrects the app for a *codec*
  reason, not the background-audio reason — background audio turns out to be fine on iOS
  with a plain `<audio>` element.

## Budget consequence if transcoding

The measured ~53 kbps per Listener assumes Opus at 32 kbps. AAC-LC is materially worse
than Opus at low bitrates for speech, so matching perceived quality likely needs ~48-64
kbps, pushing per-Listener cost toward ~70-85 kbps. Re-check the AP budget against the
real concurrent-Listener count before committing.

## Acceptance

- [ ] Documented result of a real-device iPhone test, with iOS version.
- [ ] If it fails: a decision recorded on which option above was taken, and ADR 0003
      amended so its "HLS is native on iOS" line reflects the codec caveat.
- [ ] If it passes: say so explicitly in ADR 0003, with the iOS version tested, so nobody
      has to rediscover this.
