// Interrupt-safe (SIGINT/SIGTERM) and crash-safe (detached reaper) lifecycle
// coordination for all TestStacks and standalone test containers owned by the
// current process.

import { fileURLToPath } from "node:url";
import { isNotFoundError, ROOT, runDocker, type SimpleDockerRunner } from "./docker-utils";
import type { ReaperMessage } from "./reaper";

export type { SimpleDockerRunner };

const REAPER_SCRIPT = fileURLToPath(new URL("./reaper.ts", import.meta.url));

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
	runDocker?: SimpleDockerRunner;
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
	#inFlightStacks = new Map<string, number>();
	#inFlightContainers = new Map<string, number>();
	#keepArmedStacks = new Set<string>();
	#keepArmedContainers = new Set<string>();
	#reaper: ReaperHandle | null = null;
	#handlersInstalled = false;
	#teardownPromise: Promise<void> | null = null;
	#signalHandling = false;
	#shuttingDown = false;
	#teardownStarted = false;

	#spawnReaper: () => ReaperHandle;
	#runDocker: SimpleDockerRunner;
	#signalTarget: SignalTarget;
	#exit: (code: number) => void;
	#onSigint = () => this.#handleSignal(130);
	#onSigterm = () => this.#handleSignal(143);

	constructor(options: TestLifecycleOptions = {}) {
		this.#spawnReaper = options.spawnReaper ?? (() => spawnDetachedReaper());
		this.#runDocker = options.runDocker ?? runDocker;
		this.#signalTarget = options.signalTarget ?? process;
		this.#exit = options.exit ?? ((code) => process.exit(code));
	}

	get reaperPid(): number | null {
		return this.#reaper?.pid ?? null;
	}

	get teardownStarted(): boolean {
		return this.#teardownStarted;
	}

	beginStackCreate(project: string): void {
		this.#inFlightStacks.set(project, (this.#inFlightStacks.get(project) ?? 0) + 1);
		if (this.#teardownStarted) {
			this.#keepArmedStacks.add(project);
		}
	}

	endStackCreate(project: string): void {
		const count = (this.#inFlightStacks.get(project) ?? 0) - 1;
		if (count <= 0) this.#inFlightStacks.delete(project);
		else this.#inFlightStacks.set(project, count);
		this.#releaseIfIdle();
	}

	beginContainerCreate(name: string): void {
		this.#inFlightContainers.set(name, (this.#inFlightContainers.get(name) ?? 0) + 1);
		if (this.#teardownStarted) {
			this.#keepArmedContainers.add(name);
		}
	}

	endContainerCreate(name: string): void {
		const count = (this.#inFlightContainers.get(name) ?? 0) - 1;
		if (count <= 0) this.#inFlightContainers.delete(name);
		else this.#inFlightContainers.set(name, count);
		this.#releaseIfIdle();
	}

	isStackArmed(project: string): boolean {
		return this.#keepArmedStacks.has(project) || (this.#teardownStarted && this.#inFlightStacks.has(project));
	}

	isContainerArmed(name: string): boolean {
		return this.#keepArmedContainers.has(name) || (this.#teardownStarted && this.#inFlightContainers.has(name));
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
		if (
			this.#shuttingDown ||
			this.#stacks.size > 0 ||
			this.#containers.size > 0 ||
			this.#inFlightStacks.size > 0 ||
			this.#inFlightContainers.size > 0
		) {
			return;
		}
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
		if (this.isStackArmed(project)) return;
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
		if (this.isContainerArmed(name)) return;
		if (!this.#containers.delete(name)) return;
		this.#reaper?.send({ op: "unregister-container", name });
		this.#releaseIfIdle();
	}

	teardownAll(): Promise<void> {
		if (this.#teardownPromise) return this.#teardownPromise;
		this.#shuttingDown = true;
		this.#teardownStarted = true;

		// Any creation currently in flight when teardown begins may finish
		// creating containers right as this process exits. Keep those stacks
		// and containers armed on the reaper so EOF triggers a full sweep.
		for (const project of this.#inFlightStacks.keys()) {
			this.#keepArmedStacks.add(project);
		}
		for (const name of this.#inFlightContainers.keys()) {
			this.#keepArmedContainers.add(name);
		}

		this.#teardownPromise = (async () => {
			try {
				// Remove standalone and helper containers before Compose stacks so
				// attached containers never block network removal. Unregister a
				// container only when removal succeeded or confirmed its absence,
				// and never disarm a container whose creation was in flight.
				const containers = Array.from(this.#containers);
				if (containers.length > 0) {
					await Promise.all(
						containers.map((name) =>
							removeAndUnregisterContainer(name, {
								runDocker: this.#runDocker,
								lifecycle: this,
							}),
						),
					);
				}
				const stacks = Array.from(this.#stacks.values());
				if (stacks.length > 0) {
					await Promise.allSettled(stacks.map((stack) => stack.down()));
				}
			} finally {
				this.#shuttingDown = false;
				this.#teardownPromise = null;
				if (
					!this.#signalHandling &&
					this.#stacks.size === 0 &&
					this.#containers.size === 0 &&
					this.#inFlightStacks.size === 0 &&
					this.#inFlightContainers.size === 0
				) {
					this.#teardownStarted = false;
				}
				this.#releaseIfIdle();
			}
		})();
		return this.#teardownPromise;
	}

	#handleSignal(code: number): void {
		if (this.#signalHandling) return;
		this.#signalHandling = true;
		this.#teardownStarted = true;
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

export interface RemoveContainerOptions {
	runDocker?: SimpleDockerRunner;
	lifecycle?: TestLifecycle | null;
	onRemoved?: (name: string) => void;
	throwOnError?: boolean;
}

// Removes a container with `docker rm -f` and unregisters it from the lifecycle
// ONLY when Docker confirms removal (`status === 0`) or absence ("No such
// container"), while preserving keep-armed registrations if a signal arrived
// while the container was being created.
export async function removeAndUnregisterContainer(
	name: string,
	options: RemoveContainerOptions = {},
): Promise<boolean> {
	const execDocker = options.runDocker ?? runDocker;
	const lifecycle = options.lifecycle === undefined ? defaultLifecycle : options.lifecycle;
	try {
		const res = await execDocker(["rm", "-f", name]);
		if (res.status === 0 || isNotFoundError(res.output, "container")) {
			if (!lifecycle?.isContainerArmed(name)) {
				options.onRemoved?.(name);
				lifecycle?.unregisterContainer(name);
			}
			return true;
		}
		if (options.throwOnError) {
			throw new Error(`docker rm -f ${name} failed (status ${res.status}):\n${res.output}`);
		}
		return false;
	} catch (err) {
		if (options.throwOnError) throw err;
		return false;
	}
}

export interface WithRegisteredContainerOptions {
	lifecycle?: TestLifecycle | null;
	runDocker?: SimpleDockerRunner;
	removeOnExit?: boolean;
	onRegister?: (name: string) => void;
	onRemoved?: (name: string) => void;
}

// Registers a container BEFORE creation and brackets `createFn` with
// `beginContainerCreate` / `endContainerCreate` so any signal mid-`docker run`
// keeps the reaper armed for its settle sweep. When `removeOnExit` is true, or
// when `createFn` throws or finishes after teardown began, removes the
// container via `removeAndUnregisterContainer`.
export async function withRegisteredContainer<T>(
	name: string,
	createFn: () => Promise<T>,
	options: WithRegisteredContainerOptions = {},
): Promise<T> {
	const lifecycle = options.lifecycle === undefined ? defaultLifecycle : options.lifecycle;
	const execDocker = options.runDocker ?? runDocker;
	options.onRegister?.(name);
	lifecycle?.registerContainer(name);
	lifecycle?.beginContainerCreate(name);
	let removeNeeded = Boolean(options.removeOnExit);
	try {
		const result = await createFn();
		if (lifecycle?.teardownStarted) {
			removeNeeded = true;
		}
		return result;
	} catch (err) {
		removeNeeded = true;
		throw err;
	} finally {
		if (removeNeeded) {
			await removeAndUnregisterContainer(name, {
				runDocker: execDocker,
				lifecycle,
				onRemoved: options.onRemoved,
			});
		}
		lifecycle?.endContainerCreate(name);
	}
}

export interface WithRegisteredStackOptions {
	lifecycle?: TestLifecycle | null;
}

// Registers a Compose stack BEFORE creation and brackets `createFn` with
// `beginStackCreate` / `endStackCreate` so any signal mid-`compose up` keeps
// the stack armed on the reaper and cleans up if `createFn` finishes after
// teardown began.
export async function withRegisteredStack<T>(
	stack: RegisteredStack,
	createFn: () => Promise<T>,
	options: WithRegisteredStackOptions = {},
): Promise<T> {
	const lifecycle = options.lifecycle === undefined ? defaultLifecycle : options.lifecycle;
	lifecycle?.registerStack(stack);
	lifecycle?.beginStackCreate(stack.project);
	try {
		const result = await createFn();
		if (lifecycle?.teardownStarted) {
			await stack.down().catch(() => {});
		}
		return result;
	} catch (err) {
		if (lifecycle?.teardownStarted) {
			await stack.down().catch(() => {});
		}
		throw err;
	} finally {
		lifecycle?.endStackCreate(stack.project);
	}
}
