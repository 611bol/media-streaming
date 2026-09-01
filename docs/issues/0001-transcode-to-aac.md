## Problem Statement

Listeners on iPhones hear nothing.

Not degraded audio, not audio that stops when the screen locks — silence, foreground and background alike. The system appears to work: the Channel is Live, the Interpreter is speaking, the Listen Page loads, and the phone plays nothing.

The cause is a codec mismatch confirmed on real hardware (iPhone, **iOS 26.6** — current, not a legacy device). Audio arrives from the Interpreter as Opus, MediaMTX forwards it without re-encoding, and Apple's HLS implementation cannot decode Opus. Native playback fails with `MEDIA_ERR_DECODE`, and the device reports no Opus support while reporting AAC as `probably` playable.

This is not a transport problem and does not reopen the LL-HLS decision — every alternative is worse for the roaming, per-Listener-state and spec-finality reasons already recorded. It is purely a codec problem on the playback leg.

It also cannot be fixed at the ingest end. WHIP is WebRTC, and WebRTC mandates Opus and G.711 only; MediaMTX's inbound WHIP codec list contains no AAC at all. The protocols that do carry AAC cannot be published from a browser, so AAC ingest would cost the Broadcast Page entirely.

Roughly half a congregation carries iPhones. Today, translation does not reach them.

## Solution

The server transcodes each Channel from Opus to AAC whenever an Interpreter is Live, and every Listener plays the AAC encoding.

From a Listener's perspective nothing about the experience changes except that it now works: the same six Channels appear in the Channel List, the same URLs are opened, the same "not broadcasting" and retry behaviour applies. From an Interpreter's perspective nothing changes at all — the Broadcast Page, the publishing flow and the occupied-Channel indicator are untouched.

Operationally the stack stays at two containers. The transcode is run by MediaMTX itself, tied to the Interpreter's own path, so it exists exactly while that Channel is Live and stops when the Interpreter stops.

## User Stories

1. As a Listener on an iPhone, I want to hear the Channel I select, so that I can follow the service in my own language.
2. As a Listener on an iPhone, I want audio to continue when I lock my phone and put it in my pocket, so that I do not have to hold a lit screen for the whole service.
3. As a Listener on an iPhone, I want playback to start from a plain tap on the Listen Page, so that I need install nothing and create no account.
4. As a Listener on Android, I want playback to keep working exactly as it did, so that fixing iPhones does not break my phone.
5. As a Listener on any device, I want my phone's battery to survive a 90-minute service, so that I am not forced to choose between translation and a usable phone afterwards.
6. As a Listener, I want the Channel List to show the six Channels I recognise, so that I am never asked to choose between codec variants I do not understand.
7. As a Listener, I want the translation to arrive within the accepted few-second lag, so that it still tracks the Floor closely enough to follow.
8. As a Listener, I want speech to remain clearly intelligible, so that the second encoding pass does not cost me comprehension.
9. As a Listener, I want audio to begin within a second or two of pressing play, so that joining a Channel that is already Live feels immediate rather than broken.
10. As a Listener, I want to be told promptly that a Channel is not broadcasting, so that I am not left watching a spinner that will never resolve.
11. As a Listener, I want to be able to tell "nobody is broadcasting" from "my phone is offline", so that I know whether to move nearer an access point or simply wait.
12. As a Listener, I want the retry countdown and manual retry button to behave as specified, so that arriving early and setting my phone down still catches the first words.
13. As a Listener, I want to remain anonymous, so that no record of what I listened to is created by this change.
14. As an Interpreter, I want to publish exactly as I do today, so that a server-side fix costs me no new steps at the sound desk.
15. As an Interpreter, I want the Broadcast Page to keep telling me when a Channel is already occupied, so that I still cannot cut a colleague off air by accident.
16. As an Interpreter, I want to be certain the transcoding process cannot take my Channel from me, so that going Live remains safe.
17. As an Interpreter, I want my Channel to keep working if I briefly drop and reconnect, so that a WiFi hiccup does not require intervention.
18. As a volunteer operating the system, I want to keep running the same two containers, so that recovery is still "reboot the box".
19. As a volunteer, I want CPU consumed only while an Interpreter is actually Live, so that six configured Channels do not mean six processes running through an empty building.
20. As a volunteer, I want a transcode failure to appear in the logs, so that "silence on iPhones" is diagnosable rather than mysterious.
21. As a volunteer, I want adding a language to remain a small documented edit, so that the fix does not double the work of onboarding a new Channel.
22. As a volunteer, I want a typo in a Channel name to fail loudly, so that I never create a Channel nobody can hear.
23. As a volunteer, I want nothing on the congregation's network to reach the internal machinery, so that the security posture is unchanged by this work.
24. As a maintainer, I want the reason the internal transport was enabled recorded, so that a future reader does not "fix" it by turning it off.
25. As a maintainer, I want the decision record to carry the measured device evidence, so that nobody re-litigates the codec question from first principles.
26. As a maintainer, I want a repeatable way to verify the AAC path on a real device, so that confirming the fix does not require rebuilding the test from scratch.
27. As a maintainer, I want the added latency measured against the stated budget, so that we know what the fix cost rather than assuming it was free.
28. As a maintainer, I want the Channel List to remain the single hand-authored source of what Listeners can choose, so that the existing decision about not reading the control API still holds.

