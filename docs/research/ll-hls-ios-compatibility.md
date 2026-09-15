# LL-HLS on iOS 16 vs. iOS 26: why an iPhone might show "playing" and never advance

**Research date: 2026-09-11.** Triggered by a real-device result: a Listener's `<audio>`
element on a real iPhone running **iOS 16.x**, pointed directly at this project's
`<channel>-aac` LL-HLS playlist (native playback, `src` set directly — the same path
`docs/issues/ios-opus-playback.md` confirmed plays AAC on iOS at all), enters a "playing"
state (`play()` resolves, `paused` is `false`) but the timeline never leaves `00:00`,
duration reads `-00:00`, and no audio is heard — with no pause/play cycling needed to
trigger it. The identical stream, over the identical network path (a Tailscale-tunneled
hostname, plain HTTP per [ADR 0002](../adr/0002-no-tls-for-listeners.md)), plays correctly
on **iOS 26.6.1** (audio audible, position advancing near the live edge).

**This is not the Opus/AAC codec problem.** `docs/issues/ios-opus-playback.md` already
established that iOS plays the AAC encoding fine (`canPlayType('audio/mp4;
codecs="mp4a.40.2"')` → `probably`), and this project already serves `<channel>-aac` to
every Listener per [ADR 0006](../adr/0006-one-codec-for-every-listener.md). The failure
mode here — a non-paused element that never buffers past the start — points at the
**LL-HLS delivery mechanism** (partial segments, blocking reload, delta updates), not the
codec inside it.

**Headline finding, stated plainly up front: no primary source describes this exact
symptom** ("playing" state, timeline frozen at `00:00`, no user action needed) tied to
LL-HLS on iOS 16 specifically. What the research below does establish, from primary
sources, is that Apple's own LL-HLS client stack (AVPlayer/AVFoundation, which backs both
native apps and Safari's `<audio>`/`<video>`) has **documented, Apple-acknowledged
version-gated behavior between iOS 16 and iOS 17** for at least one LL-HLS code path, and
that Apple's low-latency mode has a **practical HTTP/2 dependency this project's plain-HTTP
Listen Page does not meet** — either of which is a plausible mechanism for "requests a
low-latency playlist, gets confused, never recovers" on an older client. Neither is
confirmed as *the* cause without real iOS 16 hardware. See "What is not known" at the end.

---

## 1. Apple's LL-HLS version timeline, from primary sources

