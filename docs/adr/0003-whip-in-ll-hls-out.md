---
status: accepted
date: 2026-08-28
---

# WHIP for ingest, LL-HLS for playback

Audio enters the server over **WHIP** (WebRTC-HTTP Ingestion Protocol) and leaves it over
**Low-Latency HLS**. The two legs use different protocols on purpose.

**Ingest is not really a choice.** WHIP is the only mature way to get a live microphone out
of a browser, it is a published standard (RFC 9725), and it needs no client library —
`fetch` plus `RTCPeerConnection`. LL-HLS is disqualified outright: there is no mechanism,
in HLS or in MediaMTX, for a browser to publish an HLS stream at all.

**Playback is the real decision, and the surprising one**, because the obvious move is to
use WebRTC in both directions via WHEP. WHEP is roughly 100-300ms against LL-HLS's 1-4s, so
choosing the slower option needs justification. The justification is that ~2-5 seconds was
explicitly accepted as a requirement, and spending that budget buys:

- **Roaming survival.** WebRTC breaks when a phone moves between access points and needs
  application-level reconnect logic ([MediaMTX #5097](https://github.com/bluenviron/mediamtx/issues/5097)).
  LL-HLS just requests the next segment. In a hall where people walk in late and sit down,
  this happens constantly.
- **No per-Listener server state**, versus one `RTCPeerConnection`, DTLS context and ICE
  state machine each. Not decisive at ~50 Listeners, but it is strictly simpler.
- **iOS.** The congregation will include iPhones. WHEP has open Safari bugs
  ([#3917](https://github.com/bluenviron/mediamtx/issues/3917)); HLS is native there.
  **But native only for AAC — not for the Opus this stack produces.** Verified on a real
  iPhone (iOS 26.6, WebKit) against this stack: native playback fails with
  `MEDIA_ERR_DECODE`, and the device reports
  `canPlayType('audio/mp4; codecs="opus")` → empty, `…codecs="mp4a.40.2"` → `probably`.
  This does **not** change the transport decision — every alternative is worse for the
  reasons above, and the failure is codec-level, not transport-level — but it means
  reaching iOS requires transcoding Opus to AAC on the server. See
  [`docs/research/codecs.md`](../research/codecs.md) and
  [`docs/issues/ios-opus-playback.md`](../issues/ios-opus-playback.md).
- **Spec finality.** `draft-pantos-hls-rfc8216bis-22` is "Sent to the RFC Editor". WHEP is
  still blocked on an open working-group issue, not yet even in Last Call.

Measured on the real stack: initially `PART-HOLD-BACK=2.5s` at `hlsPartDuration: 1s` (~53 kbps
per Listener), and ~2.32–2.48 s glass-to-glass AAC latency at `hlsPartDuration: 0.8s` /
`hlsSegmentDuration: 2s`. After lowering to MediaMTX's defaults (`hlsPartDuration: 200ms`,
`hlsSegmentDuration: 1s`), adding low-latency ffmpeg transcode flags (`-fflags +nobuffer`,
`-flags +low_delay`, `-max_delay 0`, `-flush_packets 1`), and enabling `hls.js` live-edge
catch-up (`maxLiveSyncPlaybackRate: 1.2`), measured glass-to-glass AAC latency dropped to
**~0.86 s** on LAN (`PART-HOLD-BACK=0.54s`) and **~1.19 s** under 50 concurrent Listeners
with 80 ms emulated Wi-Fi RTT (0 stalls; ~157 kbps per Listener, ~7.9 Mbps total). Raise
`hlsPartDuration` toward `300ms` (~1.13 s LAN / ~1.39 s loaded) if real church Wi-Fi stutters.

## Media over QUIC was considered and rejected

MoQ is real and shipped in MediaMTX — not vaporware — and it is tempting on latency. It was
rejected on three independent grounds, any one of which would be sufficient:

1. **It cannot run without TLS.** Browser MoQ rides on WebTransport, which is
   secure-context-only; every MoQ URL in MediaMTX's docs is `https://`. That reintroduces
   a certificate in front of every phone, which is precisely what
   [0002](./0002-no-tls-for-listeners.md) exists to avoid.
2. **The spec is still moving.** `draft-ietf-moq-transport` is at revision **19** with no
   RFC, and MediaMTX's support churned through four draft versions in twelve weeks.
3. **The ecosystem is forked.** Two non-interoperable protocols both call themselves MoQ:
   MediaMTX implements the WG's `moq-transport`, while the main open-source client speaks a
   separate `moq-lite` draft. There is no mature browser library that talks to our server.

Revisit if the drafts reach RFC and MediaMTX's implementation settles over several
releases. Full comparison with citations: `docs/research/transports.md`.

## Consequences

- The Listen Page needs `hls.js` (~184KB gzipped). The Broadcast Page needs no library.
- WebRTC media travels over UDP directly to the server and **cannot be proxied by Caddy**,
  so `8189/udp` must be reachable by the Interpreter machines. Only they need it;
  Listeners never touch WebRTC.
- `webrtcAdditionalHosts` must carry the server's real LAN IP. Get it wrong and publishing
  fails as a silent DTLS timeout with nothing useful in the UI.
