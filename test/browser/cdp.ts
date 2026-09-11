// A browser, driven over Chrome's DevTools Protocol. No dependencies.
//
// test/lib.sh says there is deliberately no test framework here, and this file
// keeps that true. The suite needed a browser because curl sees playlists and
// not what a page shows a person; it did not need a browser framework. So this
// is the smallest thing that opens a page, reads what is on it, and clicks
// something — driven by test/browser/probes.ts, which test/page-test.ts runs.
//
// This runs under Bun, not the browser image's own Node (see test/page-test.ts's
// own note on why, and what that costs). Bun carries a global WebSocket and
// fetch, so the two together, plus the browser image's Chromium binary, need
// nothing else installed at test time. The image is used as a box with a
// browser in it, not as a framework.
//
// The browser has to be one that decodes AAC. Every Listener plays the AAC
// encoding (ADR 0006), so a browser without it cannot answer the one question
// the Listen Page tests exist to ask: does audio actually play? Chromium built
// without proprietary codecs answers `canPlayType('audio/mp4; codecs="mp4a.40.2"')`
// with an empty string, and the Listen Page then fails in the test for a reason
// that has nothing to do with the page. test/page-test.ts names the image.

import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

// The shape spawn() returns for stdio: ["ignore", "ignore", "pipe"] — no
// writable stdin, no readable stdout, a readable stderr. Named once so
// chromeArgs()'s caller and the Browser class agree on it.
type ChromeProcess = ChildProcessByStdio<null, null, Readable>;

const DEBUG_PORT = 9222;

interface LaunchOptions {
	autoplayPolicy?: string;
}

// The browser binary the image ships, named by the image rather than guessed
// here, so that changing the image is a one-line change in test/page-test.ts.
// The usual places are tried after that, so a person running this by hand does
// not have to know the variable exists.
function chromePath(): string {
	if (process.env.CHROME_PATH) return process.env.CHROME_PATH;

	for (const candidate of ["/usr/bin/chromium-browser", "/usr/bin/chromium"]) {
		if (existsSync(candidate)) return candidate;
	}

	// The Playwright image keeps its browser under a directory carrying the
	// build number, which changes when the image is bumped.
	const root = "/ms-playwright";
	const dir = existsSync(root)
		? readdirSync(root).find((name) => name.startsWith("chromium-"))
		: undefined;
	if (!dir) {
		throw new Error("no chromium found; set CHROME_PATH");
	}
	return join(root, dir, "chrome-linux", "chrome");
}

// Every flag here is load-bearing. Removing one fails as a hang or as a page
// that does nothing, so each says what it is for.
//
// `autoplayPolicy` defaults to disabling the check entirely: click() above
// dispatches an untrusted event, so almost every probe's programmatic
// play() calls would otherwise be refused for a reason that has nothing to
// do with the page under test. The one probe that exists to prove what a
// real, gesture-required browser does passes the real policy name here
// instead, and pairs it with tap() rather than click().
function chromeArgs(userDataDir: string, autoplayPolicy = "no-user-gesture-required"): string[] {
	return [
		"--headless=new",
		`--remote-debugging-port=${DEBUG_PORT}`,
		"--remote-debugging-address=127.0.0.1",
		`--user-data-dir=${userDataDir}`,

		// Chromium's sandbox needs privileges this container does not have,
		// and /dev/shm in a container is too small for it.
		"--no-sandbox",
		"--disable-dev-shm-usage",

		// The Interpreter origin is HTTPS with a certificate no browser trusts
		// by default. Without this the Broadcast Page does not load at all, and
		// with it the origin is still a secure context, which getUserMedia
		// requires.
		"--ignore-certificate-errors",

		// A headless browser has no microphone and nobody to grant it. The fake
		// device supplies a tone, and the fake UI answers the permission prompt
		// that would otherwise wait for a person who is not there.
		"--use-fake-device-for-media-stream",
		"--use-fake-ui-for-media-stream",
		`--autoplay-policy=${autoplayPolicy}`,

		"about:blank",
	];
}

