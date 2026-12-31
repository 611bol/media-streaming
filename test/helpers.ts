// Shared, non-assertion test infrastructure.
//
// This is what survives the deletion of test/assert.ts and test/lib.sh: their
// actual pass/fail counters are gone, replaced by bun:test's own expect(),
// but the things they held that were never assertions in the first place —
// reading the media server's pinned image, waiting for the server to catch
// up, and the per-stack isolated Docker Compose lifecycle every
// acceptance-shaped test file shares — still need exactly one home. See issue
// #26, issue #59, and ADR 0007 for why this file exists and what it does not
// do.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import {
	type DockerOutputResult,
	type DockerRunner,
	type DockerStreamResult,
	isNotFoundError,
	nonEmptyLines,
	pidIsAlive,
	ROOT,
	runDocker,
	runDockerStreams,
	runStreams,
	type SimpleDockerRunner,
	TEST_CADDY_IMAGE_DEFAULT,
	TEST_CADDY_IMAGE_PREFIX,
	TEST_LABEL_FILTER,
	TEST_LABEL_KEY,
	TEST_LABEL_VALUE,
	TEST_OWNER_PID_LABEL,
	TEST_WORKTREE_LABEL,
	worktreeHash,
} from "./docker-utils";
import {
	defaultLifecycle,
	type ReaperHandle,
	type RegisteredStack,
	removeAndUnregisterContainer,
	type RemoveContainerOptions,
	type SignalTarget,
	spawnDetachedReaper,
	TestLifecycle,
	type TestLifecycleOptions,
	unregisterTestContainer,
	withRegisteredContainer,
	type WithRegisteredContainerOptions,
	withRegisteredStack,
	type WithRegisteredStackOptions,
} from "./lifecycle";
import { withWorktreeLock, type WorktreeLockOptions } from "./worktree-lock";

export {
	defaultLifecycle,
	isNotFoundError,
	nonEmptyLines,
	pidIsAlive,
	ROOT,
	removeAndUnregisterContainer,
	runStreams,
	spawnDetachedReaper,
	TEST_CADDY_IMAGE_DEFAULT,
	TEST_CADDY_IMAGE_PREFIX,
	TEST_LABEL_FILTER,
	TEST_LABEL_KEY,
	TEST_LABEL_VALUE,
	TEST_OWNER_PID_LABEL,
	TEST_WORKTREE_LABEL,
	TestLifecycle,
	unregisterTestContainer,
	withRegisteredContainer,
	withRegisteredStack,
	withWorktreeLock,
	worktreeHash,
	runDocker as docker,
	runDockerStreams as dockerStreams,
	type DockerOutputResult,
	type DockerRunner,
	type DockerStreamResult,
	type ReaperHandle,
	type RegisteredStack,
	type RemoveContainerOptions,
	type SignalTarget,
	type SimpleDockerRunner,
	type TestLifecycleOptions,
	type WithRegisteredContainerOptions,
	type WithRegisteredStackOptions,
	type WorktreeLockOptions,
};

// `--env-file` replaces the checkout's own .env, so no production value can
// reach the test stack. docker-compose.yml's required keys read test/test.env.
const SHARED_COMPOSE_FILES = [
	"--env-file",
	"test/test.env",
	"-f",
	"docker-compose.yml",
	"-f",
	"test/docker-compose.test.yml",
] as const;
// The stack every test uses unless it is about the sign-in: the Broadcast Page
// opens with no sign-in, and no provider runs.
export const COMPOSE_FILES = [...SHARED_COMPOSE_FILES, "-f", "test/docker-compose.no-auth.yml"] as const;
// The same stack with the sign-in on, against a mock provider (issue #55). See
// SignInStack in test/sign-in.ts.
export const AUTH_COMPOSE_FILES = [...SHARED_COMPOSE_FILES, "-f", "test/docker-compose.auth.yml"] as const;
// The same again, with a real Authentik in place of the mock provider (issue
// #56). The mock is still named here, but nothing starts it.
export const AUTHENTIK_COMPOSE_FILES = [
	...AUTH_COMPOSE_FILES,
	"--env-file",
	"test/authentik.env",
	"-f",
	"test/docker-compose.authentik.yml",
] as const;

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

