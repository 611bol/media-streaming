> **Superseded by ADR 0008.** Interpreters now sign in through the church's existing Authentik via `oauth2-proxy` (with a Caddy `basic_auth` emergency fallback), and `Authorization` headers are stripped before MediaMTX. Kept as historical context only.

# Broadcast Page: require a publish key, entered once and kept client-side

**Labels:** security, broadcast-page
**Relates to:** ADR 0002 (network-layer access control), ADR 0001 (client-side storage is allowed)

## Problem

Nothing authenticates a publisher today. MediaMTX's shipped defaults grant the user `any`,
with an empty `ips: []` allow-list, the `publish` action on all paths — and
`overridePublisher` defaults to `true`. Composed, that means:

> Any device on the church LAN that can reach `:8443` and `:8189/udp` can publish to
> `mandarin`, and MediaMTX will **disconnect the real Interpreter** to make room.

Silently, mid-service, from a phone in the back row.

ADR 0002 closes with "Access is controlled at the network layer instead, which is where it
was always going to be controlled." That sentence is load-bearing for the whole security
posture and is **not implemented anywhere** — it currently exists as an aspirational
comment in `docker-compose.yml`. `8443` publishes on all host interfaces.

## Proposed change

A publish key, checked by MediaMTX, supplied by the Broadcast Page.

### Server (`mediamtx.yml`)

Add an `authInternalUsers` block. **Note the trap:** defining this key *replaces* the
shipped defaults entirely, so the anonymous read entry must be re-added by hand or every
Listener breaks.

```yaml
authInternalUsers:
  # Interpreters. Publish only, and only from the interpreter subnet.
  - user: interpreter
    pass: <argon2:... hash, not plaintext>
    ips: ["192.168.1.0/24"]     # narrow to the interpreter room if it has its own subnet
    permissions:
      - action: publish

  # Listeners stay anonymous — ADR 0001 requires it. Read only, no publish.
  - user: any
    pass:
    ips: []
    permissions:
      - action: read
      - action: playback
```

### Client (Broadcast Page)

- On first use, prompt for the key. Persist to `localStorage` — explicitly blessed by
  ADR 0001, which treats client-side storage as compatible with the no-state decision
  because it never reaches the server.
- Send it as `Authorization: Basic base64("interpreter:<key>")` on the WHIP `POST`.
  MediaMTX accepts Basic (and Bearer) for WHIP and HLS.
- **Apply the header to the session URL too.** The `PATCH` and `DELETE` against the
  `Location` returned by the WHIP POST are separate requests and will 401 without it.
  Getting this wrong produces a Channel that publishes fine and then cannot be stopped.
- On 401, clear the stored key and re-prompt. Do not retry silently.

## Acceptance

- [ ] Publishing without a key fails with 401.
- [ ] Publishing with the key succeeds, and `DELETE` on the session URL still tears down.
- [ ] A Listener with no credentials can still play `/hls/<channel>/index.m3u8`.
- [ ] The key is entered once per Interpreter Mac and survives a browser restart.
- [ ] A second publisher with a valid key still overrides the first — decide separately
      whether `overridePublisher: false` is wanted, which would make an Interpreter
      reconnecting after a crash *unable* to retake their own Channel.

## Explicitly not a substitute for the network layer

Do the VLAN/firewall restriction as well. This is defence in depth: the key survives
someone plugging the interpreter subnet into the wrong switch, and the network layer
survives the key leaking. ADR 0002 should be amended to say who enforces the network
layer and how, rather than citing it as the only mitigation.
