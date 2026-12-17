---
status: accepted
date: 2026-08-28
---

# The server keeps no persistent state

The system runs one media server and two static pages for a single church building.
We decided it holds **no database, no user accounts, no sessions, and no per-listener
identity** — all durable configuration lives in files in this repository, and the only
state at runtime is the unavoidable live kind: which Channel currently has an Interpreter
publishing, and which Listeners are attached. Killing and restarting the stack loses
nothing but the live streams.

This is not a scale decision, and it is worth being precise about that, because the word
"stateless" gets used for two unrelated goals. We are pursuing **durability and privacy**:
a volunteer can recover the system by rebooting a box, and the server learns nothing about
who listened to what. We are explicitly *not* pursuing **horizontal scalability** —
interchangeable instances behind a load balancer. That was considered and rejected: media
sessions are inherently sticky to the process forwarding their packets, and with one room,
one LAN and ~50 Listeners it would add real complexity for no benefit.

## Amendment: Interpreters sign in (2026-12-08)

[0008](./0008-interpreters-sign-in-through-existing-authentik.md) gives **Interpreters**
accounts: they sign in through the church's existing Authentik before they can go Live.
The accounts live in that Authentik, outside this stack, so this stack still has no
database and no user accounts of its own, and MediaMTX never learns who is publishing.
**"No sessions" still holds for the server.** The `oauth2-proxy` container keeps each
Interpreter's session, with its tokens, encrypted in the Interpreter's own browser cookie,
and stores nothing itself; restarting the stack signs nobody out. **Listeners are
unchanged**: anonymous, never identified, counted or recorded.

## Consequences

- A Listener is anonymous. There is no attendance count, no analytics, and no way to
  answer "how many people used translation last Sunday" after the fact. If that number is
  ever wanted, it is a new decision, not a bug.
- Client-side storage is **not** a violation of this decision — `localStorage` lives on the
  Listener's phone, never reaches the server, and is the right place for conveniences like
  remembering the last Channel chosen.
- **Recording is the one feature that breaks this property**, which is why it ships off.
  See [0003](./0003-whip-in-ll-hls-out.md) and the `record` keys in `mediamtx.yml`: turning
  it on is one config flag, but it introduces disk that fills, retention rules, and
  recordings of identifiable voices. Treat enabling it as a deliberate change of posture,
  not a toggle.