let stackSeq = 0;
let containerSeq = 0;

export function nextStackProject(root: string = ROOT, pid: number = process.pid): string {
	stackSeq += 1;
	return `ms-test-${worktreeHash(root)}-${pid}-${stackSeq}`;
}

export function uniqueContainerName(role: string, prefix?: string): string {
	containerSeq += 1;
	const base = prefix ?? `ms-test-${worktreeHash()}-${process.pid}`;
	const safeRole = role.replace(/[^a-zA-Z0-9_.-]/g, "-");
	return `${base}-${safeRole}-${containerSeq}`;
}

export function testLabels(
	options: { worktree?: string; ownerPid?: string } = {},
): Record<string, string> {
	return {
		[TEST_LABEL_KEY]: TEST_LABEL_VALUE,
		[TEST_WORKTREE_LABEL]: options.worktree ?? ROOT,
		[TEST_OWNER_PID_LABEL]: options.ownerPid ?? String(process.pid),
	};
}

export function testLabelArgs(
	options: { worktree?: string; ownerPid?: string } = {},
): string[] {
	return Object.entries(testLabels(options)).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
}

// Parses the host port from `docker compose port` or `docker port` stdout
// (e.g. "127.0.0.1:51234\n" or "0.0.0.0:18080\n[::]:18080\n").
export function parsePublishedPort(stdout: string): number {
	const lines = stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	for (const line of lines) {
		const idx = line.lastIndexOf(":");
		if (idx === -1) continue;
		const portStr = line.slice(idx + 1);
		if (!/^\d+$/.test(portStr)) continue;
		const port = Number(portStr);
		if (port > 0 && port <= 65535) return port;
	}
	throw new Error(`could not parse a published host port from: ${JSON.stringify(stdout)}`);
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
	const { stdout, stderr, status } = await runStreams(command, args, env);
	return { output: stdout + stderr, status };
}

export async function dockerPort(
	container: string,
	containerPort: number,
	execDockerStreams: DockerRunner = runDockerStreams,
	timeoutSeconds = 5,
	pollMs = 150,
): Promise<number> {
	const deadline = Date.now() + timeoutSeconds * 1000;
	let lastError: Error | null = null;
	while (true) {
		const { stdout, stderr, status } = await execDockerStreams(["port", container, String(containerPort)]);
		if (status === 0) {
			try {
				return parsePublishedPort(stdout);
			} catch (err) {
				lastError = err as Error;
			}
		} else {
			lastError = new Error(`docker port ${container} ${containerPort} failed:\n${stdout}${stderr}`);
		}
		if (Date.now() >= deadline) throw lastError;
		await Bun.sleep(pollMs);
	}
}

// Single source of truth for the TEST_* environment keys shared by automated
// Compose invocations and the detached reaper's stack registration.
export function testComposeEnvVars(): Record<string, string> {
	return {
		TEST_CADDY_IMAGE: testCaddyImage(),
		TEST_LISTEN_BIND: "127.0.0.1:0",
		TEST_BROADCAST_BIND: "127.0.0.1:0",
		TEST_MOCK_OIDC_BIND: "127.0.0.1:0",
		TEST_AUTHENTIK_BIND: "127.0.0.1:0",
		TEST_WORKTREE: ROOT,
		TEST_OWNER_PID: String(process.pid),
	};
}

// Environment for automated Docker Compose invocations:
// - pins TEST_CADDY_IMAGE to this worktree's content-hashed tag
// - binds every published port to an OS-assigned ephemeral loopback port
// - tags Compose services, networks, and volumes with this worktree and PID
export function composeEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	Object.assign(env, testComposeEnvVars());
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
	options: { contextDir?: string; runDocker?: SimpleDockerRunner } = {},
): Promise<{ image: string; built: boolean }> {
	const image = testCaddyImage(options.contextDir);
	const execDocker = options.runDocker ?? runDocker;
	const present = await execDocker(["image", "inspect", image]);
	if (present.status === 0) return { image, built: false };
	const built = await execDocker(
		["compose", ...COMPOSE_FILES, "build", "caddy"],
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
		await withWorktreeLock("worktree-build", async () => {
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
		});
		await ensureTestCaddyImage();
	})();
	return prepared;
}