## Implementation Decisions

**The transcode runs inside MediaMTX, not in a new container.** MediaMTX can run a process tied to a path's lifecycle, which removes the third container, the process supervisor and the lifecycle handling a standalone sidecar would need. The MediaMTX image changes to the variant that bundles ffmpeg.

**The transcode is publisher-driven, not reader-driven.** Use the hook that runs when a stream becomes *available to be read* — attached to the **Opus ingest path** — which starts the transcode when an Interpreter goes Live and terminates it with SIGINT when the stream is no longer available. Do **not** use the on-demand (reader-triggered) hook: it puts the first Listener on hold until the transcode starts publishing or a start timeout expires, and it ties transcode lifetime to Listeners when the thing we actually care about is Interpreters. Publisher-driven means the AAC path is already warm before the first Listener arrives, and recovery after an Interpreter drops is tied to the Interpreter returning. The cost is that the transcode runs while an Interpreter is Live with no Listeners attached, which for audio at these bitrates is negligible.

**Path naming is `<channel>-aac`.** The Opus path keeps the bare Channel name and remains the ingest target; the AAC path is derived from it.

**Path layout is left to implementation, but three constraints are not negotiable.**

1. **The transcode hook attaches only to ingest paths, never to `-aac` paths.** If it were applied globally — via path defaults, or a pattern matching everything — then an `-aac` path becoming available would itself trigger a transcode, and the server would transcode its own output recursively. This is the single easiest way to get this change badly wrong.
2. **Channel names stay explicitly enumerated.** Whether as per-Channel entries or an alternation pattern, the six names must appear literally, so that a typo produces a loud failure rather than a phantom Channel. The deliberate absence of a catch-all path is preserved.
3. **The transcode command should not be duplicated once per Channel.** Regex capture groups are available for substituting the Channel name, and six copies of one command string is a maintenance trap when adding a language.

Adding a language remains a small, hand-authored, two-file edit.

**The transcode reads over RTSP, bound inside the container and published nowhere.** This reverses a documented decision to disable RTSP, and the reversal must be recorded with its reason. The alternative inputs are worse: reading the Opus path over HLS would stack the full playlist latency onto the transcode input, roughly doubling end-to-end lag, and WHEP is not a practical ffmpeg input. The security posture is unchanged because the port is never published to the host — the same arrangement the control API already uses, where isolation comes from compose not publishing the port rather than from a loopback bind.

**Codec parameters: AAC-LC, mono, in the 48–64 kbps range.** Not HE-AAC — its SBR stage adds real latency against a budget that is already committed, and it carries more device-specific edge cases, for material (a single speaking voice from a mixer line feed) that does not need it. Mono because the content is a single voice from a mixer line feed, so a second channel carries nothing. Note the incoming stream may already be mono: the "ingest is forced to stereo" note in the repo describes ffmpeg's WHIP muxer as used by the test harness, not a browser publishing a microphone, which typically negotiates mono. Do not rely on the downmix to deliver a specific bitrate saving.

**All Listeners receive AAC.** Not dual-codec. Serving Opus to Android and AAC to iOS would reintroduce a client-side branch and an asymmetric failure mode in which one platform plays fine while the other is silent and nobody notices. AAC is additionally hardware-decoded on both platforms, so this is not purely a compatibility concession — it is better for Android battery too. The cost is roughly 1 Mbps of aggregate LAN traffic at expected Listener counts.

**Liveness is probed on the Opus path; playback comes from the AAC path.** This is a deliberate choice rather than a forced one. With a publisher-driven transcode the AAC path is available whenever the Opus path is, so probing either would mostly work. The Opus path is preferred because it is the authoritative signal: it reflects the Interpreter directly, returns a clean 404 the instant nobody is publishing, is already proven in the Broadcast Page's occupied-Channel indicator, and does not make a user-facing state depend on transcode startup timing. It also matches the domain definition — a Channel is Live because an Interpreter is publishing, not because a particular encoding is ready. The Broadcast Page's indicator needs no change.

**The Channel List does not change.** It stays at six entries naming Channels, not codecs; the Listen Page derives the AAC URL from the Channel identifier. The hand-authored Channel List remains the only thing deciding what a Listener can choose.

**The reverse proxy needs no change.** The existing HLS route is prefix-based, so the `-aac` paths are already covered, including the redirect rewrite.

**Publisher override is split by path role.** It stays **disabled on the six ingest paths**, which is why it was set — an Interpreter must not be displaced by a wrong Channel selection. It must be **enabled on the `-aac` paths**, because there the transcoder contends with *its own previous session*, not with a person. When the transcode restarts — after a crash, or after an Interpreter reconnects following a WiFi blip — a refused republish would leave the Interpreter happily Live while every Listener hears silence until a stale session times out. That is precisely the invisible, asymmetric failure this design rejects elsewhere. The two roles are already separate path entries, so the split is clean.

