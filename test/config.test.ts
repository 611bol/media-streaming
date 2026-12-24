// Configuration tests.
//
// MediaMTX exits immediately on a bad config and logs exactly which listeners
// came up, so running the server against the config file is both the lint and
// the assertion that the intended listeners exist. This is the check CLAUDE.md
// already documents, with assertions around it.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { COMPOSE_ARGS, docker, ensureTestCaddyImage, mediamtxImage, ROOT, run, testCaddyImage } from "./helpers";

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

// --- Deployment settings (.env) -------------------------------------------
//
// What a maintainer sees: a complete .env starts the stack, and an incomplete
// one stops Docker Compose with a message that names the missing key. These
// tests run `docker compose config`, which interpolates without starting
// anything. They use an explicit --env-file, so a real .env in the checkout
// never changes the result.

const REQUIRED_KEYS = ["BROADCAST_HOST", "CF_API_TOKEN", "ACME_EMAIL", "LAN_IP"];

const KEYS_FROM_ENV_FILE = [...REQUIRED_KEYS, "LISTEN_PORT", "BROADCAST_PORT"];
const OVERLAY_KEYS = ["TEST_CADDY_IMAGE"];

// Compose lets the shell override an env file, so a maintainer's exported
// LAN_IP or TEST_CADDY_IMAGE must not decide these tests.
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !KEYS_FROM_ENV_FILE.includes(key) && !OVERLAY_KEYS.includes(key)) env[key] = value;
  }
  return env;
}

