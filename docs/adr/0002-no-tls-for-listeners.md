---
status: superseded
date: 2026-08-28
---

# Listeners are served over plain HTTP; TLS only where a browser demands it

**Current deployment** uses one HTTPS origin on port 443 for the Listen Page at `/`,
the Interpreter Page at `/interpreter`, LL-HLS, and WHIP. Both Listener and Interpreter
devices must trust the certificate for the address they open.

The original deployment served the Listen Page and its audio over **plain HTTP**. TLS was
used only for the Broadcast Page, and only because browsers require it there.

A future reader will look at an HTTPS-less page in 2026 and assume it is an oversight. It
is not. The asymmetry follows from a browser rule that applies to exactly one API:
`getUserMedia` is restricted to a *secure context*, so the Interpreter's page — which must
capture a microphone — has to be HTTPS or loopback. **Playback is not restricted.** This
was verified empirically rather than inferred (Chrome 151, `http://192.168.x.x`):
`isSecureContext` is `false` and `navigator.mediaDevices` is `undefined`, yet
`RTCPeerConnection` and `MediaSource` both work completely. A Listener only ever receives,
so a Listener never needs a certificate.

## Why not just use HTTPS everywhere

Because on this network there is no cheap way to be trusted by ~50 unmanaged phones:

- **Self-signed** — a full-page interstitial on every device, every browser profile.
- **Local CA / mkcert** — genuinely fine for the three church-owned Interpreter Macs, where
  installing a root once is a ten-minute job. A non-starter for walk-in congregants, who
  would each need to install a profile before hearing anything.
- **Real domain + Let's Encrypt via DNS-01, A record pointed at the private LAN IP** — the
  only zero-touch option that works on both Android Chrome and iOS Safari. Rejected
  because it makes a Sunday morning depend on a domain, a DNS provider and a certificate
  that expires. A silent renewal failure is a silent service failure.

Plain HTTP has none of those failure modes. Access is controlled at the network layer
instead, which is where it was always going to be controlled.

## Consequences of the original decision

- Do not "fix" the missing HTTPS on the Listen Page. It is load-bearing.
- MoQ is unusable for Listeners for exactly this reason — see
  [0003](./0003-whip-in-ll-hls-out.md).
- **The OBS escape hatch was considered and closed.** OBS is not a browser and is not
  bound by the secure-context rule, so publishing from OBS in all three rooms would have
  deleted the Broadcast Page, the `:8443` site and the local-CA step outright. It is not
  being taken: OBS has no audio-only output mode, so its WHIP output always carries a
  video track — which would push a video encoder onto each Interpreter Mac, break the
  ~53 kbps per-Listener budget in [0003](./0003-whip-in-ll-hls-out.md), and put video
  into the HLS output that fifty phones then decode for nothing. OBS remains useful as a
  **debugging publisher** before the Broadcast Page exists; see the caveat in CLAUDE.md
  about what that does and does not exercise. TLS on `:8443` therefore stays.
