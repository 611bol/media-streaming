// Configuration tests.
//
// MediaMTX exits immediately on a bad config and logs exactly which listeners
// came up, so running the server against the config file is both the lint and
// the assertion that the intended listeners exist. This is the check CLAUDE.md
// already documents, with assertions around it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTH_COMPOSE_FILES,
  AUTHENTIK_COMPOSE_FILES,
  COMPOSE_FILES,
  composeEnv,
  createTestStack,
  docker,
  dockerStreams,
  ensureTestCaddyImage,
  isNotFoundError,
  mediamtxImage,
  parsePublishedPort,
  removeAndUnregisterContainer,
  ROOT,
  run,
  TEST_LABEL_KEY,
  TEST_OWNER_PID_LABEL,
  TEST_WORKTREE_LABEL,
  testCaddyImage,
  testLabelArgs,
  testLabels,
  uniqueContainerName,
  withRegisteredContainer,
  withWorktreeLock,
  worktreeHash,
} from "./helpers";

const CONTAINER = uniqueContainerName("config-mediamtx");
const FFMPEG_CONTAINER = uniqueContainerName("config-ffmpeg");

let log: string;
let ffmpeg: string;

beforeAll(async () => {
  const image = mediamtxImage();
  console.log(`== validating mediamtx.yml against ${image}`);

  // The server runs until killed, so give it a moment and then stop it. A bad
  // config exits on its own well inside that window.
  await withRegisteredContainer(
    CONTAINER,
    async () => {
      const proc = Bun.spawn(
        [
          "docker",
          "run",
          "--rm",
          "--name",
          CONTAINER,
          ...testLabelArgs(),
          "-v",
          `${ROOT}/mediamtx.yml:/mediamtx.yml:ro`,
          image,
        ],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );

      await new Promise((resolve) => setTimeout(resolve, 4000));
      await docker(["stop", "-t", "1", CONTAINER]);

      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      await proc.exited;
      log = stdout + stderr;
    },
    { removeOnExit: true },
  );

  console.log(
    log
      .split("\n")
      .map((line) => `     | ${line}`)
      .join("\n"),
  );

  console.log("\n== checking the media server can run a transcode");

  await withRegisteredContainer(
    FFMPEG_CONTAINER,
    async () => {
      const result = await docker([
        "run",
        "--rm",
        "--name",
        FFMPEG_CONTAINER,
        ...testLabelArgs(),
        "--entrypoint",
        "sh",
        image,
        "-c",
        'ffmpeg -hide_banner -decoders 2>/dev/null | grep -w libopus; ffmpeg -hide_banner -encoders 2>/dev/null | grep -w aac',
      ]);
      ffmpeg = result.output;
    },
    { removeOnExit: true },
  );
}, 30000);

