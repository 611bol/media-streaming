// Assertion helpers for test/page-test.ts, and only test/page-test.ts.
//
// test/lib.sh is what every other script in this suite shares, and it stays
// bash — test/typecheck-test.sh, test/config-test.sh, and test/stack-test.sh
// are unchanged by this file and keep using it. This module exists because
// test/page-test.sh itself moved to TypeScript; it is that one seam's own
// equivalent. assertContains, assertNotContains, assertEq, pollUntil, and
// summary are ported assertion-for-assertion from test/lib.sh, so every
// assertion built from them keeps its exact wording and exact pass/fail
// behavior. assertTrue and fetchWithTimeout are this file's own small
// additions — test/lib.sh had no shared helper for either shape, inlining
// them at their one call site instead.
//
// There is deliberately no test framework here, matching test/lib.sh's own
// stated reason: the project's established verification is a curl (now a
// fetch, or a browser probe) against a running stack, and these helpers are
// that same check with a pass/fail counter around it.

import { readFileSync } from "node:fs";

let testsRun = 0;
let testsFailed = 0;

// The media server image, read from docker-compose.yml so a test can never
// assert against a different image from the one production runs.
export function mediamtxImage(root: string): string {
	const compose = readFileSync(`${root}/docker-compose.yml`, "utf8");
	const match = compose.match(/^ *image: *(bluenviron\/mediamtx.*)$/m);
	if (!match) throw new Error("docker-compose.yml names no bluenviron/mediamtx image");
	return match[1].trim();
}

function pass(name: string): void {
	testsRun++;
	console.log(`  ok   ${name}`);
}

function fail(name: string, detail?: string): void {
	testsRun++;
	testsFailed++;
	console.log(`  FAIL ${name}`);
	if (detail) console.log(`       ${detail}`);
}

export function assertContains(name: string, haystack: string, needle: string): void {
	if (haystack.includes(needle)) pass(name);
	else fail(name, `expected to find: ${needle}`);
}

export function assertNotContains(name: string, haystack: string, needle: string): void {
	if (!haystack.includes(needle)) pass(name);
	else fail(name, `expected NOT to find: ${needle}`);
}

export function assertEq(name: string, actual: string, expected: string): void {
	if (actual === expected) pass(name);
	else fail(name, `expected '${expected}', got '${actual}'`);
}

// A named condition, so a call reads as what it asserts rather than as a
// boolean the reader must go find the meaning of.
export function assertTrue(name: string, condition: boolean, detail?: string): void {
	if (condition) pass(name);
	else fail(name, detail);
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

// fetchWithTimeout(url, timeoutMs)
//
// A fetch that gives up after timeoutMs rather than hanging on a server that
// never answers, resolving null on any failure — a timed-out request, a
// dropped connection, an unreachable host — so a caller can treat "no
// answer" as one case instead of catching separately. Every wait in this
// seam that polls a URL shares this one shape.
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

export function summary(name: string): boolean {
	console.log(`\n${name}: ${testsRun} run, ${testsFailed} failed`);
	return testsFailed === 0;
}