async function composeConfig(
  envFile: string,
  files: string[] = ["docker-compose.yml"],
  extraEnv: Record<string, string> = {},
) {
  const args = ["compose", "--env-file", envFile, ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"];
  const proc = Bun.spawn(["docker", ...args], {
    cwd: ROOT,
    env: { ...cleanEnv(), ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const status = await proc.exited;
  return { status, stdout, stderr, json: status === 0 ? JSON.parse(stdout) : undefined };
}

function envFileWithout(missing?: string, extra: string[] = []): string {
  const lines = readFileSync(`${ROOT}/.env.example`, "utf8")
    .split("\n")
    .filter((line) => !(missing && line.startsWith(`${missing}=`)));
  const dir = mkdtempSync(`${tmpdir()}/envtest-`);
  const path = `${dir}/env`;
  writeFileSync(path, [...lines, ...extra].join("\n"));
  return path;
}

test(".env.example lists every deployment key", () => {
  const text = readFileSync(`${ROOT}/.env.example`, "utf8");
  for (const key of KEYS_FROM_ENV_FILE) expect(text).toContain(`${key}=`);
});

test("a complete .env starts the stack's configuration", async () => {
  const result = await composeConfig(envFileWithout());
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

for (const key of REQUIRED_KEYS) {
  test(`Compose refuses to start without ${key}, and names it`, async () => {
    const result = await composeConfig(envFileWithout(key));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(key);
  });

  test(`Compose refuses an empty ${key}, and names it`, async () => {
    const result = await composeConfig(envFileWithout(key, [`${key}=`]));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(key);
  });
}

test("the host ports come from .env and the container ports stay fixed", async () => {
  const result = await composeConfig(envFileWithout(undefined, ["LISTEN_PORT=9090", "BROADCAST_PORT=9443"]));
  const ports = result.json.services.caddy.ports.map((p: { published: string; target: number }) => [p.published, p.target]);
  expect(ports).toContainEqual(["9090", 8080]);
  expect(ports).toContainEqual(["9443", 8443]);
});

test("the host ports default to 8080 and 8443", async () => {
  const result = await composeConfig(envFileWithout());
  const ports = result.json.services.caddy.ports.map((p: { published: string; target: number }) => [p.published, p.target]);
  expect(ports).toContainEqual(["8080", 8080]);
  expect(ports).toContainEqual(["8443", 8443]);
});

test("the media server advertises the LAN_IP from .env", async () => {
  const result = await composeConfig(envFileWithout("LAN_IP", ["LAN_IP=10.1.2.3"]));
  expect(result.json.services.mediamtx.environment.MTX_WEBRTCADDITIONALHOSTS).toBe("10.1.2.3");
});

test("the Caddy container receives the hostname, the email and the token", async () => {
  const result = await composeConfig(
    envFileWithout(undefined, ["BROADCAST_HOST=interpret.example.org", "ACME_EMAIL=ops@example.org", "CF_API_TOKEN=tok"]),
  );
  const env = result.json.services.caddy.environment;
  expect(env.BROADCAST_HOST).toBe("interpret.example.org");
  expect(env.ACME_EMAIL).toBe("ops@example.org");
  expect(env.CF_API_TOKEN).toBe("tok");
});

test("the test stack keeps its own ports and takes no production value", async () => {
  const result = await composeConfig("test/test.env", ["docker-compose.yml", "test/docker-compose.test.yml"]);
  expect(result.status).toBe(0);
  const caddy = result.json.services.caddy;
  const ports = caddy.ports.map((p: { published: string; target: number }) => [p.published, p.target]);
  expect(ports).toEqual([
    ["18080", 8080],
    ["18443", 8443],
  ]);
  // Empty hostname: the test site answers on any name, with the self-signed certificate.
  expect(caddy.environment.BROADCAST_HOST).toBe("");
  expect(result.json.services.mediamtx.environment.MTX_WEBRTCADDITIONALHOSTS).toBe("");
});

test("production Compose keeps media-streaming-caddy:cloudflare", async () => {
  const result = await composeConfig(envFileWithout());
  expect(result.status).toBe(0);
  expect(result.json.services.caddy.image).toBe("media-streaming-caddy:cloudflare");
});

test("the test overlay defaults Caddy to a test-only image tag", async () => {
  const result = await composeConfig("test/test.env", ["docker-compose.yml", "test/docker-compose.test.yml"]);
  expect(result.status).toBe(0);
  expect(result.json.services.caddy.image).toBe("media-streaming-caddy:test");
});

test("the test overlay accepts an explicit TEST_CADDY_IMAGE override", async () => {
  const override = "media-streaming-caddy:test-0123456789ab";
  const result = await composeConfig(
    "test/test.env",
    ["docker-compose.yml", "test/docker-compose.test.yml"],
    { TEST_CADDY_IMAGE: override },
  );
  expect(result.status).toBe(0);
  expect(result.json.services.caddy.image).toBe(override);
});

test("testCaddyImage derives a deterministic content-hashed tag shared across identical worktrees", () => {
  const copyA = mkdtempSync(`${tmpdir()}/caddy-ctx-a-`);
  const copyB = mkdtempSync(`${tmpdir()}/caddy-ctx-b-`);
  try {
    cpSync(`${ROOT}/caddy`, copyA, { recursive: true });
    cpSync(`${ROOT}/caddy`, copyB, { recursive: true });
    const repoTag = testCaddyImage();
    expect(repoTag).toMatch(/^media-streaming-caddy:test-[0-9a-f]{12}$/);
    expect(testCaddyImage(copyA)).toBe(repoTag);
    expect(testCaddyImage(copyB)).toBe(repoTag);
  } finally {
    rmSync(copyA, { recursive: true, force: true });
    rmSync(copyB, { recursive: true, force: true });
  }
});

test("modifying or adding files in the Caddy build context produces a distinct image tag", () => {
  const unmodified = mkdtempSync(`${tmpdir()}/caddy-ctx-base-`);
  const modifiedDockerfile = mkdtempSync(`${tmpdir()}/caddy-ctx-mod-`);
  const extraNestedFile = mkdtempSync(`${tmpdir()}/caddy-ctx-extra-`);
  try {
    cpSync(`${ROOT}/caddy`, unmodified, { recursive: true });
    cpSync(`${ROOT}/caddy`, modifiedDockerfile, { recursive: true });
    cpSync(`${ROOT}/caddy`, extraNestedFile, { recursive: true });

    const baseTag = testCaddyImage(unmodified);
    writeFileSync(
      `${modifiedDockerfile}/Dockerfile`,
      `${readFileSync(`${modifiedDockerfile}/Dockerfile`, "utf8")}\n# extra module\n`,
    );
    mkdirSync(`${extraNestedFile}/sub`, { recursive: true });
    writeFileSync(`${extraNestedFile}/sub/note.txt`, "branch-only file\n");

    const modTag = testCaddyImage(modifiedDockerfile);
    const extraTag = testCaddyImage(extraNestedFile);
    expect(modTag).toMatch(/^media-streaming-caddy:test-[0-9a-f]{12}$/);
    expect(extraTag).toMatch(/^media-streaming-caddy:test-[0-9a-f]{12}$/);
    expect(modTag).not.toBe(baseTag);
    expect(extraTag).not.toBe(baseTag);
    expect(extraTag).not.toBe(modTag);
  } finally {
    rmSync(unmodified, { recursive: true, force: true });
    rmSync(modifiedDockerfile, { recursive: true, force: true });
    rmSync(extraNestedFile, { recursive: true, force: true });
  }
});

test("ensureTestCaddyImage skips rebuilding when the content-hashed tag already exists locally", async () => {
  const calls: { args: string[]; env?: Record<string, string | undefined> }[] = [];
  const expectedTag = testCaddyImage();
  const result = await ensureTestCaddyImage({
    runDocker: async (args, env) => {
      calls.push({ args, env });
      return { output: "[]", status: 0 };
    },
  });
  expect(result).toEqual({ image: expectedTag, built: false });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.args).toEqual(["image", "inspect", expectedTag]);
});

test("ensureTestCaddyImage builds into TEST_CADDY_IMAGE when the tag is missing locally", async () => {
  const calls: { args: string[]; env?: Record<string, string | undefined> }[] = [];
  const expectedTag = testCaddyImage();
  const result = await ensureTestCaddyImage({
    runDocker: async (args, env) => {
      calls.push({ args, env });
      if (args[0] === "image" && args[1] === "inspect") return { output: "Error: No such image", status: 1 };
      return { output: "built ok", status: 0 };
    },
  });
  expect(result).toEqual({ image: expectedTag, built: true });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.args).toEqual(["image", "inspect", expectedTag]);
  expect(calls[1]?.args).toEqual([...COMPOSE_ARGS, "build", "caddy"]);
  expect(calls[1]?.env?.TEST_CADDY_IMAGE).toBe(expectedTag);
});

test("ensureTestCaddyImage throws when docker compose build fails", async () => {
  await expect(
    ensureTestCaddyImage({
      runDocker: async (args) => {
        if (args[0] === "image" && args[1] === "inspect") return { output: "missing", status: 1 };
        return { output: "xcaddy compile failed", status: 1 };
      },
    }),
  ).rejects.toThrow("xcaddy compile failed");
});

test(".env is ignored by git and .env.example is not", async () => {
  const ignored = await run("git", ["check-ignore", ".env"]);
  expect(ignored.status).toBe(0);
  const example = await run("git", ["check-ignore", ".env.example"]);
  expect(example.status).not.toBe(0);
});
