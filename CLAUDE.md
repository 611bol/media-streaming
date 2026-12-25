# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Live translation audio for a church, on the building's own LAN. An interpreter speaks; the
congregation listens on their phones. Nothing leaves the building.

## Where things are decided

Read these before changing architecture. They exist to stop plausible "fixes" that would
break the design.

| Doc | Decides |
|---|---|
| `CONTEXT.md` | The domain vocabulary. Use these words — Channel, Listener, Interpreter, Staff, Floor, Live, Muted. |
| `docs/adr/0001` | No database, no accounts. What "stateless" does and does not mean here. Amended for the Interpreters' sign-in: the session is in their browser cookie, never on the server. |
| `docs/adr/0002` | **Listeners get plain HTTP, deliberately.** Read before touching TLS. |
| `docs/adr/0003` | WHIP in, LL-HLS out. Why the *slower* playback transport won, and why MoQ was rejected. |
| `docs/adr/0004` | Why the Channel list is duplicated by hand instead of read from the API. |
| `docs/adr/0005` | **RTSP is on again, deliberately.** Read before turning it back off. |
| `docs/adr/0006` | **Every Listener plays AAC, including Android.** Read before serving Opus to anyone. |
| `docs/adr/0008` | **Interpreters sign in through the church's Authentik; Listeners never sign in.** Read before touching `oauth2-proxy`, `forward_auth`, or the fallback password. |
| `docs/research/` | Primary-source research behind the above, with citations and an explicit unverified section. |
| `docs/research/codecs.md` | Opus vs AAC. Why ingest has no codec choice, and what to do if iOS can't play Opus. |

## Architecture

Three long-running containers: `caddy`, `oauth2-proxy` and `mediamtx`. **Caddy is the only
thing the network can reach over HTTP**; MediaMTX's HTTP ports and `oauth2-proxy` are
published nowhere and are reachable only over the private compose network.

```
Interpreter Mac ──HTTPS──► Caddy :8443 ──► oauth2-proxy:4180 ──► Caddy :8081 ──► mediamtx:8889
                │          (public site)   (the sign-in)         (internal site)  (WHIP signalling)
                └──DTLS-SRTP/UDP──────────────────────────────────────────────► host :8189
                                                                                  (media, direct)
oauth2-proxy ──OIDC──► the church's Authentik   (outside this stack; at sign-in and renewal)

Phone ──HTTP──► Caddy :8080 ──► mediamtx:8888   (LL-HLS, no sign-in)
```

**`oauth2-proxy` is in the Broadcast Page's request path, not beside it, and must stay
there.** The usual Caddy pattern, `forward_auth`, drops the renewed session cookie, so every
sign-in would end at the first access-token expiry. ADR 0008 records the test; repeat it
before changing this. The internal `:8081` site holds the Broadcast Page's routes and has no
sign-in of its own, so never publish it.

The other thing to understand is the split between signalling and media. **WebRTC signalling
is proxied; WebRTC media is not.** After the SDP exchange the browser sends audio straight to
`8189/udp` over ICE, because Caddy speaks HTTP and media is not HTTP. This is why
`8189/udp` is the one MediaMTX port published to the host, and why `webrtcAdditionalHosts`
must name the server's real LAN IP.

Only the three Interpreter machines need `8443` and `8189/udp`. Listeners need `8080`
alone, so the congregation's subnet should reach nothing else.

MediaMTX also listens on `8554` for RTSP, over TCP only. It is published nowhere. It is
both the input and the output of the Opus → AAC transcode, which runs as an ffmpeg
process inside the MediaMTX container. See ADR 0005, and do not add it to
`docker-compose.yml`.

## The AAC transcode

Apple's HLS cannot decode Opus, so the server encodes a Live Channel a second time as
AAC-LC. All six Channels are encoded, and **every Listener plays the AAC encoding on every
device** — see ADR 0006 before serving Opus to anyone.

```
<channel> ──RTSP──► ffmpeg ──RTSP──► <channel>-aac ──LL-HLS──► phone
  (Opus)      (AAC-LC mono 64k)

   One `runOnAvailable` command, on one regular-expression path that names
   all six Channels literally, starts an ffmpeg for whichever Channel goes
   Live, and stops it when that Channel stops. `$MTX_PATH` puts the Channel
   name into the one shared command, so it exists once and not six times.
```

Four things about it cost real time if they are got wrong:

- **`runOnAvailable`, not `runOnDemand`.** The trigger is the Interpreter, not a Listener.
  On-demand would hold the first Listener of the service waiting for ffmpeg to start.
- **The trigger belongs to the ingest pattern alone, and its `$` anchor is load-bearing.**
  Move it into `pathDefaults`, or drop the `$` from
  `~^(mandarin|cantonese|...|japanese)$`, and the pattern also matches `mandarin-aac`. The
  AAC path becoming available then triggers a transcode of the AAC path, and the server
  transcodes its own output without end.
- **`overridePublisher` is inverted on the AAC path,** to `true`. There the second
  publisher is the transcode restarting against its own stale session, not a person.
  It stays `false` on every ingest path, where the second publisher is a person.
- **`-aac` paths go in `mediamtx.yml` only, never in `channels.json`.** They are second
  encodings of a Channel, not Channels.

It recovers from a fault on its own, and `test/stack.test.ts` injects three faults to prove it:
the transcode is killed while a Listener is attached; the Interpreter drops outright and
reconnects; and the Interpreter's connection blips briefly, which breaks the transcode's
input without the Channel ever stopping. All three end with Listeners hearing audio again in
about ten seconds, with nobody intervening and the Interpreter never displaced. The one wait
that remains is on the ingest path and is deliberate: an Interpreter who dropped cannot
retake their own Channel until their stale WebRTC session is reaped, because
`overridePublisher: false` refuses the second publisher. **When
diagnosing "silence on iPhones", look in the media server's log for
`[path <channel>] runOnAvailable command exited`** — a transcode that died says that and
names its Channel, while a Channel ending normally says `command stopped` instead.

## Gotchas that cost real time

- **`webrtcAdditionalHosts` must be the server's actual LAN IP.** Wrong value fails as a
  silent five-second DTLS timeout: MediaMTX logs a created session, then nothing. It does
  not look like a config error. It is the most common cause of "WebRTC just doesn't
  connect".
- **Editing `Caddyfile` requires `docker compose restart caddy`.** It is read at startup.
  A change that appears to have no effect is usually this. `./web` is no longer a bind
  mount and needs its own rebuild instead — see "The web build" below.
- **MediaMTX's HLS server issues a `cookieCheck` 302 whose `Location` is prefix-unaware.**
  The `header_down Location` rewrite in the Caddyfile exists for that. Removing it sends
  listeners into the static file server and 404s.
