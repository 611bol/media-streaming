---
status: accepted
date: 2026-12-17
---

# Both pages are React, styled with Tailwind and shadcn/ui

The Listen Page and the Broadcast Page move from plain TypeScript to React, styled with
Tailwind CSS and built from shadcn/ui components. The reason is maintenance, not function:
a known component library, and code that a reviewer can read and change in familiar
shapes, are worth more to this project than the small size of the hand-written pages.

## Considered Options

- **Keep plain TypeScript.** The pages were about 1,300 lines and worked. Rejected because
  each new control is hand-built and hand-reviewed, with no shared component set.
- **React, before or after the first production service.** Chosen: before. The Listen
  Page is being redesigned for production anyway, so it is rewritten once, not twice.

## Consequences

- Each phone downloads about 44 KB more (React and ReactDOM, gzipped, measured
  2026-12-17). Accepted. It is still served only by the building's own Caddy: shadcn/ui
  copies its components into the repository, so nothing loads from outside the building
  (ADR 0002, ADR 0003).
- The `<audio>` element must stay one stable element that React never replaces. iOS
  background audio depends on it (see `CLAUDE.md`). A re-render must also never restart
  the retry timers or the playlist polls.
- `test/page-ui.test.ts` imports the pages directly and drives them through HappyDOM
  (ADR 0007). Those tests are rewritten with the pages, and they must prove again
  everything they prove today.
