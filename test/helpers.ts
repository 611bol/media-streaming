// Shared, non-assertion test infrastructure.
//
// This is what survives the deletion of test/assert.ts and test/lib.sh: their
// actual pass/fail counters are gone, replaced by bun:test's own expect(),
// but the things they held that were never assertions in the first place —
// reading the media server's pinned image, waiting for the server to catch
// up, and the Docker Compose lifecycle every acceptance-shaped test file
// shares — still need exactly one home. See issue #26 and ADR 0007 for why
// this file exists and what it does not do.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

// The same project, overlay, container names, and moved-aside ports every
// acceptance-shaped test file (stack.test.ts, page.test.ts, page-ui.test.ts)
// shares, so a stack any one of them starts cannot be mistaken for a stack a
// volunteer left running for a service, and so the three of them cannot
// contend with each other over the same names — see CLAUDE.md's gotcha
// against `bun test --shard`/`--parallel` for this suite.
export const COMPOSE_PROJECT = "mediastreaming-test";
export const COMPOSE_NETWORK = `${COMPOSE_PROJECT}_default`;
// `--env-file` replaces the checkout's own .env, so no production value can
// reach the test stack. docker-compose.yml's required keys read test/test.env.
export const COMPOSE_ARGS = [
	"compose",
	"-p",
	COMPOSE_PROJECT,
	"--env-file",
	"test/test.env",
	"-f",
	"docker-compose.yml",
	"-f",
	"test/docker-compose.test.yml",
];
export const LISTEN = "http://localhost:18080";

export const TEST_CADDY_IMAGE_DEFAULT = "media-streaming-caddy:test";
export const TEST_CADDY_IMAGE_PREFIX = "media-streaming-caddy:test-";

// Deterministic 12-hex-char SHA-256 of the Caddy build context (`caddy/`).
// Only relative paths and contents enter the digest, so two worktrees with
// identical `caddy/` files share one image tag regardless of checkout path
// or mtime, while any edit to `caddy/` derives a distinct tag.
export function caddyContextHash(contextDir: string = `${ROOT}/caddy`): string {
	const hash = createHash("sha256");
	const walk = (dir: string, prefix: string): void => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
		for (const entry of entries) {
			const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(fullPath, relPath);
			} else if (entry.isSymbolicLink()) {
				const target = readlinkSync(fullPath);
				hash.update(`symlink\0${relPath}\0${target}\0`);
			} else if (entry.isFile()) {
				const content = readFileSync(fullPath);
				hash.update(`file\0${relPath}\0${content.byteLength}\0`);
				hash.update(content);
				hash.update("\0");
			}
		}
	};
	walk(contextDir, "");
	return hash.digest("hex").slice(0, 12);
}

export function testCaddyImage(contextDir: string = `${ROOT}/caddy`): string {
	return `${TEST_CADDY_IMAGE_PREFIX}${caddyContextHash(contextDir)}`;
}

// The media server image, read from docker-compose.yml so a test can never
// assert against a different image from the one production runs.
export function mediamtxImage(root: string = ROOT): string {
	const compose = readFileSync(`${root}/docker-compose.yml`, "utf8");
	const match = compose.match(/^ *image: *(bluenviron\/mediamtx.*)$/m);
	if (!match) throw new Error("docker-compose.yml names no bluenviron/mediamtx image");
	return match[1].trim();
}