- **Deployment values live in `.env`, never in tracked files.** `.env.example` lists every
  key. `BROADCAST_HOST`, `CF_API_TOKEN`, `ACME_EMAIL`, `LAN_IP`, `OIDC_ISSUER_URL`,
  `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_COOKIE_SECRET` are required
  (`${VAR:?}`), so every Compose command stops and names a missing key, in both sign-in
  modes. `LISTEN_PORT` and
  `BROADCAST_PORT` only change the *host* side of the port mappings; container ports and
  the Caddyfile's site ports stay fixed. `CHURCH_NAME` is optional; see the logo below.
- **`BROADCAST_AUTH` picks the one sign-in mode that works** (ADR 0008). The Caddyfile's
  `:8443` site imports `caddy/auth-<mode>.caddy`: `oauth2` (the default) or `password`, the
  emergency fallback, which skips `oauth2-proxy`. It fails closed: an unknown mode, or
  `password` with an empty `BROADCAST_FALLBACK_HASH`, stops Caddy, and that takes the Listen
  Page down too. So change both keys only with `scripts/broadcast-fallback.sh on|off|status`,
  which writes a bcrypt hash and never the password. The README has the runbook for Staff.
- **The redirect URI is `https://<BROADCAST_HOST>:8443/oauth2/callback`**, with
  `BROADCAST_PORT` in place of `8443` when it is changed. Authentik must have exactly this
  value, and `OIDC_ISSUER_URL` must match Authentik's own issuer, last slash included.
- **`caddy` must not `depends_on` `oauth2-proxy`.** `oauth2-proxy` exits when it cannot read
  the provider's configuration at its start, and Docker retries it. Listeners must be served
  during that, so Caddy starts alone and the Broadcast Page answers `502` until
  `oauth2-proxy` is up.
- **Without a sign-in, a page load is `302` and an API route is `401`.** The `--api-route`
  flags in `docker-compose.yml` name `/hls/*`, WHIP and `/channels.json`. The Broadcast Page
  reads that `401` as an expired sign-in, so a new route that it calls with `fetch()` needs
  its own flag.
- **Nothing in this stack records or forwards who the Interpreter is.** `oauth2-proxy`'s
  request, sign-in and standard logs are all off, because each names the person; it sends no
  user headers, and Caddy removes `GAP-Auth`, `Authorization`, and the session cookie. So `oauth2-proxy` does
  not say why it fails. To see why it does not start, run
  `docker compose run --rm --no-deps -e OAUTH2_PROXY_STANDARD_LOGGING=true oauth2-proxy`.
  For a failed sign-in, look in Authentik's log.
- **The refresh token renews only once, so the page asks one thing at a time.** Authentik
  replaces the token at each use. Two parallel requests at renewal time send the same token,
  which can sign the Interpreter out. That is why the status poll reads the six
  playlists in turn, and why the poll, the WHIP `POST` and the WHIP `DELETE` share one queue,
  `RequestQueue` (`web/broadcast/request-queue.ts`). Send any new request from that page through it.
- **Never put a plain timeout on the status poll.** A poll may be waiting for a renewal, and an
  abort stops the renewal: the page then never gets the `401` that says the sign-in has
  expired. A poll may also hold the browser's password prompt open, and an abort can close it.
  After 10 seconds with no answer on a request the panel says Unknown (preserving
  `serverDown`), and the poll waits on. Only a waiting press of Go Live or Stop aborts the
  turn in progress, once that turn (the whole poll turn, or an earlier press such as a
  `DELETE`) has run for 10 seconds; the idle pause and `dispose()` discard any late answer
  without aborting the in-flight request. The page's own WHIP requests end after 60 seconds
  (or 10 seconds when another press waits behind them). Stop never waits more than 3.
- **An Authentik outage ends a sign-in when its access token expires, and slows the page
  before that.** `OAUTH2_PROXY_COOKIE_REFRESH` (`4m`) must stay shorter than the access token's
  life. Staff must set that life to `hours=1` themselves: Authentik 2026.11's admin form starts
  at `minutes=5`, and only its database model says `hours=1`. While the page is actively
  polling (Live, or used within the last 30 minutes), a sign-in outlasts at least 56 minutes
  of outage; an idle paused page may already have an expired access token. Once a renewal is
  due, `oauth2-proxy` tries it on every request,
  and the request waits. A refused connection or an error costs nothing. For a silent network,
  the `sysctls` and `dns_opt` in `docker-compose.yml` limit the wait: 16 seconds for the first
  request and 6 for each later one, measured. Without them it is 60 or more, because
  `oauth2-proxy` v7.15.6 has no option for it. **An Authentik that accepts the connection and
  never answers has no limit**: requests hang even with a good access token, and the answer is
  the fallback password. `test/stack.test.ts` and `test/page.test.ts` test the silent case.
- **To remove an Interpreter, Staff must also end the sign-in they already have.** Authentik
  checks the application's groups when somebody signs in. At a renewal, 2026.11.0 checks only
  that the account is active. So a person who left the Interpreters group, but keeps a church
  account, stays signed in for as long as the page keeps polling. Staff must also delete that
  person's refresh tokens, or deactivate the account. The next renewal then ends the sign-in.
  The README has the steps.
- **An idle, non-Live Broadcast Page pauses polling after 30 minutes.** While this page is
  Live or an Interpreter is interacting with it, the 2-second poll keeps renewing the sign-in.
  After 30 minutes when this page is not Live and has had no interaction, it clears the
  Channel panel to Unknown and stops polling so a forgotten tab on an awake Mac stops
  renewing the sign-in and Authentik's 24-hour refresh token expires as intended; clicking,
  typing, focusing the window, or returning to the tab resumes polling at once.
- **The Broadcast Page gets a real Let's Encrypt certificate over DNS-01 through
  Cloudflare** (ADR 0002, amended). Caddy is the custom image in `caddy/Dockerfile`
  (xcaddy with `caddy-dns/cloudflare`). The Caddyfile's Broadcast site imports the `tls`
  block from the file `$BROADCAST_TLS` names: `caddy/tls-acme.caddy` in production,
  `test/tls-selfsigned.caddy` in the test overlay. The Listen site stays `http://` and
  never asks for a certificate. The Cloudflare record must be "DNS only".
- **The test stack never reads `.env`, and never overwrites production's Caddy image tag.**
  `COMPOSE_FILES` in `test/helpers.ts` passes `--env-file test/test.env`, and the overlay
  sets an empty `BROADCAST_HOST` (the site answers on any name) and the self-signed
  `certs/` placeholder. `certs/` is git-ignored; the test files make the placeholder with
  openssl when it is missing (`prepareStack()` in `test/helpers.ts`). Production
  `docker-compose.yml` builds and tags Caddy as `media-streaming-caddy:cloudflare`;
  `test/docker-compose.test.yml` overrides `caddy.image` with
  `${TEST_CADDY_IMAGE:-media-streaming-caddy:test}` so manual test-overlay runs default to
  a dedicated test-only tag. Automated test preparation (`prepareStack()` /
  `ensureTestCaddyImage()` in `test/helpers.ts`) hashes the files in `caddy/` to
  `media-streaming-caddy:test-<sha256-12>`, passes it via `TEST_CADDY_IMAGE`, and skips
  rebuilding when that tag already exists locally — so worktrees with an identical `caddy/`
  share one cached test image without running the ~100 s xcaddy build inside a test hook's
  timer, while branches that edit `caddy/` build into their own isolated tag. Real Let's
  Encrypt issuance is not tested; check it by hand on the production server.