async function readyWebSocketUrl(deadline: number): Promise<string> {
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
			const body = (await res.json()) as { webSocketDebuggerUrl?: string };
			if (body.webSocketDebuggerUrl) return body.webSocketDebuggerUrl;
		} catch {
			// Not listening yet.
		}
		await sleep(100);
	}
	throw new Error("the browser never opened its debugging port");
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
}

// One open page. Every method is something a person could do to it, or
// something a person could see on it.
export class Page {
	targetId = "";

	constructor(
		private readonly browser: Browser,
		private readonly sessionId: string,
	) {}

	// Deliberately Promise<any>, not a narrower or generic type: a raw
	// DevTools Protocol result's shape depends on which `method` was sent, and
	// every caller already destructures the one field it wants (`targetId`,
	// `result.value`, and so on) right where it calls this. A generic
	// `send<T>` would just move the same unchecked assumption to each call
	// site instead of removing it.
	send(method: string, params?: Record<string, unknown>): Promise<any> {
		return this.browser.send(method, params, this.sessionId);
	}

	async open(url: string): Promise<void> {
		await this.send("Page.navigate", { url });
		await this.send("Page.loadEventFired").catch(() => {});
		// Page.navigate resolves when the navigation commits, which is before
		// the page's own script has run. Wait for the document instead.
		await this.waitFor("document.readyState === 'complete'", 30000);
	}

	// The result of an expression, with a promise awaited if it returns one.
	// Also deliberately `any`: `expression` is a string of page JavaScript, so
	// its return value's type is whatever that string's author already knows
	// it to be — probes.ts reads the result as a string, a boolean, or an
	// object literal depending on which expression it passed, and TypeScript
	// has no way to connect those two without either a runtime schema check
	// this suite doesn't need or a generic parameter every call site would
	// have to state and could still get wrong.
	async evaluate(expression: string): Promise<any> {
		const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (exceptionDetails) {
			throw new Error(
				`the page threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`,
			);
		}
		return result.value;
	}

	// Everything the page shows a person, as text.
	text(): Promise<string> {
		return this.evaluate("document.body.innerText");
	}

	async click(selector: string): Promise<void> {
		const clicked = await this.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)});
			  if (!el) return false; el.click(); return true; })()`,
		);
		if (!clicked) throw new Error(`nothing on the page matches ${selector}`);
	}

	// A trusted input event, indistinguishable to the browser from a person's
	// finger. click() above calls el.click() from JavaScript, which Chrome never
	// counts as user activation — fine for almost every probe, because
	// chromeArgs() above runs with the autoplay check disabled. The one probe
	// that deliberately runs at the browser's real, strict autoplay policy
	// needs the real thing, which only a dispatched input event gives it.
	async tap(selector: string): Promise<void> {
		const rect = await this.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)});
			  if (!el) return null;
			  const r = el.getBoundingClientRect();
			  return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
		);
		if (!rect) throw new Error(`nothing on the page matches ${selector}`);
		await this.send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x: rect.x,
			y: rect.y,
			button: "left",
			clickCount: 1,
		});
		await this.send("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: rect.x,
			y: rect.y,
			button: "left",
			clickCount: 1,
		});
	}

	// Choose an option, and tell the page, exactly as a person choosing from a
	// dropdown does.
	async choose(selector: string, value: string): Promise<void> {
		const chosen = await this.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)});
			  if (!el) return false;
			  el.value = ${JSON.stringify(value)};
			  el.dispatchEvent(new Event('change', { bubbles: true }));
			  return el.value === ${JSON.stringify(value)}; })()`,
		);
		if (!chosen) throw new Error(`could not choose ${value} in ${selector}`);
	}

	// Poll an expression until it is true. Every wait in this suite waits for
	// the thing it needs, never for a guessed number of seconds — the same rule
	// poll_until states in test/lib.sh.
	async waitFor(expression: string, timeoutMs: number, what: string = expression): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		let lastError: Error | null = null;
		while (Date.now() < deadline) {
			try {
				if (await this.evaluate(expression)) return;
				lastError = null;
			} catch (err) {
				lastError = err as Error;
			}
			await sleep(200);
		}
		throw new Error(`waited ${timeoutMs}ms and never saw: ${what}` + (lastError ? ` (last error: ${lastError.message})` : ""));
	}

	// Wait for words to appear on the page, which is what a test about a
	// message is really waiting for.
	async waitForText(needle: string, timeoutMs: number): Promise<void> {
		await this.waitFor(
			`document.body.innerText.includes(${JSON.stringify(needle)})`,
			timeoutMs,
			`the page to show ${JSON.stringify(needle)}`,
		);
	}

	// Every URL this page has asked the network for, in order. It is how a test
	// sees WHICH encoding a phone actually played: a media element driven
	// through a player library reports a `blob:` source, so the playlist it is
	// really reading is observable here and nowhere else.
	requests(): string[] {
		return this.browser.requests.get(this.sessionId) ?? [];
	}

	// Cut this page off from the network, so that "this phone is offline" can
	// be told apart from "the Channel is not Live".
	async setOffline(offline: boolean): Promise<void> {
		await this.send("Network.emulateNetworkConditions", {
			offline,
			latency: 0,
			downloadThroughput: -1,
			uploadThroughput: -1,
		});
	}

	async close(): Promise<void> {
		await this.browser.send("Target.closeTarget", { targetId: this.targetId });
	}
}