// pollUntil(seconds, condition)
//
// Calls `condition` once a second until it resolves truthy, or the seconds
// run out. Resolves true if it succeeded, false if it never did.
//
// Every wait in this suite is a wait for the server to catch up, never a
// fixed delay: a publisher is accepted before its playlist exists, and a
// stopped publisher holds its Channel until the session times out. Sleeping a
// guessed number of seconds instead would either race the server or waste the
// difference on every run.
export async function pollUntil(seconds: number, condition: () => Promise<boolean> | boolean): Promise<boolean> {
	for (let attempt = 0; attempt < seconds; attempt++) {
		if (await condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	return false;
}

// A fetch that gives up after timeoutMs rather than hanging on a server that
// never answers, resolving null on any failure — a timed-out request, a
// dropped connection, an unreachable host — so a caller can treat "no
// answer" as one case instead of catching separately.
export async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response | null> {
	try {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
		const res = await fetch(url, { signal: controller.signal });
		clearTimeout(timeout);
		return res;
	} catch {
		return null;
	}
}

// Runs a command, returning its combined stdout+stderr and exit code, never
// throwing — every caller here wants to assert on a failure, not catch one.
export async function run(
	command: string,
	args: string[],
	env?: Record<string, string | undefined>,
): Promise<{ output: string; status: number }> {
	const proc = Bun.spawn([command, ...args], {
		cwd: ROOT,
		...(env ? { env } : {}),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const status = await proc.exited;
	return { output: stdout + stderr, status };
}

export function docker(
	args: string[],
	env?: Record<string, string | undefined>,
): Promise<{ output: string; status: number }> {
	return run("docker", args, env);
}

// Environment for automated Docker Compose invocations: pins TEST_CADDY_IMAGE
// to this worktree's content-hashed tag so neither a shell override nor a
// rebuild can touch production's media-streaming-caddy:cloudflare.
export function composeEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	env.TEST_CADDY_IMAGE = testCaddyImage();
	for (const [key, value] of Object.entries(extra)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

// Ensures the content-hashed test Caddy image exists locally, skipping the
// build whenever another run or sibling worktree with an identical `caddy/`
// context has already built it.
export async function ensureTestCaddyImage(
	options: { contextDir?: string; runDocker?: typeof docker } = {},
): Promise<{ image: string; built: boolean }> {
	const image = testCaddyImage(options.contextDir);
	const execDocker = options.runDocker ?? docker;
	const present = await execDocker(["image", "inspect", image]);
	if (present.status === 0) return { image, built: false };
	const built = await execDocker(
		[...COMPOSE_ARGS, "build", "caddy"],
		composeEnv({ TEST_CADDY_IMAGE: image }),
	);
	if (built.status !== 0) throw new Error(`docker compose build failed:\n${built.output}`);
	return { image, built: true };
}

// prepareStack()
//
// What a fresh checkout lacks before the stack can start, done once per process
// and outside any test hook's timer:
//   - certs/, the git-ignored self-signed placeholder the test overlay mounts.
//     It is made with openssl when it is missing.
//   - the images. The first xcaddy build takes about 100 seconds, which is more
//     than any beforeAll waits, so it is built here into a content-hashed tag
//     (media-streaming-caddy:test-<sha256-12>) when not already present locally.
//   - the compiled Lingui catalogues (web/shared/locales/*.ts, git-ignored),
//     which test/page-ui.test.ts imports with the pages themselves.
// Each test file calls this once at the top, with `await`.
let prepared: Promise<void> | null = null;

export function prepareStack(): Promise<void> {
	prepared ??= (async () => {
		if (!existsSync(`${ROOT}/certs/broadcast.crt`) || !existsSync(`${ROOT}/certs/broadcast.key`)) {
			mkdirSync(`${ROOT}/certs`, { recursive: true });
			const made = await run("openssl", [
				"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
				"-keyout", "certs/broadcast.key", "-out", "certs/broadcast.crt",
				"-subj", "/CN=localhost",
				"-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
			]);
			if (made.status !== 0) {
				throw new Error(
					"certs/ is missing and openssl could not make the placeholder. Run: mkcert -cert-file certs/broadcast.crt " +
						`-key-file certs/broadcast.key localhost 127.0.0.1\n${made.output}`,
				);
			}
		}
		const catalogs = await run("bun", ["run", "catalogs"]);
		if (catalogs.status !== 0) throw new Error(`the Lingui catalogues did not compile:\n${catalogs.output}`);
		await ensureTestCaddyImage();
	})();
	return prepared;
}

// bringUpStack() / tearDownStack()
//
// The Compose lifecycle stack.test.ts, page.test.ts, and page-ui.test.ts each
// bring up and tear down on their own — never left running for the next file,
// exactly as stack-test.sh and page-test.ts did before this migration. Each
// file still owns its own beforeAll/afterAll; these two just stop the exact
// `docker compose` invocation from being retyped three times.
export async function bringUpStack(): Promise<void> {
	const { status } = await docker([...COMPOSE_ARGS, "up", "-d"], composeEnv());
	if (status !== 0) {
		throw new Error("could not start the stack; is another copy already using :18080/:18443?");
	}
	const up = await pollUntil(30, async () => (await fetchWithTimeout(`${LISTEN}/channels.json`, 2000))?.ok ?? false);
	if (!up) throw new Error("the stack came up but never answered channels.json");
}

export async function tearDownStack(extraContainers: string[] = []): Promise<void> {
	for (const name of extraContainers) {
		await docker(["rm", "-f", name]);
	}
	await docker([...COMPOSE_ARGS, "down", "-v", "--remove-orphans"], composeEnv());
}
