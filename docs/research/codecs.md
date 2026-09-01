# Audio codecs: Opus vs AAC for this project

Written to answer "which is better for our specific application." Short version: **Opus
wins on every technical axis except the one that decides it.** And on the ingest leg there
is no choice to make at all.

## The ingest leg is not a decision

WebRTC's mandatory-to-implement audio codecs are Opus and G.711. WHIP is WebRTC, so
**the Interpreter → server leg is Opus, necessarily**. AAC is not available there at any
price. G.711 is 64 kbps narrowband telephony and worse than either.

So this entire comparison is about **one leg only**: server → Listener, inside LL-HLS. And
it is only a live question if the iPhone test in
[`docs/issues/ios-opus-playback.md`](../issues/ios-opus-playback.md) fails.

## Why not just publish AAC and skip the transcode entirely?

The obvious question, and the answer is a hard constraint rather than a preference.

**WHIP is WebRTC, and WebRTC has no AAC.** RFC 7874 (*WebRTC Audio Codec and Processing
Requirements*) mandates exactly two: Opus and G.711 (PCMA/PCMU). AAC is not in the set,
and no browser implements an AAC RTP payload for sending. Every major browser encodes
microphone audio as Opus by default.

MediaMTX confirms this from its own side. The complete list of audio codecs it advertises
for **incoming** WHIP tracks (`internal/protocols/webrtc/inbound_track.go`) is:

1. `audio/multiopus` — 3-8 channel Opus
2. `audio/opus` — 48 kHz stereo, the one every browser actually picks
3. `audio/G722`
4. `audio/PCMU`, `audio/PCMA`
5. `audio/L16` — uncompressed PCM

**No AAC anywhere on that list.** Not an omission MediaMTX could fix; there is nothing for
it to accept.

### So what would AAC ingest actually require?

Protocols that *do* carry AAC — RTMP, SRT, RTSP — are all publishable, and all three share
one disqualifying property: **none can be published from a browser.** Choosing AAC ingest
therefore means:

- The Broadcast Page cannot exist. Publishing moves to a native tool on each Interpreter
  Mac.
- OBS does not rescue this. Its lack of an audio-only output mode applies to its RTMP
  output too, not just WHIP — see [ADR 0002](../adr/0002-no-tls-for-listeners.md). You
  would be building and maintaining a purpose-built native publisher for three machines,
  driven by volunteers, to replace a web page.
- As a side effect [ADR 0002](../adr/0002-no-tls-for-listeners.md) would collapse to "no
  TLS anywhere", since without `getUserMedia` there is no secure-context requirement. That
  is a genuine simplification, and it is not worth what it costs.

WebCodecs can encode AAC in the browser, but it needs a transport to carry it — which
means MoQ, rejected in [ADR 0003](../adr/0003-whip-in-ll-hls-out.md) on three independent
grounds. G.711 is not an escape either: 8 kHz narrowband at 64 kbps is worse than Opus at
32 kbps, and being neither AAC nor Opus it would still need transcoding for iOS.

### The cost of keeping Opus, stated honestly

One real thing is lost: **tandem coding.** Opus at 32 kbps decoded and re-encoded to AAC is
two lossy passes where AAC end-to-end would be one. For a single speaking voice off a
mixer line feed at these bitrates this is acceptable, but it is not free, and it is the
strongest argument for the AAC-ingest side.

It loses anyway. The transcode is one server-side process that costs nothing when idle;
AAC ingest costs a native application on three machines and the loss of browser
publishing, which is the whole shape of the Broadcast Page.

## Comparison

| | **Opus** | **AAC-LC** |
|---|---|---|
| **In HLS on iOS Safari** | **Not supported.** Apple Media Engineer: "Opus is not listed as a supported codec in either the Guidelines or the Tech Specs." | **Native and universal.** The reference codec for HLS. |
| **Elsewhere on iOS** | MP4 container only, iOS 17+. Not HLS. | Everywhere, every version. |
| **Android, browser (Chrome + hls.js)** | Works. | Works. |
| **Android, native** | Decode since 5.0 (WebM/Matroska). Android 12+ added hardware decode **for WebRTC only**, not for file/HLS playback. | Native, hardware-accelerated. |
| **Desktop browsers** | Chrome, Firefox, Edge: yes. Safari: CAF/WebM/MP4, **not HLS**. | All, including Safari. |
| **Hardware decode on phones** | Effectively none for this path — software fallback on both platforms. | **Yes, both platforms.** |
| **Speech quality @ 32 kbps** | Excellent — this is Opus's design centre. | Poor to fair. |
| **Bitrate for equal speech quality** | ~24–32 kbps | ~48–64 kbps |
| **Algorithmic latency** | ~26.5 ms at default 20 ms frames. Lowest of any mainstream codec. | ~21 ms frame plus encoder look-ahead. HE-AAC is far worse (SBR/PS add a lot). |
| **Available for WHIP ingest** | **Mandatory.** | Not available. |
| **Standardisation** | RFC 6716. | ISO/IEC 14496-3. Both settled; neither is a risk. |

