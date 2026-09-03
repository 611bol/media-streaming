---
status: accepted
date: 2026-09-03
---

# Every Listener plays AAC, whatever their device can decode

The transcode built under [ADR 0005](0005-internal-rtsp-for-transcoding.md) produces a
second encoding of a Channel. It would be easy to assume that second encoding is only for
iPhones, and that Android Listeners — whose phones decode Opus natively — should keep
getting the better codec their device already supports. This record says no: **every
Listener plays the AAC encoding, on every platform, and Opus is never served to a
Listener at all.** Serving Opus to devices that can take it was considered, and rejected.

## Dual-codec was the alternative, and what it costs

The alternative is real, not a strawman: read the codec a Listener's browser reports and
route Android to `mandarin` (Opus) and iOS to `mandarin-aac` (AAC), keeping the better
codec wherever a device can play it. It buys back the tandem-coding loss described below
for every Android Listener, which is not nothing.

It loses on the axis [ADR 0004](0004-channel-list-is-config-not-discovered.md) already
named as the one that matters here. `channels.json` and `mediamtx.yml` are hand-maintained
in two files with nothing enforcing agreement between them. Six Channels already means six
`-aac` entries added to `mediamtx.yml` alone under ADR 0005. Serving both codecs to
Listeners doubles that again, into a dual-codec, dual-URL scheme the Listen Page would
have to encode as logic — not config, because which codec a Listener needs depends on
their browser, discovered client-side, not on which Channel they picked. Twelve paths
across six Channels, each still hand-maintained, is exactly the cost ADR 0004 already
warned about, arriving by a different road.

Weighed against that: roughly 1 Mbps of aggregate LAN traffic. AAC-LC mono lands at
roughly 69–85 kbps per Listener against Opus's ~53 kbps — see
[docs/research/codecs.md](../research/codecs.md) — so at 50 concurrent Listeners the
difference is on the order of 1–1.5 Mbps, on a LAN this project's own numbers already show
carries several times that comfortably. One codec for everyone is the cheap side of this
trade.

## Liveness is read from the Interpreter, never from an encoding

A second question rides along with the first: if a Listener only ever plays AAC, should
the system also treat "the AAC encoding is up" as the definition of a Channel being Live?
No. **A Channel is Live when an Interpreter publishes to it**, exactly as
[CONTEXT.md](../../CONTEXT.md) defines Live — full stop, independent of whether the AAC
path, or any other encoding, has caught up or is working at all.

The reason is the fault this whole transcode exists to catch. The transcode is a second
process with its own way to fail — `runOnAvailable` not firing, ffmpeg crashing, the AAC
path never appearing — independent of whether the Interpreter's own publish is healthy. If
liveness were read from the AAC path instead of the Interpreter's path, a broken transcode
would present as "not Live," indistinguishable from an Interpreter who never went live at
all. That erases the exact fault this decision exists to make nameable: **Live, but
Listeners hear nothing.** Reading liveness from the Interpreter's own path keeps that
fault visible as what it is — a Channel that is Live and a transcode that is not keeping
up — rather than folding it into ordinary silence.

## AAC-LC, mono, not HE-AAC

The codec parameters are not re-argued here; they were already settled in
[docs/research/codecs.md](../research/codecs.md), and this record cites that conclusion
rather than restating its evidence. In short: **AAC-LC**, because at 48–64 kbps mono a
single speaking voice off a mixer line feed is easy material and HE-AAC's spectral-band
replication would spend latency this project's budget cannot spare for a quality gain not
needed at this bitrate; and **mono**, because the Interpreter is one voice — ingest is
forced to stereo only by the WHIP muxer's refusal to accept mono, and the transcode
downmixes it back out, recovering most of the bitrate gap against Opus in the process.

## Consequences

- **Android Listeners get a re-encoded stream, not the better codec their device
  supports.** Every Android phone in the congregation can decode Opus natively and will
  instead be served AAC, purely so the path list stays at six Channels rather than twelve.
- **Quality is lost to re-encoding, for every Listener, not only iPhones.** Opus decoded
  and then AAC-encoded is two lossy passes — tandem coding — where a Listener playing Opus
  directly would have had one. `docs/research/codecs.md` already named this as the
  strongest argument for the road not taken.
- **The transcode is now on the critical path for every Listener, not only iPhones.** Before
  this decision, an Interpreter's Opus path alone was enough to reach an Android Listener;
  after it, every Listener depends on ffmpeg staying alive between the Interpreter and
  themselves. If the transcode fails, nobody hears anything — the fault surface widened
  from "iPhones hear nothing" to "everybody hears nothing," in exchange for one path list
  instead of two.
- **A future reader who notices Android could take Opus is not looking at an oversight.**
  This record is the answer: it was considered, and rejected, for the reasons above. Do
  not reopen it by adding a second Listener-facing codec without first re-weighing the
  path-count cost this record weighed against it.
- **Liveness monitoring, if it is ever built, must watch the Interpreter's path.** A
  dashboard or alert that instead polls the AAC path's playlist would silently reintroduce
  the exact confusion this record rejects — treating a stalled transcode as "not Live"
  rather than as its own, differently named, fault.