- **iOS 13 (2019): private beta only.** Apple announced the extension at WWDC19 session
  502, "Innovations in HTTP Live Streaming," gated behind an entitlement — a contemporary
  secondary account states it "will likely ship until iOS 13 at the earliest" and that the
  beta was iOS-only at that point ([Red5: "3 Ways Apple Low Latency HLS (ALHLS)
  Insufficiently Reduces Latency"](https://www.red5.net/blog/three-ways-apple-low-latency-hls-alhsl-reduces-latency/),
  2019-06-14 — a vendor blog, treat the exact "iOS 13" line as secondary-sourced, not an
  Apple primary quote).
- **iOS 14 / tvOS 14 (2020): out of beta, no entitlement needed.** This is a direct Apple
  primary-source quote, from the WWDC20 transcript: *"The first thing I'd like to announce
  is that Low-Latency HLS is coming out of beta! That means it will be available to
  everyone in iOS 14, tvOS 14, and this year's macOS... It's available to any native
  application, and there's no entitlement necessary."* — [WWDC20 session 10228, "What's
  new in Low-Latency HLS"](https://developer.apple.com/videos/play/wwdc2020/10228/).
  **This is the closest thing to an Apple-stated minimum OS version for LL-HLS at all: iOS
  14.** iOS 16 is two major versions above that floor.
- **The wire protocol changed shape between the 2019 beta and the 2020 release.** The 2019
  beta rode partial segments alongside the playlist via **HTTP/2 Server Push**; this was
  replaced by **Blocking Preload Hints** (`EXT-X-PRELOAD-HINT`) because, per contemporary
  reporting, "the Push approach doesn't work for how many people deliver content and is
  incompatible with ad-supported content delivery" (search-engine-summarized secondary
  reporting on this change — not independently re-fetched from an Apple primary source in
  this pass; flagged below). The companion WWDC20 session, ["Reduce latency with HLS
  Blocking Playlist
  Reload"](https://developer.apple.com/videos/play/wwdc2020/10231/), is the primary source
  for the reload mechanism itself (title confirmed via Apple's own videos listing; not
  transcribed in this pass).
- **The underlying spec is now nearly an RFC.** As already established in
  `docs/research/transports.md`: `draft-pantos-hls-rfc8216bis-22` (2026-08-13) is an
  Independent-Stream submission in status **"Sent to the RFC Editor"** — essentially
  finished IETF review — and its §4.4.3.1 text ("`PART-HOLD-BACK` MUST be at least twice
  the Part Target Duration") is what this project's `hlsPartDuration`/`PART-HOLD-BACK`
  tuning in `CLAUDE.md` is built on. Re-checked directly against the draft text for this
  research pass: it contains **no HTTP/2 or TLS requirement anywhere** — the spec's only
  transport guidance is the generic "Data SHOULD be carried over HTTP [RFC9112]" (§2). Any
  HTTP/2 dependency in Apple's LL-HLS is therefore a property of **Apple's client
  implementation**, not the open spec — a distinction that matters for §3 below.

## 2. A documented, Apple-acknowledged iOS 16 vs. iOS 17 LL-HLS gap — but not the one this project hits directly

Apple's own developer forums confirm a real, version-gated LL-HLS limitation between iOS
16 and iOS 17 — but it is specific to **`AVAssetResourceLoaderDelegate`**, a native-app API
for intercepting and custom-loading HLS resources. It is not the API path this project's
Listen Page uses (`<audio>.src` set directly to the playlist URL, native browser
playback, no custom resource loader) — flagged explicitly so this isn't over-claimed as a
match.

From [Apple Developer Forums thread
764636](https://developer.apple.com/forums/thread/764636) ("Issue with Low-Latency HLS
Playback Using AVAssetResourceLoaderDelegate"), a developer (`yabby`, Sep '24) reported:

> "When the AVPlayer loads low-latency content playback natively, everything works fine.
> But when I use the delegate for loading, I encounter the following error from AVPlayer's
> status observer: `CoreMediaErrorDomain -15410 Low Latency: Server must support http2 ECN
> and SACK`... The playback does not achieve the expected low latency and behaves similarly
> to standard HLS."

— and crucially, **this only reproduced on iOS 16 devices and simulators; iOS 17 did not
show it.** An Apple engineer's reply (Oct '24) confirms this is version-gated by design,
not a bug to be fixed:

> "This is expected, as `AVAssetResourceLoaderDelegate` supports Low-Latency HLS on iOS 17
> and above. Please consider whether it would be acceptable for your streams to play in
> regular latency on iOS 16 and earlier."

The developer's own follow-up calls it out as undocumented: *"We choose to consider this
playback issue on iOS 16 as known-issue. I think it would be nice if this kind of
information also documented in the official document."*

**What this establishes, precisely:** Apple has, in its own words, a feature of its LL-HLS
client stack that is present on iOS 17+ and absent (falling back to regular latency,
without an error visible to the end user beyond the higher latency itself) on iOS 16 and
earlier. **What it does not establish:** that Safari's (as opposed to a native app's
custom-resource-loader) LL-HLS playback of a plain `<audio src="...">` has the same
iOS-16-vs-17 boundary, or that the failure mode on iOS 16 there is "stuck at 00:00,
`playing` state" rather than "falls back to regular-latency HLS and plays anyway" (which is
what happened in this exact forum thread — audio kept playing, just without the latency
win). This project's reported symptom (frozen at 00:00) is a stronger failure than "falls
back to regular latency," so this thread is suggestive of *a* version boundary existing
around iOS 16/17, not proof of *this* symptom.

## 3. Apple's LL-HLS has a practical HTTP/2 dependency, and this project serves the Listen Page over plain HTTP/1.1

This is the strongest structural lead this research found, and it is directly relevant to
this project's own architecture — not merely to LL-HLS in general.

**The same error code recurs across independent forum threads, always tied to HTTP
version, not codec or OS version alone:**