## What actually matters here, and what doesn't

**Latency: irrelevant.** The gap between the two is a few milliseconds. `PART-HOLD-BACK`
is 2.5 s. Codec latency is three orders of magnitude below the thing that dominates, and
choosing a codec on this axis would be measuring the wrong quantity.

**Bitrate: nearly irrelevant.** Opus is genuinely ~2× more efficient for speech, but the
absolute numbers are small. Current measured cost is ~53 kbps per Listener (Opus stereo
plus HLS overhead). AAC-LC **mono** at 48–64 kbps lands at roughly 69–85 kbps once the
same overhead is added. At 50 Listeners that is 3.5–4.3 Mbps against today's 2.7 Mbps —
both comfortably inside any working access point. Note the mono downmix does most of the
work of closing the gap: the Interpreter is one voice off a mixer line feed, so stereo
carries nothing, and only the WHIP muxer's refusal to accept mono forces `-ac 2` on the
ingest side.

**Battery: mildly relevant, and the one real argument for AAC beyond compatibility.**
AAC decodes in hardware on both platforms; Opus falls back to software. Hardware decode is
commonly cited as using a fraction of the power of software decode, and one vendor
benchmark claims ~63% higher CPU and ~19% higher battery drain per minute when forced to
software (Pixel 8 Pro / iOS 17.4 — treat the exact figure as marketing, the direction as
real). For audio-only at these bitrates the absolute cost is small either way. It matters
more than it looks only because of the shape of this use case: a phone in a pocket, screen
off, for 40–90 minutes, where the decoder is one of the few things still running.

**Compatibility: decisive.** Opus does not play in HLS on iOS, full stop. Nothing else on
this list outweighs a platform that cannot play the stream.

## Recommendation

**If the iPhone test passes** — keep Opus everywhere and change nothing. It is the better
codec, it is what WHIP delivers, and no transcode step means no third container, no added
latency, and no quality loss from re-encoding.

**If the iPhone test fails** — transcode to **AAC-LC, mono, 48–64 kbps, and serve AAC to
everyone.** Specifically:

- **Not dual-codec.** Serving Opus to Android and AAC to iOS doubles the paths — twelve
  entries across six Channels — and every one of them has to be hand-maintained in two
  files under ADR 0004. That complexity is a worse trade than ~1 Mbps of aggregate LAN
  bandwidth.
- **AAC-LC, not HE-AAC.** HE-AAC is better at low bitrates but adds real SBR latency
  against a budget that is already spent, and has more device-specific edge cases. At
  48–64 kbps mono, a single speaking voice off a line feed is easy material; plain AAC-LC
  is sufficient.
- **Mono.** Ingest is forced to stereo by the WHIP muxer, but the content is one voice.
  Downmix in the transcode step and recover most of the bitrate difference.
- **Measure the added latency** of the transcode hop against the 2–5 s budget before
  committing. It should be small, but it is spent from a budget with a stated ceiling.

## The honest summary

Opus is the better codec and this project would use it everywhere if Apple supported it in
HLS. Apple does not. Since re-encoding is required anyway to reach iOS, the choice
collapses to "one codec everyone can play" — which is AAC — and the cost of that is a
transcode hop and about 1 Mbps of LAN traffic nobody will notice.

## Sources

- [Does iOS HLS support opus audio? — Apple Developer Forums](https://developer.apple.com/forums/thread/759210) (Apple Media Engineer response)
- [Opus Audio Codec: Browser Support, Features, Containers](https://www.testmuai.com/learning-hub/opus-audio-codec-browser-support/)
- [HLS: Browser Support, Codecs, Known Issues](https://www.testmuai.com/learning-hub/hls-browser-support/)
- [Comparison — Opus Codec (opus-codec.org)](https://opus-codec.org/comparison/)
- [Summary of Opus listening test results (IETF)](https://www.ietf.org/archive/id/draft-ietf-codec-results-00.html)
- [Low Bitrate Listening Test, 32kbps, HE-AAC vs LC-AAC vs Opus — HydrogenAudio](https://hydrogenaudio.org/index.php?topic=114312.0)
- [AAC vs Opus: Audio Quality, Latency & Best Uses](https://vibbit.ai/blog/aac-vs-opus-audio) (vendor blog — source of the battery figure, treat as indicative only)
- [MediaMTX HLS read docs](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/06-hls.md)
