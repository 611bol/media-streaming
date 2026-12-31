---
status: accepted
date: 2026-12-08
---

# Interpreters sign in through the church's existing Authentik, over OAuth2; Listeners never sign in

The Broadcast Page requires a sign-in. The stack gains a third container, `oauth2-proxy`,
which is an ordinary OAuth2 / OpenID Connect client of the church's existing Authentik —
run by Staff, outside this stack. `oauth2-proxy` sits **in** the request path,
not beside it: Caddy's `:8443` site passes every request to `oauth2-proxy`, which sends
the signed-in ones on to an internal Caddy site holding the Broadcast Page's routes, and
writes its own responses — including a refreshed session cookie. An Interpreter logs
in to the sound desk Mac, opens the Broadcast Page, is sent to the Authentik sign-in portal,
signs in with their Microsoft (Entra ID) account, comes back, and can then go Live. The
sign-in ends after 24 hours without use. The Listen Page on `:8080` does not change:
**Listeners never sign in**, and [0001](./0001-no-persistent-state.md) still holds for
them in full.

The sign-in is added on top of the network restriction, not instead of it. The `:8443` and
`8189/udp` distinction in `CLAUDE.md` stays.

## Considered options

- **Network topology alone** (VLAN, IP rules) — the previous design. Rejected: it controls
  which machine can publish, not which person, and it cannot remove one person's access
  without re-cabling or re-addressing.
- **Our own Authentik in `docker-compose.yml`** — rejected because Staff
  already run one, with the church's Microsoft accounts connected. It would add a server,
  a worker and PostgreSQL to a stack with no database. We run our own Authentik in the
  **test stack only**.
- **`forward_auth` to Staff's embedded Authentik outpost** (an Authentik Proxy
  Provider) — the pattern Authentik documents for Caddy, and it adds no container. Rejected:
  it calls the church's Authentik on every request, not only at sign-in; community
  reports say its session lasts a fixed time and is not extended by use, so a live
  Interpreter would meet sign-in prompts the 24-hour-without-use rule says they should
  not; and it ties this stack to Authentik's own protocol instead of standard OAuth2.
- **`oauth2-proxy` beside the request path, asked by Caddy's `forward_auth`** — the
  pattern `oauth2-proxy` documents for Caddy. Rejected because Caddy drops the refreshed
  session cookie; see Consequences for the test.
- **`oauth2-proxy` with sessions in Redis** — would make the cookie a fixed ticket that a
  refresh never changes, so the `forward_auth` problem would not arise. Rejected: a fourth
  container, and server-side sessions that [0001](./0001-no-persistent-state.md) says
  this stack does not keep.
- **An Authentik outpost container of our own** — rejected. It cannot be relied on in the
  outage it would exist for, and the fallback password below covers that outage instead.
- **The `caddy-security` plugin** — rejected: a large third-party plugin inside every Caddy
  build, for a job `oauth2-proxy` does as a standard, separate tool.
- **OAuth2 in the Broadcast Page's own JavaScript**, with `forward_auth` checking a Bearer
  token against Authentik's userinfo endpoint — rejected: a browser sends no Bearer header
  when it loads a page, so the page itself would be public; the tokens would live where
  page JavaScript can read them; and it is security-sensitive OAuth2 code this repository
  would have to own.

## Consequences

- **Authentik is an OAuth2 provider here and nothing more.** Its version does not matter
  to this stack. The same client would work against Microsoft or Google directly.
- **The sessions live encrypted in the browser cookie, not in this stack.** `oauth2-proxy`
  keeps the session, including the refresh token, in a cookie encrypted with a secret from
  `.env`, which page JavaScript cannot read. Restarting `oauth2-proxy` signs nobody out;
  changing the cookie secret signs everybody out.
- **"24 hours without use" is the refresh token's doing.** `oauth2-proxy` refreshes the
  access token as it is used, and the refresh token, which Staff set to 24
  hours and renews on use, is what ends an idle sign-in. Authentik is called at sign-in
  and at refresh, not on every request. To stop a forgotten open tab on an awake Mac from
  renewing indefinitely, the Broadcast Page pauses its status poll after 30 minutes of
  inactivity while not Live, and resumes immediately on interaction (while Live, polling
  never pauses).
- **A refresh can fail during a broadcast.** WebRTC media on `8189/udp` is not HTTP, so
  `oauth2-proxy` never sees it: the audio continues. For API requests (`/hls/*`, WHIP,
  `/channels.json`), `oauth2-proxy` returns `401` instead of redirecting to Authentik
  (while browser page loads still get `302`), and the Broadcast Page also treats an opaque
  redirect as expired — cleanly distinguishing an expired sign-in from a `5xx` media-server
  error or an offline server. While Live, the page says "Your sign-in has expired. Your
  audio is still live.", keeps Stop disabled (Mute stays client-side and works immediately),
  never reloads itself, and offers a sign-in in a new tab landing on a lightweight
  "you are signed in — close this tab" view that does not grab the microphone or mount a
  second Broadcast Page; once signed in, the original tab's poll recovers automatically and
  Stop works again. While idle (not Live), the page shows "Your sign-in has expired." with
  Go Live disabled and an in-place sign-in button.
