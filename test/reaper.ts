// Detached pipe-watching Docker reaper for test processes (#60).
//
// Spawned lazily by TestLifecycle in test/helpers.ts with `detached: true`
// and `stdin: "pipe"`. The parent streams NDJSON register/unregister messages
// over stdin. On clean teardown all resources are unregistered before stdin
// closes, so the reaper sees EOF with empty sets and exits immediately with
// zero Docker work. On SIGKILL, crash, or agent abort, the OS closes the pipe
// on process death, waking the reaper immediately to remove every remaining
// Compose stack and container owned by that dead run — without ever touching
// other processes/worktrees or deleting the content-hashed test Caddy image.

import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const TEST_LABEL_FILTER = "label=mediastreaming.test=true";
const OWNER_PID_LABEL_KEY = "mediastreaming.test.pid";

export interface ReaperStackRegistration {
	project: string;
	composeArgs: string[];
	env: Record<string, string>;
}

export type ReaperMessage =
	| {
			op: "register-stack";
			project: string;
			composeArgs: string[];
			env: Record<string, string>;
	  }
	| { op: "unregister-stack"; project: string }
	| { op: "register-container"; name: string }
	| { op: "unregister-container"; name: string };

export interface ReaperState {
	stacks: Map<string, ReaperStackRegistration>;
	containers: Set<string>;
}

export function createReaperState(): ReaperState {
	return {
		stacks: new Map(),
		containers: new Set(),
	};
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value).every((v) => typeof v === "string");
}