// Gets Authentik's images, which are large, outside any test hook's timer. Only
// the file that signs in through Authentik calls this.
export async function prepareAuthentik(): Promise<void> {
	const pulled = await runDocker(
		["compose", ...AUTHENTIK_COMPOSE_FILES, "pull", "--policy", "missing", "authentik", "authentik-db"],
		composeEnv(),
	);
	if (pulled.status !== 0) throw new Error(`Authentik's images could not be pulled:\n${pulled.output}`);
}

export interface TestStackOptions {
	project?: string;
	// Which overlays the stack runs. The default is COMPOSE_FILES.
	composeFiles?: readonly string[];
	fetchWithTimeout?: typeof fetchWithTimeout;
	runDocker?: SimpleDockerRunner;
	runDockerStreams?: DockerRunner;
	lifecycle?: TestLifecycle | null;
}

export interface RunContainerOptions {
	attachNetwork?: boolean;
	detach?: boolean;
	removeOnExit?: boolean;
}

// Per-stack-instance Docker Compose lifecycle.
//
// Each TestStack owns a unique Compose project name (`ms-test-<hash>-<pid>-<seq>`),
// its own private Compose network (`<project>_default`), OS-assigned ephemeral
// loopback host ports for Caddy (re-resolved whenever Caddy is recreated or
// restarted), and tracking for any ad-hoc helper containers (tones, Chrome,
// probes) started alongside it.
export class TestStack {
	readonly project: string;
	readonly network: string;
	readonly composeArgs: string[];

