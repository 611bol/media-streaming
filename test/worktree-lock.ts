// Atomic directory-based lock for serializing worktree-local filesystem
// mutations (such as `bun install`, `bun run catalogs`, and generating
// `certs/`) across concurrent test processes in the same worktree.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pidIsAlive, worktreeHash } from "./docker-utils";

export interface WorktreeLockOptions {
	lockRootDir?: string;
	isPidAlive?: (pid: number) => boolean;
	now?: () => number;
	staleGraceMs?: number;
	reclaimStaleMs?: number;
	pollMs?: number;
}

interface LockOwner {
	pid: number;
	token: string;
}

function readLockOwner(ownerFile: string): LockOwner | null {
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

function writeLockOwnerAtomic(dir: string, ownerFile: string, token: string): void {
	const tmpFile = join(dir, `owner.${process.pid}.${token}.tmp`);
	try {
		writeFileSync(tmpFile, JSON.stringify({ pid: process.pid, token }));
		renameSync(tmpFile, ownerFile);
	} catch (err) {
		try {
			rmSync(tmpFile, { force: true });
		} catch {
			// Ignore temp cleanup errors.
		}
		throw err;
	}
}

function isTransientLockRaceError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | null)?.code;
	return code === "ENOENT" || code === "EINVAL" || code === "ENOTDIR";
}

// Reclaims a stale lock directory while holding an exclusive sibling
// `${lockDir}.reclaim` directory, re-reading `owner.json` inside that lock to
// serialize concurrent contenders so one does not delete another winner's
// freshly acquired lock. (A separate dead-reclaimer fallback removes an expired
// `.reclaim` directory if a previous reclaimer crashed while holding it.)
function tryReclaimStaleLock(params: {
	lockDir: string;
	reclaimDir: string;
	ownerFile: string;
	checkAlive: (pid: number) => boolean;
	now: () => number;
	staleGraceMs: number;
	reclaimStaleMs: number;
}): boolean {
	const { lockDir, reclaimDir, ownerFile, checkAlive, now, staleGraceMs, reclaimStaleMs } = params;

	let initialStat;
	try {
		initialStat = statSync(lockDir);
	} catch {
		return true; // Lock disappeared concurrently; retry acquire immediately.
	}
	if (now() - initialStat.mtimeMs <= staleGraceMs) {
		return false;
	}

	const reclaimOwnerFile = join(reclaimDir, "owner.json");
	const reclaimToken = randomUUID();
	let reclaimAcquired = false;
	try {
		mkdirSync(reclaimDir);
		reclaimAcquired = true;
		writeLockOwnerAtomic(reclaimDir, reclaimOwnerFile, reclaimToken);
	} catch (err) {
		if (reclaimAcquired) {
			try {
				const current = readLockOwner(reclaimOwnerFile);
				if (current === null || current.token === reclaimToken) {
					rmSync(reclaimDir, { recursive: true, force: true });
				}
			} catch {
				// Ignore cleanup race.
			}
			return false;
		}
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			// If a process died while holding `.reclaim` past reclaimStaleMs, remove it.
			try {
				const reclaimAgeMs = now() - statSync(reclaimDir).mtimeMs;
				if (reclaimAgeMs > reclaimStaleMs) {
					const reclaimOwner = readLockOwner(reclaimOwnerFile);
					if (reclaimOwner === null || !checkAlive(reclaimOwner.pid)) {
						rmSync(reclaimDir, { recursive: true, force: true });
					}
				}
			} catch {
				// Disappeared concurrently.
			}
		}
		return false;
	}

	try {
		// Re-stat and re-read owner.json INSIDE the exclusive reclaim lock.
		let lockStat;
		try {
			lockStat = statSync(lockDir);
		} catch {
			return true;
		}
		const ageMs = now() - lockStat.mtimeMs;
		if (ageMs <= staleGraceMs) {
			return false;
		}
		const owner = readLockOwner(ownerFile);
		if (owner !== null) {
			if (!checkAlive(owner.pid)) {
				rmSync(lockDir, { recursive: true, force: true });
				return true;
			}
			return false;
		}
		if (ageMs > reclaimStaleMs) {
			// Lock directory exists past grace period without a valid owner
			// record (e.g. holder died between mkdirSync and atomic renameSync).
			rmSync(lockDir, { recursive: true, force: true });
			return true;
		}
		return false;
	} catch {
		return false;
	} finally {
		try {
			const current = readLockOwner(reclaimOwnerFile);
			if (current === null || current.token === reclaimToken) {
				rmSync(reclaimDir, { recursive: true, force: true });
			}
		} catch {
			// Ignore if already removed.
		}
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
	const reclaimStaleMs = options.reclaimStaleMs ?? 5_000;
	const pollMs = options.pollMs ?? 50;

	const lockDir = join(lockRoot, `ms-test-lock-${worktreeHash()}-${safeName}`);
	const reclaimDir = `${lockDir}.reclaim`;
	const ownerFile = join(lockDir, "owner.json");
	const token = randomUUID();
	const deadline = now() + timeoutMs;

	while (true) {
		let acquired = false;
		try {
			mkdirSync(lockDir);
			acquired = true;
			writeLockOwnerAtomic(lockDir, ownerFile, token);
			break;
		} catch (err) {
			if (acquired) {
				try {
					const current = readLockOwner(ownerFile);
					if (current === null || current.token === token) {
						rmSync(lockDir, { recursive: true, force: true });
					}
				} catch {
					// Already gone.
				}
				if (isTransientLockRaceError(err)) {
					if (now() >= deadline) {
						throw new Error(`timed out waiting for worktree lock ${lockDir}`);
					}
					await new Promise((resolve) => setTimeout(resolve, pollMs));
					continue;
				}
				throw err;
			}
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") {
				if (isTransientLockRaceError(err) && existsSync(lockRoot)) {
					if (now() >= deadline) {
						throw new Error(`timed out waiting for worktree lock ${lockDir}`);
					}
					await new Promise((resolve) => setTimeout(resolve, pollMs));
					continue;
				}
				throw err;
			}

			const reclaimed = tryReclaimStaleLock({
				lockDir,
				reclaimDir,
				ownerFile,
				checkAlive,
				now,
				staleGraceMs,
				reclaimStaleMs,
			});
			if (now() >= deadline) {
				throw new Error(`timed out waiting for worktree lock ${lockDir}`);
			}
			if (reclaimed) {
				continue;
			}
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	}

	try {
		return await fn();
	} finally {
		// Only remove the lock directory if our own token is still the owner.
		try {
			const currentOwner = readLockOwner(ownerFile);
			if (currentOwner?.token === token) {
				rmSync(lockDir, { recursive: true, force: true });
			}
		} catch {
			// Lock was already removed or cannot be inspected.
		}
	}
}
