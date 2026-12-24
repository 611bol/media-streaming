// Teardown, signal handling, and detached reaper verification (#60).
//
// Proves both unit-level reaper/lifecycle contracts and real-process
// SIGINT, SIGTERM, SIGKILL, and clean-exit behavior against Docker while
// keeping an unrelated concurrent stack and the cached test Caddy image
// completely untouched.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	createTestStack,
	docker,
	dockerStreams,
	fetchWithTimeout,
	pollUntil,
	prepareStack,
	ROOT,
	TEST_LABEL_KEY,
	TEST_OWNER_PID_LABEL,
	testCaddyImage,
	TestLifecycle,
	type ReaperHandle,
} from "./helpers";
import {
	applyReaperMessage,
	createReaperState,
	parseReaperMessage,
	pidIsAlive,
	type ReaperMessage,
	reapState,
} from "./reaper";

await prepareStack();

describe("reaper protocol and state", () => {
	test("tracks stack and container registrations and unregistrations", () => {
		const state = createReaperState();
		const stackMsg = parseReaperMessage(
			JSON.stringify({
				op: "register-stack",
				project: "ms-test-abc-123-1",
				composeArgs: ["compose", "-p", "ms-test-abc-123-1", "-f", "docker-compose.yml"],
				env: { TEST_OWNER_PID: "123", TEST_CADDY_IMAGE: "media-streaming-caddy:test-0123456789ab" },
			}),
		);
		expect(stackMsg).not.toBeNull();
		applyReaperMessage(state, stackMsg!);
		expect(state.stacks.has("ms-test-abc-123-1")).toBe(true);

		const containerMsg = parseReaperMessage(
			JSON.stringify({ op: "register-container", name: "ms-test-abc-123-tone-1" }),
		);
		expect(containerMsg).not.toBeNull();
		applyReaperMessage(state, containerMsg!);
		expect(state.containers.has("ms-test-abc-123-tone-1")).toBe(true);

		applyReaperMessage(
			state,
			parseReaperMessage(JSON.stringify({ op: "unregister-container", name: "ms-test-abc-123-tone-1" }))!,
		);
		applyReaperMessage(
			state,
			parseReaperMessage(JSON.stringify({ op: "unregister-stack", project: "ms-test-abc-123-1" }))!,
		);
		expect(state.containers.size).toBe(0);
		expect(state.stacks.size).toBe(0);

		// Malformed and blank lines are safely ignored.
		expect(parseReaperMessage("")).toBeNull();
		expect(parseReaperMessage("not-json")).toBeNull();
		expect(parseReaperMessage(JSON.stringify({ op: "unknown" }))).toBeNull();
	});

	test("reapState does zero Docker work when all resources were cleanly unregistered", async () => {
		const state = createReaperState();
		const calls: string[][] = [];
		await reapState(state, {
			ownerPid: 999999,
			isPidAlive: () => false,
			runDocker: async (args) => {
				calls.push(args);
				return { stdout: "", stderr: "", status: 0 };
			},
		});
		expect(calls).toEqual([]);
	});

	test("reapState removes containers before Compose down, sweeps only the dead owner PID, and never deletes images", async () => {
		const state = createReaperState();
		applyReaperMessage(state, {
			op: "register-stack",
			project: "ms-test-dead-4242-1",
			composeArgs: ["compose", "-p", "ms-test-dead-4242-1", "--env-file", "test/test.env", "-f", "docker-compose.yml", "-f", "test/docker-compose.test.yml"],
			env: { TEST_OWNER_PID: "4242", TEST_CADDY_IMAGE: "media-streaming-caddy:test-abcdef012345" },
		});
		applyReaperMessage(state, {
			op: "register-container",
			name: "ms-test-dead-4242-1-tone",
		});

		const calls: { args: string[]; env?: Record<string, string | undefined> }[] = [];
		await reapState(state, {
			ownerPid: 4242,
			isPidAlive: () => false,
			runDocker: async (args, env) => {
				calls.push({ args, env });
				if (args[0] === "ps") return { stdout: "orphan-cid\n", stderr: "", status: 0 };
				if (args[0] === "network" && args[1] === "ls") return { stdout: "orphan-net\n", stderr: "", status: 0 };
				if (args[0] === "volume" && args[1] === "ls") return { stdout: "orphan-vol\n", stderr: "", status: 0 };
				return { stdout: "", stderr: "", status: 0 };
			},
		});

		// Registered containers are removed before compose down so networks detach cleanly.
		expect(calls[0]?.args).toEqual(["rm", "-f", "ms-test-dead-4242-1-tone"]);
		expect(calls[1]?.args).toEqual([
			"compose",
			"-p",
			"ms-test-dead-4242-1",
			"--env-file",
			"test/test.env",
			"-f",
			"docker-compose.yml",
			"-f",
			"test/docker-compose.test.yml",
			"down",
			"-v",
			"--remove-orphans",
		]);
		expect(calls[1]?.env?.TEST_OWNER_PID).toBe("4242");

		// Belt-and-suspenders sweep is strictly scoped to mediastreaming.test=true + owner PID.
		expect(calls.some((c) =>
			c.args[0] === "ps" &&
			c.args.includes("label=mediastreaming.test=true") &&
			c.args.includes("label=mediastreaming.test.pid=4242"),
		)).toBe(true);
		expect(calls.some((c) => c.args[0] === "rm" && c.args.includes("orphan-cid"))).toBe(true);
		expect(calls.some((c) => c.args[0] === "network" && c.args[1] === "rm" && c.args.includes("orphan-net"))).toBe(true);
		expect(calls.some((c) => c.args[0] === "volume" && c.args[1] === "rm" && c.args.includes("orphan-vol"))).toBe(true);

		// Never deletes any Docker image or passes --rmi.
		for (const call of calls) {
			expect(call.args).not.toContain("--rmi");
			expect(call.args[0]).not.toBe("rmi");
			expect(call.args[0]).not.toBe("image");
		}
	});
});

