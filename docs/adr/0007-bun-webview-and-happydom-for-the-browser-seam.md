---
status: accepted
date: 2026-09-15
---

# Bun.WebView drives the real-browser seam; HappyDOM drives everything that does not need one

The test suite's browser-driving seam splits in two. Every scenario that decodes audio,
answers `canPlayType`, or publishes over WHIP from a page keeps driving a real browser —
now through `Bun.WebView`, attached to the same pinned, codec-verified
`zenika/alpine-chrome` container over its own DevTools endpoint, retiring the hand-rolled
protocol client `test/browser/cdp.ts` used to be. Every other scenario — Channel List
rendering, the two failure-message states, the retry schedule, address-bar and history
behavior — runs through Bun's own HappyDOM support instead, with no browser container at
all.

## Why split it, instead of keeping one real-browser seam

[ADR 0006](0006-one-codec-for-every-listener.md) is the reason a DOM emulator can never
replace this seam outright: `canPlayType`, and whether AAC or Opus actually decodes, are
questions only a real browser engine can answer, and this project has already paid to
confirm the answer on real hardware once. But most of this suite's assertions never touch
a codec — a Channel List rendering correctly, a failure message reading as the right one
of two, a retry counting up on schedule, an address bar naming the right Channel. Running
all of that through a real Chromium container was only ever the cost of not having a
lighter alternative. HappyDOM is that alternative, now that Bun ships it, and using it for
what does not need a real browser stops the container being paid for by scenarios that
never asked for it.

## Why Bun.WebView, not keep the hand-rolled CDP client

`test/browser/cdp.ts` is a hand-written DevTools Protocol client, built before Bun shipped
one. `Bun.WebView` does the same job as a runtime built-in, and — critically — can attach
to the exact same, already-running, pinned browser container over its `backend.url`
option instead of spawning its own. So the pinned image, the one ADR 0006 needed hardware
confirmation to trust, is untouched; only the hand-rolled code driving it is retired.

## What does not move

Nothing that needs real audio decode is ever asked of HappyDOM. The scenario "a Listener
opens the Listen Page with a Channel named in the address" stays whole in the real-browser
seam: its own assertion — one tap starts real, decoded audio, under the browser's strict
autoplay policy — cannot be answered by a DOM emulator. Splitting its surrounding UI
assertions (the reduced view's wording, the "choose a different language" link, whether
revealing the list stops playback) away from that one assertion was considered and
rejected: they are one continuous browser session telling one story, not two ideas that
happen to share a scenario name.

## Consequences

- `Bun.WebView` is documented by Bun itself as experimental. This repository pins an exact
  Bun version (`.bun-version`) specifically because of this — not a blanket distrust of
  Bun, but a guard against this one experimental API regressing under a routine `bun
  upgrade`.
- **This decision is the one most likely to need relitigating.** If `Bun.WebView`
  regresses in a way `.bun-version` cannot pin around, or its remote-attach path
  (`backend.url`) is dropped or changes shape, that is the trigger to revisit this record —
  not a sign the split itself was wrong, only that its current implementation needs to
  change.
- A future reader who finds two different ways of testing the Listen and Broadcast Pages
  in this suite is not looking at an inconsistency: it is this decision, and the reason is
  here.
- HappyDOM's own fidelity to the History API, and to importing a page module directly
  rather than driving it through a full page load, is not proven against every scenario
  moved to it ahead of time. Where it cannot faithfully reproduce something, the
  real-browser seam gets that scenario back — never a mock standing in for the real stack.
