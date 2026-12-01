// Configuration tests.
//
// MediaMTX exits immediately on a bad config and logs exactly which listeners
// came up, so running the server against the config file is both the lint and
// the assertion that the intended listeners exist. This is the check CLAUDE.md
// already documents, with assertions around it.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { docker, mediamtxImage, ROOT } from "./helpers";

const CONTAINER = "mediastreaming-config-test";

let log: string;
let ffmpeg: string;

beforeAll(async () => {
  const image = mediamtxImage();
  console.log(`== validating mediamtx.yml against ${image}`);

  // The server runs until killed, so give it a moment and then stop it. A bad
  // config exits on its own well inside that window.
  const proc = Bun.spawn(
    ["docker", "run", "--rm", "--name", CONTAINER, "-v", `${ROOT}/mediamtx.yml:/mediamtx.yml:ro`, image],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );

  await new Promise((resolve) => setTimeout(resolve, 4000));
  await docker(["stop", "-t", "1", CONTAINER]);

  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  log = stdout + stderr;

  console.log(
    log
      .split("\n")
      .map((line) => `     | ${line}`)
      .join("\n"),
  );

  console.log("\n== checking the media server can run a transcode");

  const result = await docker([
    "run",
    "--rm",
    "--entrypoint",
    "sh",
    image,
    "-c",
    'ffmpeg -hide_banner -decoders 2>/dev/null | grep -w libopus; ffmpeg -hide_banner -encoders 2>/dev/null | grep -w aac',
  ]);
  ffmpeg = result.output;
}, 30000);

afterAll(async () => {
  await docker(["rm", "-f", CONTAINER]);
});

test("the configuration loads", () => {
  expect(log).toContain("configuration loaded from /mediamtx.yml");
});

test("the HLS listener comes up, so Listeners can play", () => {
  expect(log).toContain("[HLS] started with listener");
});

test("the WebRTC listeners come up, so Interpreters can publish", () => {
  expect(log).toContain("[WebRTC] started with listeners");
});

test("the internal RTSP listener comes up, so the transcode has an input", () => {
  expect(log).toContain("[RTSP] started with listeners on :8554 (TCP/RTSP)");
});

// RTSP is restricted to TCP. Its UDP transport would open an RTP and an RTCP
// listener as well, for a reader that runs inside this same container.
test("RTSP opens no UDP listeners", () => {
  expect(log).not.toContain("(UDP/RTP)");
});

test("RTSP opens no RTCP listener", () => {
  expect(log).not.toContain("(UDP/RTCP)");
});

// The transcode runs inside MediaMTX, so ffmpeg must be on its PATH, and must
// be able to decode what Interpreters publish and encode what iPhones play.
test("the image carries an ffmpeg that decodes Opus", () => {
  expect(ffmpeg).toContain("libopus");
});

test("the image carries an ffmpeg that encodes AAC", () => {
  expect(ffmpeg).toContain("aac");
});