describe("TestLifecycle and signal teardown", () => {
	function createFakeReaperFactory() {
		const instances: { pid: number; messages: ReaperMessage[]; closed: boolean }[] = [];
		const spawnReaper = (): ReaperHandle => {
			const record = { pid: 50_000 + instances.length, messages: [] as ReaperMessage[], closed: false };
			instances.push(record);
			return {
				pid: record.pid,
				send(msg: ReaperMessage) {
					if (!record.closed) record.messages.push(msg);
				},
				close() {
					record.closed = true;
				},
			};
		};
		return { instances, spawnReaper };
	}

	function createFakeSignalTarget() {
		const listeners: Record<"SIGINT" | "SIGTERM", Set<() => void>> = {
			SIGINT: new Set(),
			SIGTERM: new Set(),
		};
		return {
			listeners,
			on(sig: "SIGINT" | "SIGTERM", fn: () => void) {
				listeners[sig].add(fn);
			},
			off(sig: "SIGINT" | "SIGTERM", fn: () => void) {
				listeners[sig].delete(fn);
			},
			emit(sig: "SIGINT" | "SIGTERM") {
				for (const fn of [...listeners[sig]]) fn();
			},
		};
	}

	test("spawns the reaper lazily on first registration and closes it when active resources return to zero", () => {
		const { instances, spawnReaper } = createFakeReaperFactory();
		const signals = createFakeSignalTarget();
		const lifecycle = new TestLifecycle({
			spawnReaper,
			signalTarget: signals,
			exit: () => {},
		});

		// Nothing spawned before first registration.
		expect(instances).toHaveLength(0);
		expect(signals.listeners.SIGINT.size).toBe(0);

		lifecycle.registerContainer("ms-test-standalone-1");
		expect(instances).toHaveLength(1);
		expect(signals.listeners.SIGINT.size).toBe(1);
		expect(signals.listeners.SIGTERM.size).toBe(1);
		expect(instances[0]?.messages).toEqual([{ op: "register-container", name: "ms-test-standalone-1" }]);
		expect(instances[0]?.closed).toBe(false);

		lifecycle.unregisterContainer("ms-test-standalone-1");
		expect(instances[0]?.messages).toEqual([
			{ op: "register-container", name: "ms-test-standalone-1" },
			{ op: "unregister-container", name: "ms-test-standalone-1" },
		]);
		expect(instances[0]?.closed).toBe(true);
		expect(signals.listeners.SIGINT.size).toBe(0);
		expect(signals.listeners.SIGTERM.size).toBe(0);

		// A subsequent registration lazily spawns a fresh reaper.
		lifecycle.registerContainer("ms-test-standalone-2");
		expect(instances).toHaveLength(2);
		expect(instances[1]?.closed).toBe(false);
		lifecycle.unregisterContainer("ms-test-standalone-2");
		expect(instances[1]?.closed).toBe(true);
	});

	test("SIGINT and SIGTERM tear down every active stack and container once, idempotently, before exiting", async () => {
		const { instances, spawnReaper } = createFakeReaperFactory();
		const signals = createFakeSignalTarget();
		const events: string[] = [];
		const exitCodes: number[] = [];

		let resolveExit!: () => void;
		const exited = new Promise<void>((r) => {
			resolveExit = r;
		});

		const lifecycle = new TestLifecycle({
			spawnReaper,
			signalTarget: signals,
			runDocker: async (args) => {
				events.push(`docker:${args.join(" ")}`);
				return { output: "", status: 0 };
			},
			exit: (code) => {
				exitCodes.push(code);
				resolveExit();
			},
		});

		const stack = createTestStack({
			project: "ms-test-sig-1",
			lifecycle,
			fetchWithTimeout: async () => new Response("{}", { status: 200 }),
			runDocker: async (args) => {
				events.push(`stack-docker:${args.join(" ")}`);
				if (args.includes("down")) await new Promise((r) => setTimeout(r, 30));
				return { output: "", status: 0 };
			},
			runDockerStreams: async (args) => {
				if (args.includes("port") && args.at(-1) === "8080") return { stdout: "127.0.0.1:51111\n", stderr: "", status: 0 };
				if (args.includes("port") && args.at(-1) === "8443") return { stdout: "127.0.0.1:51112\n", stderr: "", status: 0 };
				return { stdout: "", stderr: "", status: 0 };
			},
		});

		await stack.up();
		// Registration happened BEFORE `up -d` ran.
		expect(instances[0]?.messages[0]?.op).toBe("register-stack");

		lifecycle.registerContainer("ms-test-standalone-a");
		stack.trackContainer("ms-test-sig-1-tone");

		// Emit SIGINT twice in quick succession — teardown must run only once.
		signals.emit("SIGINT");
		signals.emit("SIGINT");
		await exited;

		expect(exitCodes).toEqual([130]);
		const downCalls = events.filter((e) => e.includes("down -v --remove-orphans"));
		expect(downCalls).toHaveLength(1);
		// Standalone/tracked containers removed before compose down.
		const rmIdx = events.findIndex((e) => e.startsWith("docker:rm -f "));
		const downIdx = events.findIndex((e) => e.includes("down -v --remove-orphans"));
		expect(rmIdx).toBeGreaterThanOrEqual(0);
		expect(downIdx).toBeGreaterThan(rmIdx);
		expect(instances[0]?.closed).toBe(true);
	});
});

