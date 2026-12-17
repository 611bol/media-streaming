# Add the pending languages, and make the two-file edit hard to get wrong

**Labels:** config, docs
**Relates to:** ADR 0004 (the Channel list is hand-authored config, not discovered)

## Problem

More languages are pending. Today the Channel set is `mandarin`, `cantonese`, `english`,
and adding one is a **two-file edit with nothing enforcing agreement** — deliberately, per
ADR 0004, because the alternative is exposing MediaMTX's control API to every phone on the
network.

The two files:

| File | Declares | Failure if you miss it |
|---|---|---|
| `mediamtx.yml` → `paths:` | what may be published | a menu entry that leads nowhere |
| `web/listen/channels.json` | what Listeners see | a Channel nobody can select |

There is deliberately no `all_others` path in `mediamtx.yml`, so a typo in a broadcast URL
fails loudly rather than silently creating a phantom Channel. That is working as intended
and should not be changed.

ADR 0004 says this is "worth a line in whatever runbook exists." No runbook exists. This
issue is it.

## Status

**Done — the three pending languages are landed.** Tagalog (Filipino), Indonesian and
Japanese were added to both files and the config was validated against MediaMTX v1.20.1
(six paths accepted; HLS, WebRTC and API listeners all start). The Channel set is now:

`mandarin`, `cantonese`, `english`, `tagalog`, `indonesian`, `japanese`.

**None of the six is guaranteed Live in a given service (崇拜).** Whether a Channel has
audio depends on which Interpreters are present that week. A Channel with no Interpreter
is not a fault — see the `Live` entry in `CONTEXT.md`.

## Still open

- [ ] **Does each Channel get its own Interpreter machine?** CLAUDE.md still says "the
      three Interpreter machines", written when there were three Channels. There are now
      six. This number is not cosmetic: it sets how many hosts the firewall rule for
      `:8443` and `:8189/udp` must admit, and how many concurrent publishers the AP has
      to carry.

## Procedure to add a Channel

Since #4, every Channel gets an AAC encoding, and that transcode command is shared by all
six Channels through one regular-expression path in `mediamtx.yml` rather than repeated per
Channel. So a new Channel touches `mediamtx.yml` in two spots, not one — still a hand-authored
edit, still no code, but worth spelling out so the second spot isn't missed.

1. Add the id to `mediamtx.yml`, in two places:
   - the alternation that names every ingest Channel, so the new id is accepted for
     publishing and gets the AAC transcode for free:
     ```yaml
     paths:
       "~^(mandarin|cantonese|english|tagalog|indonesian|japanese|<id>)$":
         record: false
         runOnAvailable: ...   # unchanged — one command, shared by every name above
         runOnAvailableRestart: true
     ```
   - a new `<id>-aac` entry, so the transcode's output has a path to land on:
     ```yaml
       <id>-aac:
         record: false
         overridePublisher: true
     ```
   Forgetting the first bullet makes the new Channel Opus-only, silently — its own Listeners
   just never hear it on an iPhone. Forgetting the second makes the transcode fail to start,
   loudly, in the MediaMTX log.
2. Add the matching entry to `web/listen/channels.json`:
   ```json
   { "id": "<id>", "label": "<native script>", "labelEn": "<English name>",
     "language": "<interface language tag>" }
   ```
   The `-aac` path is not a Channel and does NOT get an entry here — see the note on `-aac`
   paths above.

   `language` is the `lang` of the Channel's own name on its Listen Page tile, and the
   language the phone-offline message is shown in first once this Channel has played on a
   phone (the Listen Page translates nothing else; #41). It should be one of the
   interface languages: a catalogue in `web/shared/locales/`, listed in `lingui.config.ts`
   and in `LANGUAGES` in `web/shared/i18n.ts`. It lives here rather than in the page so
   that the Channel List stays the only list, which is the cost ADR 0004 exists to avoid. A
   Channel whose language has no catalogue still works: the phone-offline message falls
   back to the phone's own language, or English, rather than rendering blank text. A new interface language needs every message
   translated, or `bun run catalogs` fails the build.
3. Validate the config without disturbing the running stack — it exits immediately on a
   bad config:
   ```sh
   docker run --rm -v "$PWD/mediamtx.yml:/mediamtx.yml:ro" bluenviron/mediamtx:1-ffmpeg
   ```
4. `docker compose up -d mediamtx`, then
   `docker compose up -d --force-recreate web-build caddy` so the pages are rebuilt with
   the new `channels.json`. (`Caddyfile` changes need a `restart caddy`.)
5. Prove the round trip with the test tone from CLAUDE.md, substituting the new `<id>`,
   then confirm `curl -sL http://localhost:8080/hls/<id>/index.m3u8` returns 200 with
   `CODECS="opus"`, and `curl -sL http://localhost:8080/hls/<id>-aac/index.m3u8` returns 200
   with `CODECS="mp4a.40.2"` once the transcode has started.

## Optional hardening

A CI check — or a line in the compose healthcheck — asserting that the `id` set in
`channels.json` equals the key set under `paths:` in `mediamtx.yml`. This keeps ADR 0004's
security property intact (nothing reads the control API; it compares two files in the
repo) while removing the drift failure mode the ADR accepts. Worth doing once the list is
long enough that a human diff stops catching it.

## Note on the Floor

The Floor language varies by service, and some services already have on-stage live
translation covering part of the set. A Channel therefore does not need to be Live every
week — an unused Channel is simply a name in configuration with no audio, which is the
defined behaviour and not a fault. Nothing needs to change per service.
