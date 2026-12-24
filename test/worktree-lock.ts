// Atomic directory-based lock for serializing worktree-local filesystem
// mutations (such as `bun install`, `bun run catalogs`, and generating
// `certs/`) across concurrent test processes in the same worktree.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pidIsAlive, worktreeHash } from "./docker-utils";

export interface WorktreeLockOptions {
	lockRootDir?: string;
	isPidAlive?: (pid: number) => boolean;
	now?: () => number;
	staleGraceMs?: number;
	pollMs?: number;
}

interface LockOwner {
	pid: number;
	token: string;
}

function readLockOwner(ownerFile: string): LockOwner | null {
	if (!existsSync(ownerFile)) return null;
	try {
		const raw = readFileSync(ownerFile, "utf8").trim();
		const parsed = JSON.parse(raw) as unknown;
		if (
			parsed &&
			typeof parsed === "object" &&
			typeof (parsed as { pid?: unknown }).pid === "number" &&
			Number.isInteger((parsed as { pid: number }).pid) &&
			(parsed as { pid: number }).pid > 0 &&
			typeof (parsed as { token?: unknown }).token === "string" &&
			(parsed as { token: string }).token.length > 0
		) {
			return {
				pid: (parsed as { pid: number }).pid,
				token: (parsed as { token: string }).token,
			};
		}
		return null;
	} catch {
		return null;
	}
}

export async function withWorktreeLock<T>(
	name: string,
	fn: () => Promise<T>,
	timeoutMs = 180_000,
	options: WorktreeLockOptions = {},
): Promise<T> {
	const safeName = name.replace(/[^a-zA-Z0-9_.-]/g, "-");
	const lockRoot = options.lockRootDir ?? tmpdir();
	const checkAlive = options.isPidAlive ?? pidIsAlive;
	const now = options.now ?? (() => Date.now());
	const staleGraceMs = options.staleGraceMs ?? 500;
	const pollMs = options.pollMs ?? 50;

	const lockDir = join(lockRoot, `ms-test-lock-${worktreeHash()}-${safeName}`);
	const ownerFile = join(lockDir, "owner.json");
	const token = randomUUID();
	const deadline = now() + timeoutMs;

	while (true) {
		try {
			mkdirSync(lockDir);
			writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token }));
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			// Reclaim locks left behind by a crashed/SIGKILL'd holder, but never
			// steal a lock whose holder PID is still alive.
			try {
				const ageMs = now() - statSync(lockDir).mtimeMs;
				if (ageMs > staleGraceMs) {
					const owner = readLockOwner(ownerFile);
					if (owner !== null) {
						if (!checkAlive(owner.pid)) {
							rmSync(lockDir, { recursive: true, force: true });
							continue;
						}
					} else if (ageMs > 5_000) {
						// Lock directory exists past grace period without a valid owner
						// record (e.g. holder died between mkdirSync and writeFileSync).
						rmSync(lockDir, { recursive: true, force: true });
						continue;
					}
				}
			} catch {
				// Lock disappeared between EEXIST and stat; retry immediately.
				continue;
			}
			if (now() >= deadline) {
				throw new Error(`timed out waiting for worktree lock ${lockDir}`);
			}
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	}

	try {
		return await fn();
	} finally {
		// Only remove the lock directory if our own token is still the owner.
		const currentOwner = readLockOwner(ownerFile);
		if (currentOwner?.token === token) {
			rmSync(lockDir, { recursive: true, force: true });
		}
	}
}