interface ChildRunInfo {
	pid: number;
	project: string;
	network: string;
	helperContainer: string;
	standaloneContainer: string;
	reaperPid: number;
}

function nonEmptyLines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

async function queryRunLeftovers(info: ChildRunInfo): Promise<{
	containers: string[];
	networks: string[];
	volumes: string[];
}> {
	const pidLabel = `${TEST_OWNER_PID_LABEL}=${info.pid}`;
	const projectLabel = `com.docker.compose.project=${info.project}`;

	const [
		byProjectContainers,
		byPidContainers,
		byHelperName,
		byStandaloneName,
		byProjectNetworks,
		byPidNetworks,
		byProjectVolumes,
		byPidVolumes,
	] = await Promise.all([
		dockerStreams(["ps", "-aq", "--filter", `label=${projectLabel}`]),
		dockerStreams(["ps", "-aq", "--filter", `label=${TEST_LABEL_KEY}=true`, "--filter", `label=${pidLabel}`]),
		dockerStreams(["ps", "-aq", "--filter", `name=^/${info.helperContainer}$`]),
		dockerStreams(["ps", "-aq", "--filter", `name=^/${info.standaloneContainer}$`]),
		dockerStreams(["network", "ls", "-q", "--filter", `label=${projectLabel}`]),
		dockerStreams(["network", "ls", "-q", "--filter", `label=${TEST_LABEL_KEY}=true`, "--filter", `label=${pidLabel}`]),
		dockerStreams(["volume", "ls", "-q", "--filter", `label=${projectLabel}`]),
		dockerStreams(["volume", "ls", "-q", "--filter", `label=${TEST_LABEL_KEY}=true`, "--filter", `label=${pidLabel}`]),
	]);

	const containers = Array.from(
		new Set([
			...nonEmptyLines(byProjectContainers.stdout),
			...nonEmptyLines(byPidContainers.stdout),
			...nonEmptyLines(byHelperName.stdout),
			...nonEmptyLines(byStandaloneName.stdout),
		]),
	);
	const networks = Array.from(
		new Set([
			...nonEmptyLines(byProjectNetworks.stdout),
			...nonEmptyLines(byPidNetworks.stdout),
		]),
	);
	const volumes = Array.from(
		new Set([
			...nonEmptyLines(byProjectVolumes.stdout),
			...nonEmptyLines(byPidVolumes.stdout),
		]),
	);

	return { containers, networks, volumes };
}