**Restart-on-exit is enabled** for the transcode, so a process that dies while an Interpreter is still Live is restarted rather than leaving Listeners in silence.

**This lands before publish authentication.** The ordering is deliberate: this fixes total silence for roughly half the congregation, while authentication fixes a hijack that requires somebody hostile already on the interpreter subnet. Ship the outage fix, then harden. When authentication does arrive, the transcoder must be given **its own identity**, not the interpreter credential — different trust level, and the human-held key must be rotatable without restarting transcodes.

## Testing Decisions

**What makes a good test here:** it asserts only what a Listener or an Interpreter could observe — an HTTP status, a codec declared in a playlist, audio that plays. It does not assert which process performed the transcode, what command line was used, or how the paths are configured internally, because every one of those is free to change without the behaviour changing.

**One seam: the HLS endpoint through the reverse proxy.** This is the highest available seam and it is already the project's established verification point — the existing documented check pushes a test tone and asserts the master playlist returns 200 with the expected codec. The new tests are the same shape against the AAC path, so no new test infrastructure is introduced and there is exactly one seam across the codebase.

Behaviours to cover at that seam:

- With a Channel Live, the AAC master playlist returns 200 and declares an AAC codec.
- With a Channel Live, the variant playlist and initialisation segment are fetchable, proving the muxer produced real output rather than only a manifest.
- With a Channel Live, the Opus path continues to return 200 — the liveness probe contract the Listen Page and Broadcast Page both depend on.
- With no Interpreter publishing, the Opus path returns 404 promptly. This is the contract that makes the two distinguishable failure states possible, and it is the one most likely to be broken silently by a change to how the transcode's lifecycle is triggered.
- After the transcode process is restarted while a Listener is attached, the AAC path returns to serving audio. This is the regression test for the publisher-override split above; without it, a wedged republish is invisible until somebody complains mid-service.
- The Channel List still enumerates six Channels, so the codec work has not leaked into the Listener-facing vocabulary.

**Existing lint, not a new seam:** the project already validates configuration by running MediaMTX against the config file, which exits immediately on a bad config. This covers a malformed path pattern or transcode block and should be relied on rather than duplicated.

**Explicitly manual, and not automatable:** whether AAC actually decodes on an iPhone. The existing diagnostic page, pointed at the AAC path, is the vehicle. Prior art: the identical procedure already run to establish the Opus failure, including the control run on a non-Apple device first so that an iPhone failure is attributable to iOS rather than to a broken stream. Record the iOS version with the result.

**Also manual:** measuring the added end-to-end latency against the stated budget. The fix is not complete if it works but pushes lag outside the accepted range.

## Out of Scope

- **Serving Opus to any Listener.** Considered and rejected above.
- **Building the Listen Page.** This spec defines the contract the page consumes — which path to probe, which to play, how many Channels exist — but the page itself is separate work.
- **Building the Broadcast Page.** Unaffected by this change.
- **Publish authentication.** Tracked separately; noted here only as an interaction.
- **Recording.** Remains off, and remains its own decision if ever wanted.
- **Kicking a publisher, and any Channel management panel.** Explicitly not features.
- **Changing the playback transport.** The LL-HLS decision stands; this is codec-level work.
- **Adding further languages.** Tracked separately.
- **A native mobile application.** No longer needed for background audio, which works with a plain media element.

## Further Notes

**The honest cost.** This introduces tandem coding: Opus at low bitrate decoded and re-encoded to AAC is two lossy passes where a single encode would do. For one speaking voice at these rates it is acceptable, but it is not free, and it is the strongest argument that was available on the other side of this decision. It loses to the fact that AAC ingest would require abandoning browser publishing entirely.

**Bandwidth is not a budget to design against, and the existing figures are not trustworthy.** Every per-Listener number recorded so far — the ~53 kbps in the repo, and a measured `BANDWIDTH` of ~58.7 kbps — was taken from a 440 Hz stereo sine test tone, which is both far more compressible than speech and stereo for a reason peculiar to the test harness. Real figures require measuring against actual speech once the Broadcast Page can publish. Nothing in this decision rests on bitrate: AAC is chosen for compatibility, and no alternative was rejected on bandwidth grounds.

Keep it instead as a **diagnostic lead**. If Listeners report dropouts, stuttering or unexplained failures during a service, access-point saturation is a candidate cause worth measuring at that point — the access points, not the server, are the plausible ceiling, since MediaMTX forwards without re-encoding on the Opus leg.

**Evidence.** The device measurements behind this spec, the full Opus/AAC comparison across platform support, hardware acceleration, bitrate and latency, and the reasoning for why AAC ingest is impossible, are recorded in the repository's research and decision documents. The playback transport decision record now carries the codec caveat and the measured result, so the "HLS is native on iOS" justification is no longer misleading.

**A pleasant side effect worth keeping in mind.** Background audio on iOS turned out not to need a native application at all — a plain media element continues through screen lock, unlike the Web Audio API or WebRTC. That finding is independent of this work but shaped the scope: the only thing standing between iPhone Listeners and working translation is the codec.