afterAll(async () => {
  await Promise.all([
    removeAndUnregisterContainer(CONTAINER),
    removeAndUnregisterContainer(FFMPEG_CONTAINER),
  ]);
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

const REQUIRED_KEYS = [
  "BROADCAST_HOST",
  "CF_API_TOKEN",
  "ACME_EMAIL",
  "LAN_IP",
  "OIDC_ISSUER_URL",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "OIDC_COOKIE_SECRET",
];

const KEYS_FROM_ENV_FILE = [...REQUIRED_KEYS, "LISTEN_PORT", "BROADCAST_PORT", "BROADCAST_AUTH", "BROADCAST_FALLBACK_HASH"];
const OVERLAY_KEYS = [
  "TEST_CADDY_IMAGE",
  "TEST_LISTEN_BIND",
  "TEST_BROADCAST_BIND",
  "TEST_MOCK_OIDC_BIND",
  "TEST_AUTHENTIK_BIND",
  "AUTHENTIK_TEST",
  "AUTHENTIK_PORT",
  "AUTHENTIK_BASE_URL",
  "TEST_WORKTREE",
  "TEST_OWNER_PID",
  "TEST_BRANDING_DIR",
];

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

test("production Compose publishes neither Caddy :8081 nor oauth2-proxy", async () => {
  const result = await composeConfig(envFileWithout());
  const targets = result.json.services.caddy.ports.map((p: { target: number }) => p.target).sort((a: number, b: number) => a - b);
  expect(targets).toEqual([8080, 8443]);
  expect(result.json.services["oauth2-proxy"].ports).toBeUndefined();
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

test("the test overlay drops fixed container names so Compose auto-names per project", async () => {
  const result = await composeConfig("test/test.env", ["docker-compose.yml", "test/docker-compose.test.yml"]);
  expect(result.status).toBe(0);
  for (const service of ["web-build", "mediamtx", "caddy", "oauth2-proxy"]) {
    expect(result.json.services[service].container_name).toBeUndefined();
  }
});

test("the test overlay mounts the host worktree read-only for web-build so compiled locales never write back into the checkout", async () => {
  const result = await composeConfig("test/test.env", ["docker-compose.yml", "test/docker-compose.test.yml"]);
  expect(result.status).toBe(0);
  const webBuild = result.json.services["web-build"];
  const bindMounts = (webBuild.volumes as Array<{ type: string; read_only?: boolean; target: string }>).filter(
    (v) => v.type === "bind",
  );
  expect(bindMounts.length).toBeGreaterThanOrEqual(1);
  for (const mount of bindMounts) {
    expect(mount.read_only).toBe(true);
  }
  expect(webBuild.working_dir).not.toBe("/src");
});

test("the test overlay accepts ephemeral loopback host port overrides", async () => {
  const result = await composeConfig(
    "test/test.env",
    ["docker-compose.yml", "test/docker-compose.test.yml"],
    {
      TEST_LISTEN_BIND: "127.0.0.1:0",
      TEST_BROADCAST_BIND: "127.0.0.1:0",
    },
  );
  expect(result.status).toBe(0);
  const ports = result.json.services.caddy.ports.map(
    (p: { host_ip?: string; published?: string; target: number }) => [p.host_ip, p.published, p.target],
  );
  expect(ports).toEqual([
    ["127.0.0.1", "0", 8080],
    ["127.0.0.1", "0", 8443],
  ]);
});

test("the test overlay labels every service for test identification, with empty owner PID by default", async () => {
  const manual = await composeConfig("test/test.env", ["docker-compose.yml", "test/docker-compose.test.yml"]);
  expect(manual.status).toBe(0);
  for (const service of ["web-build", "mediamtx", "caddy", "oauth2-proxy"]) {
    expect(manual.json.services[service].labels).toEqual({
      "mediastreaming.test": "true",
      "mediastreaming.test.worktree": "",
      "mediastreaming.test.pid": "",
    });
  }

  const automated = await composeConfig(
    "test/test.env",
    ["docker-compose.yml", "test/docker-compose.test.yml"],
    {
      TEST_WORKTREE: "/tmp/example-worktree",
      TEST_OWNER_PID: "42424",
    },
  );
  expect(automated.status).toBe(0);
  for (const service of ["web-build", "mediamtx", "caddy", "oauth2-proxy"]) {
    expect(automated.json.services[service].labels).toEqual({
      "mediastreaming.test": "true",
      "mediastreaming.test.worktree": "/tmp/example-worktree",
      "mediastreaming.test.pid": "42424",
    });
  }
});

// Everything a stack runs must carry the test labels, or the reaper and
// `bun run test:clean` leave it behind, or refuse the whole project as mixed.
describe.each([
  { name: "no sign-in", files: COMPOSE_FILES, published: { caddy: [8080, 8443] } },
  { name: "the mock provider", files: AUTH_COMPOSE_FILES, published: { caddy: [8080, 8443], "mock-oidc": [9000] } },
  { name: "Authentik", files: AUTHENTIK_COMPOSE_FILES, published: { authentik: [9000], caddy: [8080, 8443], "mock-oidc": [9000] } },
])("an automated stack with $name", ({ files, published }) => {
  type Service = { container_name?: string; labels?: object; ports?: { host_ip?: string; published?: string; target: number }[] };
  type Labeled = Record<string, { name?: string; labels?: object }>;
  let config: { name: string; services: Record<string, Service>; networks: Labeled; volumes: Labeled };

  beforeAll(async () => {
    const { stdout, stderr, status } = await dockerStreams(["compose", ...files, "config", "--format", "json"], composeEnv());
    if (status !== 0) throw new Error(stderr);
    config = JSON.parse(stdout);
  });

  test("labels every service, network and volume", () => {
    for (const [name, { labels }] of Object.entries({ ...config.services, ...config.networks, ...config.volumes })) {
      expect([name, labels]).toEqual([name, testLabels()]);
    }
  });

  test("names no container, network or volume fixedly, and publishes ephemeral loopback ports only", () => {
    const seen: Record<string, number[]> = {};
    for (const [name, service] of Object.entries(config.services)) {
      expect([name, service.container_name]).toEqual([name, undefined]);
      for (const port of service.ports ?? []) {
        expect([name, port.host_ip, port.published]).toEqual([name, "127.0.0.1", "0"]);
        (seen[name] ??= []).push(port.target);
      }
    }
    for (const [key, entry] of Object.entries({ ...config.networks, ...config.volumes })) {
      expect([key, entry.name]).toEqual([key, `${config.name}_${key}`]);
    }
    expect(seen as object).toEqual(published);
  });

  test("uses the content-hashed Caddy image", () => {
    expect((config.services.caddy as { image?: string }).image).toBe(testCaddyImage());
  });
});

test("the sandbox is not a test resource, so test:clean leaves it up, and it has its own project and port", async () => {
  const { json } = await composeConfig("test/test.env", ["test/docker-compose.authentik.yml"]);
  expect(json.name).toBe("mediastreaming-sandbox");
  for (const { labels } of [...Object.values<any>(json.services), ...Object.values<any>(json.volumes)]) {
    expect(labels[TEST_LABEL_KEY]).toBe("false");
  }
  expect(json.services.authentik.ports).toMatchObject([{ host_ip: "127.0.0.1", published: "19010", target: 9000 }]);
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
  expect(calls[1]?.args).toEqual(["compose", ...COMPOSE_FILES, "build", "caddy"]);
  expect(calls[1]?.env?.TEST_CADDY_IMAGE).toBe(expectedTag);
});

test("createTestStack gives each stack an isolated project name, network, and ephemeral Compose env", () => {
  const first = createTestStack();
  const second = createTestStack();
  expect(first.project).toMatch(/^ms-test-[0-9a-f]{8}-\d+-\d+$/);
  expect(second.project).toMatch(/^ms-test-[0-9a-f]{8}-\d+-\d+$/);
  expect(first.project).not.toBe(second.project);
  expect(first.network).toBe(`${first.project}_default`);
  expect(second.network).toBe(`${second.project}_default`);
  expect(first.composeArgs).toEqual(["compose", "-p", first.project, ...COMPOSE_FILES]);

  const env = composeEnv();
  expect(env.TEST_LISTEN_BIND).toBe("127.0.0.1:0");
  expect(env.TEST_BROADCAST_BIND).toBe("127.0.0.1:0");
  expect(env.TEST_WORKTREE).toBe(ROOT);
  expect(env.TEST_OWNER_PID).toBe(String(process.pid));
  expect(env.TEST_CADDY_IMAGE).toBe(testCaddyImage());
});

test("testLabels and testLabelArgs carry test marker, worktree path, and owner PID", () => {
  expect(testLabels()).toEqual({
    [TEST_LABEL_KEY]: "true",
    [TEST_WORKTREE_LABEL]: ROOT,
    [TEST_OWNER_PID_LABEL]: String(process.pid),
  });
  expect(testLabelArgs({ worktree: "/tmp/wt", ownerPid: "999" })).toEqual([
    "--label",
    "mediastreaming.test=true",
    "--label",
    "mediastreaming.test.worktree=/tmp/wt",
    "--label",
    "mediastreaming.test.pid=999",
  ]);
});

test("parsePublishedPort extracts ephemeral host ports and rejects empty output", () => {
  expect(parsePublishedPort("127.0.0.1:51234\n")).toBe(51234);
  expect(parsePublishedPort("0.0.0.0:18080\n[::]:18080\n")).toBe(18080);
  expect(() => parsePublishedPort("")).toThrow();
  expect(() => parsePublishedPort("127.0.0.1:notaport")).toThrow();
});

test("TestStack resolves ephemeral ports on up, re-resolves on recreateCaddy and startService('caddy'), and tracks helper containers", async () => {
  let listenPort = 51001;
  let broadcastPort = 51002;
  const dockerCalls: { args: string[]; env?: Record<string, string | undefined> }[] = [];
  const fetchedUrls: string[] = [];

  const stack = createTestStack({
    project: "ms-test-unit-1",
    fetchWithTimeout: async (url) => {
      fetchedUrls.push(url);
      return new Response("{}", { status: 200 });
    },
    runDocker: async (args, env) => {
      dockerCalls.push({ args, env });
      return { output: "", status: 0 };
    },
    runDockerStreams: async (args, env) => {
      dockerCalls.push({ args, env });
      if (args.includes("port") && args.at(-2) === "caddy" && args.at(-1) === "8080") {
        return { stdout: `127.0.0.1:${listenPort}\n`, stderr: "", status: 0 };
      }
      if (args.includes("port") && args.at(-2) === "caddy" && args.at(-1) === "8443") {
        return { stdout: `127.0.0.1:${broadcastPort}\n`, stderr: "", status: 0 };
      }
      return { stdout: "", stderr: "", status: 0 };
    },
  });

  await stack.up();
  expect(stack.listenUrl).toBe("http://127.0.0.1:51001");
  expect(stack.broadcastUrl).toBe("https://127.0.0.1:51002");
  expect(fetchedUrls).toEqual(["http://127.0.0.1:51001/channels.json"]);

  // Recreating Caddy allocates new ephemeral ports and polls the new URL.
  listenPort = 52001;
  broadcastPort = 52002;
  await stack.recreateCaddy({ TEST_BRANDING_DIR: "/tmp/branding" });
  expect(stack.listenUrl).toBe("http://127.0.0.1:52001");
  expect(stack.broadcastUrl).toBe("https://127.0.0.1:52002");
  expect(fetchedUrls.at(-1)).toBe("http://127.0.0.1:52001/channels.json");

  // Starting Caddy after a stop also re-resolves new ephemeral ports.
  await stack.stopService("caddy", 2);
  listenPort = 53001;
  broadcastPort = 53002;
  await stack.startService("caddy");
  expect(stack.listenUrl).toBe("http://127.0.0.1:53001");
  expect(stack.broadcastUrl).toBe("https://127.0.0.1:53002");

  // Detached helper containers get stack-scoped names, labels, network, and cleanup tracking.
  const started = await stack.runContainer("tone", ["--entrypoint", "ffmpeg", "img"], {
    detach: true,
    removeOnExit: true,
    attachNetwork: true,
  });
  expect(started.name).toBe("ms-test-unit-1-tone");
  expect(stack.trackedContainers.has("ms-test-unit-1-tone")).toBe(true);
  const runCall = dockerCalls.find((c) => c.args[0] === "run");
  expect(runCall?.args).toContain("--name");
  expect(runCall?.args).toContain("ms-test-unit-1-tone");
  expect(runCall?.args).toContain("--network");
  expect(runCall?.args).toContain("ms-test-unit-1_default");
  expect(runCall?.args).toContain("mediastreaming.test=true");

  await stack.down();
  expect(stack.trackedContainers.size).toBe(0);
  expect(dockerCalls.some((c) => c.args[0] === "rm" && c.args.includes("ms-test-unit-1-tone"))).toBe(true);
  expect(dockerCalls.some((c) => c.args.includes("down") && c.args.includes("-v") && c.args.includes("--remove-orphans"))).toBe(true);
});

test("withWorktreeLock serializes concurrent critical sections on the same lock key", async () => {
  let active = 0;
  let maxActive = 0;
  const key = `unit-${process.pid}-${Date.now()}`;

  await Promise.all(
    [1, 2, 3].map(() =>
      withWorktreeLock(key, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        active -= 1;
      }),
    ),
  );

  expect(maxActive).toBe(1);
});

test("withWorktreeLock writes {pid, token}, steals only dead-PID locks, refuses to steal live locks, and verifies token before unlinking", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "ms-lock-unit-"));
  const key = "token-test";
  const lockDir = join(lockRoot, `ms-test-lock-${worktreeHash()}-${key}`);
  const ownerFile = join(lockDir, "owner.json");
  try {
    // 1. Live holder's lock is NOT stolen even if very old.
    mkdirSync(lockDir);
    writeFileSync(ownerFile, JSON.stringify({ pid: 4242, token: "live-owner" }));
    await expect(
      withWorktreeLock(key, async () => "should-not-run", 100, {
        lockRootDir: lockRoot,
        isPidAlive: (pid) => pid === 4242,
        now: () => Date.now() + 600_000,
        pollMs: 10,
      }),
    ).rejects.toThrow(/timed out/);
    expect(existsSync(lockDir)).toBe(true);

    // 2. Dead holder's lock IS reclaimed cleanly.
    let sawOwner: { pid: number; token: string } | null = null;
    await withWorktreeLock(
      key,
      async () => {
        sawOwner = JSON.parse(readFileSync(ownerFile, "utf8"));
      },
      1000,
      {
        lockRootDir: lockRoot,
        isPidAlive: () => false,
        now: () => Date.now() + 2_000,
        pollMs: 10,
      },
    );
    expect(sawOwner!.pid).toBe(process.pid);
    expect(sawOwner!.token.length).toBeGreaterThan(0);
    expect(existsSync(lockDir)).toBe(false);

    // 3. If another owner replaces the lock while we're in the critical section,
    //    our finally block checks our token and refuses to unlink the new owner's lock.
    await withWorktreeLock(
      key,
      async () => {
        writeFileSync(ownerFile, JSON.stringify({ pid: 9999, token: "someone-elses-token" }));
      },
      1000,
      { lockRootDir: lockRoot },
    );
    expect(existsSync(lockDir)).toBe(true);
    expect(JSON.parse(readFileSync(ownerFile, "utf8")).token).toBe("someone-elses-token");

    // 4. Stale `.reclaim` directory left by a crashed reclaimer is cleaned up safely.
    const reclaimDir = `${lockDir}.reclaim`;
    mkdirSync(reclaimDir);
    writeFileSync(join(reclaimDir, "owner.json"), JSON.stringify({ pid: 9998, token: "dead-reclaimer" }));
    let ranAfterStaleReclaim = false;
    await withWorktreeLock(
      key,
      async () => {
        ranAfterStaleReclaim = true;
      },
      2000,
      {
        lockRootDir: lockRoot,
        isPidAlive: () => false,
        now: () => Date.now() + 10_000,
        pollMs: 10,
      },
    );
    expect(ranAfterStaleReclaim).toBe(true);
    expect(existsSync(lockDir)).toBe(false);
    expect(existsSync(reclaimDir)).toBe(false);
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("withWorktreeLock atomically reclaims a dead-PID lock under multi-process contention with zero dual holders or errors", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "ms-lock-race-"));
  const key = "race-test";
  const lockDir = join(lockRoot, `ms-test-lock-${worktreeHash()}-${key}`);
  const ownerFile = join(lockDir, "owner.json");
  const activeFile = join(lockRoot, "active");

  const workerScript = `
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { withWorktreeLock } from "./test/worktree-lock.ts";
const lockRoot = process.env.LOCK_ROOT!;
const key = process.env.LOCK_KEY!;
const activeFile = process.env.ACTIVE_FILE!;
await withWorktreeLock(
  key,
  async () => {
    if (existsSync(activeFile)) {
      console.error("DUAL_HOLDER");
      process.exit(42);
    }
    writeFileSync(activeFile, String(process.pid));
    await new Promise((r) => setTimeout(r, 15));
    rmSync(activeFile, { force: true });
  },
  10_000,
  { lockRootDir: lockRoot, staleGraceMs: 0, pollMs: 5 },
);
`;

  try {
    // Spawn a real dead PID so `pidIsAlive` returns false genuinely.
    const dead = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
    await dead.exited;
    const deadPid = dead.pid;

    for (let trial = 0; trial < 5; trial++) {
      rmSync(lockDir, { recursive: true, force: true });
      rmSync(`${lockDir}.reclaim`, { recursive: true, force: true });
      rmSync(activeFile, { force: true });
      mkdirSync(lockDir);
      writeFileSync(ownerFile, JSON.stringify({ pid: deadPid, token: `dead-${trial}` }));

      const procs = Array.from({ length: 6 }, () =>
        Bun.spawn([process.execPath, "-e", workerScript], {
          cwd: ROOT,
          env: { ...process.env, LOCK_ROOT: lockRoot, LOCK_KEY: key, ACTIVE_FILE: activeFile },
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const results = await Promise.all(
        procs.map(async (p) => ({
          status: await p.exited,
          stderr: await new Response(p.stderr).text(),
        })),
      );
      for (const res of results) {
        expect(res.stderr).toBe("");
        expect(res.status).toBe(0);
      }
      expect(existsSync(lockDir)).toBe(false);
      expect(existsSync(`${lockDir}.reclaim`)).toBe(false);
    }
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
}, 30_000);

test("isNotFoundError matches Docker 29+ network not found messages as well as No such <resource>", () => {
  expect(isNotFoundError("Error response from daemon: network ms-test-foo_default not found", "network")).toBe(true);
  expect(isNotFoundError("Error response from daemon: No such network: ms-test-foo_default", "network")).toBe(true);
  expect(isNotFoundError("Error response from daemon: network ms-test-foo_default not found", "container")).toBe(false);
  expect(isNotFoundError("Error response from daemon: No such container: foo", "container")).toBe(true);
  expect(isNotFoundError("Error response from daemon: permission denied", "network")).toBe(false);
});

test("TestStack.resolvePorts retries transient unready Compose port output and throws last output on timeout", async () => {
  let calls = 0;
  const stack = createTestStack({
    project: "ms-test-resolve-retry",
    lifecycle: null,
    runDocker: async () => ({ output: "", status: 0 }),
    runDockerStreams: async (args) => {
      const containerPort = args[args.length - 1];
      if (containerPort === "8080") {
        calls++;
        if (calls < 3) return { stdout: "invalid IP:0\n", stderr: "", status: 0 };
        return { stdout: "127.0.0.1:41080\n", stderr: "", status: 0 };
      }
      return { stdout: "127.0.0.1:41443\n", stderr: "", status: 0 };
    },
  });

  const resolved = await stack.resolvePorts(2, 10);
  expect(resolved).toEqual({ listenPort: 41080, broadcastPort: 41443 });
  expect(calls).toBe(3);

  const failingStack = createTestStack({
    project: "ms-test-resolve-timeout",
    lifecycle: null,
    runDocker: async () => ({ output: "", status: 0 }),
    runDockerStreams: async () => ({ stdout: "invalid IP:0\n", stderr: "", status: 0 }),
  });
  await expect(failingStack.resolvePorts(0.05, 10)).rejects.toThrow("invalid IP:0");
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
