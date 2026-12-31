// Acceptance tests for the running stack.
//
// The Listener-facing seam is the HLS endpoint through Caddy, exactly as a
// Listener reaches it. Everything a Listener or an Interpreter can observe is
// asserted there and nowhere else: an HTTP status, a codec in a playlist.
// Nothing here asserts how MediaMTX is configured internally, so the
// configuration stays free to change.
//
// The reachability checks are the exception, and they are deliberate. Two of
// this ticket's acceptance criteria are about a port rather than about audio:
// the internal RTSP listener must exist, and it must be reachable only from
// the private compose network. Neither is observable at the HLS seam, because
// the point of them is that they are not.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { simulateListeners, traffic, type LoadReport } from "../scripts/simulate-listeners";
import {
  AUTH_COMPOSE_FILES,
  composeEnv,
  createTestStack,
  docker,
  fetchWithTimeout,
  mediamtxImage,
  nonEmptyLines,
  pollUntil,
  prepareAuthentik,
  prepareStack,
  ROOT,
  runStreams,
  TEST_LABEL_KEY,
  TEST_OWNER_PID_LABEL,
  TEST_WORKTREE_LABEL,
} from "./helpers";
import { AUTHENTIK, type CookieClient, MOCK, passAuthentik, PROVIDER_ORIGIN, SignInStack } from "./sign-in";

// Certs and images are made before any hook timer starts (see helpers.ts).
await prepareStack();
await prepareAuthentik();

const stack = createTestStack();

const FFMPEG_IMAGE = mediamtxImage();
const CHANNEL = "mandarin";
// The AAC encoding of that same Channel. Not a Channel of its own: it carries
// the same translation, it is absent from the Channel List, and a Listener
// never chooses it by name.
const AAC = `${CHANNEL}-aac`;
// The other five Channels. `mandarin` above proves the full chain end to
// end; these prove every other Channel gets the same working AAC encoding,
// without repeating the full-chain checks six times over.
const OTHER_CHANNELS = ["cantonese", "english", "tagalog", "indonesian", "japanese"];
// A name that is not one of the six. It must never be publishable.
const BOGUS_CHANNEL = "notalanguage";
const TONE_ROLE = "tone";
const TONE = stack.containerName(TONE_ROLE);

// The ingest side is configured as one regular-expression path, not six
// literal ones (see mediamtx.yml), so `config/paths/get` has to be asked for
// by that pattern — the config key — rather than by a Channel name like
// "mandarin", which is not itself a key and 404s.
const INGEST_PATTERN = "~^(mandarin|cantonese|english|tagalog|indonesian|japanese)$";

// Longer than the AAC path's own publisher session takes to be reaped, and
// shorter than a stale WebRTC publisher session on the ingest path (~40s). A
// recovery inside this window cannot have been waiting for either.
const RECOVERY_WINDOW = 30;

// --- local helpers, specific to this file (see issue #26) -----------------

// How many transcode processes the media server is running. The transcode is
// a process with a lifetime, and two of this ticket's acceptance criteria are
// about that lifetime rather than about audio, so they are not observable at
// the Listener seam. This is the same exception the RTSP checks below make.
async function transcodesRunning(): Promise<number> {
  const { output } = await stack.compose(["exec", "-T", "mediamtx", "ps"]);
  return output.split("\n").filter((line) => line.includes("ffmpeg")).length;
}

// The conditions the waits below are waiting for, named so that a wait reads
// as the thing it is waiting for rather than as a loop.
async function servedPlaylist(url: string): Promise<boolean> {
  const res = await fetchWithTimeout(url, 3000);
  if (!res || !res.ok) return false;
  const body = await res.text();
  return body.includes("#EXTM3U");
}

async function answers404(url: string): Promise<boolean> {
  const res = await fetchWithTimeout(url, 3000);
  return (res?.status ?? 0) === 404;
}

async function noTranscodeRunning(): Promise<boolean> {
  return (await transcodesRunning()) === 0;
}

