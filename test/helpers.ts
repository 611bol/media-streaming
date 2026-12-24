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
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pidIsAlive, type ReaperMessage } from "./reaper";

export const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const REAPER_SCRIPT = fileURLToPath(new URL("./reaper.ts", import.meta.url));

export const TEST_LABEL_KEY = "mediastreaming.test";
export const TEST_LABEL_VALUE = "true";
export const TEST_WORKTREE_LABEL = "mediastreaming.test.worktree";
export const TEST_OWNER_PID_LABEL = "mediastreaming.test.pid";

export const TEST_CADDY_IMAGE_DEFAULT = "media-streaming-caddy:test";
export const TEST_CADDY_IMAGE_PREFIX = "media-streaming-caddy:test-";

// `--env-file` replaces the checkout's own .env, so no production value can
// reach the test stack. docker-compose.yml's required keys read test/test.env.
export const COMPOSE_FILES = [
	"--env-file",
	"test/test.env",
	"-f",
	"docker-compose.yml",
	"-f",
	"test/docker-compose.test.yml",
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

// Short deterministic hash of a worktree's absolute path, used to namespace
// per-stack Compose project names and ad-hoc container names across worktrees.
export function worktreeHash(root: string = ROOT): string {
	return createHash("sha256").update(root).digest("hex").slice(0, 8);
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

export async function runStreams(
	command: string,
	args: string[],
	env?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; status: number }> {
	const proc = Bun.spawn([command, ...args], {
		cwd: ROOT,
		...(env ? { env } : {}),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const status = await proc.exited;
	return { stdout, stderr, status };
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

export function docker(
	args: string[],
	env?: Record<string, string | undefined>,
): Promise<{ output: string; status: number }> {
	return run("docker", args, env);
}

export function dockerStreams(
	args: string[],
	env?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; status: number }> {
	return runStreams("docker", args, env);
}

export async function dockerPort(
	container: string,
	containerPort: number,
	execDockerStreams: typeof dockerStreams = dockerStreams,
): Promise<number> {
	const { stdout, stderr, status } = await execDockerStreams(["port", container, String(containerPort)]);
	if (status !== 0) {
		throw new Error(`docker port ${container} ${containerPort} failed:\n${stdout}${stderr}`);
	}
	return parsePublishedPort(stdout);
}

// Environment for automated Docker Compose invocations:
// - pins TEST_CADDY_IMAGE to this worktree's content-hashed tag
// - binds Caddy's published ports to OS-assigned ephemeral loopback ports
// - tags Compose services, networks, and volumes with this worktree and PID
export function composeEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	env.TEST_CADDY_IMAGE = testCaddyImage();
	env.TEST_LISTEN_BIND = "127.0.0.1:0";
	env.TEST_BROADCAST_BIND = "127.0.0.1:0";
	env.TEST_WORKTREE = ROOT;
	env.TEST_OWNER_PID = String(process.pid);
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
		["compose", ...COMPOSE_FILES, "build", "caddy"],
		composeEnv({ TEST_CADDY_IMAGE: image }),
	);
	if (built.status !== 0) throw new Error(`docker compose build failed:\n${built.output}`);
	return { image, built: true };
}

export interface ReaperHandle {
	readonly pid: number;
	send(msg: ReaperMessage): void;
	close(): void;
}

export interface SignalTarget {
	on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
	off(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface RegisteredStack {
	readonly project: string;
	readonly composeArgs: readonly string[];
	reaperEnv(): Record<string, string>;
	down(): Promise<void>;
}

// Spawns the detached pipe-watching reaper (`test/reaper.ts`). The child runs
// in its own session/process group (`detached: true`) and is `unref()`ed so it
// never blocks normal process exit; every NDJSON message is flushed straight
// to the kernel pipe so even an immediate SIGKILL delivers the registration
// before kernel EOF wakes the reaper.
export function spawnDetachedReaper(ownerPid: number = process.pid, cwd: string = ROOT): ReaperHandle {
	const proc = Bun.spawn(
		[process.execPath, REAPER_SCRIPT, "--owner-pid", String(ownerPid), "--cwd", cwd],
		{
			cwd,
			stdin: "pipe",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		},
	);
	proc.unref();
	let closed = false;
	return {
		pid: proc.pid,
		send(msg: ReaperMessage) {
			if (closed) return;
			try {
				proc.stdin.write(`${JSON.stringify(msg)}\n`);
				proc.stdin.flush();
			} catch {
				// Pipe already closed; reaper is exiting or gone.
			}
		},
		close() {
			if (closed) return;
			closed = true;
			try {
				proc.stdin.end();
			} catch {
				// Already closed.
			}
		},
	};
}

export interface TestLifecycleOptions {
	spawnReaper?: () => ReaperHandle;
	runDocker?: typeof docker;
	signalTarget?: SignalTarget;
	exit?: (code: number) => void;
}

// Coordinates interrupt-safe (SIGINT/SIGTERM) and crash-safe (detached reaper)
// teardown for all TestStacks and standalone test containers owned by the
// current process. The reaper and signal handlers are activated lazily on the
// first resource registration and released as soon as the active set empties,
// leaving zero lingering processes on normal completion.
export class TestLifecycle {
	#stacks = new Map<string, RegisteredStack>();
	#containers = new Set<string>();
	#reaper: ReaperHandle | null = null;
	#handlersInstalled = false;
	#teardownPromise: Promise<void> | null = null;
	#signalHandling = false;
	#shuttingDown = false;

	#spawnReaper: () => ReaperHandle;
	#runDocker: typeof docker;
	#signalTarget: SignalTarget;
	#exit: (code: number) => void;
	#onSigint = () => this.#handleSignal(130);
	#onSigterm = () => this.#handleSignal(143);

	constructor(options: TestLifecycleOptions = {}) {
		this.#spawnReaper = options.spawnReaper ?? (() => spawnDetachedReaper());
		this.#runDocker = options.runDocker ?? docker;
		this.#signalTarget = options.signalTarget ?? process;
		this.#exit = options.exit ?? ((code) => process.exit(code));
	}

	get reaperPid(): number | null {
		return this.#reaper?.pid ?? null;
	}

	#ensureActive(): void {
		if (!this.#handlersInstalled) {
			this.#signalTarget.on("SIGINT", this.#onSigint);
			this.#signalTarget.on("SIGTERM", this.#onSigterm);
			this.#handlersInstalled = true;
		}
		if (!this.#reaper) {
			this.#reaper = this.#spawnReaper();
		}
	}

	#releaseIfIdle(): void {
		if (this.#shuttingDown || this.#stacks.size > 0 || this.#containers.size > 0) return;
		if (this.#reaper) {
			this.#reaper.close();
			this.#reaper = null;
		}
		if (this.#handlersInstalled) {
			this.#signalTarget.off("SIGINT", this.#onSigint);
			this.#signalTarget.off("SIGTERM", this.#onSigterm);
			this.#handlersInstalled = false;
		}
	}

	registerStack(stack: RegisteredStack): void {
		this.#ensureActive();
		this.#stacks.set(stack.project, stack);
		this.#reaper?.send({
			op: "register-stack",
			project: stack.project,
			composeArgs: [...stack.composeArgs],
			env: stack.reaperEnv(),
		});
	}

	unregisterStack(project: string): void {
		if (!this.#stacks.delete(project)) return;
		this.#reaper?.send({ op: "unregister-stack", project });
		this.#releaseIfIdle();
	}

	registerContainer(name: string): void {
		this.#ensureActive();
		this.#containers.add(name);
		this.#reaper?.send({ op: "register-container", name });
	}

	unregisterContainer(name: string): void {
		if (!this.#containers.delete(name)) return;
		this.#reaper?.send({ op: "unregister-container", name });
		this.#releaseIfIdle();
	}

	teardownAll(): Promise<void> {
		if (this.#teardownPromise) return this.#teardownPromise;
		this.#shuttingDown = true;
		this.#teardownPromise = (async () => {
			try {
				// Remove standalone and helper containers before Compose stacks so
				// attached containers never block network removal.
				const containers = Array.from(this.#containers);
				if (containers.length > 0) {
					await this.#runDocker(["rm", "-f", ...containers]).catch(() => {});
					for (const name of containers) {
						this.#containers.delete(name);
						this.#reaper?.send({ op: "unregister-container", name });
					}
				}
				const stacks = Array.from(this.#stacks.values());
				if (stacks.length > 0) {
					await Promise.allSettled(stacks.map((stack) => stack.down()));
				}
			} finally {
				this.#shuttingDown = false;
				this.#teardownPromise = null;
				if (this.#reaper) {
					this.#reaper.close();
					this.#reaper = null;
				}
				if (this.#handlersInstalled) {
					this.#signalTarget.off("SIGINT", this.#onSigint);
					this.#signalTarget.off("SIGTERM", this.#onSigterm);
					this.#handlersInstalled = false;
				}
			}
		})();
		return this.#teardownPromise;
	}

	#handleSignal(code: number): void {
		if (this.#signalHandling) return;
		this.#signalHandling = true;
		void this.teardownAll().finally(() => {
			this.#signalHandling = false;
			this.#exit(code);
		});
	}
}

export const defaultLifecycle = new TestLifecycle();

export function registerTestContainer(name: string): void {
	defaultLifecycle.registerContainer(name);
}

export function unregisterTestContainer(name: string): void {
	defaultLifecycle.unregisterContainer(name);
}

// Serializes worktree-local filesystem mutations (such as `bun install`,
// `bun run catalogs`, and generating `certs/`) across concurrent test
// processes running in the same worktree, using an atomic directory lock in
// the OS temp directory so the git working tree stays clean.
export async function withWorktreeLock<T>(
	name: string,
	fn: () => Promise<T>,
	timeoutMs = 180_000,
): Promise<T> {
	const safeName = name.replace(/[^a-zA-Z0-9_.-]/g, "-");
	const lockDir = join(tmpdir(), `ms-test-lock-${worktreeHash()}-${safeName}`);
	const pidFile = join(lockDir, "pid");
	const deadline = Date.now() + timeoutMs;

	while (true) {
		try {
			mkdirSync(lockDir);
			writeFileSync(pidFile, String(process.pid));
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			// Reclaim locks left behind by a crashed/SIGKILL'd holder.
			try {
				const ageMs = Date.now() - statSync(lockDir).mtimeMs;
				if (ageMs > 500) {
					const rawPid = existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : "";
					const ownerPid = /^\d+$/.test(rawPid) ? Number(rawPid) : null;
					if ((ownerPid !== null && !pidIsAlive(ownerPid)) || ageMs > 300_000) {
						rmSync(lockDir, { recursive: true, force: true });
						continue;
					}
				}
			} catch {
				// Lock disappeared between EEXIST and stat; retry immediately.
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`timed out waiting for worktree lock ${lockDir}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	try {
		return await fn();
	} finally {
		rmSync(lockDir, { recursive: true, force: true });
	}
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

export interface TestStackOptions {
	project?: string;
	fetchWithTimeout?: typeof fetchWithTimeout;
	runDocker?: typeof docker;
	runDockerStreams?: typeof dockerStreams;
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
	#runDocker: typeof docker;
	#runDockerStreams: typeof dockerStreams;
	#lifecycle: TestLifecycle | null;

	constructor(options: TestStackOptions = {}) {
		this.project = options.project ?? nextStackProject();
		this.network = `${this.project}_default`;
		this.composeArgs = ["compose", "-p", this.project, ...COMPOSE_FILES];
		this.#fetchWithTimeout = options.fetchWithTimeout ?? fetchWithTimeout;
		this.#runDocker = options.runDocker ?? docker;
		this.#runDockerStreams = options.runDockerStreams ?? dockerStreams;
		this.#lifecycle =
			options.lifecycle !== undefined
				? options.lifecycle
				: options.runDocker
					? null
					: defaultLifecycle;
	}

	reaperEnv(): Record<string, string> {
		return {
			TEST_CADDY_IMAGE: testCaddyImage(),
			TEST_LISTEN_BIND: "127.0.0.1:0",
			TEST_BROADCAST_BIND: "127.0.0.1:0",
			TEST_WORKTREE: ROOT,
			TEST_OWNER_PID: String(process.pid),
		};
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

	trackContainer(name: string): string {
		this.#trackedContainers.add(name);
		this.#lifecycle?.registerContainer(name);
		return name;
	}

	untrackContainer(name: string): void {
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

	async resolvePorts(): Promise<{ listenPort: number; broadcastPort: number }> {
		const [listenOut, broadcastOut] = await Promise.all([
			this.composePort("caddy", 8080),
			this.composePort("caddy", 8443),
		]);
		const listenPort = parsePublishedPort(listenOut);
		const broadcastPort = parsePublishedPort(broadcastOut);
		this.#listenPort = listenPort;
		this.#broadcastPort = broadcastPort;
		return { listenPort, broadcastPort };
	}

	async waitReady(timeoutSeconds = 30): Promise<void> {
		const up = await pollUntil(
			timeoutSeconds,
			async () => (await this.#fetchWithTimeout(`${this.listenUrl}/channels.json`, 2000))?.ok ?? false,
		);
		if (!up) throw new Error(`stack ${this.project} came up but never answered ${this.listenUrl}/channels.json`);
	}

	async up(): Promise<void> {
		this.#lifecycle?.registerStack(this);
		const { output, status } = await this.compose(["up", "-d"]);
		if (status !== 0) {
			throw new Error(`could not start stack ${this.project}:\n${output}`);
		}
		await this.resolvePorts();
		await this.waitReady(30);
	}

	// Recreates Caddy alone (e.g. to swap TEST_BRANDING_DIR), re-resolving its
	// ephemeral host ports before polling readiness.
	async recreateCaddy(extraEnv?: Record<string, string | undefined>): Promise<void> {
		const { output, status } = await this.compose(
			["up", "-d", "--no-deps", "--force-recreate", "caddy"],
			extraEnv,
		);
		if (status !== 0) {
			throw new Error(`could not recreate caddy in stack ${this.project}:\n${output}`);
		}
		await this.resolvePorts();
		await this.waitReady(30);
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
		await this.#runDocker(["rm", "-f", name]);
		this.untrackContainer(name);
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

		this.trackContainer(name);
		try {
			const result = await this.#runDocker(runArgs);
			if (result.status !== 0) this.untrackContainer(name);
			return { name, ...result };
		} finally {
			if (!options.detach) this.untrackContainer(name);
		}
	}

	async down(extraContainers: string[] = []): Promise<void> {
		if (this.#downPromise) {
			if (extraContainers.length > 0) {
				await this.#runDocker(["rm", "-f", ...extraContainers]);
				for (const name of extraContainers) {
					this.#trackedContainers.delete(name);
					this.#lifecycle?.unregisterContainer(name);
				}
			}
			return this.#downPromise;
		}
		this.#downPromise = (async () => {
			try {
				const toRemove = Array.from(new Set([...this.#trackedContainers, ...extraContainers]));
				if (toRemove.length > 0) {
					await this.#runDocker(["rm", "-f", ...toRemove]);
				}
				for (const name of toRemove) {
					this.#trackedContainers.delete(name);
					this.#lifecycle?.unregisterContainer(name);
				}
				this.#trackedContainers.clear();
				await this.compose(["down", "-v", "--remove-orphans"]);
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
