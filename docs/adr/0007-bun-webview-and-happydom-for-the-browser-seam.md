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

## Implementation findings

Both seams were built and every scenario answered faithfully — no scenario needed to move
back across the split once implementation started. Real, non-obvious gaps turned up on
both sides; none of them are a reason to reopen this record, but each cost real debugging
time and is worth a future implementer knowing in advance.

**`Bun.WebView`, attached to the pinned `zenika/alpine-chrome` container:**

- Chrome's `--headless=new` silently breaks the remote-attach path: it binds the DevTools
  port to `127.0.0.1` inside the container's own network namespace regardless of
  `--remote-debugging-address`, which a published Docker port cannot reach. The older
  `--headless` flag binds `0.0.0.0` and works. Bun's own docs do not say which headless mode
  is compatible with `backend.url` across a network boundary.
- `WebView.click(selector)`'s actionability check requires the element inside the current
  viewport (default 800×600); an element pushed below the fold by page content times out
  with "timeout waiting for '...' to be actionable" rather than clicking. `view.scrollTo()`
  before `view.click()` fixes it.
- `Bun.WebView`'s `click()` always dispatches a real, trusted click (`isTrusted: true`).
  Several scenarios specifically need an *untrusted* click (so they don't accidentally
  satisfy the browser's autoplay policy) — there is no built-in way to get one; it took a
  manual `evaluate()`-based `el.click()` helper alongside the real `view.click()`, one for
  each trust level a scenario needs.
- `Bun.WebView` drives only the tabs it made. It cannot attach to a `target="_blank"` tab that
  the page itself opened, which is what "Sign in again" does while Live (ADR 0008). So
  `openedTab()` in `test/page.test.ts` finds that tab in the browser's `/json/list` and speaks
  to its DevTools WebSocket directly. This is a deliberate exception, for that one scenario,
  and not a return of `test/browser/cdp.ts`. Use `Bun.WebView` for every other tab. Remove the
  exception when `Bun.WebView` can attach to an existing tab.

**HappyDOM, importing `web/broadcast/broadcast.ts` and `web/listen/listen.ts` directly:**

- `history.length`/`replaceState` fidelity is genuinely good — this record's own worry
  about the History API did not materialize.
- HappyDOM's `fetch` and `AbortController` are not interoperable with Bun's native ones
  across the registration boundary: passing a HappyDOM `AbortSignal` to a captured native
  `fetch` throws, silently, inside a generic timeout wrapper's `catch`. Capture both native
  `fetch` and native `AbortController` *before* calling `GlobalRegistrator.register()`, and
  use only the captured references for anything that is test infrastructure rather than the
  page under test.
- HappyDOM enforces a genuine, correct Mixed-Content check against `window.location` — which
  a same-process test helper that is not simulating any one page's own network access must
  not be subject to. Solved by the same fetch-capture-before-registration fix above.
- `window.isSecureContext` is entirely unimplemented (confirmed in HappyDOM's own source,
  not just a wrong default) and `getUserMedia`/`AudioContext` do not exist at all — both
  expected, both bridged with small, disclosed polyfills rather than silently worked around.