- [Thread 764636](https://developer.apple.com/forums/thread/764636) (above): `-15410 Low
  Latency: Server must support http2 ECN and SACK`.
- [Thread 751821](https://developer.apple.com/forums/thread/751821), "AVPlayer and TLS 1.3
  compliance for low latency HLS live stream" (`Robert_Developer`): the same `-15410`
  error, plus **`"Invalid server blocking reload behavior for low latency"`**, reported
  as: low-latency streams **worked over TLS 1.3** on a dev server and **failed over TLS
  1.2** on a CDN, while regular (non-LL) HLS worked fine on TLS 1.2 either way. No Apple
  staff reply is present in that thread — flagged as unresolved in Apple's own forum, not
  as an answered question.
- [Thread 745254](https://developer.apple.com/forums/thread/745254), "Is
  `CAN-BLOCK-RELOAD=YES` required for getting low latency behaviour on Safari and
  AVPlayer?" — an **Apple engineer** (`Cayley`, Feb '24) confirms directly: *"Yes, you need
  to use all of Partial Segments, Blocking Playlist Reload and preload hinting to achieve
  low-latency playback,"* citing Apple's own [Enabling Low-Latency HTTP Live Streaming
  (HLS)](https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls)
  doc and [WWDC20 session
  10231](https://developer.apple.com/videos/play/wwdc2020/10231/) as the source of the
  requirement. (That Apple doc page is a JS-rendered SPA that did not yield readable text
  to this research pass's fetch tooling — same limitation `docs/research/transports.md`
  already flagged for the same URL. The engineer's summary of it, quoted directly above, is
  the primary-source content actually available.)

**MediaMTX's own shipped config comment says the same thing, independently, and this
project already carries the citation for it** — `docs/research/mediamtx.md` §4 quotes
`mediamtx.yml`'s `hlsEncryption` key: *"This is required for Low-Latency HLS to function
correctly on Apple devices."* Re-confirmed directly against the pinned `v1.20.1` sample
config for this research pass: the exact text is *"Enable HTTPS. This is required for
Low-Latency HLS to function correctly on Apple devices."* —
[mediamtx.yml](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml).

**Why this is architecturally relevant here, not just a general LL-HLS footnote:** in
practice, browsers and CDNs only ever negotiate HTTP/2 over TLS (`h2`) — plaintext HTTP/2
(`h2c`) has essentially no browser support and Caddy's own plain-`http://` site block does
not negotiate it. The Listen Page is served from `Caddyfile`'s `http://:8080 { ... }`
block — **plain HTTP, which in practice means HTTP/1.1** — deliberately, per [ADR
0002](../adr/0002-no-tls-for-listeners.md), to avoid putting a certificate in front of ~50
unmanaged phones. If Apple's AVPlayer/AVFoundation stack genuinely requires (or strongly
prefers) HTTP/2 to negotiate blocking-reload/low-latency mode correctly — which the error
text `"Server must support http2 ECN and SACK"` states outright, as an error message
surfaced *to the developer*, not merely inferred — then **this project's Listen Page is
running exactly the configuration Apple's own error message calls out as insufficient for
low-latency mode**, on every iOS version, not only iOS 16.

**This raises an obvious question the research cannot answer without hardware: why would
iOS 26.6.1 then play correctly over the same plain-HTTP path, if HTTP/2 is required?** Two
explanations are consistent with the primary sources found and neither is confirmed:

1. **Graceful degradation improved between iOS 16 and iOS 26.** The forum evidence in §2
   already shows one documented case (`AVAssetResourceLoaderDelegate`) where the
   *documented* iOS 16 behavior is "silently fall back to regular-latency HLS and keep
   playing" rather than "fail outright." If the same class of fallback applies to plain
   `<audio>` playback and iOS 26 falls back more gracefully (or doesn't need to fall back
   at all, e.g. by tolerating HTTP/1.1 blocking reload where iOS 16 could not), the same
   root cause (no HTTP/2) could produce a *working, higher-latency* stream on 26 and a
   *stuck* stream on 16. **This is a hypothesis consistent with the sources, not a
   confirmed explanation** — no source describes graceful-vs-broken degradation changing
   between these two specific iOS versions.
