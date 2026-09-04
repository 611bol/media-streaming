# HLS playback dies on a rapid pause-and-play, and the error looks like a codec fault

**Tracked as:** [#18](https://github.com/611bol/media-streaming/issues/18)
**Labels:** listen-page, needs-real-device
**Relates to:** #12 (the Listen Page's failure states), [`ios-opus-playback.md`](ios-opus-playback.md)

## VERDICT: reproducible, and NOT caused by the AAC transcode

Found by hand while testing the AAC transcode on 2026-09-03, in Chrome 152 on macOS,
against the stack running locally.

A media element playing a Channel dies with:

```
MediaError code 4 — PipelineStatus::DEMUXER_ERROR_COULD_NOT_PARSE
```

Playback stops. It does not recover on its own. The element resets and shows a position
with no duration, such as `0:14 / 0:00`.

**The Opus path fails the same way.** That is the finding that matters, because code 4 in
this project looks exactly like the iOS codec fault the transcode exists to fix. It is a
different fault, it was there before the transcode, and it is not about codecs.

## How to reproduce

Press play once, then double-click the control — stop and play again immediately, while
the element is still stalling on the first load.

Driven programmatically, pausing and immediately replaying after a fixed delay:

| Delay before pause-and-replay | `mandarin-aac` (AAC) | `mandarin` (Opus) |
|---|---|---|
| 30 ms | code 4 | played |
| 80 ms | code 4 | code 4 |
| 150 ms | code 4 | code 4 |
| 300 ms | code 4 | code 4 |
| 600 ms | code 4 | code 4 |
| 1000 ms | code 4 | code 4 |

Eleven failures out of twelve trials, across both encodings. This is not an edge case
that needs unlucky timing; almost any rapid replay triggers it.

## A second, separate route to the same error

Distinct from the above, and worth knowing because the remedy differs.

MediaMTX closes an idle HLS session — `hlsMuxerCloseAfter` defaults to `60s`, and the
server log says `closed: inactive`. Requesting that same session URL afterwards returns:

```
status=401  type=application/json; charset=utf-8  bytes=49
{"status":"error","error":"authentication error"}
```

A media element is handed 49 bytes of JSON where it expects media, cannot demux it, and
reports the same code 4. Confirmed byte-identical on both encodings after 90 seconds idle,
so this route is also codec-independent.

In one trial of an 80-second pause, the AAC element died this way while the Opus element
recovered. That is a single observation and is **not** evidence of an asymmetry between
the encodings — the controlled sweep above shows both failing.

## Why the diagnostic page makes this worse

`web/listen/codec-test.html`, since removed, stated:

> `MEDIA_ERR_SRC_NOT_SUPPORTED` is code 4, and is what an undecodable codec looks like.

Two problems with that line, both of which cost real time here:

1. **It is attached to `error`, `stalled` and `abort` alike**, so it is printed for events
   that do not mean an undecodable codec, and it is never cleared when playback recovers.
2. **The real iOS codec fault in this project reported code 3, not code 4.** See
   [`ios-opus-playback.md`](ios-opus-playback.md): on iOS 26.6 the Opus failure was
   `error code 3: Media failed to decode`.

So on the evidence this project actually has, code 4 is **not** the signature of the
codec problem, and the page asserts that it is.

| Fault | Code | What it means |
|---|---|---|
| iOS cannot decode Opus | **3** — `MEDIA_ERR_DECODE` | The real codec fault. Fixed by the AAC transcode. |
| Rapid pause-and-play, or an expired session | **4** — `MEDIA_ERR_SRC_NOT_SUPPORTED` | Not a codec fault. This document. |

## What is not yet known

Recorded so nobody assumes these were settled:

- **Whether iOS behaves the same.** Every result here is desktop Chrome. iOS uses WebKit
  over AVFoundation and may not share the fault. This needs the same double-click on a real
  iPhone, on both `mandarin` and `mandarin-aac`.
- **The precise cause inside the player.** Network capture during a failing trial shows the
  variant playlist, the initialisation segment and three media segments all returning 200,
  with the `cookieCheck` redirect request left pending. The response that the demuxer
  actually rejected was not isolated. Do not treat the expired-session mechanism above as
  the explanation for the rapid-replay case; they are two observations, not one theory.
- **Whether hls.js is affected.** The failures here are all native playback. The Listen
  Page uses native playback on iOS deliberately, so this matters either way.

## Consequence for the Listen Page

This belongs to #12, which owns the Listen Page's failure states, and it changes what that
ticket has to handle:

- A Listener who taps pause and play quickly loses audio and does not get it back. During a
  service, with a phone in a pocket, that is a plausible accident.
- The page must not report a code 4 as a device or codec problem. Doing so would tell a
  Listener their phone cannot play the Channel when the Channel is fine.
- Recovery must be the page's job: refetch the playlist and rebuild playback, rather than
  surfacing the error.

## Acceptance

Tracked on [#18](https://github.com/611bol/media-streaming/issues/18). This file holds the
evidence; the issue holds the state.

- [ ] The same double-click tested on a real iPhone, on both encodings, and the result
      recorded here.
- [ ] The Listen Page recovers from a code 4 without Listener action.
- [ ] The Listen Page never attributes a code 4 to the device or the codec.
