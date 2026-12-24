// Type-check tests.
//
// A type error is a maintainer's mistake, caught at edit time, not a fault in
// a running stack. So this seam does not touch Docker Compose and does not
// drive a browser: it installs dependencies from the committed lockfile and
// runs the type checker, on the same shape as config.test.ts — run one
// external tool, capture its output, assert on the outcome.
//
// test/run.sh runs this first, ahead of config.test.ts, so the cheapest and
// fastest check fails first, before a maintainer waits on Docker Compose for
// a typo.
//
// Bun is assumed to be on the host for every seam now (see ADR 0007), so
// this runs `bun install --frozen-lockfile && bun run typecheck` directly —
// no more shelling into a separate `oven/bun` container.
//
// tsconfig.json's `include` covers both `web/**` and `test/**`, so this one
// run of `tsc --noEmit` catches a typo in the browser test harness
// (test/browser/*.ts, test/page-test.ts) exactly as it catches one in either
// page.

import { test, expect } from "bun:test";
import { run, withWorktreeLock } from "./helpers";

const TIMEOUT_MS = 180_000;

// Chained exactly as typecheck-test.sh chained them: install, then
// type-check, short-circuiting on a failed install. Run once — both tests
// below await the same promise, so asserting two things about the outcome
// never costs a second install.
async function installAndTypecheck(): Promise<{ output: string; status: number }> {
	return await withWorktreeLock("worktree-build", async () => {
		const install = await run("bun", ["install", "--frozen-lockfile"]);
		if (install.status !== 0) {
			return install;
		}
		const typecheck = await run("bun", ["run", "typecheck"]);
		return { output: install.output + typecheck.output, status: typecheck.status };
	});
}

const result = installAndTypecheck();

// "packages installed" on a first, uncached run, "installs across ...
// packages (no changes)" on a repeat run against the same node_modules —
// the wording differs, so this checks for the type-check step actually
// running rather than one particular install message.
test(
	"the type checker runs against tsconfig.json",
	async () => {
		const { output } = await result;
		expect(output).toContain("tsc --noEmit");
	},
	TIMEOUT_MS,
);

test(
	"the type checker exits clean",
	async () => {
		const { status } = await result;
		expect(status).toBe(0);
	},
	TIMEOUT_MS,
);