function lastNonEmptyLine(body: string): string {
  const lines = body
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

// The newest segment an encoding is publishing, as a Listener's player would
// find it: master playlist, then variant playlist, then the last segment it
// names. A fresh fetch each time, because MediaMTX hands out a session with
// the playlist and a session outlives the muxer that issued it — reusing one
// reads a stale playlist and reports a live encoding as a dead one.
async function newestSegment(base: string): Promise<string | null> {
  const masterRes = await fetchWithTimeout(`${base}/index.m3u8`, 5000);
  if (!masterRes || !masterRes.ok) return null;
  const variant = lastNonEmptyLine(await masterRes.text());
  if (!variant) return null;

  const variantRes = await fetchWithTimeout(`${base}/${variant}`, 5000);
  if (!variantRes || !variantRes.ok) return null;
  const segment = lastNonEmptyLine(await variantRes.text());
  if (!segment) return null;

  // The session is a query parameter, and it changes on every read.
  return segment.split("?")[0];
}

// True once the encoding has published a segment it was not publishing
// before. This is what "serving audio again" means: a playlist that still
// answers proves nothing, because MediaMTX keeps answering with the last one
// it wrote.
async function servingNewAudio(base: string, previous: string | null): Promise<boolean> {
  const now = await newestSegment(base);
  if (now === null) return false;
  return now !== previous;
}

// Whether anything on the host can reach the internal RTSP listener directly,
// bypassing Caddy. Implemented as a raw TCP connect rather than shelling out
// to `nc`, so it needs nothing beyond Bun on the host.
async function hostCanReachRtsp(): Promise<boolean> {
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => finish(false), 2000);
    Bun.connect({
      hostname: "127.0.0.1",
      port: 8554,
      socket: {
        open(socket) {
          clearTimeout(timer);
          socket.end();
          finish(true);
        },
        data() {},
        error() {
          clearTimeout(timer);
          finish(false);
        },
        close() {
          clearTimeout(timer);
          finish(false);
        },
      },
    }).catch(() => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

async function publishTone(role: string, channel: string, seconds: number): Promise<void> {
  await stack.startTestTone(role, channel, seconds);
}

async function bodyOf(url: string, timeoutMs: number): Promise<string> {
  const res = await fetchWithTimeout(url, timeoutMs);
  if (!res) return "";
  return await res.text();
}

// --- stack lifecycle --------------------------------------------------------

beforeAll(async () => {
  console.log(`== starting stack ${stack.project}`);
  await stack.up();
}, 60000);

afterAll(async () => {
  await stack.down();
}, 60000);

// --- isolation & metadata labels -------------------------------------------

test("the running stack uses isolated project-scoped names, ephemeral loopback ports, and test labels", async () => {
  expect(stack.listenUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(stack.broadcastUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
  expect(stack.listenPort).not.toBe(18080);
  expect(stack.broadcastPort).not.toBe(18443);

  const idsRes = await stack.composeStreams(["ps", "-a", "-q"]);
  expect(idsRes.status).toBe(0);
  const ids = idsRes.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  expect(ids.length).toBeGreaterThanOrEqual(3);

  const inspectRes = await docker(["inspect", ...ids]);
  expect(inspectRes.status).toBe(0);
  const containers = JSON.parse(inspectRes.output) as Array<{
    Name: string;
    Config: { Labels: Record<string, string> };
  }>;
  for (const container of containers) {
    expect(container.Name.replace(/^\//, "")).toStartWith(`${stack.project}-`);
    expect(container.Config.Labels[TEST_LABEL_KEY]).toBe("true");
    expect(container.Config.Labels[TEST_WORKTREE_LABEL]).toBe(ROOT);
    expect(container.Config.Labels[TEST_OWNER_PID_LABEL]).toBe(String(process.pid));
  }
});

// --- with nobody publishing --------------------------------------------

describe("with no Interpreter publishing", () => {
  let channelsJson: string;
  let publishedRtspPort: string;
  let bogusWhipStatus: number;
  let bogusBody: string;

  beforeAll(async () => {
    channelsJson = await bodyOf(`${stack.listenUrl}/channels.json`, 5000);

    publishedRtspPort = await stack.composePort("mediamtx", 8554);

    // A Channel name outside the enumeration must fail loudly, not create a
    // phantom Channel nobody is listening to. There is deliberately no
    // `all_others` catch-all in mediamtx.yml for exactly this reason. Publish
    // straight to the media server's WHIP port from inside the container,
    // over loopback, the same way `path_config` reaches the control API.
    const bogusResult = await stack.compose([
      "exec",
      "-T",
      "mediamtx",
      "wget",
      "-qO-",
      "--header=Content-Type: application/sdp",
      "--post-data=v=0",
      `http://127.0.0.1:8889/${BOGUS_CHANNEL}/whip`,
    ]);
    bogusWhipStatus = bogusResult.status;

    bogusBody = await bodyOf(`${stack.listenUrl}/hls/${BOGUS_CHANNEL}/index.m3u8`, 10000);
  }, 20000);

  test("an idle Channel is 404, so the Listen Page can say 'not broadcasting'", async () => {
    const res = await fetchWithTimeout(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`, 10000);
    expect(res?.status).toBe(404);
  });

  // Counted on the `id` KEY, colon included. Without the colon this also
  // counts Indonesian's `"language": "id"`, and reports seven Channels.
  test("the Channel List still offers six Channels", () => {
    const count = (channelsJson.match(/"id":/g) ?? []).length;
    expect(count).toBe(6);
  });

  // The transcode is publisher-driven, so with no Interpreter it must not
  // exist. A process left running between services burns CPU for an
  // audience of nobody.
  test("no transcode runs while no Interpreter is Live", async () => {
    expect(await transcodesRunning()).toBe(0);
  });

  // The RTSP listener is internal. Nothing on the host or the LAN may reach it.
  test("the RTSP port is published nowhere", () => {
    expect(publishedRtspPort).toBe("");
  });

  test("the RTSP port does not answer on the host", async () => {
    expect(await hostCanReachRtsp()).toBe(false);
  });

  test("a Channel name outside the enumeration cannot be published to", () => {
    expect(bogusWhipStatus).not.toBe(0);
  });

  // An unconfigured path is not merely idle, so MediaMTX answers with an
  // error rather than the 404 an idle-but-real Channel gets (the same
  // distinction the "encoding of the encoding" check below makes). Assert on
  // the body, not the status: what matters is that no playlist ever comes
  // back.
  test("a Channel name outside the enumeration serves no playlist", () => {
    expect(bogusBody).not.toContain("#EXTM3U");
  });
});

// --- with a Channel Live ------------------------------------------------

describe("with a Channel Live", () => {
  let master: string;
  let variant: string;
  let variantStatus: number | null;
  let init: string;
  let initStatus: number | null;

  beforeAll(async () => {
    await publishTone(TONE_ROLE, CHANNEL, 420);

    // Wait for the master playlist itself, not merely for a response.
    // MediaMTX answers the moment a publisher connects, with a cookie
    // redirect, well before the muxer has written a segment. Polling the
    // status alone races that.
    const live = await pollUntil(40, () => servedPlaylist(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`));

    // A test tone that never goes Live makes every assertion below fail for
    // the same uninformative reason, so say so once and show what the
    // publisher did.
    if (!live) {
      console.error("  the test tone never went Live. Publisher output:");
      const logs = await docker(["logs", TONE]);
      console.error(
        logs.output
          .split("\n")
          .slice(-15)
          .join("\n"),
      );
    }

    master = await bodyOf(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`, 10000);
    variant = lastNonEmptyLine(master);

    if (variant) {
      const variantRes = await fetchWithTimeout(`${stack.listenUrl}/hls/${CHANNEL}/${variant}`, 10000);
      variantStatus = variantRes?.status ?? null;
      const variantText = variantRes ? await variantRes.text() : "";
      const match = variantText.match(/#EXT-X-MAP:URI="([^"]*)"/);
      init = match?.[1] ?? "";
      if (init) {
        const initRes = await fetchWithTimeout(`${stack.listenUrl}/hls/${CHANNEL}/${init}`, 10000);
        initStatus = initRes?.status ?? null;
      } else {
        initStatus = null;
      }
    } else {
      variantStatus = null;
      init = "";
      initStatus = null;
    }
  }, 60000);

  test("a Live Channel serves a master playlist", () => {
    expect(master).toContain("#EXTM3U");
  });

  test("the Channel is still Opus, unchanged by this work", () => {
    expect(master).toContain("opus");
  });

  test("the variant playlist is fetchable", () => {
    expect(variant).not.toBe("");
    expect(variantStatus).toBe(200);
  });

  test("the initialisation segment is fetchable, so the muxer produced real output", () => {
    expect(init).not.toBe("");
    expect(initStatus).toBe(200);
  });
});

// --- the AAC encoding of that same Channel ------------------------------
//
// The Channel is Opus, and Apple's HLS cannot decode Opus, so iPhone
// Listeners hear silence. The server therefore encodes the Live Channel a
// second time as AAC. Everything below is asserted at the Listener seam,
// because that is where an iPhone meets it.

describe("the AAC encoding of that same Channel", () => {
  let aacMaster: string;
  let aacVariant: string;
  let aacVariantStatus: number | null;
  let aacInit: string;
  let aacInitStatus: number | null;

  beforeAll(async () => {
    // The transcode starts when the Channel becomes available, so its
    // playlist appears a little after the Channel's own. Poll for the
    // playlist itself, for the same reason the Opus poll above does.
    await pollUntil(40, () => servedPlaylist(`${stack.listenUrl}/hls/${AAC}/index.m3u8`));

    aacMaster = await bodyOf(`${stack.listenUrl}/hls/${AAC}/index.m3u8`, 20000);
    aacVariant = lastNonEmptyLine(aacMaster);

    if (aacVariant) {
      const variantRes = await fetchWithTimeout(`${stack.listenUrl}/hls/${AAC}/${aacVariant}`, 10000);
      aacVariantStatus = variantRes?.status ?? null;
      const variantText = variantRes ? await variantRes.text() : "";
      const match = variantText.match(/#EXT-X-MAP:URI="([^"]*)"/);
      aacInit = match?.[1] ?? "";
      if (aacInit) {
        const initRes = await fetchWithTimeout(`${stack.listenUrl}/hls/${AAC}/${aacInit}`, 10000);
        aacInitStatus = initRes?.status ?? null;
      } else {
        aacInitStatus = null;
      }
    } else {
      aacVariantStatus = null;
      aacInit = "";
      aacInitStatus = null;
    }
  }, 60000);

  test("the AAC encoding serves a master playlist", () => {
    expect(aacMaster).toContain("#EXTM3U");
  });

  test("the AAC encoding declares AAC-LC, which an iPhone can decode", () => {
    expect(aacMaster).toContain("mp4a.40.2");
  });

  test("the AAC encoding carries no Opus", () => {
    expect(aacMaster).not.toContain("opus");
  });

  test("the AAC variant playlist is fetchable", () => {
    expect(aacVariant).not.toBe("");
    expect(aacVariantStatus).toBe(200);
  });

  test("the AAC initialisation segment is fetchable, so the muxer produced real output", () => {
    expect(aacInit).not.toBe("");
    expect(aacInitStatus).toBe(200);
  });
});

// --- many Listeners at once (issue #30) -----------------------------------
//
// A regression check, not a capacity number. A small crowd of simulated
// Listeners polls the AAC encoding the way a phone's player does, through
// Caddy, for a few seconds. The server must answer every request they make.
// The capacity number comes from the on-site run in
// docs/issues/load-test-listeners.md, with the same script at full scale.

describe("many Listeners at once", () => {
  const LOAD_LISTENERS = 20;
  const LOAD_SECONDS = 10;
  let report: LoadReport;

  beforeAll(async () => {
    report = await simulateListeners({
      base: stack.listenUrl,
      channel: CHANNEL,
      listeners: LOAD_LISTENERS,
      seconds: LOAD_SECONDS,
      rampSeconds: 2,
    });
  }, (LOAD_SECONDS + 30) * 1000);

  test("the server answers every request from every Listener", () => {
    expect(report.failures).toEqual([]);
  });

  test("every Listener receives playlists and audio, not only the first few", () => {
    const starved = report.listeners.filter((l) => l.playlists < 2 || l.media < 2);
    expect(report.listeners.length).toBe(LOAD_LISTENERS);
    expect(starved).toEqual([]);
  });

  test("every Listener's listening time is its own, not the whole run's", () => {
    for (const l of report.listeners) {
      expect(l.activeSeconds).toBeGreaterThan(0);
      expect(l.activeSeconds).toBeLessThanOrEqual(LOAD_SECONDS + 1);
    }
  });

  // A worked example, not this run: the per-Listener figure divides each
  // Listener's bytes by its own listening time, so a Listener that joined
  // late in the ramp is not counted as idle for the time before it joined.
  // Two Listeners each receive 80 kbit/s, one for 10 s and one for 5 s, in a
  // 12 s run. All Listeners together are 150 kB over 12 s: 100 kbit/s.
  test("traffic per Listener uses each Listener's own listening time", () => {
    const worked: LoadReport = {
      listeners: [
        { playlists: 5, media: 5, bytes: 100_000, activeSeconds: 10 },
        { playlists: 5, media: 5, bytes: 50_000, activeSeconds: 5 },
      ],
      failures: [],
      requests: 20,
      bytes: 150_000,
      elapsedSeconds: 12,
      playlistMs: { p50: 0, p95: 0, max: 0 },
    };
    expect(traffic(worked)).toEqual({ allKbps: 100, perListenerKbps: 80 });
  });
});

describe("the transcode and the internal RTSP listener", () => {
  // Exactly one. The trigger that starts the transcode is attached to the
  // Channel and to nothing else. Were it attached globally, or by a pattern,
  // the AAC path becoming available would start a transcode of the AAC path,
  // whose output would start another, without end.
  test("exactly one transcode runs, so nothing transcodes its own output", async () => {
    expect(await transcodesRunning()).toBe(1);
  });

  // The same fact from the outside: an encoding of the encoding does not
  // exist. Its path is not configured at all, which MediaMTX answers with an
  // error rather than the 404 an idle Channel gets, so assert on the body
  // instead of the status: what matters is that no playlist comes back.
  test("an encoding of the encoding is not served", async () => {
    const body = await bodyOf(`${stack.listenUrl}/hls/${AAC}-aac/index.m3u8`, 10000);
    expect(body).not.toContain("#EXTM3U");
  });

  // The internal RTSP listener has to be present and carrying a Live
  // Channel, and has to stay unreachable from anywhere else. Reading it from
  // a container on the compose network is the only way to observe that pair
  // of facts.
  test("a Live Channel is readable over RTSP from inside the private network", async () => {
    const { output } = await stack.runContainer(
      "ffprobe-in",
      [
        "--entrypoint",
        "ffprobe",
        FFMPEG_IMAGE,
        "-v",
        "error",
        "-rtsp_transport",
        "tcp",
        "-show_entries",
        "stream=codec_name",
        "-of",
        "csv=p=0",
        `rtsp://mediamtx:8554/${CHANNEL}`,
      ],
      { removeOnExit: true, attachNetwork: true },
    );
    expect(output).toContain("opus");
  }, 20000);

  // ... and not from outside it. This is the half that matters: the media
  // server must stay unreachable to everything except Caddy and its own
  // processes, and this change added a port.
  test("a Live Channel is NOT readable over RTSP from off the private network", async () => {
    const { output } = await stack.runContainer(
      "ffprobe-out",
      [
        "--entrypoint",
        "ffprobe",
        FFMPEG_IMAGE,
        "-v",
        "error",
        "-rtsp_transport",
        "tcp",
        "-rw_timeout",
        "5000000",
        "-show_entries",
        "stream=codec_name",
        "-of",
        "csv=p=0",
        `rtsp://host.docker.internal:8554/${CHANNEL}`,
      ],
      { removeOnExit: true },
    );
    expect(output).not.toContain("opus");
  }, 20000);
});

// --- publisher override, by path role -----------------------------------
//
// The two roles want opposite answers, and getting them the wrong way round
// is silent. On a Channel the second publisher is a person, so refusing them
// keeps a Live Interpreter from being cut off mid-sentence. On the AAC path
// the second publisher is the transcode restarting against its own stale
// session, so refusing it would leave the Interpreter Live while every
// Listener heard silence.
//
// Asserted against the running server's effective configuration, over the
// control API from inside the container. That is one step short of proving
// the behaviour, which has a ticket of its own; this catches the two values
// being swapped.

describe("publisher override, by path role", () => {
  test("an Interpreter cannot be displaced on their Channel", async () => {
    const { output } = await stack.compose(["exec", "-T", "mediamtx", "wget", "-qO-", `http://127.0.0.1:9997/v3/config/paths/get/${INGEST_PATTERN}`]);
    expect(output).toContain('"overridePublisher":false');
  });

  test("the transcode can retake its own AAC path after a restart", async () => {
    const { output } = await stack.compose(["exec", "-T", "mediamtx", "wget", "-qO-", `http://127.0.0.1:9997/v3/config/paths/get/${AAC}`]);
    expect(output).toContain('"overridePublisher":true');
  });
});

// --- the transcode recovers from a fault --------------------------------
//
// The defect these guard is invisible on a happy path. A transcode that dies
// and does not come back leaves the Interpreter happily Live, the Channel
// answering 200, and every Listener hearing silence. Nothing surfaces as an
// error, and it passes every test that only checks the good case.
//
// So both faults are injected on purpose. Both happen in real use: a
// transcode crashes or is restarted, and an Interpreter's WiFi blips at the
// sound desk.
//
// Every assertion here is at the Listener's seam, and asks for new audio
// rather than for a playlist. A playlist that still answers proves nothing:
// MediaMTX keeps answering with the last thing it wrote, which is exactly
// what a wedged transcode looks like from outside.

describe("the transcode recovers from a fault", () => {
  describe("fault one: the transcode dies while a Listener is attached", () => {
    let recovered: boolean;
    let faultLog: string;

    beforeAll(async () => {
      // Where the log had got to, and what the encoding was serving right
      // before the fault. Reading the playlist immediately before pkill both
      // prevents a stale baseline when `docker compose logs` is slow under load
      // and leaves an HLS session attached on this encoding.
      const logsBefore = await stack.compose(["logs", "--no-color", "mediamtx"]);
      const logLinesBefore = nonEmptyLines(logsBefore.output).length;
      const beforeFault = await newestSegment(`${stack.listenUrl}/hls/${AAC}`);

      await stack.compose(["exec", "-T", "mediamtx", "pkill", "-f", AAC]);
      const killedAt = Date.now();

      recovered = await pollUntil(RECOVERY_WINDOW, () => servingNewAudio(`${stack.listenUrl}/hls/${AAC}`, beforeFault));
      if (recovered) {
        console.log(`     | recovered in ${Math.round((Date.now() - killedAt) / 1000)}s`);
      }

      faultLog = "";
      await pollUntil(5, async () => {
        const logsAfter = await stack.compose(["logs", "--no-color", "mediamtx"]);
        const newLines = nonEmptyLines(logsAfter.output).slice(logLinesBefore);
        faultLog = newLines.filter((l) => l.includes("command exited")).join("\n");
        return faultLog.includes(`[path ${CHANNEL}]`);
      });
    }, (RECOVERY_WINDOW + 25) * 1000);

    test("killing the transcode: the AAC encoding serves audio again, with nobody intervening", () => {
      expect(recovered).toBe(true);
    });

    test("the recovery does not wait for a stale publisher session to time out", () => {
      expect(recovered).toBe(true);
    });

    // The Interpreter is on the ingest path and must not be touched by any
    // of this. A recovery that displaced them would be a worse fault than
    // the one it fixed.
    test("the Interpreter is not displaced by the transcode dying", async () => {
      const res = await fetchWithTimeout(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`, 10000);
      expect(res?.status).toBe(200);
    });

    // "Silence on iPhones" has to be diagnosable by a volunteer rather than
    // mysterious, so the failure has to say which Channel it happened on.
    // MediaMTX names the path and says the command exited, which is the
    // line to look for; a Channel ending normally says the command was
    // stopped instead.
    test("a transcode failure produces a log line naming the affected Channel", () => {
      expect(faultLog).toContain(`[path ${CHANNEL}]`);
    });
  });

  // Fault two: the Interpreter drops and reconnects. The publisher is killed
  // outright, so its WebRTC session is left stale, and the same Interpreter
  // comes back on the same Channel.
  //
  // The reconnect waits for that stale session to be reaped, and that wait
  // is not what this ticket is about: it is the ingest path's own documented
  // behaviour, because `overridePublisher: false` refuses a second publisher
  // outright to keep a Live Interpreter from being cut off mid-sentence. The
  // AAC encoding is the subject here, so its recovery is measured from the
  // moment the Channel is Live again — and at that moment the previous
  // transcode's own session on the AAC path may still be there. Being
  // blocked by THAT is the defect this ticket names, and
  // `overridePublisher: true` on the AAC path is what prevents it.
  describe("fault two: the Interpreter drops outright and reconnects", () => {
    let reconnectedLive: boolean;
    let recovered: boolean;

    beforeAll(async () => {
      const beforeReconnect = await newestSegment(`${stack.listenUrl}/hls/${AAC}`);
      await stack.removeContainer(TONE);

      const reaped = await pollUntil(90, () => answers404(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`));
      if (!reaped) {
        console.error("  the dropped Interpreter's session was never reaped; the reconnect cannot be tested");
      }

      await publishTone(TONE_ROLE, CHANNEL, 300);

      reconnectedLive = await pollUntil(60, () => servedPlaylist(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`));
      const reconnectedAt = Date.now();

      recovered = await pollUntil(RECOVERY_WINDOW, () => servingNewAudio(`${stack.listenUrl}/hls/${AAC}`, beforeReconnect));
      if (recovered) {
        console.log(`     | recovered in ${Math.round((Date.now() - reconnectedAt) / 1000)}s after the Channel was Live again`);
      }
    }, (90 + 60 + RECOVERY_WINDOW + 30) * 1000);

    test("an Interpreter who dropped can take their own Channel again", () => {
      expect(reconnectedLive).toBe(true);
    });

    test("an Interpreter dropping and reconnecting: the AAC encoding recovers on its own", () => {
      expect(recovered).toBe(true);
    });

    test("the returning transcode is not refused by its own stale session on the AAC path", () => {
      expect(recovered).toBe(true);
    });
  });

  // Fault three: the Interpreter's WiFi blips at the sound desk, briefly
  // enough that the WebRTC session survives it. This is the same story as
  // fault two told at a shorter timescale, and it breaks something
  // different: the ingest path never goes away, so nothing restarts the
  // transcode on the Channel's account. What recovers it is the transcode
  // noticing its own input has stopped. Pausing the publisher is exactly
  // that: the process is alive and sending nothing.
  describe("fault three: the Interpreter's connection blips", () => {
    let recovered: boolean;

    beforeAll(async () => {
      const beforeBlip = await newestSegment(`${stack.listenUrl}/hls/${AAC}`);
      await docker(["pause", TONE]);

      // Not a wait for the server to catch up — this number IS the fault. It
      // has to outlast the transcode's own read timeout on its input, or
      // nothing breaks and the test proves nothing, and it has to be
      // shorter than the WebRTC session timeout, or this is fault two again
      // rather than a blip.
      await new Promise((resolve) => setTimeout(resolve, 20000));
      await docker(["unpause", TONE]);
      const blipEndedAt = Date.now();

      recovered = await pollUntil(RECOVERY_WINDOW, () => servingNewAudio(`${stack.listenUrl}/hls/${AAC}`, beforeBlip));
      if (recovered) {
        console.log(`     | recovered in ${Math.round((Date.now() - blipEndedAt) / 1000)}s`);
      }
    }, (20 + RECOVERY_WINDOW + 20) * 1000);

    // The Channel never stopped being Live, which is what makes this a
    // blip. If it did, this is fault two over again and proves nothing new.
    test("the Interpreter is not displaced by their own connection blipping", async () => {
      const res = await fetchWithTimeout(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`, 10000);
      expect(res?.status).toBe(200);
    });

    test("an Interpreter's connection blipping: the AAC encoding recovers on its own", () => {
      expect(recovered).toBe(true);
    });
  });

  // One transcode, still. A fault that left the old process behind would
  // burn a core for the rest of the service and publish nothing.
  test("one transcode runs after the faults, not two", async () => {
    expect(await transcodesRunning()).toBe(1);
  }, 15000);
});

// --- every other Channel also gets a working AAC encoding ---------------
//
// `mandarin` above proves the full chain: master playlist, codec, variant
// playlist, and a fetchable initialisation segment. Proving that six times
// over would triple this file's run time for no more confidence, so every
// other Channel proves its AAC master playlist declares AAC-LC and that the
// variant playlist it names is fetchable — enough to show each Channel's own
// transcode is running and producing real output, not just that one is.

describe("every other Channel also gets a working AAC encoding", () => {
  beforeAll(async () => {
    await Promise.all(OTHER_CHANNELS.map((ch) => publishTone(`${TONE_ROLE}-${ch}`, ch, 120)));
  }, 30000);

  for (const ch of OTHER_CHANNELS) {
    describe(ch, () => {
      let chMaster: string;
      let chVariant: string;
      let chVariantStatus: number | null;

      beforeAll(async () => {
        await pollUntil(40, () => servedPlaylist(`${stack.listenUrl}/hls/${ch}-aac/index.m3u8`));

        chMaster = await bodyOf(`${stack.listenUrl}/hls/${ch}-aac/index.m3u8`, 20000);
        chVariant = lastNonEmptyLine(chMaster);

        if (chVariant) {
          const res = await fetchWithTimeout(`${stack.listenUrl}/hls/${ch}-aac/${chVariant}`, 10000);
          chVariantStatus = res?.status ?? null;
        } else {
          chVariantStatus = null;
        }
      }, 60000);

      test(`the ${ch} Channel's AAC encoding declares AAC-LC, which an iPhone can decode`, () => {
        expect(chMaster).toContain("mp4a.40.2");
      });

      test(`the ${ch} Channel's AAC variant playlist is fetchable`, () => {
        expect(chVariant).not.toBe("");
        expect(chVariantStatus).toBe(200);
      });
    });
  }
});

// --- after every Interpreter stops ---------------------------------------
//
// The transcode's lifetime is the Interpreter's, not a Listener's. When a
// Channel stops, the process it started must stop with it. All six Channels
// are Live at this point, so this is six transcodes winding down, not one.

describe("after every Interpreter stops", () => {
  beforeAll(async () => {
    await docker(["stop", "-t", "5", TONE]);
    for (const ch of OTHER_CHANNELS) {
      await docker(["stop", "-t", "5", stack.containerName(`${TONE_ROLE}-${ch}`)]);
    }

    // The publishers are killed rather than asked to leave, so MediaMTX
    // waits out the WebRTC session before each Channel goes away. Poll for
    // that.
    await pollUntil(60, () => answers404(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`));

    // Give the hooks a moment to reap the processes they started.
    await pollUntil(20, noTranscodeRunning);
  }, 100000);

  test("a stopped Channel is 404 again, so 'not broadcasting' still reads correctly", async () => {
    const res = await fetchWithTimeout(`${stack.listenUrl}/hls/${CHANNEL}/index.m3u8`, 10000);
    expect(res?.status).toBe(404);
  });

  test("every transcode stops with its Interpreter", async () => {
    expect(await transcodesRunning()).toBe(0);
  });
});

// --- the church's logo (#39) -----------------------------------------------
//
// The deployment supplies `branding/`, a git-ignored folder beside `.env`.
// Caddy serves its logo files on the Listen origin only, with a small JSON
// document, `/branding.json`, that tells the Listen Page which files exist and
// what CHURCH_NAME is. The test overlay mounts `test/branding/` in place of the
// deployment's folder, and test/test.env sets a CHURCH_NAME that needs JSON
// escaping. These tests read only what a phone or an Interpreter's browser can
// read, except one: which folder the test stack mounts, which no client can see.

// The CHURCH_NAME test/test.env sets. It has every character that a JSON
// string must escape or that a careless template would break on.
const TEST_CHURCH_NAME = 'Test "Church" <of> & \\ 恩典堂';
const SAMPLE_BRANDING = `${ROOT}/test/branding`;

type Branding = { churchName: string; logo: string | null; logoDark: string | null };

async function brandingDocument(): Promise<Branding | null> {
  const res = await fetchWithTimeout(`${stack.listenUrl}/branding.json`, 5000);
  if (!res || !res.ok) return null;
  return (await res.json()) as Branding;
}

// The Broadcast origin has a self-signed certificate in the test stack.
async function broadcastStatus(path: string, origin: string = stack.broadcastUrl): Promise<number> {
  try {
    const res = await fetch(`${origin}${path}`, { tls: { rejectUnauthorized: false } } as RequestInit);
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}

// Recreates Caddy alone with another folder mounted as `branding/`. With no
// argument it mounts the sample folder again, as the overlay does by default.
// MediaMTX is not touched, so nothing else in the stack changes.
async function recreateCaddyWithBranding(dir?: string): Promise<void> {
  await stack.recreateCaddy({ TEST_BRANDING_DIR: dir });
}

describe("the church's logo, with the sample branding folder", () => {
  test("the test stack mounts its own sample folder, never the deployment's branding/", async () => {
    const { stdout, status } = await stack.composeStreams(["config", "--format", "json"]);
    expect(status).toBe(0);
    const config = JSON.parse(stdout);
    const mount = (config.services.caddy.volumes as { source: string; target: string }[]).find((v) => v.target === "/branding");
    expect(mount?.source).toBe(SAMPLE_BRANDING);
  });

  test("/branding.json names both logo files and carries CHURCH_NAME, escaped", async () => {
    const res = await fetchWithTimeout(`${stack.listenUrl}/branding.json`, 5000);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toContain("application/json");
    // res.json() throws on a document a template broke, so this also proves
    // the escaping.
    const doc = (await res!.json()) as Branding;
    expect(doc).toEqual({
      churchName: TEST_CHURCH_NAME,
      logo: "/branding/logo.svg",
      logoDark: "/branding/logo-dark.svg",
    });
  });

  test("the light logo is served as an SVG, byte for byte the sample file", async () => {
    const res = await fetchWithTimeout(`${stack.listenUrl}/branding/logo.svg`, 5000);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toContain("image/svg+xml");
    expect(await res!.text()).toBe(readFileSync(`${SAMPLE_BRANDING}/logo.svg`, "utf8"));
  });

  test("the dark logo is served too, and it is a different file", async () => {
    const res = await fetchWithTimeout(`${stack.listenUrl}/branding/logo-dark.svg`, 5000);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toContain("image/svg+xml");
    const body = await res!.text();
    expect(body).toBe(readFileSync(`${SAMPLE_BRANDING}/logo-dark.svg`, "utf8"));
    expect(body).not.toBe(readFileSync(`${SAMPLE_BRANDING}/logo.svg`, "utf8"));
  });

  test("a file in the folder that is not a logo is not served", async () => {
    expect(existsSync(`${SAMPLE_BRANDING}/README.md`)).toBe(true);
    const res = await fetchWithTimeout(`${stack.listenUrl}/branding/README.md`, 5000);
    expect(res?.status).toBe(404);
  });

  test("the Broadcast origin serves no logo and no branding document", async () => {
    // The origin itself answers, so a 404 below is a 404 and not a dead port.
    expect(await broadcastStatus("/channels.json")).toBe(200);
    expect(await broadcastStatus("/branding.json")).toBe(404);
    expect(await broadcastStatus("/branding/logo.svg")).toBe(404);
    expect(await broadcastStatus("/branding/logo-dark.svg")).toBe(404);
  });
});

describe("the church's logo, with other branding folders", () => {
  let scratch: string;

  beforeAll(() => {
    scratch = mkdtempSync(`${tmpdir()}/mediastreaming-branding-`);
  });

  afterAll(async () => {
    // Put the sample folder back, so a later test sees the default stack.
    await recreateCaddyWithBranding();
    rmSync(scratch, { recursive: true, force: true });
  }, 60000);

  test("with no branding folder at all, the stack starts and the document names no logo", async () => {
    // Docker makes the missing folder, empty, when it mounts it. That is the
    // same as a deployment that never made branding/.
    const absent = `${scratch}/absent`;
    expect(existsSync(absent)).toBe(false);
    await recreateCaddyWithBranding(absent);
    expect(await brandingDocument()).toEqual({ churchName: TEST_CHURCH_NAME, logo: null, logoDark: null });
    expect((await fetchWithTimeout(`${stack.listenUrl}/branding/logo.svg`, 5000))?.status).toBe(404);
    expect((await fetchWithTimeout(`${stack.listenUrl}/branding/logo.png`, 5000))?.status).toBe(404);
  }, 60000);

  test("with a PNG logo and no dark one, the document names the PNG and no dark logo", async () => {
    const dir = `${scratch}/png-only`;
    mkdirSync(dir);
    // The smallest valid PNG: one transparent pixel.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==",
      "base64",
    );
    writeFileSync(`${dir}/logo.png`, png);
    await recreateCaddyWithBranding(dir);
    expect(await brandingDocument()).toEqual({ churchName: TEST_CHURCH_NAME, logo: "/branding/logo.png", logoDark: null });
    const res = await fetchWithTimeout(`${stack.listenUrl}/branding/logo.png`, 5000);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toContain("image/png");
    expect(Buffer.from(await res!.arrayBuffer()).equals(png)).toBe(true);
  }, 60000);

  test("with only a dark logo, the document names no logo, because no light logo means no band", async () => {
    const dir = `${scratch}/dark-only`;
    mkdirSync(dir);
    writeFileSync(`${dir}/logo-dark.svg`, readFileSync(`${SAMPLE_BRANDING}/logo-dark.svg`));
    await recreateCaddyWithBranding(dir);
    expect(await brandingDocument()).toEqual({ churchName: TEST_CHURCH_NAME, logo: null, logoDark: null });
  }, 60000);
});

// --- the Broadcast Page's sign-in (issues #55 and #56, ADR 0008) ----------
//
// A stack with oauth2-proxy in the Broadcast Page's request path, once with a mock
// OpenID provider and once with a real Authentik. The mock is strict, and
// Authentik is what the church runs. Each has a stack of its own.

describe.each([MOCK, AUTHENTIK])("the Broadcast Page's sign-in, with $name", (provider) => {
  const auth = new SignInStack(provider);
  afterAll(() => auth.down(), 60000);

  // ACCESS_TOKEN_SECONDS in test/docker-compose.auth.yml, and
  // access_token_validity in test/authentik/broadcast-page.yaml.
  const ACCESS_TOKEN_LIFE = 10000;

  function sessionCookies(res: Response): string[] {
    return res.headers.getSetCookie().filter((cookie) => /^_oauth2_proxy(_\d+)?=[^;]/.test(cookie));
  }

  test("Listeners are served while the provider is unreachable, and the Broadcast Page stays closed", async () => {
    await auth.upWithoutProvider();
    expect((await fetchWithTimeout(`${auth.listenUrl}/`, 5000))?.status).toBe(200);
    // Closed, not open: with no oauth2-proxy there is nobody to let a request in.
    expect((await auth.client().request("/")).status).toBe(502);
    // And it recovers when the provider does, with nobody touching it.
    await auth.startProvider();
  }, 60000 + provider.startSeconds * 1000);

  test("opening the page without a sign-in goes to the provider, with this deployment's callback", async () => {
    const res = await auth.client().request("/");
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe(provider.authorizeUrl);
    expect(to.searchParams.get("redirect_uri")).toBe("https://broadcast.test:18443/oauth2/callback");
  });

  test.each([
    ["GET", `/hls/${CHANNEL}/index.m3u8`],
    ["GET", "/channels.json"],
    ["POST", `/${CHANNEL}/whip`],
    ["PATCH", `/${CHANNEL}/whip/some-session`],
    ["DELETE", `/${CHANNEL}/whip/some-session`],
  ])("%s %s without a sign-in is 401, never a redirect", async (method, path) => {
    const res = await auth.client().request(path, { method });
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
  });

  test("signing in sets an encrypted HttpOnly Secure cookie, and opens the page with no name in the response", async () => {
    const client = auth.client();
    const callback = await client.signIn();
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/");

    const session = sessionCookies(callback);
    expect(session.length).toBeGreaterThanOrEqual(provider.sessionCookies);
    for (const cookie of session) {
      expect(cookie).toMatch(/; HttpOnly/i);
      expect(cookie).toMatch(/; Secure/i);
    }
    const stored = [...client.broadcastCookies.values()].join("");
    const readable = stored + Buffer.from(stored, "base64url").toString("latin1");
    for (const name of await auth.identity()) expect(readable).not.toContain(name);

    const page = await client.request("/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/assets/broadcast");
    // Otherwise a stored copy opens later with no sign-in behind it.
    expect(page.headers.get("cache-control")).toBe("no-cache");
    for (const name of await auth.identity()) expect(JSON.stringify([...page.headers])).not.toContain(name);

    expect((await client.request("/channels.json")).status).toBe(200);
    // The media server's own cookie check still comes back under /hls/.
    const check = await client.request(`/hls/${CHANNEL}/index.m3u8`);
    expect(check.headers.get("location")).toBe(`/hls/${CHANNEL}/index.m3u8?cookieCheck=1`);
    expect((await client.request(check.headers.get("location")!)).status).toBe(404);
  });

  test("a sign-in survives a restart of oauth2-proxy", async () => {
    const client = auth.client();
    await client.signIn();
    expect((await auth.compose(["restart", "oauth2-proxy"])).status).toBe(0);
    // A request while it starts is a 502, which is not an answer about the sign-in.
    let status = 502;
    await pollUntil(30, async () => (status = (await client.request("/channels.json")).status) !== 502);
    expect(status).toBe(200);
  }, 60000);

  test("after the access token expires, the next request renews the sign-in and the browser gets the new cookie", async () => {
    const client = auth.client();
    await client.signIn();
    // Twice: the second renewal needs the refresh token that only the first
    // renewal's cookie carried, so a lost cookie fails here.
    for (const round of [1, 2]) {
      const before = await auth.grants();
      const held = [...client.broadcastCookies.values()].join();
      await Bun.sleep(ACCESS_TOKEN_LIFE + 1000);

      const res = await client.request("/channels.json");
      expect(res.status).toBe(200);
      expect(sessionCookies(res).length).toBeGreaterThanOrEqual(provider.sessionCookies);
      expect([...client.broadcastCookies.values()].join()).not.toBe(held);
      const after = await auth.grants();
      expect(after.refresh_token - before.refresh_token, `renewal ${round}`).toBe(1);
      expect(after.rejected - before.rejected).toBe(0);
      expect(after.authorization_code - before.authorization_code).toBe(0);
    }
    expect((await client.request("/")).status).toBe(200);
  }, 60000);

  test("oauth2-proxy logs nothing about a sign-in, a request, a renewal, or a sign-in that ended", async () => {
    const before = (await auth.compose(["logs", "--no-log-prefix", "oauth2-proxy"])).output;

    const client = auth.client();
    await client.signIn();
    expect((await client.request("/")).status).toBe(200);
    expect((await auth.client().request("/channels.json")).status).toBe(401);
    await Bun.sleep(ACCESS_TOKEN_LIFE + 1000);
    expect((await client.request("/channels.json")).status).toBe(200);
    // The error log names the person when the provider refuses a renewal.
    await auth.revokeEverySignIn();
    await Bun.sleep(ACCESS_TOKEN_LIFE + 1000);
    expect((await client.request("/channels.json")).status).toBe(401);
    expect((await client.request("/")).status).toBe(302);

    const after = (await auth.compose(["logs", "--no-log-prefix", "oauth2-proxy"])).output;
    expect(after).toBe(before);
    for (const name of await auth.identity()) expect(after).not.toContain(name);
  }, 60000);

  // The mock only: its access tokens can be made to outlast a renewal that fails.
  test.if(provider === MOCK)("a silent provider delays each request a little, and ends the sign-in only when the access token expires", async () => {
    const client = auth.client();
    const LIFE = 45;
    await auth.setAccessTokenLife(LIFE);
    await client.signIn();
    const signedIn = Date.now();
    const restore = await auth.silenceProvider();
    try {
      const ask = async () => {
        const started = Date.now();
        const { status } = await client.request("/channels.json", { signal: AbortSignal.timeout(60000) });
        return { status, seconds: (Date.now() - started) / 1000 };
      };
      // Past OAUTH2_PROXY_COOKIE_REFRESH, so each request first tries a renewal.
      await Bun.sleep(9000);
      // This one may find a connection from the sign-in still open, which takes
      // longer to give up than a new one.
      const first = await ask();
      expect(first.status).toBe(200);
      expect(first.seconds).toBeLessThan(25);
      const second = await ask();
      expect(second.status).toBe(200);
      expect(second.seconds).toBeGreaterThan(1);
      expect(second.seconds).toBeLessThan(12);

      await Bun.sleep(Math.max(0, signedIn + LIFE * 1000 + 500 - Date.now()));
      const ended = await ask();
      expect(ended.status).toBe(401);
      expect(ended.seconds).toBeLessThan(12);
    } finally {
      await restore();
      await auth.setAccessTokenLife(ACCESS_TOKEN_LIFE / 1000);
    }
  }, 120000);

  test("the media server is never told who the Interpreter is", async () => {
    const client = auth.client();
    await client.signIn();
    const marker = `probe-${Date.now()}`;
    const staleAuth = { headers: { Authorization: `Basic ${btoa("interpreter:stale-fallback-secret")}` } };
    await client.request(`/hls/${CHANNEL}/index.m3u8?${marker}`, staleAuth);
    await client.request(`/${CHANNEL}/whip/${marker}`, { method: "DELETE", ...staleAuth });

    // The overlay puts the media server's log at the level that shows each
    // request it receives, with its headers.
    let seen: string[] = [];
    await pollUntil(10, async () => {
      const { output } = await auth.compose(["logs", "--no-log-prefix", "mediamtx"]);
      seen = output.split(/(?=\d{4}\/\d{2}\/\d{2} )/).filter((entry) => entry.includes("[c->s]") && entry.includes(marker));
      return seen.length >= 2;
    });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const request of seen) {
      expect(request).toMatch(/X-Forwarded-For/i); // so the headers are really there
      expect(request).not.toMatch(/X-Forwarded-(User|Email|Groups|Preferred-Username|Access-Token)|X-Auth-Request|GAP-|Authorization:|_oauth2_proxy/i);
      for (const name of await auth.identity()) expect(request).not.toContain(name);
    }
  }, 30000);

  test("the internal site and oauth2-proxy are published nowhere", async () => {
    expect(await auth.composePort("caddy", 8081)).toBe("");
    expect(await auth.composePort("oauth2-proxy", 4180)).toBe("");
  });

  test("the Listen Page needs no sign-in, sets no session cookie, and serves a Live Channel", async () => {
    await auth.startTestTone(TONE_ROLE, CHANNEL, 60);
    expect(await pollUntil(40, () => servedPlaylist(`${auth.listenUrl}/hls/${AAC}/index.m3u8`))).toBe(true);
    for (const path of ["/", "/channels.json", "/branding.json", `/hls/${CHANNEL}/index.m3u8`, `/hls/${AAC}/index.m3u8`]) {
      const res = await fetch(auth.listenUrl + path, { redirect: "manual" });
      expect([path, res.headers.get("set-cookie") ?? ""]).toEqual([path, expect.not.stringContaining("_oauth2_proxy")]);
      expect([path, res.headers.get("location") ?? ""]).toEqual([path, expect.not.stringContaining("authorize")]);
      expect([path, (await fetchWithTimeout(auth.listenUrl + path, 5000))?.status]).toEqual([path, 200]);
    }
    // The Listen origin has no sign-in to start.
    expect((await fetchWithTimeout(`${auth.listenUrl}/oauth2/start`, 5000))?.status).toBe(404);
    await auth.removeContainer(auth.containerName(TONE_ROLE));
  }, 90000);

  // Only a real Authentik has pages of its own.
  async function opensBroadcastPage(client: CookieClient): Promise<string[]> {
    const toProvider = await client.request("/");
    expect(toProvider.status).toBe(302);
    const { address, asked } = await passAuthentik(client, toProvider.headers.get("location")!);
    expect((await client.request(address)).status).toBe(302);
    expect((await client.request("/")).status).toBe(200);
    return asked;
  }

  test.if(provider === AUTHENTIK)("Authentik's own pages ask for a name and a password and never for consent, and ask nothing of a person already signed in to Authentik", async () => {
    const client = auth.client();
    expect(await opensBroadcastPage(client)).toEqual(["ak-stage-identification", "ak-stage-password"]);
    client.broadcastCookies.clear();
    expect(await opensBroadcastPage(client)).toEqual([]);
  }, 30000);
});

// --- the emergency fallback password (issue #53, ADR 0008) -----------------
//
// A sign-in stack of its own, switched by the script Staff run. The script gets
// its own copy of test/test.env, so it never touches a checkout's .env.

describe("the Broadcast Page's fallback password", () => {
  let scratch: string;
  let envFile: string;
  let auth: SignInStack;
  let password = "";
  let formerPassword = "";

  async function fallback(command: string): Promise<{ stdout: string; stderr: string; status: number }> {
    // An exported value would win over the environment file in Docker Compose.
    // The script must not let it.
    const env = composeEnv({ BROADCAST_AUTH: "none", BROADCAST_FALLBACK_HASH: "" });
    const result = await runStreams("bash", ["scripts/broadcast-fallback.sh", command, ...auth.composeArgs.slice(1)], env);
    // The script recreated Caddy, so Docker published it on new ports.
    if (command !== "status" && result.status === 0) await auth.resolvePorts();
    return result;
  }

  // Turns the fallback on and returns the password, read as Staff read it.
  async function turnOn(): Promise<string> {
    const { stdout, stderr, status } = await fallback("on");
    expect([status, status === 0 ? "" : stderr]).toEqual([0, ""]);
    expect(stdout).toMatch(/^Username: interpreter$/m);
    const printed = stdout.match(/^Password: (\S+)$/m)?.[1] ?? "";
    expect(printed.length).toBeGreaterThanOrEqual(16);
    expect((stdout + stderr).split(printed).length - 1).toBe(1);
    return printed;
  }

  function withPassword(secret: string, init: RequestInit = {}): RequestInit {
    return { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Basic ${btoa(`interpreter:${secret}`)}` } };
  }

  const statusWith = async (secret: string, path = "/") => (await auth.client().request(path, withPassword(secret))).status;
  const envLines = (key: string) => readFileSync(envFile, "utf8").split("\n").filter((line) => line.startsWith(`${key}=`));

  beforeAll(async () => {
    scratch = mkdtempSync(`${tmpdir()}/mediastreaming-fallback-`);
    envFile = `${scratch}/.env`;
    writeFileSync(envFile, readFileSync(`${ROOT}/test/test.env`));
    chmodSync(envFile, 0o600);
    auth = new SignInStack(MOCK, { composeFiles: AUTH_COMPOSE_FILES.map((arg) => (arg === "test/test.env" ? envFile : arg)) });
    await auth.up();
    await auth.startProvider();
  }, 150000);

  afterAll(async () => {
    // First the stack: Compose reads the environment file to remove it.
    await auth.down();
    rmSync(scratch, { recursive: true, force: true });
  }, 60000);

  test("status says oauth2 before anybody turns the fallback on", async () => {
    expect(await fallback("status")).toMatchObject({ stdout: "oauth2\n", status: 0 });
  }, 30000);

  test("on works while the provider and oauth2-proxy are down, and keeps only a bcrypt hash", async () => {
    expect((await auth.compose(["stop", "mock-oidc", "oauth2-proxy"])).status).toBe(0);
    password = await turnOn();

    expect(envLines("BROADCAST_AUTH")).toEqual(["BROADCAST_AUTH=password"]);
    expect(envLines("BROADCAST_FALLBACK_HASH")).toEqual([expect.stringMatching(/^BROADCAST_FALLBACK_HASH='\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}'$/)]);
    const written = readFileSync(envFile, "utf8");
    expect(written).not.toContain(password);
    // Every other line is as it was, and the file is still private.
    expect(written).toStartWith(readFileSync(`${ROOT}/test/test.env`, "utf8"));
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    // Only Caddy was started.
    expect((await docker(["inspect", "-f", "{{.State.Running}}", auth.serviceContainer("oauth2-proxy"), auth.serviceContainer("mock-oidc")])).output).toBe("false\nfalse\n");
  }, 90000);

  test("without the password every route is 401 Basic, never a redirect to the provider", async () => {
    for (const path of ["/", "/channels.json", `/hls/${CHANNEL}/index.m3u8`, `/${CHANNEL}/whip`, "/oauth2/start"]) {
      const res = await auth.client().request(path);
      expect([path, res.status, res.headers.get("location")]).toEqual([path, 401, null]);
      expect(res.headers.get("www-authenticate")).toStartWith("Basic");
    }
    expect(await statusWith("not-the-password")).toBe(401);
  }, 30000);

  test("with the password the page opens and a Live Channel's playlist is served", async () => {
    const page = await auth.client().request("/", withPassword(password));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/assets/broadcast");
    expect(await statusWith(password, "/channels.json")).toBe(200);

    await auth.startTestTone(TONE_ROLE, CHANNEL, 60);
    const client = auth.client();
    const live = await pollUntil(40, async () => {
      const res = await client.request(`/hls/${CHANNEL}/index.m3u8`, withPassword(password));
      const next = res.headers.get("location");
      return (next ? await client.request(next, withPassword(password)) : res).status === 200;
    });
    await auth.removeContainer(auth.containerName(TONE_ROLE));
    expect(live).toBe(true);
  }, 90000);

  test("with the password WHIP starts and ends a session, and the media server never sees the password", async () => {
    // What a browser offers for one audio track. The media server answers 201
    // before any media flows.
    const offer = [
      "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0",
      "a=ice-ufrag:abcd", "a=ice-pwd:abcdefghijklmnopqrstuvwx", "a=ice-options:trickle",
      `a=fingerprint:sha-256 ${Array(32).fill("AB").join(":")}`,
      "a=setup:actpass", "a=mid:0", "a=sendonly", "a=msid:- audio", "a=rtcp-mux",
      "a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10;useinbandfec=1", "a=ssrc:1 cname:test", "",
    ].join("\r\n");
    const client = auth.client();
    const started = await client.request("/japanese/whip", withPassword(password, { method: "POST", headers: { "Content-Type": "application/sdp" }, body: offer }));
    expect(started.status).toBe(201);
    const session = started.headers.get("location")!;
    expect(session).toStartWith("/japanese/whip/");
    const candidate = "a=ice-ufrag:abcd\r\na=ice-pwd:abcdefghijklmnopqrstuvwx\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=end-of-candidates\r\n";
    const patched = await client.request(session, withPassword(password, { method: "PATCH", headers: { "Content-Type": "application/trickle-ice-sdpfrag", "If-Match": "*" }, body: candidate }));
    expect(patched.status).toBe(204);
    expect((await client.request(session, withPassword(password, { method: "DELETE" }))).status).toBe(200);

    const { output } = await auth.compose(["logs", "--no-log-prefix", "mediamtx"]);
    expect(output).toContain("POST /japanese/whip"); // so the requests are really in this log
    expect(output).not.toMatch(/Authorization:/i);
    expect(output).not.toContain(btoa(`interpreter:${password}`));
  }, 30000);

  test("the Listen Page needs no password while the fallback is on", async () => {
    for (const path of ["/", "/channels.json", "/branding.json"]) {
      expect([path, (await fetchWithTimeout(auth.listenUrl + path, 5000))?.status]).toEqual([path, 200]);
    }
  });

  test("status says password, and nothing else", async () => {
    const { stdout, stderr, status } = await fallback("status");
    expect([stdout, status]).toEqual(["password\n", 0]);
    expect(stderr).not.toContain(password);
    expect(stderr).not.toContain("$2");
  }, 30000);

  test("on again makes a new password, and the previous one stops", async () => {
    formerPassword = password;
    password = await turnOn();
    expect(password).not.toBe(formerPassword);
    expect(envLines("BROADCAST_AUTH").length).toBe(1);
    expect(envLines("BROADCAST_FALLBACK_HASH").length).toBe(1);
    expect(await statusWith(formerPassword)).toBe(401);
    expect(await statusWith(password)).toBe(200);
  }, 90000);

  test("off removes the hash and brings the provider's sign-in back, and the password stops", async () => {
    const { stdout, stderr, status } = await fallback("off");
    expect([status, status === 0 ? "" : stderr]).toEqual([0, ""]);
    expect(stdout + stderr).not.toContain("$2");
    expect(envLines("BROADCAST_AUTH")).toEqual(["BROADCAST_AUTH=oauth2"]);
    expect(envLines("BROADCAST_FALLBACK_HASH")).toEqual(["BROADCAST_FALLBACK_HASH="]);
    expect((await fallback("status")).stdout).toBe("oauth2\n");

    // oauth2-proxy is still down: closed, not open.
    expect(await statusWith(password)).toBe(502);
    await auth.upServices(["--no-deps", "oauth2-proxy"]);
    await auth.startProvider();
    const res = await auth.client().request("/", withPassword(password));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toStartWith(`${PROVIDER_ORIGIN}/authorize`);
    expect((await fetchWithTimeout(`${auth.listenUrl}/`, 5000))?.status).toBe(200);
  }, 150000);

  // Last, because it leaves the stack with no working Caddy.
  test.each([
    ["empty", "BROADCAST_FALLBACK_HASH=\n"],
    ["missing", ""],
  ])("password mode with the hash %s never serves the Broadcast Page", async (_, line) => {
    writeFileSync(envFile, `${readFileSync(`${ROOT}/test/test.env`, "utf8")}BROADCAST_AUTH=password\n${line}`);
    await auth.compose(["up", "-d", "--no-deps", "--force-recreate", "caddy"]);
    // Caddy refuses its configuration, for this reason and no other.
    const refused = await pollUntil(20, async () => (await auth.compose(["logs", "--no-log-prefix", "caddy"])).output.includes("auth-password.caddy"));
    expect(refused).toBe(true);
    for (let attempt = 0; attempt < 5; attempt++) {
      // Docker publishes a new port each time it restarts Caddy, and none between.
      const port = (await auth.composePort("caddy", 8443)).match(/:([1-9]\d*)$/)?.[1];
      if (port) expect(await broadcastStatus("/", `https://127.0.0.1:${port}`)).toBe(0);
      await Bun.sleep(500);
    }
    const { stdout, status } = await fallback("status");
    expect([stdout, status]).toEqual(["", 1]);
  }, 60000);
});