- **Caddy's `forward_auth` drops `oauth2-proxy`'s refreshed `Set-Cookie`.** Tested on
  Caddy v2.11.4 (2026-12-08) against a fake auth service answering `202` with two
  `Set-Cookie` headers: plain `forward_auth`, `forward_auth` with `Set-Cookie` in
  `copy_headers`, and a hand-expanded `reverse_proxy` with `handle_response` setting
  `header Set-Cookie {rp.header.Set-Cookie}` or using `copy_response_headers` — none
  reached the browser. Carrying the cookie through a request header and setting it later
  does reach it, but joins several cookies into one header with commas, which a browser
  does not split, and `oauth2-proxy` splits a session over 4 KB into several cookies.
  With refresh tokens renewed on each use, a lost refresh leaves the browser holding a
  refresh token Authentik has already replaced, so the sign-in ends at the first
  access-token expiry. **This is why `oauth2-proxy` is in the request path.** Do not
  "simplify" it back to `forward_auth` without repeating that test on the Caddy version
  in use.
- **WHIP passes through `oauth2-proxy`.** The `POST`, `PATCH` and `DELETE` requests, and
  the `Location` header MediaMTX answers with, must arrive unchanged. The first
  implementation test proves it with a real publish through the sign-in.
- **A fallback password exists, behind a switch.** `.env` chooses the mode —
  `BROADCAST_AUTH=oauth2` (the default when unset) or `BROADCAST_AUTH=password` — and only
  one works at a time. A Staff member flips it with a script in `scripts/`
  (`on` / `off` / `status`) when the normal sign-in is unavailable. It is not always on,
  because a shared password that always works makes removing a person in Authentik
  meaningless. An attack that takes Authentik down does not turn the password on; only the
  switch does. Caddy starts independently of `oauth2-proxy` (no hard `depends_on`), so the
  Listen Page and fallback Broadcast Page always come up even with no internet.
- **The fallback password exists only while the fallback is on, and only its hash touches
  `.env`.** Turning it on generates a new random password, writes only its **bcrypt hash**
  to `.env` (never plaintext), recreates Caddy, and prints the fixed username
  (`interpreter`) and password once to stdout for the Staff member to give to the
  Interpreters; running `on` while already in fallback mode rotates to a fresh password.
  Turning it off clears the hash, switches back to `oauth2`, and recreates Caddy.
  `BROADCAST_AUTH=password` with an empty hash fails closed so the Broadcast Page can never
  be served unauthenticated. Recreating Caddy also restarts the Listen site, so Listeners
  lose a few seconds while their players retry.
- **The fallback needs a Staff member to reach the server.** When the internet works,
  that can be from anywhere. When the building's internet is down, it means a
  Staff member is in the building, on a cable to the server. If the internet is down and
  no Staff member is in the building, no new Interpreter can sign in; an
  Interpreter already Live is unaffected. This gap is accepted.
- **Removing someone's access does not end a broadcast already Live.** It takes effect at
  their next token refresh, not their next request. Note that Authentik's refresh-token
  renewal checks only that the account is active, not application/group access policies:
  when Staff remove someone from the Interpreters group while keeping their church account
  active, they must also revoke that person's refresh tokens in Authentik (or deactivate
  the account) to stop an already-open tab from renewing. Ending a live session remains
  out of scope (kicking is not a feature; see `CLAUDE.md`).
- **The identity stops at `oauth2-proxy`, and nothing in this stack records it.**
  MediaMTX never learns who is publishing. `oauth2-proxy`'s request and sign-in logs name
  each user by default; they are configured not to, so this server keeps no record of who
  used the Broadcast Page or when. Authentik's own logs, in Staff's hands, are
  where a sign-in problem is diagnosed. Any account that Authentik admits may go Live.
- **Policy lives in the church's Authentik, not in this repository.** Who may sign
  in, the 24-hour length, and the Microsoft connection are set there. This repository
  holds only how to reach it, in `.env`: `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`,
  `OIDC_CLIENT_SECRET`, the cookie secret, and `BROADCAST_HOST`.
- **The test suite has two sign-in seams, and both run on every `bun test`.** One uses a
  small mock OpenID provider and proves standard OAuth2 interoperability: redirect,
  callback, cookie, refresh. The other starts a real Authentik, configured by blueprint
  files with a local test account and no Microsoft connection, and proves Authentik's
  OAuth2 provider works with this client. The Authentik seam makes every run slower;
  that cost is accepted.
- **The test Authentik doubles as a sandbox.** A Compose profile starts the same
  blueprint-configured Authentik and leaves it running, for learning Authentik and trying
  changes before they go into the blueprints. It can also hold a Proxy Provider, to try
  the rejected embedded-outpost pattern without touching production.
- **The Broadcast Page needs a real hostname and a trusted certificate.** Authentik
  redirects to a fixed address, which `https://:8443` with the self-signed placeholder in
  `certs/` cannot be. This is the `BROADCAST_HOST` and certificate work that precedes
  this change.
