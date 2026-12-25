---
status: accepted
date: 2026-09-01
---

# RTSP is on, published nowhere, so the transcode can read a Live Channel

`mediamtx.yml` used to set `rtsp: false`, inside a block of protocols headed "Protocols we
do NOT use — turned off on purpose. Every one of these is an open port and an attack
surface we have no use for." That reasoning was sound and it has not changed. What changed
is the second half of it: we now have a use for it.

The stream is Opus, and Apple's HLS cannot decode Opus. Confirmed on an iPhone running
iOS 26.6, iPhone Listeners hear nothing at all — see
[docs/issues/ios-opus-playback.md](../issues/ios-opus-playback.md). WHIP ingest can carry
only Opus or G.711, so no change at the Interpreter's end can fix it. The server must
transcode each Channel to AAC, and a transcode needs an input: it has to read the Live
Channel back out of the same server that is serving it. RTSP is that input. It is bound
inside the container and published nowhere, exactly like the control API.

This decision record covers **only the transport**. It does not build the transcode. After
this decision the system behaves precisely as it did before — Interpreters publish over
WHIP, Listeners hear Opus, iPhones hear silence. The media server has gained ffmpeg on its
`PATH` and an internal port to read from, and nothing else.

## Why not read the Channel back over HLS

HLS is already there, already proxied, and needs no port at all. It loses on latency, and
by a large margin. A reader of an LL-HLS playlist waits `PART-HOLD-BACK` before it has
anything to decode, which this project measures at 2.5 seconds. Put that reader in front
of the transcode and every Listener pays it twice: once on the transcode's input, and
again on their own playback. That roughly doubles end-to-end lag against a budget that is
already committed. RTSP hands the transcode the packets as they arrive.

WHEP was the other candidate and is not a practical ffmpeg input.

## The attack surface did not come back

The port is not published to the host by `docker-compose.yml`, so nothing on the LAN can
reach it and nothing on the host can either — only containers on the private compose
network. This is the same arrangement the control API has used since the start, where the
isolation comes from the port not being published rather than from a loopback bind. A
loopback bind would in fact be weaker here: container-loopback is unreachable from another
container, which is why `apiAddress` binds `0.0.0.0` and this does too.

RTSP is further restricted to its TCP transport. Its UDP transport opens an RTP and an
RTCP listener as well, and the only reader is a process inside this very container.

## Consequences

- **The RTSP port must never appear in `docker-compose.yml`.** Publishing it would put a
  full media server, publishable and readable, on the congregation's network. There is a
  comment saying so next to the port list; this is the decision behind it.
- **The media server image is now `bluenviron/mediamtx:1-ffmpeg`.** It is roughly three
  times the size of the base image. The transcode runs inside MediaMTX rather than in a
  third container, so the stack stays at two containers and recovery stays "reboot the
  box".
- **A future reader will find RTSP enabled and a documented decision to disable it.** That
  reader is right that the two conflict, and this record is the resolution. Do not turn
  RTSP back off without removing the transcode first, which would return every iPhone
  Listener to silence.
- **RTSP is an internal transport, not a feature.** It is not an ingest route Interpreters
  may use and not a playback route Listeners may use. Both of those are settled elsewhere,
  in [ADR 0003](0003-whip-in-ll-hls-out.md), and this does not reopen either.
- **Publish authentication, when it arrives, must cover this port too.** The transcode
  reads over RTSP and will need its own identity, separate from the interpreter
  credential — a different trust level, and the human-held key has to be rotatable without
  restarting transcodes.

## Amendment: Publish sign-in lives at Caddy, not MediaMTX (2026-12)

This amendment **replaces** the "Publish authentication, when it arrives, must cover this
port too" consequence above (and updates the "two containers" count to three runtime
containers, keeping recovery as "reboot the box"). [ADR 0008](0008-interpreters-sign-in-through-existing-authentik.md)
places Interpreter sign-in in front of Caddy's `:8443` Broadcast site via `oauth2-proxy`
rather than inside MediaMTX, so internal RTSP on `:8554` intentionally remains
unauthenticated and **unpublished** on the private Compose network — reachable only by
processes inside the stack, with no LAN or host exposure. The rule above that `:8554` must
never appear in `docker-compose.yml` therefore remains load-bearing.