2. **The HTTP/2 dependency is not the cause of this project's specific symptom at all**,
   and something else in this deployment (the Tailscale-tunneled hostname, MediaMTX's own
   `cookieCheck` 302 quirk already documented in `CLAUDE.md`'s gotchas, or a plain iOS-16
   AVFoundation regression unrelated to HTTP version) is responsible. Also not
   confirmed.

Both are plausible; this research found primary-source support for "Apple's LL-HLS client
wants HTTP/2" and for "Apple's own forums show an iOS-16-specific LL-HLS fallback exists
for at least one code path," but found **no primary source connecting those two facts to
each other or to the exact 00:00-frozen symptom** described in this project's bug report.

## 4. MediaMTX's own docs and issue tracker

- **MediaMTX's HLS read docs make no iOS-version-specific compatibility statement and
  recommend nothing about disabling low-latency mode.** Checked directly against
  [`docs/4-read/06-hls.md`](https://github.com/bluenviron/mediamtx/blob/main/docs/4-read/06-hls.md)
  on `main`: the only relevant line is "MediaMTX supports generating HLS in several
  variants (including Low-Latency mode), and provides various parameters to tune HLS
  generation" — no mention of iOS, Safari, or a recommended fallback config for older
  Apple devices.
- **[Issue #2317](https://github.com/bluenviron/mediamtx/issues/2317)** ("ios and mac
  safari native mode does not support llhls very well," opened 2023-09-08) reported real
  freezing on iOS/macOS Safari: latency of 10+ seconds (vs. 3.5s on Chrome), and playback
  that "sometimes... freezed and did not recover." The reporter traced it to a specific
  root cause: a preload-hinted partial segment (`part2856.mp4`) named in one playlist
  fetch had **vanished from the very next playlist fetch**, so Safari's follow-up request
  for it 404'd. This was fixed by [gohlslib PR
  #107](https://github.com/bluenviron/mediamtx/pull/107), *"muxer: fix discontinuity in
  part ID,"* **merged 2023-11-10** — nearly two years before this project's pinned
  `v1.20.1` (released 2026-08-18 per `docs/research/mediamtx.md`), so this specific
  part-ID bug is not expected to reproduce on the version this project runs. It is cited
  here because it is a confirmed, primary-source (GitHub PR) example of exactly the *class*
  of bug this research was asked to look for — a real LL-HLS/Safari partial-segment defect
  that produced freezing — even though the specific defect is long fixed.
- **[Discussion #2288](https://github.com/bluenviron/mediamtx/discussions/2288)** raised
  the same "LL-HLS doesn't work well on iOS Safari" question generally; the maintainer's
  only response (`aler9`, 2023-09-05) was to ask for a reproducible issue with sample
  files — **no diagnosis, no recommended workaround, and no mention of `hlsLowLatency:
  false` or a longer `hlsPartDuration`** as a compatibility fallback.
- **No MediaMTX issue, discussion, or doc found in this pass recommends disabling
  low-latency mode, or lengthening `hlsPartDuration`, specifically for older-iOS
  compatibility.** The searches run (`mediamtx github issue LL-HLS iOS 16 Safari
  playback`, plus direct reads of the HLS docs and the two issues above) turned up
  latency/freezing complaints and one now-fixed part-ID bug, but never a maintainer
  statement of the shape "if you're targeting old iOS, turn low-latency off." Absence of
  a hit is not proof none exists — flagged as a gap, not a confirmed "no such
  recommendation exists anywhere."

## 5. What actually counts as "the minimum iOS version for LL-HLS," and where 16 sits

There is no single Apple-documented "LL-HLS requires iOS N+" line; there are at least
three different lines depending on which reading of "LL-HLS" is meant, and iOS 16 sits on
different sides of them:

| Reading | Apple-stated floor | iOS 16 relative to it |
|---|---|---|
| "LL-HLS exists at all, out of beta, unentitled" | **iOS 14** (WWDC20 session 10228, quoted in §1) | **Above** — iOS 16 is two versions past this |
| "`AVAssetResourceLoaderDelegate`-based custom LL-HLS loading works" | **iOS 17** (Apple engineer, forum thread 764636, §2) | **Below** — but this API path is not what this project's Listen Page uses |
| "Blocking reload negotiates over the transport Apple's client actually wants (HTTP/2)" | **Not a numbered OS version at all** — it is a transport-negotiation behavior tied to the connection, not gated by iOS release per se, per the error-message evidence in §3 | **Not applicable to a version line** — this is a property of the connection this project offers (plain HTTP/1.1), not of the iOS version, though the *fallback behavior* when that negotiation fails may itself be iOS-version-dependent (§3, hypothesis 1) |

So: **"is iOS 16 above or below the line" has no single honest answer**, because the
premise of one line does not hold up under primary sources. iOS 16 is unambiguously above
the "LL-HLS exists" floor (iOS 14) and unambiguously below the one Apple-confirmed
feature-specific floor found (`AVAssetResourceLoaderDelegate`, iOS 17) — a floor that does
not obviously apply to this project's plain `<audio>` playback path.

## Unverified

Stated plainly, per this repo's convention (`docs/research/codecs.md`,
`docs/research/mediamtx.md`):

- **The exact reported symptom — a non-paused `<audio>` element whose timeline never
  leaves `00:00` on iOS 16, specifically for LL-HLS with a very short `hlsPartDuration` —
  is not confirmed against any primary source.** No Apple documentation, WWDC transcript,
  Apple forum thread, or MediaMTX issue found in this pass describes this exact failure
  mode. This was flagged as likely in the task brief and the research bears that out: this
  is this project's own hardware finding, not something independently reproducible from
  published sources. Treat §2 and §3 above as *plausible contributing mechanisms*, not as
  a diagnosis.
- **Whether Safari's native `<audio>`/`<video>` playback (this project's actual path)
  shares the iOS-16-vs-17 boundary Apple confirmed for `AVAssetResourceLoaderDelegate`
  (§2).** That API is for native-app custom resource loading; Safari's own internal HLS
  engine for a page-level `<audio src>` may or may not hit the same code path. Not
  confirmed either way.
- **Whether Apple's AVPlayer/AVFoundation stack's HTTP/2 preference (§3) is a hard
  requirement or a soft one that degrades gracefully on some iOS versions and not
  others.** The forum evidence shows an explicit error surfaced to developers
  (`-15410`) in a native-app context; whether Safari surfaces the same failure, silently
  falls back, or behaves differently by iOS version, was not found in any primary source.
- **Whether Caddy's plain-`http://:8080` block negotiates any form of HTTP/2 (`h2c`) that
  might partially satisfy Apple's client** — not tested in this pass; Caddy's own docs
  were not consulted for this question, and it is a config fact this project can check
  directly (e.g. `curl -v --http2` against the Listen Page origin) rather than something
  requiring further web research.
- **The HTTP/2-push-to-preload-hints history in §1** (that Apple replaced HTTP/2 Server
  Push with Blocking Preload Hints, and why) is carried from search-engine-summarized
  secondary reporting, not independently re-fetched from an Apple primary source or a
  transcript of WWDC20 session 10231 in this pass — the *existence* of session 10231 and
  its title are primary-sourced (Apple's own videos listing); its content was not
  transcribed here.
- **The Red5 blog's "iOS 13 at the earliest" line (§1)** is a 2019 vendor-blog claim
  about the LL-HLS beta's initial platform scope, not an Apple primary-source
  quote — carried forward only as context for how early the beta was, not as a claim
  about iOS 13 compatibility today.
- **Whether any MediaMTX issue, discussion, or doc *does* recommend `hlsLowLatency: false`
  or a longer `hlsPartDuration` for old-Safari compatibility somewhere this research's
  searches did not surface.** The searches run were not exhaustive of MediaMTX's full
  issue history; absence-of-hit is reported as a gap, not certainty that no such advice
  exists anywhere in that tracker.
- Everything already flagged unverified in `docs/research/mediamtx.md` and
  `docs/research/transports.md` regarding LL-HLS latency figures and Apple's own doc page
  being unreachable by this research pass's fetch tooling carries forward unchanged.

## Recommendation

**Is there a config change worth trying?** Two, in order of how directly they follow from
what was actually found above — neither is proven to fix this project's exact symptom, both
are cheap and reversible, and both are testable without new hardware except the final
confirmation step:

1. **Test the Listen Page's LL-HLS path over real HTTPS/HTTP2, even though ADR 0002
   forbids it as the shipped default.** This follows most directly from §3: Apple's own
   error text says its LL-HLS client wants HTTP/2, and this project's Listen Page is
   plain HTTP/1.1 by deliberate design. This does **not** mean reopening ADR 0002 for
   production — it means, as a *diagnostic* step, temporarily serving the same
   `<channel>-aac` playlist over a local HTTPS/H2 origin (the Broadcast Page's existing
   mkcert certificate and `:8443` site already terminate TLS in this stack; Caddy
   negotiates `h2` automatically over TLS) and re-running the iOS 16 device against
   *that* URL. If iOS 16 plays correctly over HTTP/2 and still fails over HTTP/1.1, that
   confirms the HTTP/2 mechanism in §3 and turns "plausible hypothesis" into a diagnosed
   cause — at which point the real decision is whether the ADR 0002 trade-off should be
   revisited for old-iOS Listeners specifically, not whether to disable LL-HLS.
2. **As a fallback that does not touch ADR 0002 at all: try `hlsVariant: fmp4` or
   `hlsVariant: mpegts` (i.e. `hlsLowLatency: false`'s effective equivalent in this
   MediaMTX version) against the iOS 16 device.** This follows from §1/§2's evidence that
   Apple's LL-HLS-specific code paths are the ones with version-gated behavior — plain
   (non-LL) HLS has been native on iOS since iOS 3 and was not implicated in any
   version-specific bug found in this research. If regular HLS plays correctly on iOS 16
   over the exact same plain-HTTP origin this project already uses, that isolates the
   fault to the low-latency mechanism specifically (parts/blocking-reload/delta updates)
   rather than to HLS or AAC playback generally, and confirms LL-HLS itself — not HTTP
   version, not codec — as what iOS 16 cannot handle here. **This project's `CLAUDE.md`
   already treats `hlsPartDuration` as "a dial, not a constant"**; falling all the way
   back to non-LL HLS for a fallback path is a bigger step than lowering the dial, and
   should be scoped to "only if raising `hlsPartDuration`/disabling low-latency
   specifically fixes iOS 16" rather than adopted pre-emptively — LL-HLS is what makes the
   2-5s latency budget achievable per `docs/research/transports.md`, and giving it up for
   every Listener to accommodate one iOS version would be a much larger cost than this
   research has evidence to justify.

**Raising `hlsPartDuration` further (already at `0.8s`, above the `200ms` default per
`mediamtx.yml`) is not obviously the right first lever.** Nothing in this research ties
this project's specific symptom to *how short* the parts are — the forum evidence in §2/§3
is about blocking-reload/HTTP-version negotiation and a resource-loader API gate, not
about part duration specifically. Changing it is cheap to try but this research gives no
reason to expect it over the two steps above.

**What is NOT known, and needs real iOS 16 hardware to settle:**

- Whether the frozen-at-00:00 symptom reproduces on **plain (non-LL) HLS** on the same
  device, which would rule LL-HLS in or out as the culprit directly (recommendation 2,
  above) — this is the single most informative test available and needs only the device
  already in hand, no new hardware.
- Whether the same device, pointed at the identical playlist over **HTTPS/HTTP2** instead
  of plain HTTP, behaves differently (recommendation 1) — again needs only the device
  already in hand.
- Whether the failure is specific to **Safari** as the browser engine, or reproduces
  identically in **Chrome for iOS** (which, like every iOS browser, sits on the same
  WebKit/AVFoundation stack underneath — `docs/issues/ios-opus-playback.md` already notes
  this equivalence for the codec question, and it should hold here too, but was not
  independently tested for the LL-HLS-specific symptom in this pass).
- Whether the exact same iOS-16 device, given more time (tens of seconds, not the
  apparently-immediate freeze described), ever recovers on its own — i.e. whether this is
  a permanent stall or a very long stall that looks permanent within the observation
  window used.
- Whether Safari's Web Inspector (tethered to a Mac, exactly as
  `docs/issues/ios-opus-playback.md` §"Step 1" already recommends for the codec
  investigation) shows a specific `MediaError` code or console warning for this failure —
  this would very quickly distinguish "Apple's client rejected the low-latency
  negotiation and gave up" from "something else is wrong," and no such log was available
  to this research pass.

None of the above can be answered from documentation, a spec, or a GitHub issue — they are
exactly the kind of thing this repo's own convention (see `docs/issues/ios-opus-playback.md`
§"Simulators cannot answer this") already insists gets settled on a real device rather
than inferred from afar. This document's job was to find every primary source that bears
on the question; it is not a substitute for the iPhone.