function buildChildScript(mode: "wait-for-signal" | "clean-exit"): string {
	return `
import {
	createTestStack,
	defaultLifecycle,
	docker,
	mediamtxImage,
	registerTestContainer,
	testLabelArgs,
	uniqueContainerName,
	unregisterTestContainer,
} from "./test/helpers.ts";

const stack = createTestStack();
await stack.up();

const image = mediamtxImage();
const helper = await stack.runContainer(
	"helper",
	["--entrypoint", "sh", image, "-c", "sleep 300"],
	{ detach: true, removeOnExit: true, attachNetwork: true },
);
if (helper.status !== 0) {
	throw new Error("failed to start helper container: " + helper.output);
}

const standalone = uniqueContainerName("teardown-standalone");
registerTestContainer(standalone);
const standaloneStart = await docker([
	"run",
	"-d",
	"--rm",
	"--name",
	standalone,
	...testLabelArgs(),
	"--entrypoint",
	"sh",
	image,
	"-c",
	"sleep 300",
]);
if (standaloneStart.status !== 0) {
	throw new Error("failed to start standalone container: " + standaloneStart.output);
}

const info = {
	pid: process.pid,
	project: stack.project,
	network: stack.network,
	helperContainer: helper.name,
	standaloneContainer: standalone,
	reaperPid: defaultLifecycle.reaperPid,
};

if (${JSON.stringify(mode)} === "clean-exit") {
	await docker(["rm", "-f", standalone]);
	unregisterTestContainer(standalone);
	await stack.down();
	console.log("READY:" + JSON.stringify(info));
	process.exit(0);
}

console.log("READY:" + JSON.stringify(info));
setInterval(() => {}, 60_000);
`;
}

async function spawnLiveChild(mode: "wait-for-signal" | "clean-exit"): Promise<{
	proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	info: ChildRunInfo;
}> {
	const proc = Bun.spawn([process.execPath, "-e", buildChildScript(mode)], {
		cwd: ROOT,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});

	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let stdoutBuf = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			stdoutBuf += decoder.decode(value, { stream: true });
			const lines = stdoutBuf.split("\n");
			for (const line of lines) {
				if (line.startsWith("READY:")) {
					const info = JSON.parse(line.slice("READY:".length)) as ChildRunInfo;
					reader.releaseLock();
					return { proc, info };
				}
			}
		}
	} catch {
		// Fall through to error reporting below.
	}
	const stderr = await new Response(proc.stderr).text();
	const exitCode = await proc.exited;
	throw new Error(`child process failed before READY (exit ${exitCode}):\nstdout: ${stdoutBuf}\nstderr: ${stderr}`);
}