export function parseReaperMessage(line: string): ReaperMessage | null {
	const trimmed = line.trim();
	if (trimmed.length === 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const obj = parsed as Record<string, unknown>;
	switch (obj.op) {
		case "register-stack":
			if (
				typeof obj.project === "string" &&
				obj.project.length > 0 &&
				isStringArray(obj.composeArgs) &&
				isStringRecord(obj.env)
			) {
				return {
					op: "register-stack",
					project: obj.project,
					composeArgs: obj.composeArgs,
					env: obj.env,
				};
			}
			return null;
		case "unregister-stack":
			if (typeof obj.project === "string" && obj.project.length > 0) {
				return { op: "unregister-stack", project: obj.project };
			}
			return null;
		case "register-container":
			if (typeof obj.name === "string" && obj.name.length > 0) {
				return { op: "register-container", name: obj.name };
			}
			return null;
		case "unregister-container":
			if (typeof obj.name === "string" && obj.name.length > 0) {
				return { op: "unregister-container", name: obj.name };
			}
			return null;
		default:
			return null;
	}
}

export function applyReaperMessage(state: ReaperState, msg: ReaperMessage): void {
	switch (msg.op) {
		case "register-stack":
			state.stacks.set(msg.project, {
				project: msg.project,
				composeArgs: msg.composeArgs,
				env: msg.env,
			});
			break;
		case "unregister-stack":
			state.stacks.delete(msg.project);
			break;
		case "register-container":
			state.containers.add(msg.name);
			break;
		case "unregister-container":
			state.containers.delete(msg.name);
			break;
	}
}

export function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export type ReaperDockerRunner = (
	args: string[],
	env?: Record<string, string | undefined>,
) => Promise<{ stdout: string; stderr: string; status: number }>;

async function defaultDockerRunner(
	cwd: string,
	args: string[],
	env?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; status: number }> {
	const proc = Bun.spawn(["docker", ...args], {
		cwd,
		...(env ? { env } : {}),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	const status = await proc.exited;
	return { stdout, stderr, status };
}

function nonEmptyLines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

export interface ReapOptions {
	ownerPid: number | null;
	cwd?: string;
	runDocker?: ReaperDockerRunner;
	isPidAlive?: (pid: number) => boolean;
	waitOwnerExitMs?: number;
}

export async function reapState(state: ReaperState, options: ReapOptions): Promise<void> {
	if (state.stacks.size === 0 && state.containers.size === 0) return;

	const cwd = options.cwd ?? DEFAULT_ROOT;
	const execDocker: ReaperDockerRunner =
		options.runDocker ?? ((args, env) => defaultDockerRunner(cwd, args, env));
	const checkAlive = options.isPidAlive ?? pidIsAlive;
	const waitOwnerExitMs = options.waitOwnerExitMs ?? 2000;

	// If stdin closed right before the kernel finished reaping ownerPid, wait
	// briefly for the dead process to disappear before sweeping by PID.
	if (options.ownerPid !== null && checkAlive(options.ownerPid)) {
		const deadline = Date.now() + waitOwnerExitMs;
		while (checkAlive(options.ownerPid) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	// 1. Remove registered helper/standalone containers FIRST so any container
	//    attached to a Compose stack's network is detached before `compose down`.
	const containers = Array.from(state.containers);
	if (containers.length > 0) {
		await execDocker(["rm", "-f", ...containers]);
	}

	// 2. Tear down every registered Compose project with `-v --remove-orphans`
	//    (never `--rmi`, so the content-hashed test Caddy image is preserved).
	for (const stack of state.stacks.values()) {
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(process.env)) {
			if (v !== undefined) env[k] = v;
		}
		for (const [k, v] of Object.entries(stack.env)) {
			env[k] = v;
		}
		await execDocker([...stack.composeArgs, "down", "-v", "--remove-orphans"], env);
	}

	// 3. Belt-and-suspenders sweep scoped strictly to this dead owner PID's
	//    labeled containers, networks, and volumes (never images, never other PIDs).
	if (options.ownerPid !== null && !checkAlive(options.ownerPid)) {
		const pidFilter = `label=${OWNER_PID_LABEL_KEY}=${options.ownerPid}`;

		const leftoverContainers = await execDocker([
			"ps",
			"-aq",
			"--filter",
			TEST_LABEL_FILTER,
			"--filter",
			pidFilter,
		]);
		const containerIds = nonEmptyLines(leftoverContainers.stdout);
		if (containerIds.length > 0) {
			await execDocker(["rm", "-f", ...containerIds]);
		}

		const leftoverNetworks = await execDocker([
			"network",
			"ls",
			"-q",
			"--filter",
			TEST_LABEL_FILTER,
			"--filter",
			pidFilter,
		]);
		const networkIds = nonEmptyLines(leftoverNetworks.stdout);
		if (networkIds.length > 0) {
			await execDocker(["network", "rm", ...networkIds]);
		}

		const leftoverVolumes = await execDocker([
			"volume",
			"ls",
			"-q",
			"--filter",
			TEST_LABEL_FILTER,
			"--filter",
			pidFilter,
		]);
		const volumeNames = nonEmptyLines(leftoverVolumes.stdout);
		if (volumeNames.length > 0) {
			await execDocker(["volume", "rm", "-f", ...volumeNames]);
		}
	}
}

function parseCliArgs(argv: string[]): { ownerPid: number | null; cwd: string } {
	let ownerPid: number | null = null;
	let cwd = DEFAULT_ROOT;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--owner-pid" && argv[i + 1]) {
			const parsed = Number(argv[i + 1]);
			if (Number.isInteger(parsed) && parsed > 0) ownerPid = parsed;
			i += 1;
		} else if (argv[i] === "--cwd" && argv[i + 1]) {
			cwd = argv[i + 1]!;
			i += 1;
		}
	}
	return { ownerPid, cwd };
}

async function runReaperMain(): Promise<void> {
	// Never let a process-group signal interrupt watching or cleanup.
	process.on("SIGINT", () => {});
	process.on("SIGTERM", () => {});

	const { ownerPid, cwd } = parseCliArgs(process.argv.slice(2));
	const state = createReaperState();
	const decoder = new TextDecoder();
	let buffer = "";

	const reader = Bun.stdin.stream().getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		buffer += decoder.decode(value, { stream: true });
		let newlineIdx = buffer.indexOf("\n");
		while (newlineIdx !== -1) {
			const line = buffer.slice(0, newlineIdx);
			buffer = buffer.slice(newlineIdx + 1);
			const msg = parseReaperMessage(line);
			if (msg) applyReaperMessage(state, msg);
			newlineIdx = buffer.indexOf("\n");
		}
	}
	buffer += decoder.decode();
	if (buffer.trim().length > 0) {
		const msg = parseReaperMessage(buffer);
		if (msg) applyReaperMessage(state, msg);
	}

	await reapState(state, { ownerPid, cwd });
	process.exit(0);
}

if (import.meta.main) {
	void runReaperMain();
}
