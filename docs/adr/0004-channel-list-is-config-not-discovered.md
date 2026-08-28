---
status: accepted
date: 2026-08-28
---

# The Channel list is hand-authored config, not discovered from the control API

Channels are declared in two hand-edited places — `paths:` in `mediamtx.yml` (what may be
published) and `web/listen/channels.json` (what Listeners see). Nothing keeps them in sync
automatically, and we accepted that duplication deliberately.

The obvious improvement is to delete `channels.json` and have the Listen Page fetch the
live path list from MediaMTX's control API. **Do not do this.** That API is not read-only:
the same interface that lists paths can also kick sessions and patch configuration. Making
it reachable from the Listen Page means making it reachable from every phone on the
network, so anyone in the building could disconnect the congregation mid-service. It is
currently bound inside the container and published nowhere, and that is the point.

The duplication is also smaller than it looks: Channels change roughly never, they are
configuration rather than runtime data, and keeping them in files means they live in
version control alongside everything else — consistent with
[0001](./0001-no-persistent-state.md).

## Consequences

- Adding a language is a two-file edit. Miss one and you get either a Channel nobody can
  select, or a menu entry that leads nowhere. Worth a line in whatever runbook exists.
- The Listen Page cannot know whether a Channel is currently Live without trying it.
  Liveness is therefore discovered by attempting playback and reporting failure — which
  the page has to handle anyway, since an Interpreter can drop mid-service.
- **There are two distinguishable failure states, not three.** "The Interpreter has not
  started yet" and "the Interpreter dropped" both surface as a 404 on the playlist once
  the muxer drains: same status, same event, and by [0001](./0001-no-persistent-state.md)
  there is no server-side memory that could tell them apart. Only "this phone is offline"
  is separable, because it fails at the transport layer instead of returning a status.
  The Listen Page must therefore collapse the first two into one honest message rather
  than guess between them. Anyone who "fixes" this by reading the control API has
  reintroduced exactly the hazard this ADR exists to prevent.