async function waitForReaperExit(reaperPid: number, timeoutMs = 10_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!pidIsAlive(reaperPid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return !pidIsAlive(reaperPid);
}

describe("interrupt-safe and crash-safe teardown against Docker", () => {
	const siblingStack = createTestStack();

	beforeAll(async () => {
		await siblingStack.up();
	}, 60_000);

	afterAll(async () => {
		await siblingStack.down();
	}, 60_000);

	async function expectSiblingAndImageUntouched(): Promise<void> {
		const res = await fetchWithTimeout(`${siblingStack.listenUrl}/channels.json`, 2000);
		expect(res?.ok).toBe(true);
		const ps = await siblingStack.composeStreams(["ps", "-q"]);
		expect(nonEmptyLines(ps.stdout).length).toBeGreaterThanOrEqual(2);
		const img = await docker(["image", "inspect", testCaddyImage()]);
		expect(img.status).toBe(0);
	}

	test(
		"SIGINT tears down the Compose stack, volumes, network, and ad-hoc containers before exiting, leaving a sibling stack and cached image intact",
		async () => {
			const { proc, info } = await spawnLiveChild("wait-for-signal");
			try {
				expect(info.reaperPid).toBeGreaterThan(0);
				// Confirm the child's resources actually exist before signaling.
				const before = await queryRunLeftovers(info);
				expect(before.containers.length).toBeGreaterThanOrEqual(4);
				expect(before.networks.length).toBeGreaterThanOrEqual(1);
				expect(before.volumes.length).toBeGreaterThanOrEqual(1);

				process.kill(proc.pid, "SIGINT");
				const exitCode = await proc.exited;
				expect(exitCode).toBe(130);

				const after = await queryRunLeftovers(info);
				expect(after).toEqual({ containers: [], networks: [], volumes: [] });
				expect(await waitForReaperExit(info.reaperPid)).toBe(true);
				await expectSiblingAndImageUntouched();
			} finally {
				try {
					process.kill(proc.pid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		},
		60_000,
	);

	test(
		"SIGTERM tears down the Compose stack, volumes, network, and ad-hoc containers before exiting",
		async () => {
			const { proc, info } = await spawnLiveChild("wait-for-signal");
			try {
				expect(info.reaperPid).toBeGreaterThan(0);
				const before = await queryRunLeftovers(info);
				expect(before.containers.length).toBeGreaterThanOrEqual(4);

				process.kill(proc.pid, "SIGTERM");
				const exitCode = await proc.exited;
				expect(exitCode).toBe(143);

				const after = await queryRunLeftovers(info);
				expect(after).toEqual({ containers: [], networks: [], volumes: [] });
				expect(await waitForReaperExit(info.reaperPid)).toBe(true);
				await expectSiblingAndImageUntouched();
			} finally {
				try {
					process.kill(proc.pid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		},
		60_000,
	);

	test(
		"SIGKILL wakes the detached pipe-watching reaper on EOF and removes all containers, networks, and volumes within seconds while preserving sibling stack and cached image",
		async () => {
			const { proc, info } = await spawnLiveChild("wait-for-signal");
			try {
				expect(info.reaperPid).toBeGreaterThan(0);
				expect(pidIsAlive(info.reaperPid)).toBe(true);

				const before = await queryRunLeftovers(info);
				expect(before.containers.length).toBeGreaterThanOrEqual(4);
				expect(before.networks.length).toBeGreaterThanOrEqual(1);
				expect(before.volumes.length).toBeGreaterThanOrEqual(1);

				process.kill(proc.pid, "SIGKILL");
				await proc.exited;

				// The detached reaper wakes on kernel EOF and clears every container,
				// network, and volume created by the killed process within seconds.
				const cleaned = await pollUntil(20, async () => {
					const rem = await queryRunLeftovers(info);
					return rem.containers.length === 0 && rem.networks.length === 0 && rem.volumes.length === 0;
				});
				const after = await queryRunLeftovers(info);
				expect(cleaned).toBe(true);
				expect(after).toEqual({ containers: [], networks: [], volumes: [] });
				expect(await waitForReaperExit(info.reaperPid)).toBe(true);
				await expectSiblingAndImageUntouched();
			} finally {
				try {
					process.kill(proc.pid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		},
		60_000,
	);

	test(
		"a clean test run leaves zero leftovers and zero lingering reaper processes behind",
		async () => {
			const { proc, info } = await spawnLiveChild("clean-exit");
			const exitCode = await proc.exited;
			expect(exitCode).toBe(0);
			expect(info.reaperPid).toBeGreaterThan(0);

			const after = await queryRunLeftovers(info);
			expect(after).toEqual({ containers: [], networks: [], volumes: [] });
			expect(await waitForReaperExit(info.reaperPid, 5_000)).toBe(true);
			await expectSiblingAndImageUntouched();
		},
		60_000,
	);
});