## Sources

- [WWDC20 session 10228, "What's new in Low-Latency HLS"](https://developer.apple.com/videos/play/wwdc2020/10228/) — Apple, primary, iOS 14/tvOS 14 availability quote
- [WWDC20 session 10231, "Reduce latency with HLS Blocking Playlist Reload"](https://developer.apple.com/videos/play/wwdc2020/10231/) — Apple, primary, title/existence confirmed, content not transcribed in this pass
- [Enabling Low-Latency HTTP Live Streaming (HLS) — Apple Developer Documentation](https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls) — Apple, primary, page did not yield readable text to this pass's fetch tooling; cited via an Apple engineer's forum quote of it instead
- [Apple Developer Forums thread 764636 — "Issue with Low-Latency HLS Playback Using AVAssetResourceLoaderDelegate"](https://developer.apple.com/forums/thread/764636) — Apple engineer confirms iOS 17+ requirement for this API path
- [Apple Developer Forums thread 745254 — "Is CAN-BLOCK-RELOAD=YES required..."](https://developer.apple.com/forums/thread/745254) — Apple engineer confirms all three LL-HLS mechanisms are required together
- [Apple Developer Forums thread 751821 — "AVPlayer and TLS 1.3 compliance for low latency HLS live stream"](https://developer.apple.com/forums/thread/751821) — unresolved thread, TLS-version-dependent LL-HLS failure reported
- [Apple Developer Forums thread 802731 — "Low-Latency HLS stream playback issue on iOS 26"](https://developer.apple.com/forums/thread/802731) — unrelated symptom (bitrate/resolution selection), cited only to show LL-HLS bug reports continue into iOS 26 and remain unresolved in Apple's own forum
- [draft-pantos-hls-rfc8216bis-22](https://www.ietf.org/archive/id/draft-pantos-hls-rfc8216bis-22.txt) — IETF/Apple, primary, re-checked for HTTP/2/TLS language (found none) and already the source for `PART-HOLD-BACK` in `docs/research/transports.md`
- [mediamtx.yml, `v1.20.1`](https://github.com/bluenviron/mediamtx/blob/v1.20.1/mediamtx.yml) — MediaMTX, primary, `hlsEncryption` comment quoted verbatim
- [docs/4-read/06-hls.md, MediaMTX `main`](https://github.com/bluenviron/mediamtx/blob/main/docs/4-read/06-hls.md) — MediaMTX, primary, checked for and found no iOS-specific compatibility guidance
- [MediaMTX issue #2317 — "ios and mac safari native mode does not support llhls very well"](https://github.com/bluenviron/mediamtx/issues/2317) — MediaMTX, primary, real Safari LL-HLS freezing bug
- [gohlslib PR #107 — "muxer: fix discontinuity in part ID"](https://github.com/bluenviron/gohlslib/pull/107) — MediaMTX, primary, the fix for #2317, merged 2023-11-10
- [MediaMTX discussion #2288](https://github.com/bluenviron/mediamtx/discussions/2288) — MediaMTX, primary, maintainer response (no diagnosis given)
- [Red5: "3 Ways Apple Low Latency HLS (ALHLS) Insufficiently Reduces Latency"](https://www.red5.net/blog/three-ways-apple-low-latency-hls-alhsl-reduces-latency/) (2019-06-14) — vendor blog, secondary, cited only for the 2019 beta's initial platform scope
- `docs/research/mediamtx.md` and `docs/research/transports.md` (this repo) — prior research this document builds on and does not re-derive
- `docs/issues/ios-opus-playback.md` (this repo) — prior real-device iOS test this document explicitly distinguishes its symptom from
