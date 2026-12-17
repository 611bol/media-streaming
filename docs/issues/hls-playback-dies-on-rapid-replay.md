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

## What the Listen Page does now (#12)

The page recovers on its own. `web/listen/listen-controller.ts` holds all of it.

- **A failed element is rebuilt from the top.** The `<audio>` element's `error`
  event, and a fatal hls.js `ERROR`, both let go of the player and its HLS
  session. The next ask attaches `<channel>-aac` again: a fresh session, from the
  top of the playlist, at the live moment. No tap is needed.
- **The page reads no meaning into the code.** It shows no message for a failed
  element, of any code. So a code 4 is never told to a Listener as a phone, codec
  or stream fault.
- **A still element is a failure too.** Each ask while the Channel plays reads
  `currentTime`. An element that moved since it was attached, is not paused, and
  did not move since the last ask is silent. One such ask stops the tile saying
  "Playing". Two in a row (`STALL_ASKS`, about 4 s) rebuild playback.
- **A rebuilt player says "Playing" only once it moves.** Until then the tile
  shows the Channel as Live. If it does not move within `RECOVERY_ASKS` asks
  (about 10 s), the page rebuilds it again. Rebuilds that follow each other with
  no sound between them wait on the retry schedule, 2 → 4 → 8 → 15 s.
- **Stopped stays stopped.** A failure while the Listener is stopped lets the
  player go and starts nothing. The next tap attaches the Channel afresh.

### A third route to silence, found while proving #46

This one gives no error at all, which is why the page must watch the position
and not only the `error` event.

Play Mandarin in Chromium (the hls.js path). Stop the Listen origin's Caddy for
about 25 s. Start it again. The phone-offline strip shows and clears correctly.
But the audio never resumes: `currentTime` stays at the end of the buffer
(27.99 s, buffered 12.0–28.1 s) for 40 s and more, `readyState` is 2, no new
`<channel>-aac` part is fetched, and the tile still said "Playing". hls.js gave
up on the stream during the outage.

Now the page finds the element still when the server answers again, stops
saying "Playing", and rebuilds playback at the live moment.

### Tests

| Test | File | Proves |
|---|---|---|
| "the Listen origin goes away for 25 s and comes back: the audio resumes on its own, at the live moment" | `test/page.test.ts` | the outage above, in a real Chromium: never "Playing" over silence, audio back with no tap, within 10 s of the live moment |
| "a player that fails with code 4 is rebuilt from the top, with no tap, and the page never blames the phone" | `test/page-ui.test.ts` | a code 4 drops the source and attaches the playlist again; no message names a fault |
| "a player that stops moving while the Channel is Live is never shown as Playing, and is rebuilt on its own" | `test/page-ui.test.ts` | the stall rule, with no `error` event |
| "a player that fails while the Listener is stopped stays stopped, and the next tap plays it" | `test/page-ui.test.ts` | a recovery never starts sound against a Stop |

The code 4 itself is simulated in `test/page-ui.test.ts`. No test reproduces the
rapid replay or the expired session in a real browser. Chromium plays through
hls.js, which keeps its own session alive while paused, and the native fault was
seen in Chrome's own HLS player, which the test browser does not have.

## Acceptance

Tracked on [#18](https://github.com/611bol/media-streaming/issues/18). This file holds the
evidence; the issue holds the state.

- [ ] The same double-click tested on a real iPhone, on both encodings, and the result
      recorded here.
- [x] The Listen Page recovers from a code 4 without Listener action. (#12; simulated
      in `test/page-ui.test.ts`, not yet seen on a real phone.)
- [x] The Listen Page never attributes a code 4 to the device or the codec. (#12)
