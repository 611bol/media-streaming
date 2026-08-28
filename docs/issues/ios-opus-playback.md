# Verify (and probably fix) iOS playback: the stream is Opus, Apple HLS is AAC

**Labels:** blocker, listen-page, needs-real-device
**Relates to:** ADR 0003 (WHIP in, LL-HLS out)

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

Ten minutes, no code. Do not build a transcode pipeline on the strength of a forum post.

1. Push the test tone from CLAUDE.md to `mandarin`, extending `-t 30` to something longer.
2. On a real iPhone on the church LAN, open `http://<server>:8080/hls/mandarin/index.m3u8`
   directly in Safari.
3. Record: does it play? iOS version? Any error in the Web Inspector when tethered?
4. Repeat with an `<audio src="...m3u8">` element on a test page, and with hls.js
   (which uses ManagedMediaSource on iOS 17.1+, and therefore the same platform decoders).

Test on the **oldest** iPhone anyone in the congregation plausibly still uses, not the
newest — Opus-in-MP4 only arrived in iOS 17 and HLS is not MP4 anyway.

## Step 2 — if it fails, transcode to AAC

There is no publish-side fix: WHIP cannot deliver AAC. Options, roughly in order:

- **Transcode Opus → AAC and serve AAC to everyone.** An ffmpeg sidecar reads each Live
  Channel from MediaMTX and republishes an AAC path. One output codec for all platforms;
  Chrome plays AAC-in-HLS without complaint. Costs a third container (breaking the
  deliberate two-container shape), CPU per Live Channel — cheap for audio — and some added
  latency that eats into the 2-5s budget.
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
