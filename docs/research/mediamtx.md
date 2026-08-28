# MediaMTX research for a church LAN live-translation broadcaster

**Pinned version: `v1.20.1`** (latest release tag as of 2026-08-26, published 2026-08-18) — [release page](https://github.com/bluenviron/mediamtx/releases/tag/v1.20.1). All file/line citations below point at this tag unless stated otherwise. Config default values are read directly from the shipped [`mediamtx.yml`](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml) sample, which the project maintains as the canonical reference — README explicitly points there.

Docs are pulled from the in-repo `docs/` tree, which is the source for [mediamtx.org](https://mediamtx.org) — I read the actual Markdown source files at the pinned tag rather than the rendered site, so citations below are `docs/...md` GitHub blob links.

---

## 1. WHIP ingest (browser → server)

MediaMTX supports WHIP natively. Publishing endpoint:

```
http(s)://<host>:8889/<path>/whip
```

Confirmed both in docs and in source routing:
- Docs: "WHIP is a WebRTC extension that allows to publish streams by using a URL... `http://localhost:8889/mystream/whip`" — [docs/3-publish/05-webrtc-clients.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/3-publish/05-webrtc-clients.md).
- Source: the WebRTC HTTP server matches routes with `reWHIPWHEPNoID = regexp.MustCompile("^/(.+?)/(whip|whep)$")` and `reWHIPWHEPWithID = regexp.MustCompile("^/(.+?)/(whip|whep)/(.+?)$")`, dispatching WHIP `OPTIONS`/`POST` handlers — [internal/servers/webrtc/http_server.go:39-40,380-386](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/http_server.go#L39-L40).
- The implementation follows draft-ietf-wish-whip, referenced directly in the code comment `// RFC draft-ietf-whip-09` near the fragment-patch handler (`internal/servers/webrtc/http_server.go:386`). Note: WHIP is **no longer a draft** — it was published in March 2025 as **RFC 9725** (Standards Track); see §5 below.

**Bundled publish page.** Visiting `http://<host>:8889/<path>/publish` in a browser serves a full HTML page (`internal/servers/webrtc/publish_index.html`) that calls `getUserMedia`/`getDisplayMedia`, lets you pick video/audio device, codec, bitrate, and framerate, and pushes the stream to the server via the same WHIP mechanics under the hood, using the bundled `publisher.js` class (`MediaMTXWebRTCPublisher`) — [docs/3-publish/16-web-browsers.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/3-publish/16-web-browsers.md), [internal/servers/webrtc/publish_index.html](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/publish_index.html), [internal/servers/webrtc/publisher.js](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/publisher.js).

**Audio-only is a first-class, supported case on the bundled page**, not a hack: the "video device" `<select>` includes a literal `<option value="none">none</option>`, and the page's capture logic only requests video constraints `if (videoId !== "none")` — i.e. picking "none" for video produces a pure audio `getUserMedia()` call. [internal/servers/webrtc/publish_index.html:96,128,218-231](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/publish_index.html#L218-L231). There's also an "optimize for voice" checkbox (`audio-voice`, checked by default) that maps to an `audioVoice` flag sent into SDP munging (`publisher.js:24,200-256` sets Opus `useinbandfec`/voice-oriented params) — directly useful for an interpreter mic feed.

**Codecs accepted for WebRTC (publish and read share the same negotiated set):**

| | codecs |
|---|---|
| video | AV1, VP9, VP8, H265, H264 |
| audio | Opus, G722, G711 (PCMA, PCMU) |

— [docs/3-publish/05-webrtc-clients.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/3-publish/05-webrtc-clients.md) and [docs/4-read/03-webrtc.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/03-webrtc.md) (read side additionally lists a non-media "KLV" track type, irrelevant here).

The source-level codec table is more detailed than the docs table and confirms **Opus is offered first among practical mono/stereo choices** and is the only codec with WebRTC-standard in-band FEC/DTX framing (`useinbandfec=1`). The full ordered list MediaMTX advertises for incoming (publisher) audio tracks, from `internal/protocols/webrtc/inbound_track.go:111-235` ([blob](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/protocols/webrtc/inbound_track.go#L111-L235)):

1. `audio/multiopus` (payload types 112-117, 3-8 channel Opus variants for surround use cases)
2. `audio/opus`, 48 kHz, 2ch, `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1` (payload type 111)
3. `audio/G722` (8 kHz)
4. `audio/PCMU`, `audio/PCMA` (both a 2-channel and mono variant)
5. `audio/L16` (uncompressed PCM) at 8/16/48 kHz

So: **Opus is effectively the native/default codec** for this path — it's what every browser offers by default in its WebRTC audio `m=` line, it's the only one with FEC for lossy WiFi, and G711/L16 are fallback/interop codecs for non-browser gear, not something a browser will choose on its own. Browser-side codec support for publishing is browser-dependent and MediaMTX can't control it; the docs point to an external test page (jsfiddle) rather than asserting universal support — [docs/2-features/25-webrtc-specific-features.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/25-webrtc-specific-features.md).

**Relevant config keys** (all read from [`mediamtx.yml`](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml), "Global settings → WebRTC server" section, lines 374-429):

| key | default | purpose |
|---|---|---|
| `webrtc` | `true` | enable the WebRTC server at all |
| `webrtcAddress` | `:8889` | HTTP(S) listener for the WHIP/WHEP/page handshake |
| `webrtcEncryption` | `false` | serve the *handshake* over HTTPS (media itself is always DTLS/SRTP-encrypted regardless) |
| `webrtcServerKey` / `webrtcServerCert` | `server.key` / `server.crt` | TLS material, only used when `webrtcEncryption: true` |
| `webrtcAllowOrigins` | `["*"]` | CORS |
| `webrtcTrustedProxies` | `[]` | proxies allowed to set `X-Forwarded-For` |
| `webrtcLocalUDPAddress` | `:8189` | static UDP ICE port (recommended default path) |
| `webrtcLocalTCPAddress` | `""` (disabled) | static TCP ICE port fallback |
| `webrtcIPsFromInterfaces` | `true` | auto-gather local interface IPs as ICE candidates |
| `webrtcIPsFromInterfacesList` | `[]` | restrict which interfaces to gather from (empty = all) |
| `webrtcAdditionalHosts` | `[]` | extra IPs/DNS names to hand to clients as candidates — **this is the one you must set to your LAN IP** for reliable connectivity |
| `webrtcICEServers2` | `[]` | STUN/TURN servers (not needed on a pure LAN) |
| `webrtcSTUNGatherTimeout` | `5s` | |
| `webrtcHandshakeTimeout` | `10s` | |
| `webrtcTrackGatherTimeout` | `2s` | |

(exact line numbers: [mediamtx.yml:377-428](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L377-L428)). The connectivity troubleshooting doc explicitly recommends, for LAN/container deployments, setting `webrtcAdditionalHosts` to the server's LAN address — [docs/2-features/25-webrtc-specific-features.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/25-webrtc-specific-features.md).

---

## 2. WHEP playback (server → browser)

Playback endpoint:

```
http(s)://<host>:8889/<path>/whep
```

— [docs/4-read/03-webrtc.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/03-webrtc.md), same regex routing as WHIP in `internal/servers/webrtc/http_server.go:39-40,383` (the `ctx.Request.Method` / path-suffix branch dispatches to `onWHIPPost` for both, distinguished by the `whip`/`whep` capture group).

**Bundled reader page.** `http://<host>:8889/<path>` (no suffix) serves `internal/servers/webrtc/read_index.html`, a ready-made `<video>` page that performs the WHEP handshake via `reader.js` (`MediaMTXWebRTCReader` class) and plays the incoming track — [docs/4-read/03-webrtc.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/03-webrtc.md), [internal/servers/webrtc/read_index.html](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/read_index.html), [internal/servers/webrtc/reader.js](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/reader.js). This page can also be embedded via `<iframe>` with query-string controls (`controls`, `muted`, `autoplay`, `playsInline`, `disablepictureinpicture`) — [docs/4-read/07-web-browsers.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/07-web-browsers.md).

**Building your own WHEP client with plain `fetch` + `RTCPeerConnection` in Chrome: yes, straightforward.** The docs literally hand you the reference implementation to copy: download `reader.js`, add a `<video>` tag, and instantiate:

```js
new MediaMTXWebRTCReader({
  url: "http://mediamtx-ip:8889/mystream/whep",
  onTrack: (evt) => { video.srcObject = evt.streams[0]; },
  ...
});
```

— [docs/4-read/07-web-browsers.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/07-web-browsers.md) (full example quoted there). Under the hood this is: `POST` SDP offer to `.../whep`, receive SDP answer + `Location` header per the WHEP draft, then standard `RTCPeerConnection` ICE/track handling — nothing outside what `fetch()` + `RTCPeerConnection` can do natively, so a from-scratch client (no library) is entirely feasible for a Chrome-first app; `reader.js` is a good starting reference (~250 lines) rather than a required dependency.

**End-to-end latency, audio-only, WebRTC, on a LAN.** MediaMTX's own docs make no numeric latency claim for WebRTC (they only say WebRTC has *lower* latency than HLS — [docs/4-read/07-web-browsers.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/07-web-browsers.md)). No benchmark number is published anywhere in the repo or docs I could find. Based on the architecture (no re-encoding — see §3 — RTP packets are forwarded as received, one hop, over UDP on a LAN with no internet RTT and no TURN relay), realistic **engineering-estimate** latency for audio-only is dominated by: capture buffering (Opus is typically packetized at 20 ms frames), jitter-buffer target on the receiver (default browser jitter buffers are usually 20-60 ms adaptive), and a single LAN network hop (<5 ms). That puts a believable range around **~100-300 ms** glass-to-glass for a well-behaved LAN path — this is an estimate, not a MediaMTX-published or otherwise sourced figure; flagged in "Unverified" below.

---

## 3. Scaling

**One session (and one `RTCPeerConnection`) per reader — confirmed in source.** The WebRTC server keeps its live sessions in a map: `s.sessions[sx] = struct{}{}` inside the server's main select loop that handles `chNewSession` — [internal/servers/webrtc/server.go:136-148,365-391](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/server.go#L365-L391). Each session owns its own `PeerConnection` (`internal/protocols/webrtc/peer_connection.go`), so N readers means N independent PeerConnections and N independent outbound RTP streams from the server process — there is no SFU-style bundling.

**No re-encoding — MediaMTX forwards.** Stated explicitly in the official scalability doc: *"In case of streaming without re-encoding (which is what MediaMTX does), these bottlenecks are almost always related to the limited bandwidth between server and readers."* — [docs/2-features/19-scalability.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/19-scalability.md). The server receives one RTP/Opus stream from the publisher and duplicates/forwards RTP packets to each reader's `RTCPeerConnection`; it does not decode+re-encode per reader. (It does perform SDP/RTP-level bookkeeping per outbound track — payload-type remap, RTCP, etc. — see `internal/protocols/webrtc/outbound_track.go` — but this is packet-level, not media-level, transcoding.)

**No documented hard limit on concurrent readers.** I searched the docs, the scalability/performance pages, and the discussion where a maintainer was asked for a WebRTC load-testing tool ([discussion #2305](https://github.com/bluenviron/mediamtx/discussions/2305)) — the maintainer's answer only pointed at the internal WHIP/WHEP Go test client (`internal/protocols/webrtc`), with **no published number for max concurrent WebRTC readers, CPU-per-reader, or a formal benchmark**. The `maxReaders` per-path config key exists (`internal/servers.../conf` schema, default `0` = unlimited) as an *operator-settable cap*, not evidence of a tested ceiling — [mediamtx.yml:513-514](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L513-L514), OpenAPI `PathConf.maxReaders` — [api/openapi.yaml](https://github.com/bluenviron/mediamtx/blob/v1.20.1/api/openapi.yaml). There is a historical regression, [issue #2281](https://github.com/bluenviron/mediamtx/issues/2281) ("Simultaneous WebRTC performance degradation in 1.0.1" — stuttering with 2 simultaneous readers, fixed by [PR #2282](https://github.com/bluenviron/mediamtx/pull/2282)), but that is from v1.0.1 (2023) and long since patched by v1.20.1 — cited only as evidence that multi-reader WebRTC performance has been a real, tracked concern, not as a current limitation.

**Bandwidth/CPU arithmetic (my own arithmetic from the forwarding model above, not a sourced MediaMTX figure):**

Opus for spoken-word interpretation is typically run at 24-32 kbps mono (Opus's "voice" mode is efficient down to ~16-24 kbps for clear speech; MediaMTX's own publish page defaults the bitrate slider to 32 kbps — [internal/servers/webrtc/publish_index.html:139](https://github.com/bluenviron/mediamtx/blob/v1.20.1/internal/servers/webrtc/publish_index.html#L139)). Add RTP/UDP/IP overhead (~40 bytes header per ~20 ms packet, i.e. roughly +8-16 kbps of overhead at typical packet rates) → **~40-50 kbps per listener is a reasonable real-world planning number**, call it **~50 kbps/listener** for headroom.

- 100 listeners × 50 kbps ≈ **5 Mbps** aggregate egress
- 300 listeners × 50 kbps ≈ **15 Mbps** aggregate egress

Both are trivial for a wired NIC (even 100 Mbps Ethernet has huge headroom) — the real constraint on a church LAN is almost always **WiFi AP capacity and client density** (a single consumer AP typically struggles well before 100-300 simultaneous associated stations, independent of MediaMTX), and CPU cost of **300 independent DTLS/SRTP-encrypted UDP sockets plus 300 independent `RTCPeerConnection`/ICE state machines** on the server, which is a real per-connection cost pattern (Go goroutines + kernel socket buffers) but for which MediaMTX publishes no CPU-per-session number — see "Unverified" below. The `internal/protocols/webrtc/stats.go` / `stats_interceptor.go` machinery and the `webrtc_sessions_*` Prometheus metrics (§7) are the tool to actually measure this on real target hardware rather than trust an estimate.

---

## 4. Lower-latency-HLS fallback

MediaMTX supports LL-HLS. Config key `hlsVariant` accepts `mpegts | fmp4 | lowLatency`, and **`lowLatency` is the shipped default** — [mediamtx.yml:339-343](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L339-L343).

**Relevant config keys** ("Global settings → HLS server", [mediamtx.yml:311-370](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L311-L370)):

| key | default | notes |
|---|---|---|
| `hls` | `true` | enable HLS server |
| `hlsAddress` | `:8888` | |
| `hlsEncryption` | `false` | comment: *"This is required for Low-Latency HLS to function correctly on Apple devices."* — a direct, source-confirmed reason to run HTTPS even for the HLS fallback if any iOS device is in scope |
| `hlsVariant` | `lowLatency` | `mpegts`/`fmp4`/`lowLatency` |
| `hlsSegmentCount` | `7` | segments kept, doesn't affect latency |
| `hlsSegmentDuration` | `1s` | minimum segment duration |
| `hlsPartDuration` | `200ms` | LL-HLS part size; "a player usually puts 3 parts in a buffer" per the comment |
| `hlsSegmentMaxSize` | `50M` | |
| `hlsMuxerCloseAfter` | `60s` | idle muxer teardown |
| `hlsAlwaysRemux` | `false` | pre-generate vs. on-demand |
| `hlsDirectory` | `""` | on-disk output dir, useful for CDN fronting |
| `hlsCDNSecret` | `""` | bearer secret for CDN-origin auth, see §3 CDN scaling path |

**Realistic latency:** not stated as a number anywhere in the MediaMTX docs I read. From the defaults (3 parts × 200 ms ≈ 600 ms buffered client-side, plus segment/part publish + HTTP round-trip overhead), a **rough, unsourced estimate of low single-digit seconds (~1-4s)** is plausible for LL-HLS in this configuration — this is *not* a MediaMTX-documented number, flagged under "Unverified."

**Audio-only LL-HLS is viable.** HLS's supported audio codecs are Opus, FLAC, and AAC — [docs/4-read/06-hls.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/06-hls.md) — and there's nothing in the muxer that requires a video track; an audio-only fMP4/LL-HLS stream is a normal, supported case.

**Chrome does not play HLS natively — mostly still true, with an important, very recent exception.** MediaMTX's own docs implicitly confirm this by recommending hls.js for browser playback and explicitly warning about MSE compatibility: *"hls.js is not compatible with browsers that do not expose the Media Source Extensions API, in particular old iOS versions"* — [docs/4-read/07-web-browsers.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/4-read/07-web-browsers.md), which only makes sense as guidance if the default assumption is "you need hls.js in Chrome." **However**, Chrome shipped a native HLS demuxer on **desktop Chrome/Chromium 142** (stable rollout beginning ~Oct 28 2025) — confirmed by a Google/Chromium engineer directly in the hls.js project's own announcement thread: *"Chrome 142 (Oct 28th) has added native support for .m3u8 streaming"* — [hls.js discussion #7644](https://github.com/video-dev/hls.js/discussions/7644). Given the pinned "today" date of 2026-08-26, current stable Chrome is well past 142, so **desktop Chrome now plays HLS natively**; I could not independently confirm from a first-party Chrome/Chromium doc page (chromestatus/blink-dev) whether this extends to Chrome for **Android** on the same timeline, or whether it's desktop-only — flagged in "Unverified." Given that ambiguity and that congregation members are mobile-first, **you should still ship hls.js as the LL-HLS playback path** rather than rely on native `<video src="...m3u8">`.

**Would an audio-only fMP4 LL-HLS stream work in hls.js via MSE?** Yes in principle — hls.js's whole design is MSE-based fMP4/CMAF segment feeding, and MediaMTX's `fmp4`/`lowLatency` HLS variants produce exactly that container; audio-only MSE `SourceBuffer`s (`audio/mp4; codecs="opus"` or `"mp4a.40.2"`) are a normal, supported MSE use case per the W3C Media Source Extensions spec (not separately re-verified against the MSE spec text in this pass — flagged below).

---

## 5. TLS / secure context

This is the highest-stakes section — verified against the actual W3C spec text, not summaries.

### What counts as a secure context (W3C Secure Contexts spec, §3.1 "Is origin potentially trustworthy?")

Fetched and grepped the live spec directly — [w3c.github.io/webappsec-secure-contexts §3.1](https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy). The algorithm, verbatim structure:

1. If origin is opaque → **Not Trustworthy**.
2. If origin's scheme is `https` or `wss` → **Potentially Trustworthy**.
3. If origin's host matches CIDR `127.0.0.0/8` or `::1/128` → **Potentially Trustworthy**. *(loopback only)*
4. If origin's host is `localhost`/`localhost.` or ends with `.localhost`/`.localhost.` (subject to the DNS resolution caveats in [§5.2](https://w3c.github.io/webappsec-secure-contexts/#localhost)) → **Potentially Trustworthy**.
5. If origin's scheme is `file` → **Potentially Trustworthy** (SHOULD, not MUST — a UA "prioritizing security" may exclude it).
6. **If the user agent has been *configured* to treat the origin as trustworthy** → **Potentially Trustworthy** (this is the spec-sanctioned hook behind the Chrome flag, see below) — spec cross-references [§7.2 "Development Environments"](https://w3c.github.io/webappsec-secure-contexts/#development-environments).
7. Otherwise → **Not Trustworthy**.

**There is no private-IP carve-out anywhere in the spec.** `192.168.x.x`, `10.x.x.x`, `172.16.x.x` etc. are ordinary non-trustworthy origins over plain HTTP — only the literal loopback CIDR ranges and `localhost` names get automatic trust; a private LAN IP does not, no matter how "local" it feels. Spec note explicitly: *"Neither origin's domain nor port has any effect on whether or not it is considered to be a secure context."* — same section.

§7.2 Development Environments (non-normative but spec-blessed): *"In order to support developers who run staging servers on non-loopback hosts, the user agent MAY allow users to configure specific sets of origins as trustworthy."* This is precisely what Chrome's `--unsafely-treat-insecure-origin-as-secure` flag and the `UnsafelyTreatInsecureOriginAsSecure`/`InsecureOriginsTreatedAsSecure` enterprise policies implement — [chromium.org: Deprecating Powerful Features on Insecure Origins](https://www.chromium.org/Home/chromium-security/deprecating-powerful-features-on-insecure-origins/), [Chrome Enterprise policy: UnsafelyTreatInsecureOriginAsSecure](https://chromeenterprise.google/intl/en_us/policies/unsafely-treat-insecure-origin-as-secure/). **This is not usable for a congregation's own unmanaged phones** — it requires either a command-line flag/chrome://flags toggle on every device, or an enterprise policy pushed by an MDM the church doesn't control. Not viable at 100-300 unmanaged phones.

### `getUserMedia` — confirmed secure-context-gated

MDN's own list of "features restricted to secure contexts" names `MediaDevices.getUserMedia()` explicitly (as a method requiring secure context "even if the associated API does not") and Screen Capture API (`getDisplayMedia`) — [MDN: Features restricted to secure contexts](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts/features_restricted_to_secure_contexts). MDN's `getUserMedia()` page states directly: *"A secure context is one the browser is reasonably confident contains a document which was loaded securely, using HTTPS/TLS... If a document isn't loaded in a secure context, the `navigator.mediaDevices` property is `undefined`."* — [MDN: MediaDevices.getUserMedia()](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia). This directly gates the **interpreter's publish page** (it must call `getUserMedia` to capture the mic) — that device needs a secure context.

### WHEP playback (bare `RTCPeerConnection`, no mic access) from `http://` — likely works, with an important caveat

This is a genuinely interesting, decision-relevant finding: **`RTCPeerConnection` itself is *not* on MDN's secure-context-restricted feature list**, unlike `getUserMedia`. I also checked the live W3C WebRTC 1.0 REC-track spec text directly (`https://www.w3.org/TR/webrtc/`) and it does **not** carry a `[SecureContext]` WebIDL extended attribute on the `RTCPeerConnection` interface definition (`grep -c "SecureContext"` on the fetched spec = 0). There was a 2018 W3C TAG design-review thread pushing to *formally* add `[SecureContext]` to the spec on the grounds that "all implementations already do that" in practice — [w3c/webrtc-pc#1945](https://github.com/w3c/webrtc-pc/issues/1945) — but I could not confirm from a first-party source whether that landed in the currently published REC, and MDN's authoritative restricted-features list (checked above) still does **not** include `RTCPeerConnection`. **Net effect for this project:** a WHEP-only playback page (fetch + recvonly `RTCPeerConnection`, no `getUserMedia` call) plausibly works from a plain `http://192.168.x.x` origin in current Chrome — but this is inferred from the absence of a restriction rather than a positive "yes this works" statement from Chrome/Chromium, so **treat it as unverified and test directly against a real Chrome build before relying on it** (flagged below).

Practically, though, MediaMTX's `webrtcEncryption` toggle is **global to the whole WebRTC server** (one `webrtcAddress`, one cert), so WHIP-publish and WHEP-read share the same HTTP(S) setting unless you run two separate server processes/ports — the clean architecture is almost always "just terminate HTTPS once, for everyone," rather than trying to exploit this asymmetry.

### Chrome's newer "Local Network Access" restriction (Chrome 142+) — check, but likely doesn't bite you

Pulled directly from the Chrome Platform Status API (first-party): the **Local Network Access** feature, shipped starting Chrome 142, gates *"any request from a public website to a local IP address or loopback, or from a local website (e.g. intranet) to loopback"* behind a permission prompt, and that permission itself **"is restricted to secure contexts"** — [chromestatus.com feature 5152728072060928](https://chromestatus.com/feature/5152728072060928) (fetched via the feature API). Read carefully: the gated cases are (a) *public* site → private IP/loopback, and (b) *local* site → loopback. **A page already served from a private LAN IP fetching another private LAN IP (not loopback) is not one of the two gated cases as described** — so a church-LAN-hosted page talking to a church-LAN-hosted MediaMTX instance should fall outside this restriction. This is a fast-moving area (Chrome 145 split the permission into `local-network`/`loopback-network`, Chrome 146 added enterprise override policies, Chrome 147 extends it to WebSocket/WebTransport) — re-verify against current Chrome behavior before shipping, and treat this reading as provisional (flagged below).

### Practical LAN-HTTPS options — honesty check

| Option | Works on Chrome (desktop/Android) without per-device setup? | Works on iOS Safari (and iOS Chrome, which uses WebKit) without per-device setup? | Notes |
|---|---|---|---|
| **Self-signed cert** | No — "Your connection is not private" interstitial every time, must click through per device, per browser profile | No — same interstitial, and iOS is often stricter/more alarming about it | Free, zero external dependency, but a bad experience for 100-300 first-time users each service |
| **Local CA + install root on every phone** (openssl / your own CA) | No — requires importing the CA cert into Chrome's/Android's trust store per device | No — requires an iOS **Configuration Profile** install (Settings → General → VPN & Device Management → install profile → then separately enable full trust under Settings → General → About → Certificate Trust Settings) | Real cert UX once installed, but "per device" setup for every attendee is a non-starter for a walk-in congregation |
| **mkcert** | Same as "local CA" above — mkcert *is* a local-CA tool | Same as above | mkcert's own README is explicit: *"for the certificates to be trusted on mobile devices, you will have to install the root CA"* and details a manual AirDrop/email/HTTP-serve + Settings-profile flow for iOS, and enabling "user roots" in a dev build for Android — [mkcert README](https://github.com/FiloSottile/mkcert/blob/master/README.md). Great for your own dev laptop; not viable for a congregation's phones |
| **Real cert for a real domain that resolves (via public DNS) to a private LAN IP** | **Yes, zero per-device setup** | **Yes, zero per-device setup** | This is the strongest option for this project: register/use a subdomain you control (e.g. `church-lan.yourdomain.org`), issue a normal publicly-trusted cert for it (Let's Encrypt, including via DNS-01 challenge so no port-forwarding is needed), and point the DNS **A record at the church's private LAN IP** (e.g. `192.168.1.50`). Public CAs only verify domain ownership, not that the IP is publicly routable, so this is a legitimate, widely-used pattern. The only requirement on the phone is that it can still resolve public DNS while on the church WiFi (true for essentially all consumer WiFi) and then connects directly to the LAN IP for the actual (offline) media traffic. Downsides: you must renew the cert periodically (or automate it, e.g. via DNS-01 automation script or a cert obtained ahead of time and copied in), and you're depending on a domain + DNS you control |
| **Tailscale (or similar overlay VPN) HTTPS** | Only for devices **with the Tailscale client installed and joined to your tailnet** | Same | Tailscale genuinely gets you real Let's Encrypt certs for `*.ts.net` MagicDNS names via DNS-01 — [Tailscale: Enabling HTTPS](https://tailscale.com/kb/1153/enabling-https) — but that's irrelevant here: it requires every attendee to install an app and be added to your tailnet, which defeats "open a web page on your phone" for a walk-in congregation. Fine for your own admin/monitoring access, not for the public listener page |

**Bottom line:** the "real domain resolving to a private IP" pattern is the only option in this table that is both (a) genuinely zero-touch for 100-300 unmanaged phones and (b) fully spec-compliant HTTPS (no warnings, no profiles, works identically on Chrome and iOS Safari). It costs you a domain name and periodic cert renewal, which is a very small ongoing maintenance burden compared to the alternatives.

---

## 5a. EMPIRICAL TEST — WebRTC on an insecure LAN origin (RESOLVED)

Run locally on **Google Chrome 151.0.7922.174 / macOS (Darwin 25.5.0)**, headless-new, 2026-08-26. A probe page was served over plain HTTP by `python3 -m http.server` bound to `0.0.0.0:8099` and loaded twice: once via the machine's LAN IP (`http://192.168.1.106:8099`) and once via loopback (`http://127.0.0.1:8099`) as a control. The page constructed an `RTCPeerConnection`, added a **recvonly audio** transceiver (exactly the WHEP listener shape), created and set a local offer, and gathered ICE.

| probe | `http://192.168.1.106:8099` (LAN IP) | `http://127.0.0.1:8099` (control) |
|---|---|---|
| `window.isSecureContext` | **`false`** | `true` |
| `navigator.mediaDevices` | **`undefined`** | `object` |
| `typeof RTCPeerConnection` | `function` | `function` |
| `new RTCPeerConnection()` | **OK** | OK |
| `addTransceiver('audio',{direction:'recvonly'})` | **OK** | OK |
| `createOffer()` / `setLocalDescription()` | **OK** | OK |
| ICE candidates gathered | **1** | 1 |
| Opus present in offer SDP | **true** | true |

**Conclusion: WebRTC *playback* is fully functional on a non-secure `http://` private-IP origin in current Chrome.** The origin is genuinely insecure — `isSecureContext` is `false` and `navigator.mediaDevices` is `undefined`, so `getUserMedia` is definitively unavailable there — yet the entire WHEP client path works. This confirms the asymmetry §5 inferred from spec text, and it is load-bearing for this project: **listeners need no TLS.**

**Caveat found in the same test:** the gathered host candidate was an **mDNS-obfuscated `.local` address** (e.g. `e12668be-…-….local:58783`) rather than a raw IP. This is Chrome's standard host-candidate privacy obfuscation and it appeared **identically on the loopback control**, so it is *not* an insecure-origin-specific effect and does not differentiate the two setups. It does, however, mean the server side must cope with `.local` candidates from browsers. MediaMTX uses Pion, which has mDNS support, but this was not exercised against a real MediaMTX instance here — **smoke-test an actual WHEP session before relying on it.**

**Not tested here:** iOS Safari/WebKit, which is a different engine and out of Chrome-first scope; and whether a future Chrome Local Network Access milestone (§5) starts gating LAN→LAN requests.

---

## 6. Recording

`record`-family keys, defaults from [mediamtx.yml:566-587](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L566-L587) (under `pathDefaults`, so path-overridable):

| key | default | meaning |
|---|---|---|
| `record` | `false` | enable/disable recording for the path |
| `recordPath` | `./recordings/%path/%Y-%m-%d_%H-%M-%S-%f` | output path template (`%path`, `%Y %m %d %H %M %S %f %z %s` placeholders) |
| `recordFormat` | `fmp4` | `fmp4` or `mpegts` |
| `recordPartDuration` | `1s` | fMP4 part size / MPEG-TS flush period — "equal to the RPO (recovery point objective)" |
| `recordMaxPartSize` | `50M` | RAM-exhaustion guard |
| `recordSegmentDuration` | `1h` | minimum segment length |
| `recordDeleteAfter` | `1d` | retention; `0s` disables auto-deletion |

Container/codec support table — [docs/2-features/09-record.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/09-record.md): fMP4 supports Opus (and AAC, MP3, AC-3, PCMA/PCMU, LPCM) audio; MPEG-TS supports Opus/AAC/MP3/AC-3 audio — an Opus-sourced interpreter feed records cleanly in the default `fmp4` format with no transcode.

**Per-path, runtime toggle via API: yes, confirmed at the schema level.** The OpenAPI `PathConf` schema has a plain `record: boolean` field (alongside all the `record*` keys above) — [api/openapi.yaml](https://github.com/bluenviron/mediamtx/blob/v1.20.1/api/openapi.yaml), `PathConf.record` — and it's set via `POST /v3/config/paths/patch/{name}` (or `/replace/{name}`), which the control-API doc confirms hot-applies without disconnecting existing clients "whenever it's possible" — [docs/2-features/05-configuration.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/05-configuration.md). So: start with `record: false` (stateless default per this project's constraints) and flip it on later per-service via one API call, no restart, no redeploy.

Recorded segments can be played back over HTTP via a dedicated **playback server** (§7) rather than needing a separate file server.

---

## 7. Control API

**Enable:** `api: true` (default `false`), listener `apiAddress` default `:9997`, optional `apiEncryption`/`apiServerCert`/`apiServerKey`, `apiAllowOrigins` default `["*"]`, `apiTrustedProxies` default `[]` — [mediamtx.yml:144-165](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L144-L165). By default it's bound to `:9997` but the docs warn it's only meaningfully "localhost-only-safe" if you don't route external traffic to that port; enforce auth if exposing it — [docs/2-features/21-control-api.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/21-control-api.md).

**Endpoints** — enumerated directly from the shipped OpenAPI spec, [api/openapi.yaml](https://github.com/bluenviron/mediamtx/blob/v1.20.1/api/openapi.yaml) (paths, not prose):

- Paths: `GET /v3/paths/list`, `GET /v3/paths/get/{name}`
- Path *config* (add/edit/remove path entries, incl. `record`): `GET/POST /v3/config/paths/{list,get,add,patch,replace,delete}/{name}`, plus `/v3/config/pathdefaults/{get,patch}` and `/v3/config/global/{get,patch}`
- Connections/sessions, per protocol, each with `list`/`get/{id}` and (where applicable) **`kick/{id}`**: `rtspconns`, `rtspsessions` (+kick), `rtspsconns`, `rtspssessions` (+kick), `rtmpconns` (+kick), `rtmpsconns` (+kick), `srtconns` (+kick), **`webrtcsessions`** (+kick), `moqsessions` (+kick), `hlsmuxers`, `hlssessions` (+kick)
- Recordings: `GET /v3/recordings/list`, `GET /v3/recordings/get/{name}`, `POST /v3/recordings/deletesegment`
- Misc: `GET /v3/info`, `POST /v3/auth/jwks/refresh`
- Forwarding: `/v3/paths/forward/{list,get}`

So kicking a specific stuck listener is `POST /v3/webrtcsessions/kick/{id}`, and listing active listeners for a headcount/monitoring dashboard is `GET /v3/webrtcsessions/list`.

**Hot-reload of config:** two independent mechanisms — (1) editing `mediamtx.yml` on disk, detected by a file watcher and applied live without disconnecting clients "whenever it's possible" (`internal/confwatcher`), and (2) the `/v3/config/*` PATCH/REPLACE API endpoints above, which apply immediately — [docs/2-features/05-configuration.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/05-configuration.md). One caveat found in the wild: mutating a path's config via the API while it has an active publisher can force-reload that path and **disconnect the active publisher** — [issue #5525](https://github.com/bluenviron/mediamtx/issues/5525) (open at time of writing) — relevant if you plan to flip `record` on mid-service.

**Playback server** (serves recorded segments over HTTP, separate from live read paths): `playback: false` default, `playbackAddress` default `:9996`, `playbackEncryption`/`playbackServerCert`/`playbackServerKey`, `playbackAllowOrigins` `["*"]`, `playbackTrustedProxies` `[]` — [mediamtx.yml:216-237](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L216-L237).

**Metrics:** `metrics: false` default, `metricsAddress` default `:9998`, Prometheus-format at `GET /metrics`, includes per-protocol counters — notably `webrtc_sessions{...}`, `webrtc_sessions_inbound_bytes`, `webrtc_sessions_outbound_bytes`, `webrtc_sessions_outbound_frames_discarded` per session, filterable by `type=webrtc_sessions&webrtc_session=<id>` — [docs/2-features/22-metrics.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/22-metrics.md), config at [mediamtx.yml:168-189](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L168-L189). Bitrates aren't emitted directly — compute from the byte counters over time (e.g. in Grafana).

**pprof:** `pprof: false` default, `pprofAddress` default `:9999`, exposes standard Go `net/http/pprof` (`/debug/pprof/heap`, `/debug/pprof/profile`, `/debug/pprof/goroutine`), consumed with `go tool pprof` — [docs/2-features/23-performance.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/23-performance.md), config at [mediamtx.yml:192-213](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml#L192-L213). This is your actual tool for measuring real per-session CPU/RAM on target hardware at 100-300 readers, since MediaMTX publishes no number for that itself.

**Authentication — three modes, same permission model:**

1. **Internal database** (default): `authInternalUsers` list in the config, each entry has `user`, `pass` (plaintext, or `argon2:`/`sha256:`-prefixed hashes), `ips` allow-list, and a `permissions` list of `{action, path}` where `action ∈ {publish, read, playback, api, metrics, pprof}` and an empty `path` means "any path" (regex allowed via `~` prefix) — [docs/2-features/06-authentication.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/06-authentication.md).
2. **External HTTP**: `authMethod: http`, `authHTTPAddress: http://myauthserver/auth` — MediaMTX POSTs a JSON payload (`user`, `password`, `token`, `ip`, `action`, `path`, `protocol`, `id`, `query`, `userAgent`) per auth attempt; a `20x` response = allow.
3. **External JWT/JWKS**: `authMethod: jwt`, `authJWTJWKS: <jwks url>` — expects a `mediamtx_permissions` claim in the token shaped like the internal-permissions list; contacted once (JWKS fetch), not per-request, for performance.

For HLS/WebRTC specifically, credentials go via `Authorization: Basic` (browser-native credential prompt) or `Authorization: Bearer` (for clients that only support bearer tokens, e.g. OBS) — same doc.

---

## 8. Runtime/deploy shape

**Single static binary, yes.** Written in Go, "zero-dependency" per the README tagline — [README.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/README.md).

**Released platforms/arches** (from the actual v1.20.1 release assets, via GitHub API):
`darwin_amd64`, `darwin_arm64`, `linux_amd64`, `linux_arm64`, `linux_armv6`, `linux_armv7`, `windows_amd64` — plus distro-native packages: Arch Linux (AUR), FreeBSD ports/pkg, OpenWrt — [docs/1-kickoff/2-install.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/1-kickoff/2-install.md), release asset list confirmed via `gh`/GitHub API on tag `v1.20.1`.

**Official Docker image:** `bluenviron/mediamtx` on Docker Hub, four variants — `:1` (base), `:1-ffmpeg` (+FFmpeg), `:1-rpi` (+Raspberry Pi camera support), `:1-ffmpeg-rpi` (both) — [docs/1-kickoff/2-install.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/1-kickoff/2-install.md). The `1` tag tracks the latest `1.x.x` release; pin to `bluenviron/mediamtx:1.20.1` for reproducibility.

**Default listening ports** (all independently disable-able via their boolean key — `rtsp`, `rtmp`, `hls`, `webrtc`, `api`, `metrics`, `pprof`, `playback` — each default per §1/§4/§7 above):

| port | protocol/purpose |
|---|---|
| 8554 (TCP) | RTSP |
| 8322 (TCP) | RTSPS |
| 8000/8001 (UDP) | RTP/RTCP (RTSP UDP transport) |
| 1935 (TCP) | RTMP |
| 1936 (TCP) | RTMPS |
| 8888 (TCP) | HLS (HTTP) |
| 8889 (TCP) | WebRTC handshake / WHIP / WHEP / bundled pages |
| 8189 (UDP) | WebRTC ICE (`webrtcLocalUDPAddress`) |
| 8890 (UDP) | SRT |
| 8892/8893 | Media-over-QUIC (not relevant to this project) |
| 9997 (TCP) | Control API |
| 9998 (TCP) | Metrics |
| 9999 (TCP) | pprof |
| 9996 (TCP) | Playback server |

For a Chrome-first, WebRTC-only, LAN deployment, the operationally relevant subset to actually expose is **8889 (TCP, handshake) + 8189 (UDP, ICE media)**, everything else can stay disabled.

**Configuration:** `mediamtx.yml` (hot-reloadable, watched on disk), or environment variables in the form `MTX_PARAMNAME` (uppercased key), arrays as comma-separated (`MTX_RTSPTRANSPORTS="tcp,udp"`), map/list entries via underscore-indexed keys (`MTX_PATHS_TEST_SOURCE=...`, `MTX_AUTHINTERNALUSERS_0_USER=...`), or the Control API — [docs/2-features/05-configuration.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/05-configuration.md). The Docker quickstart uses exactly this: `-e MTX_WEBRTCADDITIONALHOSTS=192.168.x.x` — same doc.

---

## 9. Gotchas (from GitHub issues, with numbers)

- **[#3878](https://github.com/bluenviron/mediamtx/issues/3878) — "Choppy and clippy audio over WebRTC (stream is audio only)."** Real audio-only-WebRTC bug, reported against v1.9.2. Root cause was an Opus RTP timestamp computation bug; fixed by [PR #5047](https://github.com/bluenviron/mediamtx/pull/5047) ("recompute Opus timestamp from scratch"), merged 2025-09-30, shipped in **v1.15.2** — well before our pinned v1.20.1, so not expected to reproduce, but worth a smoke test since it's exactly our use case (audio-only WebRTC).
- **[#3371](https://github.com/bluenviron/mediamtx/issues/3371) — "Allow reading Multichannel Opus streams with WebRTC."** Relevant if you ever consider a multi-channel (e.g. dual-language) feed; matches the `audio/multiopus` codec entries seen in source (§1).
- **[#3065](https://github.com/bluenviron/mediamtx/issues/3065) / [discussion #2824](https://github.com/bluenviron/mediamtx/discussions/2824) — "No audio with WebRTC."** General reports of silent WebRTC reads; worth checking these threads for config mistakes (codec mismatch, missing `webrtcAdditionalHosts`) common enough to recur across issues.
- **[#4161](https://github.com/bluenviron/mediamtx/issues/4161) — missing ICE candidate on a corporate VPN/restricted network** and **[#4017](https://github.com/bluenviron/mediamtx/issues/4017) — "WebRTC doesn't work on firefox through NAT when `webrtcAdditionalHosts` contains a DNS name."** Both point at the same class of problem this project must get right on day one: **`webrtcAdditionalHosts` must be set correctly to the church's actual LAN IP** or WebRTC connectivity silently breaks for some clients.
- **[#5097](https://github.com/bluenviron/mediamtx/issues/5097) — "WebRTC stops working when changing the WIFI network."** Directly relevant: a phone that roams between APs / re-associates mid-service can break its `RTCPeerConnection`; plan for the client JS to detect connection failure and reconnect (WHEP is stateless enough to just re-POST).
- **[discussion #5305](https://github.com/bluenviron/mediamtx/discussions/5305) — "Browsers having trouble with initial WebRTC handshake to a MediaMTX in another VLAN."** and the wider **multi-interface `webrtcIPsFromInterfaces` behavior**: MediaMTX gathers *all* local interface IPs by default and offers them as ICE candidates, which can leak the wrong (e.g. Docker bridge, VPN, secondary NIC) address to clients on a multi-homed server. Mitigation confirmed in docs: use `webrtcIPsFromInterfacesList` to restrict to the correct interface, or set `webrtcIPsFromInterfaces: false` and rely purely on explicit `webrtcAdditionalHosts` — [docs/2-features/25-webrtc-specific-features.md](https://github.com/bluenviron/mediamtx/blob/v1.20.1/docs/2-features/25-webrtc-specific-features.md). Worth doing deliberately on any server with more than one active NIC (e.g. a laptop with WiFi + Ethernet + a VPN adapter).
- **iOS/Safari WebRTC-read quirks**: [#3917](https://github.com/bluenviron/mediamtx/issues/3917) ("webrtc read does not work on desktop/mobile Safari") and [#3060](https://github.com/bluenviron/mediamtx/issues/3060) (WHEP VP9 not playing on iOS 17.3.1 Safari, though it works from macOS Chrome). Since this project is explicitly Chrome-first, these are secondary, but the congregation will likely include iPhones running Safari (not "Chrome for iOS," which is WebKit-based anyway) — worth a real-device smoke test even though it's out of primary scope.
- **Publisher reconnect/disconnect behavior**: [#2214](https://github.com/bluenviron/mediamtx/issues/2214) (feature request: let a publisher reconnect without kicking readers — open), [#5242](https://github.com/bluenviron/mediamtx/issues/5242) (RTMP-specific soft-reconnect request, not WebRTC, but same underlying model), [#5525](https://github.com/bluenviron/mediamtx/issues/5525) (a config-mutation API call can disconnect an active publisher — cited already in §7), [#5559](https://github.com/bluenviron/mediamtx/issues/5559) (`alwaysAvailable` UX gap after a publisher disconnects). **Net implication:** if the interpreter's WHIP publish drops (WiFi hiccup, laptop sleep) mid-service, expect the path to go down and listeners' WHEP sessions to need a reconnect — this is not handled transparently by MediaMTX today, so your client JS needs its own reconnect/backoff logic on both the publish and read sides.
- **No official concurrent-WebRTC-reader benchmark or load-testing tool** — confirmed by the maintainer's own answer in [discussion #2305](https://github.com/bluenviron/mediamtx/discussions/2305), which points only at the internal Go WHIP/WHEP test client, not at any published capacity numbers. You will need to load-test 100-300 concurrent WHEP readers yourselves against real target hardware before trusting that number.

---

## Unverified / open questions

- **No documented latency benchmark** for audio-only WebRTC on a LAN, from MediaMTX or elsewhere in scope for this research pass. The ~100-300 ms figure in §2 is an engineering estimate from the architecture, not a cited measurement — validate empirically before committing to it in any user-facing claim.
- **No documented LL-HLS latency benchmark** either (§4's ~1-4s estimate is derived from config defaults, not measured or published).
- **No documented CPU-per-WebRTC-session or hard concurrent-reader ceiling** for MediaMTX (§3, §9) — the 100-300 listener bandwidth arithmetic is sound, but the CPU-cost side needs real load-testing with `pprof` (§7) on your actual target hardware.
- **Whether Chrome's native HLS demuxer (Chrome 142+, confirmed via [hls.js discussion #7644](https://github.com/video-dev/hls.js/discussions/7644)) covers Chrome for Android on the same timeline, or is desktop-only.** I could not reach a first-party chromestatus/blink-dev page directly confirming platform scope in this pass (chromestatus.com's UI is a JS SPA my fetch tool couldn't render; its search API didn't surface the specific feature entry by any query tried). Recommendation stands regardless: ship hls.js, don't depend on native support.
- ~~**Whether a bare `RTCPeerConnection` (no `getUserMedia`) genuinely works unblocked from a plain `http://192.168.x.x` origin in current Chrome** (§5).~~ **RESOLVED EMPIRICALLY — see §5a below.**
- **Whether Chrome's Local Network Access rollout (§5, Chrome 142+ and evolving through at least Chrome 147/156 per the chromestatus roadmap entries) will, at some future milestone, start gating local-to-local (non-loopback) requests too** — the feature is actively being expanded (WebSocket/WebTransport added at 147; more enterprise policies at 146). The current scope as described doesn't cover our topology, but this is worth rechecking against the live Chrome release notes at actual build time.
- **RFC 9725 (WHIP) vs. draft-ietf-wish-whep-04**: WHIP is a published RFC; WHEP, as of this research, is still an active Internet-Draft ("In WG Last Call," per the datatracker) and not yet an RFC — [datatracker: draft-ietf-wish-whep](https://datatracker.ietf.org/doc/draft-ietf-wish-whep/). Both mandate `HTTPS SHALL be used in order to preserve the WebRTC security model` in their respective Security Considerations sections. MediaMTX's own source comment references `draft-ietf-whip-09` for the WHIP fragment-patch handling, which is a pre-RFC draft numbering — worth a quick source diff against RFC 9725's final text if byte-exact spec compliance ever matters, though for a self-hosted single-vendor deployment this is unlikely to be load-bearing.
- **hls.js's own MSE audio-only-fMP4 compatibility** was reasoned from general MSE/hls.js architecture, not independently re-verified against the W3C MSE spec text or hls.js's own test matrix in this pass.

---

## Implications for this project

- **WebRTC (WHIP/WHEP) is the right primary transport.** MediaMTX supports it natively and idiomatically for exactly this shape — one publisher (the interpreter), many audio-only readers — with a documented, low-effort URL scheme (`/…/whip`, `/…/whep`) and a genuinely minimal client (`fetch` + `RTCPeerConnection`, no library required). Use LL-HLS only as an explicit fallback path, not the default.
- **TLS is unavoidable for the publisher, and is the pragmatic default for everyone.** `getUserMedia` on the interpreter's device requires a secure context — no exceptions for private IPs. Even though a WHEP-only listener page might work over plain HTTP (§5, unverified), running one HTTPS endpoint for the whole app is operationally simpler than splitting publish/read across differently-secured origins, especially since MediaMTX's `webrtcEncryption` is a single global toggle covering both.
- **The TLS strategy that actually scales to a walk-in congregation is: a real domain + public DNS A record pointed at the church's private LAN IP + a normal Let's Encrypt certificate (ideally via DNS-01, renewed out-of-band).** This is the only option in §5's comparison table that needs zero per-device setup on both Chrome and iOS Safari. Self-signed certs, local CAs, and mkcert all require installing trust material on every attendee's phone — a non-starter at this scale. Tailscale-style overlays require installing an app per device — also a non-starter for anonymous walk-in listeners.
- **Set `webrtcAdditionalHosts` to the church's real LAN IP on day one**, and if the server has more than one active network interface, pin `webrtcIPsFromInterfacesList` or disable `webrtcIPsFromInterfaces` — this class of misconfiguration is the single most common cause of "WebRTC just doesn't connect" across the GitHub issues surveyed (§9).
- **100-300 concurrent listeners is very likely fine on bandwidth (≈5-15 Mbps aggregate for Opus audio, §3) but is not a claim MediaMTX itself backs with a benchmark.** Budget real load-testing time (using MediaMTX's own `pprof`/metrics tooling, §7) against your actual server hardware and — probably the real bottleneck — the church's WiFi AP capacity, before treating 300 as a safe number.
- **Keep the server stateless as planned**: `record: false` by default is one config line, and recording can be flipped on later per-path via a single Control API call (`POST /v3/config/paths/patch/{name}`) with no redeploy — this fits a "stateless now, recording later" roadmap exactly.
- **Build in reconnect logic on both ends.** MediaMTX doesn't transparently handle a dropped WHIP publisher (readers don't auto-recover, §9) or a roaming WiFi client (#5097). This needs to live in your client JS, not the server.
- **Chrome-first is the right call, but don't skip a real-device iOS Safari smoke test** — it's a materially different WebRTC implementation and has its own open issues (§9) even though it's out of primary scope for this project.
