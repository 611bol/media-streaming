// Shared zero-cycle Docker and process utilities used across test helpers,
// the detached reaper, and scripts/test-clean.ts.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

export const TEST_LABEL_KEY = "mediastreaming.test";
export const TEST_LABEL_VALUE = "true";
export const TEST_LABEL_FILTER = `label=${TEST_LABEL_KEY}=${TEST_LABEL_VALUE}`;
export const TEST_WORKTREE_LABEL = "mediastreaming.test.worktree";
export const TEST_OWNER_PID_LABEL = "mediastreaming.test.pid";

export const TEST_CADDY_IMAGE_DEFAULT = "media-streaming-caddy:test";
export const TEST_CADDY_IMAGE_PREFIX = "media-streaming-caddy:test-";

export interface DockerStreamResult {
	stdout: string;
	stderr: string;
	status: number;
}

export interface DockerOutputResult {
	output: string;
	status: number;
}

export type DockerRunner = (
	args: string[],
	env?: Record<string, string | undefined>,
) => Promise<DockerStreamResult>;

export type SimpleDockerRunner = (
	args: string[],
	env?: Record<string, string | undefined>,
) => Promise<DockerOutputResult>;

export function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function nonEmptyLines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

export function isNotFoundError(
	text: string,
	resource: "container" | "network" | "volume" | "image",
): boolean {
	if (new RegExp(`no such ${resource}`, "i").test(text)) return true;
	if (resource === "network" && /network .* not found/i.test(text)) return true;
	return false;
}

// Short deterministic hash of a worktree's absolute path, used to namespace
// per-stack Compose project names, ad-hoc container names, and lock paths.
export function worktreeHash(root: string = ROOT): string {
	return createHash("sha256").update(root).digest("hex").slice(0, 8);
}

export async function runStreams(
	command: string,
	args: string[],
	env?: Record<string, string | undefined>,
	cwd: string = ROOT,
): Promise<DockerStreamResult> {
	const proc = Bun.spawn([command, ...args], {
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

export function runDockerStreams(
	args: string[],
	env?: Record<string, string | undefined>,
	cwd: string = ROOT,
): Promise<DockerStreamResult> {
	return runStreams("docker", args, env, cwd);
}

export async function runDocker(
	args: string[],
	env?: Record<string, string | undefined>,
	cwd: string = ROOT,
): Promise<DockerOutputResult> {
	const { stdout, stderr, status } = await runDockerStreams(args, env, cwd);
	return { output: stdout + stderr, status };
}