class Browser {
	private nextId = 1;
	private readonly pending = new Map<number, PendingCall>();
	// What each open page has asked the network for, keyed by that page.
	readonly requests = new Map<string, string[]>();

	constructor(
		private readonly ws: WebSocket,
		private readonly process: ChromeProcess,
		readonly userDataDir: string,
	) {
		ws.addEventListener("message", (event) => {
			const message = JSON.parse(event.data as string);
			if (message.method === "Network.requestWillBeSent" && message.sessionId) {
				const seen = this.requests.get(message.sessionId) ?? [];
				seen.push(message.params.request.url);
				this.requests.set(message.sessionId, seen);
				return;
			}
			if (message.id && this.pending.has(message.id)) {
				const { resolve, reject } = this.pending.get(message.id)!;
				this.pending.delete(message.id);
				if (message.error) reject(new Error(message.error.message));
				else resolve(message.result);
				return;
			}
			// A page's own errors are printed rather than swallowed. A broken
			// page should fail as a broken page, not as a mysterious timeout.
			if (message.method === "Runtime.exceptionThrown") {
				const text = message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text;
				console.error(`  [page error] ${text}`);
			}
		});
	}

	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
			this.ws.send(JSON.stringify({ id, method, params, sessionId }));
			setTimeout(() => {
				if (this.pending.delete(id)) {
					reject(new Error(`${method} never answered`));
				}
			}, 60000);
		});
	}

	// A fresh page, isolated from every other page this browser has open.
	// Isolated, because "reopening the page" must be able to find what the last
	// visit remembered, while an unrelated page must not.
	async newPage(): Promise<Page> {
		const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
		const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
		const page = new Page(this, sessionId);
		page.targetId = targetId;
		await page.send("Page.enable");
		await page.send("Runtime.enable");
		await page.send("Network.enable");
		return page;
	}

	async close(): Promise<void> {
		try {
			this.ws.close();
		} catch {
			// Already gone.
		}
		this.process.kill("SIGKILL");
	}
}

export type { Browser };

// Start a browser, and give it back once it answers.
export async function launch({ autoplayPolicy }: LaunchOptions = {}): Promise<Browser> {
	const userDataDir = mkdtempSync(join(tmpdir(), "browser-probe-"));
	const child = spawn(chromePath(), chromeArgs(userDataDir, autoplayPolicy), {
		stdio: ["ignore", "ignore", "pipe"],
	});
	child.stderr.on("data", () => {
		// Chromium is noisy on stderr about GPUs and DBus in a container. The
		// probes report failure themselves, so this is dropped on purpose.
	});

	const url = await readyWebSocketUrl(Date.now() + 30000);
	const ws = new WebSocket(url);
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("the browser refused the debugging connection")), { once: true });
	});
	return new Browser(ws, child, userDataDir);
}