	#listenPort: number | null = null;
	#broadcastPort: number | null = null;
	#trackedContainers = new Set<string>();
	#downPromise: Promise<void> | null = null;
	#fetchWithTimeout: typeof fetchWithTimeout;
	#runDocker: SimpleDockerRunner;
	#runDockerStreams: DockerRunner;
	#lifecycle: TestLifecycle | null;
	#untrackOnRemoved = (name: string): void => {
		this.#trackedContainers.delete(name);
	};

	constructor(options: TestStackOptions = {}) {
		this.project = options.project ?? nextStackProject();
		this.network = `${this.project}_default`;
		this.composeArgs = ["compose", "-p", this.project, ...(options.composeFiles ?? COMPOSE_FILES)];
		this.#fetchWithTimeout = options.fetchWithTimeout ?? fetchWithTimeout;
		this.#runDocker = options.runDocker ?? runDocker;
		this.#runDockerStreams = options.runDockerStreams ?? runDockerStreams;
		this.#lifecycle =
			options.lifecycle !== undefined
				? options.lifecycle
				: options.runDocker
					? null
					: defaultLifecycle;
	}

	reaperEnv(): Record<string, string> {
		return testComposeEnvVars();
	}

	get listenPort(): number {
		if (this.#listenPort === null) {
			throw new Error(`stack ${this.project} has no resolved Listen port; call up() first`);
		}
		return this.#listenPort;
	}

	get broadcastPort(): number {
		if (this.#broadcastPort === null) {
			throw new Error(`stack ${this.project} has no resolved Broadcast port; call up() first`);
		}
		return this.#broadcastPort;
	}

	get listenUrl(): string {
		return `http://127.0.0.1:${this.listenPort}`;
	}

	get broadcastUrl(): string {
		return `https://127.0.0.1:${this.broadcastPort}`;
	}

	get trackedContainers(): ReadonlySet<string> {
		return this.#trackedContainers;
	}

	containerName(role: string): string {
		const safeRole = role.replace(/[^a-zA-Z0-9_.-]/g, "-");
		return `${this.project}-${safeRole}`;
	}

	// The name Compose gives the one container of a service.
	serviceContainer(service: string): string {
		return `${this.project}-${service}-1`;
	}

	trackContainer(name: string): string {
		this.#trackedContainers.add(name);
		this.#lifecycle?.registerContainer(name);
		return name;
	}

	untrackContainer(name: string): void {
		if (this.#lifecycle?.isContainerArmed(name)) return;
		this.#trackedContainers.delete(name);
		this.#lifecycle?.unregisterContainer(name);
	}

	compose(
		args: string[],
		extraEnv?: Record<string, string | undefined>,
	): Promise<{ output: string; status: number }> {
		return this.#runDocker([...this.composeArgs, ...args], composeEnv(extraEnv));
	}

	composeStreams(
		args: string[],
		extraEnv?: Record<string, string | undefined>,
	): Promise<{ stdout: string; stderr: string; status: number }> {
		return this.#runDockerStreams([...this.composeArgs, ...args], composeEnv(extraEnv));
	}

	// `docker compose port` prints an error line to stderr when the port is not
	// published at all ("no port 8554/tcp for container ..."), and nothing on
	// stdout. Reading stdout alone keeps "published nowhere" as an empty string.
	async composePort(service: string, containerPort: number): Promise<string> {
		const { stdout } = await this.composeStreams(["port", service, String(containerPort)]);
		return stdout.trim();
	}

	async resolvePorts(
		timeoutSeconds = 10,
		pollMs = 150,
	): Promise<{ listenPort: number; broadcastPort: number }> {
		const deadline = Date.now() + timeoutSeconds * 1000;
		let lastListenOut = "";
		let lastBroadcastOut = "";
		let lastError: Error | null = null;
		while (true) {
			const [listenOut, broadcastOut] = await Promise.all([
				this.composePort("caddy", 8080),
				this.composePort("caddy", 8443),
			]);
			lastListenOut = listenOut;
			lastBroadcastOut = broadcastOut;
			try {
				const listenPort = parsePublishedPort(listenOut);
				const broadcastPort = parsePublishedPort(broadcastOut);
				this.#listenPort = listenPort;
				this.#broadcastPort = broadcastPort;
				return { listenPort, broadcastPort };
			} catch (err) {
				lastError = err as Error;
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`could not resolve Caddy published ports for ${this.project} within ${timeoutSeconds}s ` +
						`(8080=${JSON.stringify(lastListenOut)}, 8443=${JSON.stringify(lastBroadcastOut)}): ${lastError?.message ?? ""}`,
				);
			}
			await Bun.sleep(pollMs);
		}
	}

	async waitReady(timeoutSeconds = 30): Promise<void> {
		const up = await pollUntil(
			timeoutSeconds,
			async () => (await this.#fetchWithTimeout(`${this.listenUrl}/channels.json`, 2000))?.ok ?? false,
		);
		if (!up) throw new Error(`stack ${this.project} came up but never answered ${this.listenUrl}/channels.json`);
	}

	// Starts the whole stack, or only the named services and what they depend on.
	// Caddy must be one of them.
	async up(services: string[] = []): Promise<void> {
		await withRegisteredStack(
			this,
			async () => {
				const { output, status } = await this.compose(["up", "-d", ...services]);
				if (this.#lifecycle?.teardownStarted) {
					throw new Error(`stack ${this.project} startup interrupted by teardown`);
				}
				if (status !== 0) {
					throw new Error(`could not start stack ${this.project}:\n${output}`);
				}
				await this.resolvePorts();
				await this.waitReady(30);
			},
			{ lifecycle: this.#lifecycle },
		);
	}

	// Recreates Caddy alone (e.g. to swap TEST_BRANDING_DIR), re-resolving its
	// ephemeral host ports before polling readiness.
	async recreateCaddy(extraEnv?: Record<string, string | undefined>): Promise<void> {
		this.#lifecycle?.beginStackCreate(this.project);
		try {
			const { output, status } = await this.compose(
				["up", "-d", "--no-deps", "--force-recreate", "caddy"],
				extraEnv,
			);
			if (status !== 0) {
				throw new Error(`could not recreate caddy in stack ${this.project}:\n${output}`);
			}
			await this.resolvePorts();
			await this.waitReady(30);
		} finally {
			this.#lifecycle?.endStackCreate(this.project);
		}
	}

	// Adds services to a stack that is already up. `args` go to `up -d`.
	async upServices(args: string[]): Promise<void> {
		this.#lifecycle?.beginStackCreate(this.project);
		try {
			const { output, status } = await this.compose(["up", "-d", ...args]);
			if (status !== 0) {
				throw new Error(`could not start ${args.join(" ")} in stack ${this.project}:\n${output}`);
			}
		} finally {
			this.#lifecycle?.endStackCreate(this.project);
		}
	}

	stopService(service: string, timeoutSeconds = 2): Promise<{ output: string; status: number }> {
		return this.compose(["stop", "-t", String(timeoutSeconds), service]);
	}

	async startService(service: string): Promise<{ output: string; status: number }> {
		const result = await this.compose(["start", service]);
		if (result.status === 0 && service === "caddy") {
			await this.resolvePorts();
		}
		return result;
	}

	async removeContainer(name: string): Promise<void> {
		await removeAndUnregisterContainer(name, {
			runDocker: this.#runDocker,
			lifecycle: this.#lifecycle,
			onRemoved: this.#untrackOnRemoved,
			throwOnError: true,
		});
	}

	// Runs an ad-hoc container scoped to this stack with consistent test
	// metadata labels (`mediastreaming.test=true`, worktree, owner PID) and
	// cleanup tracking.
	async runContainer(
		role: string,
		args: string[],
		options: RunContainerOptions = {},
	): Promise<{ name: string; output: string; status: number }> {
		const name = this.containerName(role);
		const runArgs = ["run"];
		if (options.detach) runArgs.push("-d");
		if (options.removeOnExit) runArgs.push("--rm");
		runArgs.push("--name", name, ...testLabelArgs());
		if (options.attachNetwork) runArgs.push("--network", this.network);
		runArgs.push(...args);

		return withRegisteredContainer(
			name,
			async () => {
				const result = await this.#runDocker(runArgs);
				if (this.#lifecycle?.teardownStarted) {
					return { name, ...result };
				}
				if (result.status !== 0 || !options.detach) {
					if (result.status !== 0 || !options.removeOnExit) {
						await removeAndUnregisterContainer(name, {
							runDocker: this.#runDocker,
							lifecycle: this.#lifecycle,
							onRemoved: this.#untrackOnRemoved,
						});
					} else {
						this.untrackContainer(name);
					}
				}
				return { name, ...result };
			},
			{
				lifecycle: this.#lifecycle,
				runDocker: this.#runDocker,
				onRegister: (n) => this.#trackedContainers.add(n),
				onRemoved: this.#untrackOnRemoved,
			},
		);
	}

	// Starts a detached stereo 440 Hz Opus WHIP test tone publishing to a
	// Channel on this stack's private Compose network.
	startTestTone(
		role: string,
		channel: string,
		seconds: number,
	): Promise<{ name: string; output: string; status: number }> {
		return this.runContainer(
			role,
			[
				"--entrypoint",
				"ffmpeg",
				mediamtxImage(),
				"-re",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:sample_rate=48000",
				"-ac",
				"2",
				"-c:a",
				"libopus",
				"-b:a",
				"32k",
				"-t",
				String(seconds),
				"-f",
				"whip",
				`http://mediamtx:8889/${channel}/whip`,
			],
			{ detach: true, removeOnExit: true, attachNetwork: true },
		);
	}

	async #removeContainersBestEffort(names: string[]): Promise<void> {
		if (names.length === 0) return;
		await Promise.all(
			names.map((name) =>
				removeAndUnregisterContainer(name, {
					runDocker: this.#runDocker,
					lifecycle: this.#lifecycle,
					onRemoved: this.#untrackOnRemoved,
				}),
			),
		);
	}

	async down(extraContainers: string[] = []): Promise<void> {
		if (this.#downPromise) {
			await this.#removeContainersBestEffort(extraContainers);
			return this.#downPromise;
		}
		this.#downPromise = (async () => {
			try {
				const toRemove = Array.from(new Set([...this.#trackedContainers, ...extraContainers]));
				await this.#removeContainersBestEffort(toRemove);
				const downRes = await this.compose(["down", "-v", "--remove-orphans"]);
				if (downRes.status !== 0) {
					throw new Error(`could not tear down stack ${this.project} (status ${downRes.status}):\n${downRes.output}`);
				}
				this.#listenPort = null;
				this.#broadcastPort = null;
				this.#lifecycle?.unregisterStack(this.project);
			} finally {
				this.#downPromise = null;
			}
		})();
		return this.#downPromise;
	}
}

export function createTestStack(options: TestStackOptions = {}): TestStack {
	return new TestStack(options);
}