- **Adding a language is a two-file edit, and `mediamtx.yml` is touched twice** — the name
  goes into the ingest pattern's alternation, and a matching `<id>-aac` path is added
  beside it; then the Channel goes into `web/listen/channels.json`, whose `language` field
  is the `lang` of the Channel's own name on its tile, and the language the Listen Page's
  phone-offline message is shown in once that Channel has played on a phone. Nothing
  enforces agreement; see ADR 0004 for why, and `docs/issues/adding-languages.md` for the
  steps.
- **`channels.json` is served on both origins from its one copy**, by a `handle` route in
  the `(broadcast_routes)` snippet of the `Caddyfile`. The words both pages show have one copy too: the
  Lingui catalogues in `web/shared/locales/`, which Vite bundles once into a chunk both
  pages share. Copying either into `web/broadcast/` would create a second list to keep in
  sync, which is the cost ADR 0004 exists to avoid.
- **The church's logo is `branding/`, a git-ignored folder beside `.env`, served on the
  Listen origin only** (#39). Compose mounts it read-only at `/branding` in Caddy. The
  Listen site serves exactly four names from it — `logo.svg`, `logo.png`,
  `logo-dark.svg`, `logo-dark.png` — under `/branding/`. Anything else in the folder 404s.
  The Broadcast site has no route to it, so it serves no logo. A missing folder is not a
  fault: Docker makes it, empty, and the stack starts.
  The Listen Page learns what exists from **`GET /branding.json`** (Listen origin only):

  ```json
  {"churchName": "…", "logo": "/branding/logo.svg", "logoDark": null}
  ```

  `logo` and `logoDark` are a URL or `null`. SVG wins over PNG. `logoDark` is `null`
  whenever `logo` is, so **`logo === null` means no band**, the one rule the page needs.
  `churchName` is `CHURCH_NAME` from `.env`, `""` when unset, and is the logo's `alt`
  (`""` makes it decoration). The document is a Caddy `templates` file,
  `caddy/branding.json`, rendered per request with `fileExists`, and the name goes
  through `toJson`. That is why it is a template and not a file the build writes: Caddy
  alone knows which files the deployment put in the folder, a logo swap needs no restart,
  and `toJson` escapes any quote or backslash in a church's name, which hand-written
  string splicing would not. A `CHURCH_NAME` change needs `docker compose up -d caddy`.
  The test overlay mounts `test/branding/` (a sample logo, never a real church's) at the
  same target, so it replaces the production mount; `test/stack.test.ts` sets
  `TEST_BRANDING_DIR` to try a missing folder, a PNG-only folder and a dark-only folder.
  The page draws the band above the grid: a `<picture>` with a
  `(prefers-color-scheme: dark)` source only when `logoDark` is not `null`, and otherwise
  the light logo alone on a light tile, so it reads on the dark band too. A failed or
  non-`200` fetch of `/branding.json` is no band, never an error. `test/page-ui.test.ts`
  covers each case, against the real sample logos and a stand-in for the rest.
- **ffmpeg's WHIP muxer tries only the first ICE candidate it is offered.** That is why
  `test/docker-compose.test.yml` restricts candidate gathering to `eth0`: an unrestricted
  gather offers `127.0.0.1` first, which inside the publishing container is the publisher
  itself. It fails as the same silent handshake timeout as a wrong `webrtcAdditionalHosts`,
  from a completely different cause.
- **Each automated test stack runs in its own isolated Compose project on ephemeral loopback
  ports, so concurrent worktrees and `--shard`/`--parallel` runs are Docker-safe.**
  `test/docker-compose.test.yml` resets `container_name` so Compose auto-names every service
  under its project prefix, parameterizes Caddy's published ports via
  `TEST_LISTEN_BIND` / `TEST_BROADCAST_BIND` (defaulting to `18080` and `18443` so manual
  local-preview runs work unchanged), and labels every test service, network, and volume
  with `mediastreaming.test=true`, `mediastreaming.test.worktree`, and
  `mediastreaming.test.pid` (empty owner PID for manual overlay runs). Automated tests use
  `createTestStack()` in `test/helpers.ts`, which gives each stack a unique project
  (`ms-test-<worktree-hash>-<pid>-<seq>`), binds Caddy and Chrome DevTools to
  `127.0.0.1:0`, discovers (and re-resolves after Caddy recreate or stop/start) the assigned
  ports at runtime, and tags every ad-hoc container (tones, Chrome, config checks, probes)
  with the same metadata labels. The sign-in overlays do the same for their containers, volume
  and ports (`TEST_MOCK_OIDC_BIND`, `TEST_AUTHENTIK_BIND`), and `test/config.test.ts` fails if
  any service, network or volume of a stack has no label or a fixed name or port. Note that
  `test/page-ui.test.ts` still runs in its own
  `bun test` invocation (as `package.json`'s `"test"` script does) because HappyDOM registers
  browser globals on `globalThis`, not because of Docker contention.
- **Test teardown is interrupt-safe (`SIGINT`/`SIGTERM`) and crash-safe (`SIGKILL` / agent
  abort), via in-process signal handlers and a detached pipe-watching reaper.**
  `TestLifecycle` in `test/lifecycle.ts` tracks every active `TestStack` and standalone test
  container (`withRegisteredContainer()`, `withRegisteredStack()`, and
  `removeAndUnregisterContainer()`, re-exported from `test/helpers.ts` and used by
  `test/config.test.ts` and `test/clean.test.ts` as well as `TestStack.up()`, `down()`,
  `trackContainer()`, and `runContainer()`). On the first active resource, it installs idempotent `SIGINT` and
  `SIGTERM` handlers (which tear down every active container and Compose stack before
  exiting with `130` / `143`) and lazily spawns a lightweight detached reaper process
  (`test/reaper.ts`, `detached: true`, `unref()`ed) fed with flushed NDJSON
  register/unregister events over its stdin pipe. On clean teardown, every resource is
  unregistered before the pipe closes so the reaper sees EOF with an empty set and exits
  immediately with zero lingering processes. On `SIGKILL`, crash, or aborted agent session,
  kernel EOF wakes the reaper immediately to remove every remaining standalone/helper
  container (`docker rm -f`), Compose project (`down -v --remove-orphans`), and any
  leftover labeled container, network, or volume belonging strictly to that dead owner PID
  (`mediastreaming.test.pid=<pid>`) — without ever disturbing sibling stacks/worktrees or
  deleting the cached `media-streaming-caddy:test-<hash>` image.

## Working on this

Validate a MediaMTX config change without disturbing the stack — it exits immediately on a
bad config, and logs exactly which listeners came up:

```sh
docker run --rm -v "$PWD/mediamtx.yml:/mediamtx.yml:ro" bluenviron/mediamtx:1-ffmpeg
```

Or run the whole suite, which does that and then exercises the stack end to end:

```sh
bun test
```

(`package.json`'s `"test"` script — `bun run test` works too.)

Automated test stacks run in isolated per-stack Compose projects (`ms-test-<hash>-<pid>-<seq>`)
with auto-named containers, OS-assigned ephemeral loopback ports (`127.0.0.1:0` for
Caddy, Chrome DevTools and both sign-in providers), and `mediastreaming.test=true` metadata
labels, so they run
safely beside a live service stack, across concurrent git worktrees, and under
`--shard`/`--parallel` (keeping `test/page-ui.test.ts` in its own `bun test` process for
HappyDOM global isolation). Active test stacks and ad-hoc containers are torn down
automatically on `SIGINT`/`SIGTERM` by in-process signal handlers and on `SIGKILL`/abort by
the detached pipe-watching reaper (`test/reaper.ts`), while preserving the content-hashed
test Caddy image. Manual `docker compose -p mediastreaming-test --env-file test/test.env -f docker-compose.yml -f test/docker-compose.test.yml -f test/docker-compose.no-auth.yml up -d` preview
runs use a dedicated project name (so they never share production's default project or
Let's Encrypt `caddy_data` volume) and keep defaulting Caddy to host ports `18080` and `18443`.

Clean up leaked Docker test resources, forgotten manual test-overlay stacks, or old
content-hashed test Caddy images on demand with `bun run test:clean` (`scripts/test-clean.ts`):

```sh
bun run test:clean              # reap dead-PID test stacks/containers; leaves live runs & manual stacks untouched
bun run test:clean --worktree   # also tear down all labeled test stacks in this worktree (including manual overlay runs)
bun run test:clean --all        # tear down every mediastreaming.test=true stack, container, network, and volume
bun run test:clean --images     # prune unused media-streaming-caddy:test-* tags (keeps this worktree's tag unless --all; never removes :cloudflare)
```

Seven seams, all `bun:test` files, in the order `package.json`'s `"test"` script runs them:

| File | Seam | Asserts |
|---|---|---|
| `typecheck.test.ts` | `bun run typecheck` against `tsconfig.json` | `web/`, `test/` and `scripts/`'s TypeScript compiles |
| `config.test.ts` | the media server against `mediamtx.yml` | the configuration loads and the intended listeners come up |
| `teardown.test.ts` | `TestLifecycle` signal handlers and detached reaper (`test/reaper.ts`) | `SIGINT`, `SIGTERM`, `SIGKILL`, and clean-exit cleanup leave zero leftovers or lingering reapers while keeping sibling stacks and the cached test Caddy image untouched |
| `clean.test.ts` | `bun run test:clean` (`scripts/test-clean.ts`) | dead-PID reaping, `--worktree`, `--all`, and `--images` safety guarantees |
| `stack.test.ts` | HLS through Caddy, as a phone reaches it | playlists, codecs, transcode lifetimes, what is not reachable, the logo files and `/branding.json`, 20 concurrent Listeners all answered, the sign-in against both providers, the fallback script |
| `page.test.ts` | a real browser on both origins, over `Bun.WebView` | what needs real audio decode: `canPlayType`, AAC/Opus playback, a WHIP publish, a sign-in that expires while Live, a provider that goes silent while Live |
| `page-ui.test.ts` | the same two pages, over HappyDOM | everything else: the Channel grid and its order, each tile's state, the logo band, the retry schedule, the two failure states, address-bar/history behavior, the expired sign-in's messages and buttons |

See ADR 0007 for why the browser-driving seam is two files instead of one, and
`docs/adr/0007-bun-webview-and-happydom-for-the-browser-seam.md`'s "Consequences" for real
gaps found while building each (a headless-mode flag that silently breaks `Bun.WebView`'s
remote attach, and where Bun's native `fetch`/`AbortController` and HappyDOM's do not
interoperate).

**Both sign-in providers run on every `bun test`; every other test has no sign-in.** The mode
is a Compose overlay on `test/docker-compose.test.yml`, chosen in `test/helpers.ts`:

| Compose files | Overlay | The Broadcast Page's sign-in |
|---|---|---|
| `COMPOSE_FILES` | `test/docker-compose.no-auth.yml` | None. `BROADCAST_AUTH=none` exists only here. |
| `AUTH_COMPOSE_FILES` | `test/docker-compose.auth.yml` | A strict mock OpenID provider, `test/mock-oidc/server.ts`. |
| `AUTHENTIK_COMPOSE_FILES` | the one above, plus `test/docker-compose.authentik.yml` | A real Authentik, set up by `test/authentik/broadcast-page.yaml`. |

`test/stack.test.ts` runs the same sign-in tests once per provider (`test/sign-in.ts`): the
mock proves standard OAuth2, and Authentik proves the provider the church runs. The slower
run is accepted (ADR 0008). `test/page.test.ts` uses the mock alone. The rest have no
sign-in, so they stay fast and a provider fault cannot fail them.

Each sign-in block has its own `SignInStack` (`test/sign-in.ts`), a `TestStack` with a provider
beside it. **The redirect URI and the issuer never contain an ephemeral port.** They stay
`https://broadcast.test:18443` and `http://mock-oidc:9000` or `http://authentik:9000` in every
stack, because they name hosts on that stack's private network. `CookieClient` sends each
request to the port that Docker published, and Chrome maps the name with
`--host-resolver-rules`.

**The same Authentik is a sandbox**, for learning Authentik and for trying a blueprint change
before the tests run it. `bun run sandbox` starts it (Compose profile `sandbox`, own project,
`http://localhost:19010`, loopback only) and prints its accounts. Run it again to apply an
edited blueprint. A blueprint with a fault fails, and prints Authentik's error.
`bun run sandbox:down` deletes it, and nothing else does: its containers have
`mediastreaming.test=false`, so `bun run test:clean` never sees them, even with `--all`.
Authentik belongs in the test files only, never in `docker-compose.yml`.

`typecheck.test.ts` runs first because it is the cheapest: no Docker Compose, no browser,
just `bun install --frozen-lockfile` and `bun run typecheck` with the host's own Bun (every
seam needs Bun on the host now, so this no longer shells into a separate `oven/bun`
container), so a maintainer's typo is reported in seconds rather than partway through a
Docker Compose run.

`page.test.ts` drives the same pinned, codec-verified `zenika/alpine-chrome` browser image
as before — still needs `certs/` and that image, fetched once. **The image must carry a
Chromium built with proprietary codecs**, because every Listener plays AAC (ADR 0006) and a
Chromium without them answers `canPlayType('audio/mp4; codecs="mp4a.40.2"')` with an empty
string. The Listen Page then fails its tests for a reason that has nothing to do with the
page. Alpine's Chromium package has them; the Playwright image, which this suite used
first, does not. It drives that browser over `Bun.WebView`, attached to the container's own
DevTools endpoint (ADR 0007) — the hand-rolled DevTools Protocol client
(`test/browser/cdp.ts`) and the `test/browser/probes.ts` key=value-line scenario runner this
replaced are both gone, along with `test/assert.ts` and `test/lib.sh`'s hand-rolled
pass/fail counters: every seam now asserts with `bun:test`'s own `expect()`. One exception
speaks the protocol directly: `openedTab()` in `test/page.test.ts`, because `Bun.WebView`
cannot attach to a `target="_blank"` tab that the page itself opened (ADR 0007).
`test/page-ui.test.ts` needs none of that browser machinery at all — it imports
`web/broadcast/BroadcastPage.tsx` and `web/listen/ListenPage.tsx` directly under a
registered HappyDOM, in its own separate `bun test` process (so its global
`document`/`window`/`fetch` can never leak into another file's process), mounts each page
with the same `mount…Page()` function its `main.tsx` calls, and drives it with real DOM
queries and events against the same running stack.

### The web build

Both pages are **React**, styled with **Tailwind CSS** and built from **shadcn/ui**
components, with **Lingui** for the translations (ADR 0009). `web/broadcast/`,
`web/listen/`, and `web/shared/` are built by Vite, run through Bun. Everything above this
needs only Docker, but this needs Bun (`bun install`, then `bun run <script>`) wherever it
runs. `docker-compose.yml`'s `web-build` service runs it inside an `oven/bun` container, so
building the stack still needs nothing but Docker. The test suite no longer has that
property — every seam runs under the host's own Bun (see "Working on this" above) — but
`test/typecheck.test.ts` still checks the exact same `tsconfig.json` this section does.

Where things are:

| Path | Holds |
|---|---|
| `web/<page>/index.html`, `main.tsx` | An empty `#root`, and the entry point that imports the styles and mounts the page. |
| `web/<page>/<Page>Page.tsx` | The React component. It only draws, and forwards clicks to its controller. |
| `web/<page>/<page>-controller.ts` | What the page knows and does: its state, timers, polls, media element, WebRTC session. A plain class (`web/shared/store.ts`), so a re-render can never restart a timer or a poll. |
| `web/shared/ui/` | shadcn/ui components, copied into the repository (`components.json`). Nothing loads from a CDN. |
| `web/shared/styles.css` | Tailwind, and shadcn/ui's theme variables. |
| `web/shared/locales/<language>.json` | One Lingui catalogue per interface language. The only source of every word both pages show. |
| `web/shared/i18n.ts` | The Lingui setup both pages share, the language names, and `bestLanguage()`. |

- **Translations are Lingui catalogues, one per language, shared by both pages.** Each is a
  flat JSON object from a message id to its words (`lingui.config.ts`). The pages call
  Lingui's runtime `i18n._(id)` with hand-written ids, never its macros, because
  `test/page-ui.test.ts` imports the pages under plain Bun, with no Babel step to expand a
  macro. **`bun run catalogs` (`lingui compile --strict`) fails when any language misses a
  message**, and both `bun run build` and `bun run typecheck` run it first. Its output,
  `web/shared/locales/*.ts`, is git-ignored. To add a message, add its id and words to
  every catalogue; to add a word, never put it in a component.
- **The Listen Page's `<audio>` element is one element for the life of the page.** React
  renders it once, in the same place, and only its `hidden` attribute changes; its source
  is set by the controller, never by a prop. iOS background audio depends on it. Do not
  make it conditional, key it, or move it into a component that can unmount.
- **`docker compose up` builds automatically.** The `web-build` service runs `bun install`
  then `bun run build` into a named volume, once, and exits; `caddy` waits for it
  (`depends_on: ... condition: service_completed_successfully`) before it starts, so Caddy
  never serves a stale or missing `dist/`. There is no separate manual build step.
- **Editing anything under `web/` needs a rebuild.** It is compiled into `dist/` once by
  `web-build` and Caddy serves only that. Restart the stack
  (`docker compose up -d --build` does not rebuild `web-build`'s output by itself — use
  `docker compose up -d --force-recreate web-build caddy`, or `bun test`, which always
  rebuilds) to pick a change up. This is `Caddyfile`'s "requires a restart" gotcha, below,
  again, for a different file.
- **Type-check without Docker Compose**, against the same `tsconfig.json` the test seam
  uses:

  ```sh
  bun install
  bun run typecheck
  ```

- **`bun run build`** runs `bun run catalogs`, then `vite build`, then
  `scripts/copy-static.sh`, which copies `web/listen/channels.json` into `dist/`. A page
  reaches it with `fetch()` rather than an import, so Vite's own import graph never sees
  it; a change to it still needs a rebuild.
- **`web/shared/` stays the one source directory** both pages' builds read (ADR 0004).
  Nothing in the build duplicates it: React, `web/shared/` and the compiled catalogues are
  imported by both pages, so Vite gives them shared chunks in `dist/assets/`, served on
  both origins by the Caddyfile's `/assets/*` route. The catalogues are bundled, not
  fetched, so the Caddyfile has no `/shared/*` route any more.
- **`bun.lock` is committed.** A fresh checkout installs the exact versions this was built
  and tested against; `bun install --frozen-lockfile` (what both the build service and
  `test/typecheck.test.ts` run) fails rather than silently drifting from it. `.bun-version`
  pins the Bun toolchain itself, alongside it — see the note on `Bun.WebView` in ADR 0007
  for why.

Push a test tone, when you need a Live Channel but have no interpreter. Its WHIP muxer
rejects mono, so keep `-ac 2`:

```sh
docker run --rm --network media-streaming_default --entrypoint ffmpeg \
  bluenviron/mediamtx:1-ffmpeg -re -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -ac 2 -c:a libopus -b:a 32k -t 30 -f whip "http://mediamtx:8889/mandarin/whip"
```

Then confirm it is flowing. A 200 with `CODECS="opus"` means the whole chain works:

```sh
curl -sL http://localhost:8080/hls/mandarin/index.m3u8
```

To measure the server under many Listeners, use `scripts/simulate-listeners.ts` (no
browser, address and count as arguments) with `scripts/server-stats.sh` on the server.
The on-site procedure and the results table are in `docs/issues/load-test-listeners.md`.

Latency is a dial, not a constant: `hlsPartDuration` sets the floor at roughly
2.5 × its value (`PART-HOLD-BACK` in MediaMTX). At `hlsPartDuration: 200ms` and
`hlsSegmentDuration: 1s` (with low-latency ffmpeg flags and `hls.js`
`maxLiveSyncPlaybackRate: 1.2`), measured glass-to-glass AAC latency is ~0.86 s on LAN
(`PART-HOLD-BACK=0.54s`) and ~1.19 s under 50-Listener / 80 ms-RTT load with 0 stalls
(down from ~2.32–2.48 s at `hlsPartDuration: 0.8s`). Raise `hlsPartDuration` (e.g. `300ms`,
~1.13 s LAN / ~1.39 s loaded) if phones stutter on a congested access point. Budget ~157 kbps
per Listener at `200ms` parts (~7.9 Mbps for 50 Listeners, including playlist reloads).

## State of the work

Infrastructure is built and exercised end to end: WHIP ingest accepted audio-only, LL-HLS
served master → variant → init segment over plain HTTP, MediaMTX confirmed unreachable
from the LAN. All six Channels also serve an AAC encoding, which `bun test` exercises
from publish to initialisation segment.

**The Broadcast Page is built.** `web/broadcast/` holds it, and `web/shared/` holds the
words it shows and the code that picks a language. Its visual palette, light/dark surfaces,
font stack, and green/grey Channel badges match the Listen Page (#50): a full-bleed
`#eef2f7` / `#1a1d23` header band holds the heading, a translated state pill (`Not live`,
`Live`, or `Live · Muted`), and the compact language selector (no church logo, per #39),
above a `34rem` single-column body with a `320px` minimum width. An Interpreter picks an
input, watches a green level meter, picks a Channel, and goes Live over WHIP (`#golive` is
solid `#166534` green; while Live, the round Mute button sits above an outlined red `Stop`
button so an Interpreter never hits Stop when reaching for Mute); the page remembers the
Channel and the interface language on that machine. `test/page.test.ts` drives a real browser
against the running stack and proves the parts that need one — the level meter, that a browser
publisher starts the AAC transcode, and mute (its Chrome containers are given a loud WAV as
the fake microphone, because the default fake device is silent in headless Chrome); `test/page-ui.test.ts` proves the rest,
including the occupied-Channel button and message below.

Five things about it are worth knowing before changing it:

- **An expired sign-in never ends a broadcast** (ADR 0008). Media goes straight to
  `8189/udp`, past `oauth2-proxy`, so the audio continues. The page reads a `401`, or a
  redirect to the provider, as expired (`web/broadcast/sign-in.ts`), never as a Channel's
  state or a server fault. While Live it says "Your sign-in has expired. Your audio is still
  live.", keeps Mute working, and disables Stop, because Stop's `DELETE` would be refused.
  "Sign in again" opens a new tab at `/?reauth=1`, which shows only `SignedInPage.tsx` and
  asks for no microphone. The next poll in the first tab then clears the message and gives
  Stop back. **Never reload or navigate the Live tab: that ends the broadcast.** When not
  Live, Go Live is disabled and "Sign in" uses the same tab.
- **Going Live starts Muted, and mute is client-side only.** One round button toggles it:
  green with a crossed microphone while Muted, red with a microphone while the Interpreter
  is heard, each with a text label, and `aria-pressed` is true while Muted. Muting disables
  the outgoing audio track. The WebRTC session stays up, MediaMTX keeps the path, the
  playlist keeps answering `200`, and the AAC transcode keeps running — MediaMTX never
  learns of a mute, which is why Muted is a kind of Live (`CONTEXT.md`). What a Listener
  hears is tested in `test/page.test.ts`, by the level of the decoded audio: silence while
  Muted, then the Interpreter once unmuted. `test/page-ui.test.ts` has stand-ins for WebRTC and
  WHIP. It checks the button's markup, that `#mute` toggles `enabled` on the sent track alone,
  and that no change of input during Stop unmutes. Stop mutes at once, in the page's state as
  well as on the track, before it waits for the `DELETE`. The page sends a
  **clone** of the microphone track and mutes the clone. The level meter reads the
  original. A disabled track reads as silence, so muting the original would blind the
  meter. A change of input while Live joins the connection in whatever state the button
  is in, and never unmutes. While Muted, if the meter shows speech (level 15 or more, held
  1.5 s so gaps between words do not flicker it), a warning says the congregation cannot
  hear. Unmuting clears it at once. Only the Interpreter's own browser knows about a mute:
  the panel below cannot show another Channel as Muted. That needs the later status service.
- **The page tells the media server being down apart from a Channel being free.** The
  playlist poll reads `200` as Live, `404` as not Live, `5xx` as *the media server is not
  responding*, and no answer as unknown. A `5xx` is never read as free: a banner
  says the server is not responding, and the go-live button is disabled until it
  recovers. A panel lists all six Channels as Live, Not live, or Unknown. It is read-only
  and is not a management panel. One poll every two seconds reads all six playlists, and
  it keeps running while the Interpreter is Live, so a colleague's dropped Channel shows.
  The banner is tested against a real `502`, by stopping the stack's `mediamtx` service
  (and always starting it again).
- **An occupied Channel cannot be taken.** `overridePublisher: false` is set in
  `mediamtx.yml`, so MediaMTX refuses a second publisher outright. The page matches that:
  on an occupied Channel the go-live button is disabled and the page says *"Someone is
  already broadcasting on this channel. If you wish to broadcast, you have to request them
  to end their session first."* Occupancy is read by polling `/hls/<channel>/index.m3u8`
  on the page's own `:8443` origin — 200 means occupied, 404 means free (a `5xx` means
  neither; see above) — which needs no
  control-API exposure, so ADR 0004 is untouched. It is **advisory**: the playlist appears
  slightly after a publisher starts and lingers briefly after one drops. The real
  enforcement is `overridePublisher: false`; the poll only drives the UI.
- **Kicking is not a feature, anywhere.** No override, no force, no management panel, no
  control that ends somebody else's session. If it is ever wanted it gets its own ADR.

**The Listen Page is built.** `web/listen/` holds it. It is a logo band (#39), then all six
Channels in a grid of two columns (#41), and as little text as possible: no heading, no
language control, no welcome text. A Listener opens one plain-HTTP address, taps the tile
of their language, and hears the translation; `test/page.test.ts` drives a real browser and
proves audio actually plays; `test/page-ui.test.ts` proves the order, the pin, each tile's
state, the tap model, the phone-offline strip, the logo band and the retry schedule — see
ADR 0007 for why audio playback and everything else split across two files.

Ten things about it are worth knowing before changing it:

- **A tap on a tile is the Listener's only action** (#29). Tap a tile to play it; tap the
  playing tile to stop; tap the stopped tile to play again; tap another tile to change
  Channel. A tile that is not Live can be tapped: it waits, and starts on its own when the
  Channel goes Live. A tap on the waiting tile asks again at once. Every tap goes through
  `ListenController.tap()`; keep the tile calling it. The `<audio>` element draws no
  controls, but the lock screen's Now Playing controls still pause and play it: a pause
  from there is a Stop, so the page never starts the sound again against it.
  - **Stop keeps the connection.** The element pauses and keeps its source; nothing but a
    tap starts it again. The list poll keeps running, so if the Interpreter stops while the
    Listener is stopped, the chosen tile says "Not live", and the next tap waits.
  - **Starting or resuming always lands on the live moment**, never on a stale buffer:
    hls.js's `liveSyncPosition`, or 3 s before the end of a native player's seekable
    range. Nothing corrects the position while the sound is already playing.
  - **When the browser refuses to start the sound without a tap**, the chosen tile shows a
    play triangle and "Tap to play" (state `ready`), and so does a stopped tile whose
    Channel is still Live. One tap on it starts the sound.
  - **The page remembers the last Channel this phone heard** (`localStorage`
    `listen.channel`, written when it plays) and chooses it on the next visit, as if
    tapped. A Channel named in the address wins over it. With neither, the page chooses
    nothing and makes no sound. A remembered id no longer in `channels.json` is forgotten.

- **It plays `<channel>-aac`, and reads liveness from `<channel>`.** Every Listener plays
  the AAC encoding on every device (ADR 0006); a Channel is Live when an Interpreter is
  publishing, whether or not an encoding has caught up (CONTEXT.md). Reading liveness from
  the encoding instead would make "Live, but Listeners hear nothing" invisible.
- **Playback is a real `<audio>` element, and that is the whole of background audio.**
  Where the browser plays HLS natively the page hands the playlist over; where it does not
  it drives the same element through hls.js. See the note below on what iOS suspends.
- **hls.js is an npm dependency, pinned at 1.5.20 (the "light" build).** It is dynamically
  imported and bundled by Vite as its own chunk. It is still served only from the
  building's own Caddy, never a CDN. It is loaded only when the browser cannot play the
  playlist itself, so an iPhone never fetches it.
- **Each tile is one state, with a mark and one short English word** (`tileState()` and
  `MARK_WORD` in `listen-controller.ts`): a pulsing dot and "Live"; moving bars and
  "Playing" (the chosen Channel sounding); a play triangle and "Tap to play" (the chosen
  Channel is Live and silent: stopped, or refused by the browser); a clock and "Waiting"
  (tapped, not Live yet); nothing and "Not live". Never "Offline" for a Channel. The
  colours follow the design of 2026-12-17 (`TILE` in `ListenPage.tsx`): a Live tile is
  tinted green with a green border; the playing tile is solid green with white words, the
  same in dark mode; "Tap to play" is a Live tile with the chosen tile's thicker border;
  Not live is grey, and Waiting is the same grey with a dashed border. A chosen tile that
  says "Not live" (the Interpreter stopped while the Listener was stopped) keeps a thick
  dark outline, as the chosen tile does while the phone-offline strip shows. Green and grey,
  never red: a Channel that is not Live is not a fault, and green and grey stay distinct
  for colour-blind Listeners. The logo sits on a white 96px tile, white in dark mode too. The
  word is in the tile's text, so a screen reader says it, and a polite `aria-live`
  `#status` says the chosen tile's state as it changes. The animations stop under
  `prefers-reduced-motion`. Dark mode is Tailwind's `dark:` variant, which follows the
  phone's setting; there is no control.
- **The page translates one message: the phone-offline message.** The marks' words are
  English only and are not in the catalogues. The strip under the logo band — red, a
  crossed-out Wi-Fi symbol, `role="alert"` — shows the message first in the language of
  the last Channel this phone heard (kept in `localStorage`), or on a first visit the
  phone's own language if it is one of the six, then in English (once, when that is
  English). It shows only when a request got no answer at all; while it shows, every tile
  is grey with no status and the chosen tile keeps a dark outline.
- **The two failure states are told apart by their causes.** "Not broadcasting" is the
  server answering that the Channel is not Live: the tile says "Waiting". "This phone is
  offline" is the request not reaching the server at all: the strip. They call for opposite
  responses, so the page must never show one when it means the other, and must never merge
  them. Note that "has not started" and "has dropped" are the same 404 and cannot be told
  apart; ADR 0004.
- **The retry schedule is 2s → 4s → 8s → 15s, held at 15s, for as long as the page is
  open.** A tap on the waiting tile resets it to 2s, because a tap means somebody is
  watching and expects the next attempt to be prompt. While the Listener is stopped, the
  chosen Channel has no schedule: only the list poll runs. The numbers are published on
  `#status` (`data-delay`, `data-remaining`), not shown. `test/page-ui.test.ts` asserts
  them, so the spec and the code cannot drift apart.
- **Playback that dies is rebuilt, with no tap, and never blamed on the phone** (#12).
  The element's `error` event (in practice `MediaError` code 4, from a rapid stop and
  play or an expired HLS session) and a fatal hls.js error both let go of the player;
  the next ask attaches `<channel>-aac` again on a fresh session. The clock also reads
  `currentTime` every `WHILE_PLAYING` (2) seconds, even while `#ask()` is backed off
  during an outage: an element that has moved, is not paused, and then sits still is
  silent, so one still check stops the tile saying "Playing" and two (`STALL_ASKS`)
  rebuild it. hls.js that gives up during an outage leaves exactly that, with no
  `<audio>` error. A rebuilt player says "Playing" only once it moves. A failure while
  stopped starts nothing. The page shows no message for any of it. See
  `docs/issues/hls-playback-dies-on-rapid-replay.md`.
- **Live Channels come first, then the rest, each in Channel List order.** The page asks
  `/hls/<channel>/index.m3u8` for all six Channels every `LIST_POLL` (3) seconds. A `200` is
  Live and any other status, a `5xx` included, is not Live: Listeners have no "server down"
  state. A request that gets no answer leaves that Channel where it was. The chosen Channel
  is **pinned** to where it was when chosen, so the grid does not move under a Listener,
  until they choose another. A Channel named in the address (`?channel=<id>`) is chosen as
  if tapped, in the same grid.

**OBS is a debugging tool here, not a production publisher** (settled; ADR 0002). It has
no audio-only output mode, so its WHIP output always carries a video track. That makes it
fine for proving the ingest path is up, and misleading for anything else: an OBS test does
not exercise the audio-only stream shape, the per-Listener bandwidth budget, or the
codec set that production actually uses. For those, use the ffmpeg test tone above.

⚠️ **The Channel itself is Opus, and Apple's HLS does not support Opus. Confirmed on
hardware.** The AAC transcode above answers this, all six Channels are served in AAC today,
and the Listen Page plays the AAC encoding on every device. **This has not yet been
confirmed on a real iPhone**: the browser tests prove an AAC-capable browser plays it, which
is not the same as an iPhone in the building.
Tested on a real iPhone running **iOS 26.6**: native playback fails with
`MEDIA_ERR_DECODE`, and the device reports no Opus support
(`canPlayType('audio/mp4; codecs="opus"')` → empty) while AAC returns `probably`.
**iPhone Listeners currently hear nothing at all**, foreground or background. Reaching
them requires a server-side Opus → AAC transcode; see `docs/research/codecs.md`.
Apple's own Media Engineer:
"Opus audio is only supported beginning in iOS 17, and only in MP4 files... Opus is not
listed as a supported codec in either the Guidelines or the Tech Specs." MediaMTX will
happily mux Opus into LL-HLS and warns about none of this. WHIP ingest can only deliver
Opus or G.711, so there is no publish-side fix — closing this means transcoding to AAC.
See `docs/issues/ios-opus-playback.md` for the full result and the remedy.

**Background audio on iOS is a solved problem, and does not need a native app.** HTML5
`<audio>`/`<video>` media elements keep playing when Safari is backgrounded or the screen
locks, with Now Playing controls. What iOS suspends is the *Web Audio API* and *WebRTC* —
different mechanisms. So the Listen Page attaches a real `<audio>` element and lets Safari
play HLS natively, rather than driving playback through a library on iOS.

## Agent skills

### Issue tracker

Issues live as GitHub issues in `611bol/media-streaming`, managed with the `gh` CLI.
See `docs/agents/issue-tracker.md`.

**Tick a checkbox in an issue only when the work is done.** This applies to every
checklist in an issue body, and most of all to *Acceptance criteria*. Tick an item when
the code implements it and a test or a check proves it. Leave the item unticked when it
is not implemented, when it is partly implemented, or when a person still has to decide
or verify it. An unticked box is the honest state; a ticked box is a claim someone else
acts on.

### Triage labels

The five canonical triage roles, each label string equal to its name.
See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root.
See `docs/agents/domain.md`.

<!-- rtk-instructions v2 -->
# RTK (Rust Token Killer) - Token-Optimized Commands

## Golden Rule

**Always prefix commands with `rtk`**. If RTK has a dedicated filter, it uses it. If not, it passes through unchanged. This means RTK is always safe to use.

**Important**: Even in command chains with `&&`, use `rtk`:
```bash
# ❌ Wrong
git add . && git commit -m "msg" && git push

# ✅ Correct
rtk git add . && rtk git commit -m "msg" && rtk git push
```

## RTK Commands by Workflow

### Build & Compile (80-90% savings)
```bash
rtk cargo build         # Cargo build output
rtk cargo check         # Cargo check output
rtk cargo clippy        # Clippy warnings grouped by file (80%)
rtk tsc                 # TypeScript errors grouped by file/code (83%)
rtk lint                # ESLint/Biome violations grouped (84%)
rtk prettier --check    # Files needing format only (70%)
rtk next build          # Next.js build with route metrics (87%)
```

### Test (60-99% savings)
```bash
rtk cargo test          # Cargo test failures only (90%)
rtk go test             # Go test failures only (90%)
rtk jest                # Jest failures only (99.5%)
rtk vitest              # Vitest failures only (99.5%)
rtk playwright test     # Playwright failures only (94%)
rtk pytest              # Python test failures only (90%)
rtk rake test           # Ruby test failures only (90%)
rtk rspec               # RSpec test failures only (60%)
rtk test <cmd>          # Generic test wrapper - failures only
```

### Git (59-80% savings)
```bash
rtk git status          # Compact status
rtk git log             # Compact log (works with all git flags)
rtk git diff            # Compact diff (80%)
rtk git show            # Compact show (80%)
rtk git add             # Ultra-compact confirmations (59%)
rtk git commit          # Ultra-compact confirmations (59%)
rtk git push            # Ultra-compact confirmations
rtk git pull            # Ultra-compact confirmations
rtk git branch          # Compact branch list
rtk git fetch           # Compact fetch
rtk git stash           # Compact stash
rtk git worktree        # Compact worktree
```

Note: Git passthrough works for ALL subcommands, even those not explicitly listed.

### GitHub (26-87% savings)
```bash
rtk gh pr view <num>    # Compact PR view (87%)
rtk gh pr checks        # Compact PR checks (79%)
rtk gh run list         # Compact workflow runs (82%)
rtk gh issue list       # Compact issue list (80%)
rtk gh api              # Compact API responses (26%)
```

### JavaScript/TypeScript Tooling (70-90% savings)
```bash
rtk pnpm list           # Compact dependency tree (70%)
rtk pnpm outdated       # Compact outdated packages (80%)
rtk pnpm install        # Compact install output (90%)
rtk npm run <script>    # Compact npm script output
rtk npx <cmd>           # Compact npx command output
rtk prisma              # Prisma without ASCII art (88%)
rtk uv run <cmd>        # Compact uv project command output
```

### Files & Search (60-75% savings)
```bash
rtk ls <path>           # Tree format, compact (65%)
rtk read <file>         # Code reading with filtering (60%)
rtk grep <pattern>      # Search grouped by file (75%). Format flags (-c, -l, -L, -o, -Z) run raw.
rtk find <pattern>      # Find grouped by directory (70%)
```

### Analysis & Debug (70-90% savings)
```bash
rtk err <cmd>           # Filter errors only from any command
rtk log <file>          # Deduplicated logs with counts
rtk json <file>         # JSON structure without values
rtk deps                # Dependency overview
rtk env                 # Environment variables compact
rtk summary <cmd>       # Smart summary of command output
rtk diff                # Ultra-compact diffs
```

### Infrastructure (85% savings)
```bash
rtk docker ps           # Compact container list
rtk docker images       # Compact image list
rtk docker logs <c>     # Deduplicated logs
rtk kubectl get         # Compact resource list
rtk kubectl logs        # Deduplicated pod logs
```

### Network (65-70% savings)
```bash
rtk curl <url>          # Compact HTTP responses (70%)
rtk wget <url>          # Compact download output (65%)
```

### Meta Commands
```bash
rtk gain                # View token savings statistics
rtk gain --history      # View command history with savings
rtk discover            # Analyze Claude Code sessions for missed RTK usage
rtk proxy <cmd>         # Run command without filtering (for debugging)
rtk init                # Add RTK instructions to CLAUDE.md
rtk init --global       # Add RTK to ~/.claude/CLAUDE.md
```

## Token Savings Overview

| Category | Commands | Typical Savings |
|----------|----------|-----------------|
| Tests | vitest, playwright, cargo test | 90-99% |
| Build | next, tsc, lint, prettier | 70-87% |
| Git | status, log, diff, add, commit | 59-80% |
| GitHub | gh pr, gh run, gh issue | 26-87% |
| Package Managers | pnpm, npm, npx | 70-90% |
| Files | ls, read, grep, find | 60-75% |
| Infrastructure | docker, kubectl | 85% |
| Network | curl, wget | 65-70% |

Overall average: **60-90% token reduction** on common development operations.
<!-- /rtk-instructions -->