// The HappyDOM seam: everything test/page-test.ts used to check that does not
// decode audio, answer canPlayType, enforce a real autoplay policy, or
// publish over WHIP from a page. See issue #26 and ADR 0007 for why this seam
// exists beside test/page.test.ts (the real-browser seam, Bun.WebView, which
// keeps every scenario this file must never touch).
//
// HappyDOM is registered globally, once, at this file's own top — not through
// a suite-wide bunfig.toml preload. This file is its own separate `bun test`
// process (see package.json's "test" script), specifically so the
// document/window/fetch globals HappyDOM installs never reach
// typecheck.test.ts, config.test.ts, stack.test.ts, or page.test.ts.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { DetachedWindowAPI } from "happy-dom";

// GlobalRegistrator.register() adds `window.happyDOM` at runtime, but does
// not itself declare it on the DOM lib's own `Window` type — this file is
// the one place in the repository that needs it, so it is declared here
// rather than widened for every other file tsconfig.json's `web/**/*.ts`
// include also covers.
declare global {
	interface Window {
		happyDOM: DetachedWindowAPI;
	}
}

// Bun's own native fetch, captured before GlobalRegistrator replaces
// globalThis.fetch with HappyDOM's Window-bound one. Every fetch THIS FILE's
// own test code makes to check on the server — bringUpTestStack's readiness
// poll, and the occupied-Channel scenario's own playlist check — uses this,
// never the page-bound one. HappyDOM's fetch enforces a genuine Mixed
// Content check (https page -> http request throws SecurityError) keyed off
// whatever `window.location` a PRIOR scenario in this file last left behind
// (window.happyDOM.setURL persists across scenarios, on purpose — see
// openListenPage/openBroadcastPage) — a real browser behaviour, correctly
// reproduced, but the wrong thing to have gate a same-process test helper
// that is not simulating any one page's own network access. See this file's
// report to the caller for the failure this produced before the fix.
const nativeFetch: typeof fetch = globalThis.fetch;
// Captured for the same reason as nativeFetch: HappyDOM replaces
// AbortController too, and its AbortSignal is a different class from a
// different realm than the one Bun's own (native) fetch recognises — a
// signal built from the post-registration global silently failed to abort
// anything against nativeFetch and, worse, made every rawFetchWithTimeout
// call throw and get swallowed by its own catch, so bringUpTestStack's
// readiness poll always saw `null` even while curl, run right alongside it,
// got 200 on the first try. See this file's report for the exact failure.
const NativeAbortController: typeof AbortController = globalThis.AbortController;

await GlobalRegistrator.register({
	settings: {
		fetch: {
			// The Broadcast Page is HTTPS with a certs/ placeholder no browser
			// trusts by default (see CLAUDE.md's certs/ gotcha). The
			// real-browser seam's Chrome containers are launched with
			// --ignore-certificate-errors for the same reason.
			disableStrictSSL: true,
			// This file's own helpers (stack readiness polling, and the
			// stack-driven waits below) fetch both the Listener origin and
			// the Interpreter origin from outside any one page's document,
			// which HappyDOM's default same-origin policy would otherwise
			// block. Neither page's OWN same-origin behaviour is what this
			// suite is testing — that is a browser concern the real-browser
			// seam already covers — so this is disabled suite-wide rather
			// than proven per request.
			disableSameOriginPolicy: true,
		},
	},
});

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createTestStack, pollUntil, prepareStack, ROOT, run, type TestStack } from "./helpers";

// Certs, images and the compiled catalogues are made before any hook timer
// starts (see helpers.ts).
await prepareStack();

// Imported only once the catalogues it bundles are compiled.
const { LANGUAGES, LANGUAGE_NAMES, bestLanguage } = await import("../web/shared/i18n");

// A fetch that gives up after timeoutMs, resolving null on any failure —
// the same shape as helpers.ts's own fetchWithTimeout, but built on the
// captured native fetch (see nativeFetch's own comment above) rather than
// on whatever globalThis.fetch currently is.
async function rawFetchWithTimeout(url: string, timeoutMs: number): Promise<Response | null> {
	try {
		const controller = new NativeAbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
		const res = await nativeFetch(url, { signal: controller.signal });
		clearTimeout(timeout);
		return res;
	} catch {
		return null;
	}
}

// Each describe block brings up its own isolated TestStack with its own
// ephemeral ports, passing rawFetchWithTimeout so readiness polling uses Bun's
// captured native fetch rather than HappyDOM's post-registration fetch.
let activeStack: TestStack | null = null;

function currentStack(): TestStack {
	if (!activeStack) throw new Error("no active TestStack; call bringUpTestStack() in beforeAll");
	return activeStack;
}

async function bringUpTestStack(): Promise<TestStack> {
	const stack = createTestStack({ fetchWithTimeout: rawFetchWithTimeout });
	await stack.up();
	activeStack = stack;
	return stack;
}

async function tearDownTestStack(): Promise<void> {
	const stack = activeStack;
	activeStack = null;
	if (stack) await stack.down();
}

// --- a fake microphone and level-meter graph, for the Broadcast Page -------
//
// getUserMedia, MediaStream, and the whole Web Audio API do not exist in
// HappyDOM at all — not a fidelity question the way the History API is
// (ADR 0007's own flagged risk), just a total absence, the same as in any
// other non-browser DOM engine. web/broadcast/broadcast-controller.ts's start() awaits
// fillInputs() before it ever reaches checkOccupancy() — so without a
// getUserMedia that resolves, EVERY Broadcast Page scenario in this file
// would dead-end at "no microphone" before its own occupancy poll ever ran.
// Nothing about audio actually flowing through the fakes below is asserted
// anywhere in this file: the real microphone and the real level meter stay
// covered by test/page.test.ts's "an Interpreter looks at the controls",
// which keeps driving a real fake-device Chrome container. See this file's
// report to the caller for the full reasoning.
class FakeMediaStreamTrack {
	kind = "audio";
	enabled = true;
	stopped = false;
	stop(): void {
		this.stopped = true;
	}
	clone(): FakeMediaStreamTrack {
		const copy = new FakeMediaStreamTrack();
		clones.push(copy);
		return copy;
	}
	getSettings(): MediaTrackSettings {
		return { deviceId: "fake-microphone" } as MediaTrackSettings;
	}
}

// Every clone the page made of the fake microphone's track, newest last. The
// page sends a clone and mutes the clone, never the original.
const clones: FakeMediaStreamTrack[] = [];

class FakeMediaStream {
	#tracks = [new FakeMediaStreamTrack()];
	getAudioTracks(): FakeMediaStreamTrack[] {
		return this.#tracks;
	}
	getTracks(): FakeMediaStreamTrack[] {
		return this.#tracks;
	}
}

class FakeAnalyserNode {
	fftSize = 1024;
	connect(): void {}
	getFloatTimeDomainData(array: Float32Array): void {
		array.fill(0);
	}
}

class FakeAudioContext {
	destination = {};
	resume(): Promise<void> {
		return Promise.resolve();
	}
	createAnalyser(): FakeAnalyserNode {
		return new FakeAnalyserNode();
	}
	createGain(): { gain: { value: number }; connect(): void } {
		return { gain: { value: 0 }, connect(): void {} };
	}
	createMediaStreamSource(): { connect(): void; disconnect(): void } {
		return { connect(): void {}, disconnect(): void {} };
	}
}

(globalThis as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
Object.defineProperty(navigator, "mediaDevices", {
	configurable: true,
	value: {
		getUserMedia: async () => new FakeMediaStream() as unknown as MediaStream,
		enumerateDevices: async () => [
			{ kind: "audioinput", deviceId: "fake-microphone", label: "Fake Microphone", groupId: "" } as MediaDeviceInfo,
		],
	},
});

// HappyDOM has no WebRTC either. This stand-in is just enough for the
// Broadcast Page to go Live against a stand-in WHIP endpoint (see
// standInWhip below), so this file can check what the page does around a
// session: that it sends a muted clone, and that closing the page deletes the
// session. Real WHIP publishing stays covered by test/page.test.ts.
class FakeSender {
	// A scenario sets this to hold the swap of a track open.
	static gate: Promise<void> | null = null;
	constructor(public track: FakeMediaStreamTrack) {}
	async replaceTrack(track: FakeMediaStreamTrack): Promise<void> {
		await FakeSender.gate;
		this.track = track;
	}
}
// Every connection the page made, newest last.
const connections: FakePeerConnection[] = [];

class FakePeerConnection extends EventTarget {
	iceGatheringState = "complete";
	connectionState = "new";
	localDescription: { type: string; sdp: string } | null = null;
	senders: FakeSender[] = [];
	constructor() {
		super();
		connections.push(this);
	}
	addTrack(track: FakeMediaStreamTrack): void {
		this.senders.push(new FakeSender(track));
	}
	getSenders(): FakeSender[] {
		return this.senders;
	}
	async createOffer(): Promise<{ type: string; sdp: string }> {
		return { type: "offer", sdp: "v=0 fake offer" };
	}
	async setLocalDescription(description: { type: string; sdp: string }): Promise<void> {
		this.localDescription = description;
	}
	async setRemoteDescription(): Promise<void> {}
	close(): void {
		this.connectionState = "closed";
	}
}
(globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePeerConnection;

// HappyDOM does not implement `window.isSecureContext` at all — confirmed by
// grepping its own source, nothing partial or wrong, just absent. Unlike a
// fidelity question (History API, module-load side effects), "secure
// context" is a deterministic, W3C-defined function of the origin alone
// (https, or http on localhost), so this defines it from that same rule
// rather than hardcoding the one answer this file's own scenario expects.
Object.defineProperty(window, "isSecureContext", {
	configurable: true,
	get: () => location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1",
});

// The origins as this process reaches them: published ephemeral host ports on
// the active TestStack, not the compose network's service names, because this
// file runs on the host, not inside a container.
const listenOrigin = (): string => currentStack().listenUrl;
const broadcastOrigin = (): string => currentStack().broadcastUrl;

// The Channel List, read from the file that is the Channel List, so this
// file cannot drift from it (ADR 0004).
const CHANNEL_LIST = (
	JSON.parse(readFileSync(`${ROOT}/web/listen/channels.json`, "utf8")) as {
		channels: Array<{ id: string }>;
	}
).channels
	.map((c) => c.id)
	.join(",");

// Channels this file uses. Each scenario below gets its own, so no scenario
// can be reading the leftovers of another one.
const UNOCCUPIED_CHANNEL_FOR_HISTORY = "mandarin";
const IDLE_CHANNEL = "indonesian";
const OFFLINE_CHANNEL = "japanese";
const OCCUPIED_CHANNEL = "cantonese";
const REMEMBERED_CHANNEL = "tagalog";
// Never published on: the WHIP endpoint for it is a stand-in in this file.
const WHIP_CHANNEL = "japanese";

// A fragment of the Japanese "not broadcasting", "phone offline", and
// "occupied" messages. Asserting "not in English" is not enough on its own:
// a blank message would pass that and fail somebody who reads no English.
const PHONE_OFFLINE_JA = "接続していません";
const OCCUPIED_MESSAGE_JA = "すでに";

const TONE_ROLE = "tone";

function startTone(role: string, channel: string, seconds: number): Promise<{ name: string; output: string; status: number }> {
	return currentStack().startTestTone(role, channel, seconds);
}

function removeTone(role: string): Promise<void> {
	const stack = currentStack();
	return stack.removeContainer(stack.containerName(role));
}

async function servedPlaylist(url: string): Promise<boolean> {
	const res = await rawFetchWithTimeout(url, 3000);
	if (!res || !res.ok) return false;
	return (await res.text()).includes("#EXTM3U");
}

// --- polling helper, local to this file ------------------------------------
//
// Every wait here is a wait for the page to catch up, never a fixed delay —
// the same rule every other wait in this suite follows.
async function waitFor(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	if (!condition()) throw new Error(`waited ${timeoutMs}ms and never saw: ${what}`);
}

// The absolute address of what a page passed to fetch().
function askedUrl(input: RequestInfo | URL): URL {
	return new URL(input instanceof Request ? input.url : input, location.href);
}

// Every URL a page instance asked for, resolved to an absolute URL exactly as
// a real Network panel would show it — the page itself only ever calls fetch
// with a path relative to its own origin. Needed for the one assertion that
// reads WHAT the page asked the network for and nothing else.
function trackFetches(): { requests: string[]; restore: () => void } {
	const requests: string[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		requests.push(askedUrl(input).href);
		return real(input as any, init);
	}) as typeof fetch;
	return {
		requests,
		restore: () => {
			globalThis.fetch = real;
		},
	};
}

// The pages themselves: the same React components and the same mount functions
// each page's main.tsx calls. Imported only now, after HappyDOM is
// registered, because React DOM looks for a `document` when it loads.
const { mountListenPage } = await import("../web/listen/ListenPage");
const { mountBroadcastPage } = await import("../web/broadcast/BroadcastPage");

// The page now on screen, and how to take it down. Each scenario gets a fresh
// page, with its own controller, its own timers and its own Lingui instance,
// exactly as a real reload would. Taking the last one down stops its timers,
// so it cannot keep firing against a document the next scenario replaced.
let unmountPage: (() => void) | null = null;

function closePage(): void {
	unmountPage?.();
	unmountPage = null;
	document.body.innerHTML = "";
}

function newContainer(): HTMLElement {
	closePage();
	const container = document.createElement("div");
	container.id = "root";
	document.body.append(container);
	return container;
}

// Lets React draw what the last event changed. React applies an update from a
// click in a microtask, and a timer runs after every microtask.
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

// A first visit unless `remembered` says this phone has been here before: the
// page starts the last Channel this phone heard on its own (#29), so a
// scenario that did not ask for that must not inherit another's Channel.
async function openListenPage(search = "", { remembered = false } = {}): Promise<void> {
	window.happyDOM.setURL(`${listenOrigin()}/${search}`);
	if (!remembered) forgetHeardChannel();
	unmountPage = mountListenPage(newContainer());
	await waitFor(
		() => document.querySelectorAll("#channels button").length > 0,
		15000,
		"the Channel List to be rendered",
	);
}

async function openBroadcastPage(options?: { idlePollMs?: number }): Promise<void> {
	window.happyDOM.setURL(`${broadcastOrigin()}/`);
	unmountPage = mountBroadcastPage(newContainer(), options);
	await waitFor(
		() => (document.querySelectorAll("#channel option").length > 0),
		15000,
		"the Channel dropdown to be filled",
	);
}

// The lengths of the successive waits the page counts down, read from the
// numbers the page publishes on #status. A new wait is recognised by the countdown
// jumping upwards, so that two waits of the same length are still two waits.
async function waitsCountedDown(howMany: number, timeoutMs: number): Promise<number[]> {
	const seen: number[] = [];
	const deadline = Date.now() + timeoutMs;
	let previous: number | null = null;
	const countdown = document.querySelector<HTMLElement>("#status")!;
	while (seen.length < howMany && Date.now() < deadline) {
		const delay = countdown.getAttribute("data-delay");
		const remaining = Number(countdown.getAttribute("data-remaining"));
		if (delay !== null && !Number.isNaN(remaining)) {
			if (previous === null || remaining > previous) seen.push(Number(delay));
			previous = remaining;
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	return seen;
}

async function tapChannel(channel: string): Promise<void> {
	await click(`#channels button[data-channel="${channel}"]`);
}

async function click(selector: string): Promise<void> {
	const button = document.querySelector<HTMLElement>(selector);
	if (!button) throw new Error(`nothing on the page matches ${selector}`);
	button.click();
	await settle();
}

// Chooses an option the way test/page.test.ts does: set the value, then send
// the `change` event a person's choice sends.
async function choose(selector: string, value: string): Promise<void> {
	const el = document.querySelector<HTMLSelectElement>(selector);
	if (!el) throw new Error(`no element ${selector}`);
	el.value = value;
	el.dispatchEvent(new Event("change", { bubbles: true }));
	await settle();
	if (el.value !== value) throw new Error(`could not choose ${value} in ${selector}`);
}

describe("the translations", () => {
	// These need no HappyDOM and no stack: they read the Lingui catalogues and
	// run Lingui's own compiler, the same `lingui compile --strict` the build
	// runs.
	const LOCALES = `${ROOT}/web/shared/locales`;

	test("the interface languages are the six the congregation reads, and each has a catalogue", () => {
		expect(LANGUAGES.join(",")).toBe("en,zh-Hans,zh-Hant,tl,id,ja");
		const catalogues = readdirSync(LOCALES)
			.filter((name) => name.endsWith(".json"))
			.map((name) => name.replace(/\.json$/, ""))
			.sort();
		expect(catalogues).toEqual([...LANGUAGES].sort());
		// Each language names itself, and Cantonese is written as its readers
		// write it.
		expect(LANGUAGE_NAMES["zh-Hant"]).toBe("粵語");
	});

	test(
		"a language that misses a message fails the build",
		async () => {
			// A copy of the catalogues in which Japanese has lost one message,
			// compiled exactly as `bun run catalogs` compiles the real ones. The
			// copy sits inside the repository so that its config finds
			// node_modules, and is removed afterwards.
			const scratch = mkdtempSync(`${ROOT}/.lingui-test-`);
			try {
				cpSync(LOCALES, `${scratch}/locales`, { recursive: true, filter: (from) => !from.endsWith(".ts") });
				const japanese = JSON.parse(readFileSync(`${scratch}/locales/ja.json`, "utf8")) as Record<string, string>;
				delete japanese.phoneOffline;
				writeFileSync(`${scratch}/locales/ja.json`, JSON.stringify(japanese));
				writeFileSync(
					`${scratch}/lingui.config.ts`,
					readFileSync(`${ROOT}/lingui.config.ts`, "utf8").replaceAll("<rootDir>/web/shared/locales", "<rootDir>/locales"),
				);

				const missing = await run("bunx", ["lingui", "compile", "--strict", "--typescript", "--config", `${scratch}/lingui.config.ts`]);
				expect(missing.status).not.toBe(0);
				expect(missing.output).toContain("ja");

				// The same copy with the message put back compiles: the failure
				// above is the missing message and nothing else.
				japanese.phoneOffline = "オフライン";
				writeFileSync(`${scratch}/locales/ja.json`, JSON.stringify(japanese));
				const complete = await run("bunx", ["lingui", "compile", "--strict", "--typescript", "--config", `${scratch}/lingui.config.ts`]);
				expect(complete.output).toContain("Done");
				expect(complete.status).toBe(0);
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		},
		60000,
	);

	test("a browser's language picks the matching catalogue before anyone chooses", () => {
		expect(bestLanguage(["zh-HK"])).toBe("zh-Hant");
		expect(bestLanguage(["zh-TW"])).toBe("zh-Hant");
		expect(bestLanguage(["zh-CN"])).toBe("zh-Hans");
		expect(bestLanguage(["fil-PH"])).toBe("tl");
		expect(bestLanguage(["ja-JP"])).toBe("ja");
		expect(bestLanguage(["de-DE", "id-ID"])).toBe("id");
		expect(bestLanguage(["de-DE"])).toBe("en");
		expect(bestLanguage(undefined)).toBe("en");
	});
});

describe("the Listen Page and the Broadcast Page", () => {
	beforeAll(async () => {
		await bringUpTestStack();
	}, 120000);

	afterAll(async () => {
		await tearDownTestStack();
	}, 60000);

	afterEach(() => {
		// Takes the just-finished scenario's page down, which stops every timer
		// and poll it started, so it cannot keep firing against a document the
		// next scenario has already replaced. An answer still in flight is
		// dropped by the page itself once it is down.
		//
		// Not `window.happyDOM.abort()`: that cancels every pending timer in
		// the window, React's scheduler's own included, and React then never
		// draws the next scenario's page.
		closePage();
	});

	test(
		"a Listener opens the Listen Page",
		async () => {
			const tracked = trackFetches();
			await openListenPage();

			// The Channel List is the only source of what Channels exist, per
			// ADR 0004. The page renders what it names, and an encoding is not
			// a Channel.
			const channels = tiles().join(",");
			expect(channels).toBe(CHANNEL_LIST);
			expect(channels).not.toContain("-aac");

			// A logo band, then a grid of two columns, and nothing else: no
			// heading, no language control, no welcome text (#41).
			expect(document.querySelector("#channels")!.getAttribute("data-columns")).toBe("2");
			expect(document.querySelector("#channels")!.className).toContain("grid-cols-2");
			expect(document.querySelectorAll("h1, h2, h3, select, input, details").length).toBe(0);
			expect(Array.from(document.querySelectorAll("button")).every((b) => b.hasAttribute("data-channel"))).toBe(true);

			// Each tile names its Channel in its own script, then in English, and
			// each name carries its own language.
			const mandarin = tile("mandarin");
			expect(mandarin.querySelector(".channel-name")!.textContent).toBe("普通话");
			expect(mandarin.querySelector(".channel-name")!.getAttribute("lang")).toBe("zh-Hans");
			expect(mandarin.querySelector(".channel-name-en")!.textContent).toBe("Mandarin");
			expect(mandarin.querySelector(".channel-name-en")!.getAttribute("lang")).toBe("en");

			// A Listener chooses a language and nothing else.
			const text = document.body.textContent ?? "";
			for (const word of ["aac", "opus", "codec", "stream", "encoding"]) {
				expect(text.toLowerCase()).not.toContain(word);
			}

			// The page makes no sound until a Channel is chosen.
			const player = document.querySelector<HTMLAudioElement>("#player")!;
			expect(player.paused).toBe(true);
			expect(player.currentSrc).toBe("");
			expect(player.getAttribute("src")).toBeNull();

			// The page reads the hand-authored Channel List and asks the
			// server nothing about which Channels exist. Every asset the page
			// needs is served from the building's own LAN.
			expect(tracked.requests.some((url) => url.includes("/channels.json"))).toBe(true);
			expect(tracked.requests.some((url) => url.includes("/v3/"))).toBe(false);
			expect(tracked.requests.some((url) => url.includes("://cdn"))).toBe(false);
			expect(tracked.requests.every((url) => url.startsWith(listenOrigin()))).toBe(true);
			tracked.restore();

			// Tapping a Channel must not grow the browser's history: the address
			// is written with replaceState, never pushState.
			const historyBefore = history.length;
			await tapChannel(UNOCCUPIED_CHANNEL_FOR_HISTORY);
			await waitFor(
				() => new URLSearchParams(location.search).get("channel") === UNOCCUPIED_CHANNEL_FOR_HISTORY,
				5000,
				"the address to name the tapped Channel",
			);
			expect(history.length).toBe(historyBefore);
		},
		30000,
	);

	test(
		"a Listener opens the Listen Page with an unrecognised Channel named in the address",
		async () => {
			// A stale or mistyped link must not become a dead page: falling
			// back to the ordinary grid, with no error, is what makes an
			// outdated QR code harmless rather than a fault somebody has to
			// explain.
			await openListenPage("?channel=does-not-exist");

			expect(tiles().join(",")).toBe(CHANNEL_LIST);
			expect(document.querySelectorAll('#channels button[aria-pressed="true"]').length).toBe(0);
			expect(document.querySelector<HTMLElement>("#status")!.dataset.state).toBe("idle");
			expect(document.querySelector("#offline")).toBeNull();
		},
		30000,
	);

	test(
		"a Listener waits for a Channel that is not Live",
		async () => {
			await openListenPage();
			await tapChannel(IDLE_CHANNEL);

			await waitFor(
				() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
				30000,
				"the page to say the translation has not started",
			);
			// Tapped, and not Live yet: a clock and "Waiting", never "Offline".
			expect(stateOf(IDLE_CHANNEL)).toBe("waiting");
			expect(markOf(IDLE_CHANNEL)).toBe("Waiting");
			expect(tile(IDLE_CHANNEL).querySelector("[data-mark] svg")).not.toBeNull();
			expect(document.body.textContent).not.toContain("Offline");
			expect(document.querySelector("#offline")).toBeNull();

			// The numbers in the spec and the numbers in the page cannot drift
			// apart: 2, 4, 8, 15, and then held at 15 for as long as the page
			// is open.
			const waits = await waitsCountedDown(5, 90000);
			expect(waits.join(",")).toBe("2,4,8,15,15");

			// A tap means somebody is watching and expects the next attempt to
			// be prompt, so a tap on the same tile again resets the schedule to
			// its shortest wait.
			await tapChannel(IDLE_CHANNEL);
			await waitFor(
				() => document.querySelector<HTMLElement>("#status")!.getAttribute("data-delay") === "2",
				20000,
				"a second tap to reset the countdown",
			);
		},
		120000,
	);

	test(
		"a Listener's phone loses the network",
		async () => {
			// The other failure, which calls for the opposite response: the
			// phone itself is off the network, and no amount of retrying the
			// server will help. HappyDOM has no CDP-shaped "go offline"
			// toggle (unlike the real-browser seam's page.setOffline()), so
			// this simulates it the only way available here: every fetch the
			// page itself makes is made to fail exactly as it would on a
			// phone with no radio signal.
			//
			// A first visit from a phone set to Japanese.
			forgetHeardLanguage();
			const restoreLanguages = phoneLanguages(["ja-JP"]);
			await openListenPage();

			let offline = false;
			const real = globalThis.fetch;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				if (offline) throw new TypeError("network request failed (simulated offline)");
				return real(input as any, init);
			}) as typeof fetch;

			try {
				offline = true;
				await tapChannel(OFFLINE_CHANNEL);
				await waitFor(() => document.querySelector("#offline") !== null, 30000, "the phone-offline strip");
				expect(document.querySelector<HTMLElement>("#status")!.dataset.state).toBe("offline");

				// The strip says it first in the phone's language, then in
				// English, and a screen reader hears it at once.
				const strip = document.querySelector<HTMLElement>("#offline")!;
				expect(strip.getAttribute("role")).toBe("alert");
				expect(strip.querySelector("svg")).not.toBeNull();
				const lines = Array.from(strip.querySelectorAll("p"));
				expect(lines.map((p) => p.getAttribute("lang"))).toEqual(["ja", "en"]);
				expect(lines[0].textContent).toContain(PHONE_OFFLINE_JA);
				expect(lines[1].textContent).toContain("This phone is not connected to the church WiFi");

				// Every tile is grey with no status, and the last Channel keeps
				// its outline. Nothing claims a Channel is not Live.
				expect(tiles().map(stateOf).every((state) => state === "none")).toBe(true);
				expect(tiles().map(markOf).every((word) => word === "")).toBe(true);
				expect(tile(OFFLINE_CHANNEL).getAttribute("aria-pressed")).toBe("true");
				expectClasses(tile(OFFLINE_CHANNEL), ["border-[3px]", "border-[#111827]", "bg-[#f3f4f6]"]);
				for (const id of tiles()) expectClasses(tile(id), ["bg-[#f3f4f6]"]);
				expect(document.body.textContent).not.toContain("Not live");
				expect(document.body.textContent).not.toContain("Waiting");

				// Rejoining the network must recover on its own, with no tap.
				// The Channel here is idle, so the page moves to the other
				// failure and keeps trying.
				offline = false;
				await waitFor(
					() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
					60000,
					"the page to recover on its own once the network returns",
				);
				await waitFor(() => document.querySelector("#offline") === null, 15000, "the strip to go");
				expect(stateOf(OFFLINE_CHANNEL)).toBe("waiting");
			} finally {
				globalThis.fetch = real;
				restoreLanguages();
			}
		},
		120000,
	);

	test(
		"an Interpreter opens the Broadcast Page",
		async () => {
			await openBroadcastPage();
			await choose("#language", "en");
			expect(document.title).toContain("Broadcast");
			expect(document.body.textContent).toContain("Broadcast");
			// The page cannot ask for a microphone outside a secure context, so
			// a failure here is worth naming before it becomes a puzzle about
			// getUserMedia.
			expect(window.isSecureContext).toBe(true);

			// Visual alignment with the Listen Page (#50): full-window light/dark
			// shell with a 320px minimum width, full-bleed header band outside
			// <main> holding the title, state pill and compact #language select
			// (no church logo), green level meter fill, and solid green Go live.
			const shell = document.querySelector<HTMLElement>(".broadcast-page")!;
			expectClasses(shell, ["min-w-[20rem]", "bg-white", "dark:bg-[#0f1115]"]);

			const header = document.querySelector<HTMLElement>("#broadcast-header")!;
			const main = document.querySelector<HTMLElement>("main")!;
			expect(main.contains(header)).toBe(false);
			expectClasses(header, ["bg-[#eef2f7]", "dark:bg-[#1a1d23]"]);
			expect(header.querySelector("#language")).not.toBeNull();
			expect(document.querySelector("#logoBand, img")).toBeNull();

			const pill = document.querySelector<HTMLElement>("#broadcast-state-pill")!;
			expect(pill.dataset.state).toBe("notLive");
			expect(pill.textContent).toBe("Not live");
			expectClasses(pill, ["bg-[#f3f4f6]", "dark:bg-[#1f2228]"]);
			expect(pill.querySelector(".broadcast-live-dot")).toBeNull();

			expectClasses(document.querySelector<HTMLElement>("#level-fill")!, ["bg-[#22c55e]"]);
			expectClasses(document.querySelector<HTMLElement>("#golive")!, ["bg-[#166534]", "rounded-xl"]);

			// Mute sits above Stop in DOM order, and Stop is an outlined red
			// button so an Interpreter never hits Stop when reaching for Mute.
			const mute = document.querySelector<HTMLButtonElement>("#mute")!;
			const stop = document.querySelector<HTMLButtonElement>("#stop")!;
			expect(Boolean(mute.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
			expectClasses(stop, [
				"border-[#b91c1c]",
				"text-[#b91c1c]",
				"hover:text-[#b91c1c]",
				"dark:text-[#fca5a5]",
				"dark:hover:text-[#fca5a5]",
				"rounded-xl",
			]);
			expect(stop.className).not.toContain("hover:text-accent-foreground");
			expectClasses(document.querySelector<HTMLElement>("#muted-warning")!, ["bg-[#b91c1c]", "border-[#b91c1c]"]);
			expectClasses(document.querySelector<HTMLElement>("#status")!, ["bg-[#f3f4f6]", "dark:bg-[#1f2228]"]);
		},
		30000,
	);

	test(
		"an Interpreter meets an occupied Channel",
		async () => {
			// The Channel is occupied by a publisher this test does not
			// control — a real WHIP publish, exactly as the real-browser
			// seam's own occupied-Channel scenario uses — and it stops on its
			// own, so the page has to notice both the start and the end with
			// no reload and no coordination.
			await removeTone(TONE_ROLE);
			await startTone(TONE_ROLE, OCCUPIED_CHANNEL, 60);
			const wentLive = await pollUntil(40, () => servedPlaylist(`${listenOrigin()}/hls/${OCCUPIED_CHANNEL}/index.m3u8`));
			if (!wentLive) throw new Error("the test tone never went Live");

			await openBroadcastPage();
			await choose("#language", "en");
			await choose("#channel", OCCUPIED_CHANNEL);

			await waitFor(
				() => document.querySelector<HTMLButtonElement>("#golive")!.disabled === true,
				30000,
				"the go-live button to be disabled on an occupied Channel",
			);
			const messageEn = `${document.querySelector<HTMLElement>("#status")!.textContent} ${document.querySelector<HTMLElement>("#note")!.textContent}`;
			expect(messageEn).toContain(
				"Someone is already broadcasting on this channel. If you wish to broadcast, you have to request them to end their session first.",
			);

			// The same message in the Interpreter's own language.
			await choose("#language", "ja");
			const messageJa = `${document.querySelector<HTMLElement>("#status")!.textContent} ${document.querySelector<HTMLElement>("#note")!.textContent}`;
			expect(messageJa).not.toContain("Someone is already broadcasting");
			expect(messageJa).toContain(OCCUPIED_MESSAGE_JA);

			// Kicking is not a feature, anywhere. A control that ends
			// somebody else's session must not exist, even disabled.
			const controlsWhileOccupied = Array.from(document.querySelectorAll("button"))
				.map((b) => b.id || b.textContent)
				.join(" | ")
				.toLowerCase();
			expect(controlsWhileOccupied).not.toContain("override");
			expect(controlsWhileOccupied).not.toContain("force");

			// The other publisher stops on its own. The page must clear
			// without a reload and without the Interpreter doing anything.
			await removeTone(TONE_ROLE);
			await waitFor(
				() => document.querySelector<HTMLButtonElement>("#golive")!.disabled === false,
				120000,
				"the occupied state to clear on its own once the other publisher stops",
			);
		},
		200000,
	);

	test(
		"an Interpreter returns to the page they used last",
		async () => {
			// A desk that is always the Mandarin desk must not need setting
			// up every week. localStorage persists across the two page
			// instances below because both stay on the Broadcast Page's own
			// origin — this is the one HappyDOM behaviour this scenario
			// actually depends on, and it held up (see this file's report).
			await openBroadcastPage();
			await choose("#channel", REMEMBERED_CHANNEL);
			await choose("#language", "ja");
			await waitFor(
				() => document.querySelector<HTMLSelectElement>("#channel")!.value === REMEMBERED_CHANNEL,
				10000,
				"the choice to be written before the page goes away",
			);

			await openBroadcastPage();
			expect(document.querySelector<HTMLSelectElement>("#channel")!.value).toBe(REMEMBERED_CHANNEL);
			expect(document.querySelector<HTMLSelectElement>("#language")!.value).toBe("ja");
		},
		60000,
	);

	test(
		"the mute button is hidden, and says Muted for assistive technology, until the Interpreter goes Live",
		async () => {
			// Toggling a mute against a real WHIP session needs a real browser,
			// so test/page.test.ts covers that. This checks the button the page
			// draws before anyone is Live.
			await openBroadcastPage();
			const button = document.querySelector<HTMLButtonElement>("#mute")!;
			expect(button.hidden).toBe(true);
			expect(button.getAttribute("aria-pressed")).toBe("true");
			expect(button.dataset.state).toBe("muted");
		},
		30000,
	);

	test(
		"an Interpreter goes Live muted, unmutes only the clone, and closing the page ends the session",
		async () => {
			// A stand-in WHIP endpoint, so the page goes Live without a real
			// WebRTC session (HappyDOM has none; see FakePeerConnection). What
			// this checks is the page's own side of a session.
			const real = globalThis.fetch;
			const calls: Array<{ url: string; method: string; keepalive: boolean }> = [];
			let resolveWhipPost: (() => void) | null = null;
			const whipGate = new Promise<void>((resolve) => {
				resolveWhipPost = resolve;
			});
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = askedUrl(input);
				const method = init?.method ?? "GET";
				calls.push({ url: url.href, method, keepalive: init?.keepalive === true });
				if (url.pathname === `/${WHIP_CHANNEL}/whip` && method === "POST") {
					await whipGate;
					return whipAccepted();
				}
				if (url.pathname.startsWith(`/${WHIP_CHANNEL}/whip/`)) return new Response(null, { status: 200 });
				return real(input as any, init);
			}) as typeof fetch;

			try {
				await openBroadcastPage();
				await choose("#language", "en");
				await choose("#channel", WHIP_CHANNEL);
				await waitFor(() => document.querySelector<HTMLButtonElement>("#golive")!.disabled === false, 15000, "the go-live button to be enabled");

				const before = clones.length;
				const pill = document.querySelector<HTMLElement>("#broadcast-state-pill")!;
				await click("#golive");
				// While connecting (`starting`), the status card says Connecting
				// while the header pill stays Not live (#50).
				await waitFor(() => text("#status").includes("Connecting"), 5000, "the connecting status while WHIP is in flight");
				expect(pill.dataset.state).toBe("notLive");
				expect(pill.textContent).toBe("Not live");
				resolveWhipPost!();
				await waitFor(() => document.querySelector<HTMLButtonElement>("#stop")!.hidden === false, 15000, "the page to be Live");

				// Going Live starts Muted, and the track sent is a clone of the
				// microphone's, disabled before it is added.
				const sent = clones[clones.length - 1];
				expect(clones.length).toBe(before + 1);
				expect(sent.enabled).toBe(false);
				const mute = document.querySelector<HTMLButtonElement>("#mute")!;
				expect(mute.hidden).toBe(false);
				expect(mute.dataset.state).toBe("muted");
				expectClasses(mute, ["bg-[#166534]"]);
				expect(pill.dataset.state).toBe("liveMuted");
				expect(pill.textContent).toBe("Live · Muted");
				expectClasses(pill, ["bg-[#e9f8ef]", "dark:bg-[#12291c]"]);
				expect(pill.querySelector(".broadcast-live-dot")).not.toBeNull();
				expectClasses(document.querySelector<HTMLElement>("#status")!, ["bg-[#e9f8ef]", "dark:bg-[#12291c]"]);
				expect(text("#status")).toContain("muted");

				// The header pill translates across all six catalogues (#50).
				for (const language of LANGUAGES) {
					await choose("#language", language);
					expect(pill.textContent?.trim().length).toBeGreaterThan(0);
					if (language !== "en") expect(pill.textContent).not.toBe("Live · Muted");
				}
				await choose("#language", "ja");
				expect(pill.textContent).toBe("配信中 · ミュート");
				await choose("#language", "en");

				// Unmuting enables the clone only. The meter reads the original,
				// which is never disabled.
				await click("#mute");
				expect(sent.enabled).toBe(true);
				expect(mute.dataset.state).toBe("heard");
				expectClasses(mute, ["bg-[#b91c1c]"]);
				expect(mute.getAttribute("aria-pressed")).toBe("false");
				expect(pill.dataset.state).toBe("live");
				expect(pill.textContent).toBe("Live");
				expect(pill.querySelector(".broadcast-live-dot")).not.toBeNull();
				expect(text("#status")).toContain("You are live");
				await click("#mute");
				expect(sent.enabled).toBe(false);
				expect(pill.dataset.state).toBe("liveMuted");

				// Closing the page deletes the session, with a request that
				// outlives the page.
				window.dispatchEvent(new Event("pagehide"));
				const deleted = calls.find((call) => call.method === "DELETE");
				expect(deleted?.url).toBe(`${broadcastOrigin()}/${WHIP_CHANNEL}/whip/session-1`);
				expect(deleted?.keepalive).toBe(true);

				// Stop ends it as well, and ends the sending track.
				await click("#stop");
				await waitFor(() => document.querySelector<HTMLButtonElement>("#golive")!.hidden === false, 15000, "the page to stop");
				expect(sent.stopped).toBe(true);
				expect(mute.hidden).toBe(true);
				expect(pill.dataset.state).toBe("notLive");
				expect(pill.textContent).toBe("Not live");
			} finally {
				globalThis.fetch = real;
			}
		},
		60000,
	);

	const whipAccepted = () =>
		new Response("v=0 fake answer", { status: 201, headers: { Location: `/${WHIP_CHANNEL}/whip/session-1` } });

	// --- an expired sign-in (issue #52) ----------------------------------------
	//
	// oauth2-proxy is stood in for: once `expired` is set, it refuses what the
	// page asks, as a 401 or as a redirect to a provider on another origin. The
	// browser fails to follow that redirect, and shows it as an opaque one to a
	// request that does not follow. test/page.test.ts has the real thing.
	function standInSignIn(): { expired: false | "401" | "redirect"; whip: string[]; restore: () => void } {
		const real = globalThis.fetch;
		const proxy = {
			expired: false as false | "401" | "redirect",
			whip: [] as string[],
			restore: () => {
				globalThis.fetch = real;
			},
		};
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const { pathname } = askedUrl(input);
			const method = init?.method ?? "GET";
			const isWhip = pathname.startsWith(`/${WHIP_CHANNEL}/whip`);
			if (isWhip) proxy.whip.push(`${method} ${proxy.expired ? "refused" : "accepted"}`);
			if (proxy.expired === "401") return new Response("", { status: 401 });
			if (proxy.expired === "redirect") {
				if (init?.redirect !== "manual") throw new TypeError("Failed to fetch");
				return { type: "opaqueredirect", status: 0, ok: false, headers: new Headers() } as Response;
			}
			if (isWhip && method === "POST") {
				return whipAccepted();
			}
			if (isWhip) return new Response(null, { status: 200 });
			if (pathname.startsWith("/hls/")) return new Response("", { status: 404 });
			return real(input as any, init);
		}) as typeof fetch;
		return proxy;
	}
	const banner = () => document.querySelector<HTMLElement>("#sign-in-banner");
	const signInLink = () => document.querySelector<HTMLAnchorElement>("#sign-in-again");
	const button = (id: string) => document.querySelector<HTMLButtonElement>(id)!;
	const EXPIRED = "Your sign-in has expired.";
	const EXPIRED_LIVE = "Your sign-in has expired. Your audio is still live.";

	async function readyToGoLive(options?: { idlePollMs?: number }): Promise<void> {
		await openBroadcastPage(options);
		await choose("#language", "en");
		await choose("#channel", WHIP_CHANNEL);
		await waitFor(() => !button("#golive").disabled, 15000, "the go-live button to be enabled");
	}

	for (const how of ["401", "redirect"] as const) {
		test(
			`a sign-in that expires while nobody is Live (${how}) stops Go Live and offers a sign-in, and never blames the media server`,
			async () => {
				const proxy = standInSignIn();
				try {
					await readyToGoLive();
					expect(banner()).toBeNull();

					proxy.expired = how;
					await waitFor(() => banner() !== null, 10000, "the page to say the sign-in has expired");
					expect(text("#sign-in-message")).toBe(EXPIRED);
					expect(button("#golive").disabled).toBe(true);
					expect(document.querySelector<HTMLElement>("#server-banner")!.hidden).toBe(true);
					// The page knows nothing about any Channel now, and claims nothing.
					expect(panelStatus(WHIP_CHANNEL)).toBe("unknown");
					// Nothing is Live, so the sign-in may take this tab.
					expect(signInLink()!.textContent).toBe("Sign in");
					expect(signInLink()!.getAttribute("href")).toBe("/");
					expect(signInLink()!.target).toBe("");

					proxy.expired = false;
					await waitFor(() => banner() === null, 10000, "the banner to clear after a sign-in");
					expect(button("#golive").disabled).toBe(false);
					expect(panelStatus(WHIP_CHANNEL)).toBe("notLive");
				} finally {
					proxy.restore();
				}
			},
			60000,
		);

		test(
			`a sign-in that expires while Live (${how}) keeps the session and Mute, and holds Stop until a poll succeeds`,
			async () => {
				const proxy = standInSignIn();
				try {
					await readyToGoLive();
					await click("#golive");
					await waitFor(() => !button("#stop").hidden, 15000, "the page to be Live");
					expect(button("#stop").disabled).toBe(false);
					const sent = clones[clones.length - 1];

					proxy.expired = how;
					await waitFor(() => banner() !== null, 10000, "the page to say the sign-in has expired");
					expect(text("#sign-in-message")).toBe(EXPIRED_LIVE);
					expect(document.querySelector<HTMLElement>("#server-banner")!.hidden).toBe(true);
					expect(document.querySelector<HTMLElement>("#broadcast-state-pill")!.dataset.state).toBe("liveMuted");
					expect(button("#stop").disabled).toBe(true);
					expect(sent.stopped).toBe(false);

					// Mute never asks the server, so it still works.
					expect(button("#mute").disabled).toBe(false);
					await click("#mute");
					expect(sent.enabled).toBe(true);
					await click("#mute");
					expect(sent.enabled).toBe(false);

					// This tab holds the audio, so the sign-in opens in another.
					expect(signInLink()!.textContent).toBe("Sign in again");
					expect(signInLink()!.getAttribute("href")).toBe("/?reauth=1");
					expect(signInLink()!.target).toBe("_blank");

					for (const language of LANGUAGES) {
						await choose("#language", language);
						for (const said of [text("#sign-in-message"), signInLink()!.textContent!]) {
							expect(said.length).toBeGreaterThan(0);
							if (language !== "en") expect([EXPIRED_LIVE, "Sign in again"]).not.toContain(said);
						}
					}
					await choose("#language", "en");

					proxy.expired = false;
					await waitFor(() => banner() === null, 10000, "the banner to clear after a sign-in");
					expect(button("#stop").disabled).toBe(false);
					await click("#stop");
					await waitFor(() => !button("#golive").hidden, 15000, "the page to stop");
					expect(proxy.whip).toEqual(["POST accepted", "DELETE accepted"]);
				} finally {
					proxy.restore();
				}
			},
			60000,
		);
	}

	test(
		"the page learns of the expired sign-in from its own WHIP requests, before the next poll does",
		async () => {
			const proxy = standInSignIn();
			try {
				await readyToGoLive();

				// Go Live is refused: nothing is Live, and it is not a failed connection.
				proxy.expired = "401";
				await click("#golive");
				await waitFor(() => banner() !== null, 1500, "the refused Go Live to say the sign-in has expired");
				await waitFor(() => !button("#golive").hidden && text("#status") === "You are not live.", 1500, "the page to stay not Live");
				expect(text("#sign-in-message")).toBe(EXPIRED);

				proxy.expired = false;
				await waitFor(() => !button("#golive").disabled, 10000, "the go-live button to be enabled again");
				await click("#golive");
				await waitFor(() => !button("#stop").hidden, 15000, "the page to be Live");
				await click("#mute");
				const sent = clones[clones.length - 1];

				// Stop is refused: the session is still there and still the page's to
				// end, so the page stays Live. It is Muted, because the Interpreter
				// asked not to be heard any more.
				proxy.expired = "401";
				await click("#stop");
				await waitFor(() => banner() !== null, 1500, "the refused Stop to say the sign-in has expired");
				expect(text("#sign-in-message")).toBe(EXPIRED_LIVE);
				expect(button("#stop").hidden).toBe(false);
				expect(button("#mute").dataset.state).toBe("muted");
				expect(sent.enabled).toBe(false);
				expect(sent.stopped).toBe(false);

				proxy.expired = false;
				await waitFor(() => !button("#stop").disabled, 10000, "Stop to be enabled again");
				await click("#stop");
				await waitFor(() => !button("#golive").hidden, 15000, "the page to stop");
				expect(proxy.whip).toEqual(["POST refused", "POST accepted", "DELETE refused", "DELETE accepted"]);
			} finally {
				proxy.restore();
			}
		},
		60000,
	);

	test(
		"the status poll never has two requests in flight, so only one can renew the sign-in",
		async () => {
			// The provider takes each refresh token once (ADR 0008). Two requests
			// that arrive together when a renewal is due end the sign-in, and it can
			// become due between any two requests of one poll.
			const real = globalThis.fetch;
			let now = 0;
			let most = 0;
			let asked = 0;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!askedUrl(input).pathname.startsWith("/hls/")) return real(input as any, init);
				asked += 1;
				most = Math.max(most, ++now);
				await new Promise((resolve) => setTimeout(resolve, 20));
				now -= 1;
				return new Response("", { status: 404 });
			}) as typeof fetch;
			try {
				await openBroadcastPage();
				await waitFor(() => asked >= 12, 15000, "two polls of all six Channels");
				expect(most).toBe(1);
			} finally {
				globalThis.fetch = real;
			}
		},
		30000,
	);

	// --- one request at a time, and Stop (review of #34) -------------------------
	//
	// Every Channel is free, and WHIP is accepted, until a scenario says otherwise.
	// `hold` keeps the next matching request open, as a slow or dead server does.
	type Held = { release: (response?: Response) => void; aborted: () => boolean };
	function standInServer() {
		const real = globalThis.fetch;
		const holds: Array<{ kind: string; arrived: (held: Held) => void }> = [];
		const log: string[] = [];
		const asked: string[] = [];
		let now = 0;
		const server = {
			// The Channel each poll request was about, in order.
			asked,
			// What the page asked for, in order: "poll", "POST" or "DELETE".
			log,
			most: 0,
			hold: (kind: "poll" | "POST" | "DELETE") => new Promise<Held>((arrived) => holds.push({ kind, arrived })),
			restore: () => {
				globalThis.fetch = real;
			},
		};
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const { pathname } = askedUrl(input);
			const method = init?.method ?? "GET";
			const kind = pathname.startsWith("/hls/") ? "poll" : pathname.startsWith(`/${WHIP_CHANNEL}/whip`) ? method : null;
			if (!kind) return real(input as any, init);
			log.push(kind);
			if (kind === "poll") asked.push(pathname.split("/")[2]);
			server.most = Math.max(server.most, ++now);
			try {
				let answer: Response | undefined;
				const at = holds.findIndex((one) => one.kind === kind);
				if (at !== -1) {
					const [{ arrived }] = holds.splice(at, 1);
					answer = await new Promise<Response | undefined>((resolve, reject) => {
						init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
						arrived({ release: resolve, aborted: () => init?.signal?.aborted ?? false });
					});
				}
				if (answer) return answer;
				if (kind === "poll") return new Response("", { status: 404 });
				if (kind === "DELETE") return new Response(null, { status: 200 });
				return whipAccepted();
			} finally {
				now -= 1;
			}
		}) as typeof fetch;
		return server;
	}
	async function goLiveAndUnmute(): Promise<void> {
		await readyToGoLive();
		await click("#golive");
		await waitFor(() => !button("#stop").hidden, 15000, "the page to be Live");
		await click("#mute");
		expect(clones.at(-1)!.enabled).toBe(true);
	}
	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	test.each([
		["after Stop, which the server accepts", "after", 200],
		["after Stop, which the sign-in refuses", "after", 401],
		["just before Stop, which the sign-in refuses", "before", 401],
	])(
		"an audio input changed %s, never unmutes the Interpreter",
		async (_, when, answer) => {
			const server = standInServer();
			let swap = () => {};
			try {
				await goLiveAndUnmute();
				const held = server.hold("DELETE");
				if (when === "before") {
					FakeSender.gate = new Promise((resolve) => (swap = resolve));
					await choose("#input", "fake-microphone");
				}
				await click("#stop");
				const stopping = await held;

				// Nobody hears the Interpreter from here on, and the page says so.
				expect(button("#mute").dataset.state).toBe("muted");
				expect(document.querySelector<HTMLElement>("#broadcast-state-pill")!.dataset.state).toBe("liveMuted");

				const before = clones.length;
				if (when === "after") await choose("#input", "fake-microphone");
				swap();
				await settle();
				expect(clones.length).toBe(when === "after" ? before + 1 : before);
				const joined = connections.at(-1)!.senders[0].track;
				expect(joined).toBe(clones.at(-1)!);
				expect(joined.enabled).toBe(false);

				stopping.release(new Response(null, { status: answer }));
				if (answer === 401) {
					await waitFor(() => banner() !== null, 1500, "the refused Stop to say the sign-in has expired");
					expect(button("#stop").hidden).toBe(false);
					expect(button("#mute").dataset.state).toBe("muted");
					expect(joined.stopped).toBe(false);
				} else {
					await waitFor(() => !button("#golive").hidden, 1500, "the page to stop");
					expect(joined.stopped).toBe(true);
				}
				expect(joined.enabled).toBe(false);
			} finally {
				swap();
				FakeSender.gate = null;
				server.restore();
			}
		},
		30000,
	);

	test(
		"a Stop that is answered after its connection dropped leaves the next broadcast alone",
		async () => {
			const server = standInServer();
			try {
				await goLiveAndUnmute();
				const held = server.hold("DELETE");
				await click("#stop");
				const stopping = await held;

				const dropped = connections.at(-1)!;
				dropped.connectionState = "failed";
				dropped.dispatchEvent(new Event("connectionstatechange"));
				await waitFor(() => !button("#golive").hidden, 1500, "the page to notice the drop");
				await click("#golive");
				const next = connections.at(-1)!;
				expect(next).not.toBe(dropped);

				stopping.release();
				await waitFor(() => !button("#stop").hidden, 5000, "the page to be Live again");
				expect(next.connectionState).not.toBe("closed");
				expect(next.senders[0].track.stopped).toBe(false);
				// And it is a broadcast like any other: Mute and Stop work.
				await click("#mute");
				expect(next.senders[0].track.enabled).toBe(true);
				await click("#stop");
				await waitFor(() => !button("#golive").hidden, 5000, "the page to stop");
				expect(next.connectionState).toBe("closed");
			} finally {
				server.restore();
			}
		},
		30000,
	);

	test(
		"Go Live and Stop wait for a poll in flight, and no poll starts while either is in flight",
		async () => {
			const server = standInServer();
			try {
				await readyToGoLive();
				let poll = await server.hold("poll");
				await click("#golive");
				await pause(300);
				expect(server.log).not.toContain("POST");
				let whip = server.hold("POST");
				poll.release();
				let inFlight = await whip;
				let asked = server.log.length;
				// Longer than one interval between two polls.
				await pause(2500);
				expect(server.log.length).toBe(asked);
				inFlight.release();
				await waitFor(() => !button("#stop").hidden, 5000, "the page to be Live");

				poll = await server.hold("poll");
				await click("#stop");
				await pause(300);
				expect(server.log).not.toContain("DELETE");
				whip = server.hold("DELETE");
				poll.release();
				inFlight = await whip;
				asked = server.log.length;
				await pause(2500);
				expect(server.log.length).toBe(asked);
				inFlight.release();
				await waitFor(() => !button("#golive").hidden, 5000, "the page to stop");

				await waitFor(() => server.log.length > asked, 5000, "the poll to carry on");
				expect(server.most).toBe(1);
			} finally {
				server.restore();
			}
		},
		40000,
	);

	test(
		"a poll that nobody waits for is never given up: the page says it does not know, and takes the late answer",
		async () => {
			// It may be renewing the sign-in, or be holding the browser's own password
			// prompt open. An abort loses the first and closes the second.
			const server = standInServer();
			try {
				await goLiveAndUnmute();
				const slow = await server.hold("poll");
				const asked = server.log.length;
				await waitFor(() => panelStatus(WHIP_CHANNEL) === "unknown", 11500, "the panel to stop showing old answers");
				await pause(3000);
				expect(slow.aborted()).toBe(false);
				expect(server.log.length).toBe(asked);
				expect(clones.at(-1)!.enabled).toBe(true);

				// The access token ran out while the provider was silent, and
				// oauth2-proxy now says so.
				slow.release(new Response("", { status: 401 }));
				await waitFor(() => banner() !== null, 1500, "the page to say the sign-in has expired");
				expect(text("#sign-in-message")).toBe(EXPIRED_LIVE);
			} finally {
				server.restore();
			}
		},
		40000,
	);

	test(
		"Go Live gives up a poll that has had its ten seconds, and is itself given as long as a slow renewal takes",
		async () => {
			const server = standInServer();
			try {
				await readyToGoLive();
				const stuck = await server.hold("poll");
				await pause(10500);
				expect(stuck.aborted()).toBe(false);
				const posting = server.hold("POST");
				await click("#golive");
				const post = await Promise.race([posting, pause(1000).then(() => null)]);
				expect(post).not.toBeNull();
				expect(stuck.aborted()).toBe(true);

				await pause(11000);
				expect(post!.aborted()).toBe(false);
				post!.release();
				await waitFor(() => !button("#stop").hidden, 1500, "the page to be Live");
				expect(server.most).toBe(1);
			} finally {
				server.restore();
			}
		},
		50000,
	);

	test(
		"Go Live and Stop go ahead of the rest of a poll, and an answer from before Stop says nothing afterwards",
		async () => {
			const server = standInServer();
			try {
				await readyToGoLive();
				let poll = await server.hold("poll");
				let asked = server.log.length;
				await click("#golive");
				poll.release();
				await waitFor(() => !button("#stop").hidden, 5000, "the page to be Live");
				// Not after the Channels the poll had still to ask about.
				expect(server.log[asked]).toBe("POST");

				// This Interpreter's own Channel, answered while they were still Live.
				do {
					poll = await server.hold("poll");
					if (server.asked.at(-1) === WHIP_CHANNEL) break;
					poll.release();
				} while (true);
				asked = server.log.length;
				await click("#stop");
				await waitFor(() => !button("#golive").hidden, 5000, "the page to stop");
				poll.release(new Response("", { status: 200 }));
				await waitFor(() => server.log.length > asked, 5000, "the DELETE");
				expect(server.log[asked]).toBe("DELETE");
				await settle();
				expect(button("#golive").disabled).toBe(false);
				expect(text("#status")).toBe("You are not live.");
			} finally {
				server.restore();
			}
		},
		30000,
	);

	test.each(["poll", "DELETE"] as const)(
		"a %s that is never answered holds Stop for three seconds, and Go Live for no more than ten",
		async (kind) => {
			const server = standInServer();
			try {
				await goLiveAndUnmute();
				const held = server.hold(kind);
				if (kind === "poll") await held;
				const started = Date.now();
				await click("#stop");
				const hung = await held;
				await waitFor(() => !button("#golive").hidden, 5000, "the page to stop");
				expect(Date.now() - started).toBeGreaterThan(2500);
				expect(connections.at(-1)!.connectionState).toBe("closed");
				expect(hung.aborted()).toBe(false);

				expect(button("#golive").disabled).toBe(false);
				await click("#golive");
				await waitFor(() => !button("#stop").hidden, 9000, "the page to be Live again");
				expect(hung.aborted()).toBe(true);
				expect(server.most).toBe(1);
				// The old session is ended before the new one is asked for.
				expect(server.log.filter((one) => one !== "poll")).toEqual(["POST", "DELETE", "POST"]);
			} finally {
				server.restore();
			}
		},
		40000,
	);

	test(
		"a Go Live that is never answered ends after a minute, and says that the connection failed",
		async () => {
			const server = standInServer();
			const real = globalThis.setTimeout;
			try {
				await readyToGoLive();
				const posting = server.hold("POST");
				// One minute passes in half a second.
				globalThis.setTimeout = ((run: () => void, ms?: number) => real(run, ms === 60000 ? 500 : ms)) as typeof setTimeout;
				await click("#golive");
				const hung = await posting;
				await waitFor(() => text("#status").includes("connection failed") || !button("#golive").disabled, 3000, "the page to give up");
				expect(hung.aborted()).toBe(true);
				expect(button("#golive").hidden).toBe(false);
			} finally {
				globalThis.setTimeout = real;
				server.restore();
			}
		},
		30000,
	);

	test(
		"closing the Broadcast Page stops an in-progress status poll from sending more Channel requests",
		async () => {
			const server = standInServer();
			try {
				await readyToGoLive();
				const held = await server.hold("poll");
				const beforeClose = server.asked.length;
				closePage();
				held.release();
				await pause(200);
				expect(server.asked.length).toBe(beforeClose);
			} finally {
				server.restore();
			}
		},
		15000,
	);

	test(
		"an idle Broadcast Page pauses polling when this page is not Live, clears stale states, resumes on interaction, and never pauses while Live",
		async () => {
			const server = standInServer();
			try {
				await readyToGoLive({ idlePollMs: 300 });
				expect(panelStatus(WHIP_CHANNEL)).toBe("notLive");
				// Wait past the 300 ms idle threshold, then verify the next 2 s tick
				// pauses polling and clears the stale panel state to unknown.
				await pause(600);
				const pausedAt = server.asked.length;
				await pause(2500);
				expect(server.asked.length).toBe(pausedAt);
				expect(panelStatus(WHIP_CHANNEL)).toBe("unknown");
				expect(document.querySelector<HTMLElement>("#server-banner")!.hidden).toBe(true);

				// Interaction resumes polling immediately and restores the panel.
				window.dispatchEvent(new Event("pointerdown"));
				await waitFor(() => panelStatus(WHIP_CHANNEL) === "notLive", 3000, "polling to resume after interaction");
				expect(server.asked.length).toBeGreaterThan(pausedAt);

				// While Live, polling never pauses even past the idle threshold.
				await click("#golive");
				await waitFor(() => !button("#stop").hidden, 5000, "the page to be Live");
				await pause(600);
				const liveAt = server.asked.length;
				await waitFor(() => server.asked.length > liveAt, 5000, "polling to continue while Live");
			} finally {
				server.restore();
			}
		},
		30000,
	);

	test(
		"pausing for idle discards an in-flight poll and keeps the server-down banner until a fresh poll proves recovery",
		async () => {
			const server = standInServer();
			try {
				await readyToGoLive({ idlePollMs: 2500 });
				// First, a slow poll in flight when the idle pause triggers must not
				// refill the panel with stale answers once it finishes.
				const held = await server.hold("poll");
				await pause(2500);
				expect(panelStatus(WHIP_CHANNEL)).toBe("unknown");
				held.release(new Response("", { status: 200 }));
				await pause(200);
				expect(panelStatus(WHIP_CHANNEL)).toBe("unknown");

				// Second, if the media server stays down when the page pauses for idle,
				// the banner stays visible and Go Live stays disabled across the pause.
				const prevFetch = globalThis.fetch;
				globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					if (askedUrl(input).pathname.startsWith("/hls/")) return new Response("", { status: 502 });
					return prevFetch(input as any, init);
				}) as typeof fetch;
				try {
					window.dispatchEvent(new Event("pointerdown"));
					await waitFor(() => !document.querySelector<HTMLElement>("#server-banner")!.hidden, 3000, "server banner to show");
					expect(button("#golive").disabled).toBe(true);
					await pause(4500);
					expect(document.querySelector<HTMLElement>("#server-banner")!.hidden).toBe(false);
					expect(button("#golive").disabled).toBe(true);
				} finally {
					globalThis.fetch = prevFetch;
				}
			} finally {
				server.restore();
			}
		},
		30000,
	);

	test(
		"a transient playlist network failure followed by MediaMTX's own cookieCheck 302 does not report an expired sign-in",
		async () => {
			const real = globalThis.fetch;
			let blipOnce = false;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const { pathname } = askedUrl(input);
				if (pathname.startsWith("/hls/")) {
					if (blipOnce) {
						blipOnce = false;
						throw new TypeError("transient network blip");
					}
					if (init?.redirect === "manual") {
						// MediaMTX's own cookieCheck 302 on a healthy signed-in playlist.
						return { type: "opaqueredirect", status: 0, ok: false, headers: new Headers() } as Response;
					}
					return new Response("", { status: 404 });
				}
				return real(input as any, init);
			}) as typeof fetch;
			try {
				await readyToGoLive();
				blipOnce = true;
				await pause(2600);
				expect(banner()).toBeNull();
				expect(button("#golive").disabled).toBe(false);
			} finally {
				globalThis.fetch = real;
			}
		},
		20000,
	);

	test.each(["401", "redirect"] as const)(
		"a sign-in that has already expired when the page opens (%s) offers a sign-in, not a broken Channel List",
		async (how) => {
			const proxy = standInSignIn();
			proxy.expired = how;
			try {
				localStorage.setItem("broadcast.language", "en");
				window.happyDOM.setURL(`${broadcastOrigin()}/`);
				unmountPage = mountBroadcastPage(newContainer());
				await waitFor(() => banner() !== null, 5000, "the page to say the sign-in has expired");
				expect(text("#sign-in-message")).toBe(EXPIRED);
				expect(document.body.textContent).not.toContain("The channel list could not be loaded");
			} finally {
				proxy.restore();
			}
		},
		15000,
	);

	test(
		"the tab a new sign-in opens says to close it, in the Interpreter's language, and asks for no microphone and no Channel",
		async () => {
			const tracked = trackFetches();
			const media = navigator.mediaDevices;
			const realMicrophone = media.getUserMedia;
			let asked = 0;
			media.getUserMedia = (constraints) => {
				asked += 1;
				return realMicrophone.call(media, constraints);
			};
			try {
				localStorage.setItem("broadcast.language", "en");
				window.happyDOM.setURL(`${broadcastOrigin()}/?reauth=1`);
				unmountPage = mountBroadcastPage(newContainer());
				await waitFor(() => document.querySelector("#signed-in") !== null, 5000, "the signed-in view");
				expect(text("#signed-in")).toContain("You are signed in.");
				expect(text("#signed-in")).toContain("Close this tab");
				expect(document.querySelector("#golive")).toBeNull();
				// Longer than the page takes to ask for either.
				await new Promise((resolve) => setTimeout(resolve, 2500));
				expect(asked).toBe(0);
				expect(tracked.requests).toEqual([]);

				localStorage.setItem("broadcast.language", "ja");
				unmountPage = mountBroadcastPage(newContainer());
				await waitFor(() => document.querySelector("#signed-in") !== null, 5000, "the signed-in view");
				expect(text("#signed-in")).not.toContain("signed in");
				expect(document.documentElement.lang).toBe("ja");
			} finally {
				localStorage.setItem("broadcast.language", "en");
				media.getUserMedia = realMicrophone;
				tracked.restore();
			}
		},
		30000,
	);

	test(
		"a re-render never restarts the Listen Page's retry timers or polls, and never replaces its <audio> element",
		async () => {
			const tracked = trackFetches();
			// Mandarin flips between Live and not Live on every answer, so the
			// grid re-orders and re-draws on every round of the list poll, on
			// top of the clock re-drawing it every second.
			let flip = false;
			const restore = standInFor((channel) => (channel === "mandarin" ? ((flip = !flip), flip ? 200 : 404) : "real"));
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel(IDLE_CHANNEL);
				await waitFor(
					() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
					30000,
					"the page to say the translation has not started",
				);

				// The schedule carries on exactly as it would have.
				const listPolls = () => tracked.requests.filter((url) => url.includes("/hls/english/index.m3u8")).length;
				const pollsBefore = listPolls();
				const started = Date.now();
				expect((await waitsCountedDown(3, 30000)).join(",")).toBe("2,4,8");
				const seconds = (Date.now() - started) / 1000;

				// The list poll runs once every LIST_POLL (3) seconds, however
				// often the page draws. One round more is allowed for the edges.
				expect(listPolls() - pollsBefore).toBeLessThanOrEqual(Math.ceil(seconds / 3) + 1);

				// The same <audio> element, through the whole scenario.
				expect(document.querySelector("#player")).toBe(player);
				await tapChannel(OFFLINE_CHANNEL);
				await settle();
				expect(document.querySelector("#player")).toBe(player);
			} finally {
				restore();
				tracked.restore();
			}
		},
		90000,
	);

	test(
		"a re-render never restarts the Broadcast Page's status poll",
		async () => {
			const tracked = trackFetches();
			try {
				await openBroadcastPage();
				await waitFor(
					() => document.querySelector<HTMLElement>(`#channel-panel li[data-channel="${IDLE_CHANNEL}"]`)?.dataset.status === "notLive",
					15000,
					"the first poll",
				);
				const polls = () => tracked.requests.filter((url) => url.includes(`/hls/${IDLE_CHANNEL}/index.m3u8`)).length;
				const pollsBefore = polls();
				const started = Date.now();
				for (let round = 0; round < 40; round += 1) {
					await choose("#language", round % 2 === 0 ? "ja" : "en");
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				const seconds = (Date.now() - started) / 1000;
				// One poll every two seconds, however often the page draws.
				expect(polls() - pollsBefore).toBeLessThanOrEqual(Math.ceil(seconds / 2) + 1);
			} finally {
				tracked.restore();
			}
		},
		60000,
	);
});


// --- Listen Page: the grid of Channel tiles and the logo band (#41, #39) ----
//
// A Listener who opens the page sees the church's logo, then every Channel in
// a grid of two columns, Live Channels first. Every assertion below is about
// what is on the screen: which tile is where, in what state, with what mark
// and word. Liveness is made real with the ffmpeg test tone where it can be,
// and answered by a stand-in for the cases a tone cannot make (a 5xx, and a
// phone that cannot reach the server at all).

const LIVE_FIRST_TONE_ROLE = "tone-live-first";

// The tiles' Channel ids, in the order the grid shows them.
function tiles(): string[] {
	return Array.from(document.querySelectorAll<HTMLButtonElement>("#channels button")).map((b) => b.dataset.channel!);
}
function tile(channel: string): HTMLButtonElement {
	const found = document.querySelector<HTMLButtonElement>(`#channels button[data-channel="${channel}"]`);
	if (!found) throw new Error(`no tile for ${channel}`);
	return found;
}
const stateOf = (channel: string): string => tile(channel).dataset.state ?? "";
const markOf = (channel: string): string => tile(channel).querySelector("[data-mark]")!.textContent?.trim() ?? "";
const status = (): HTMLElement => document.querySelector<HTMLElement>("#status")!;
const markEl = (channel: string): HTMLElement => tile(channel).querySelector<HTMLElement>("[data-mark]")!;
// The look of each state is its Tailwind classes (the design of 2026-12-17).
// HappyDOM computes no styles, so the classes are what a test can read.
function expectClasses(element: HTMLElement, expected: string[]): void {
	const classes = element.className.split(/\s+/);
	for (const name of expected) expect(classes).toContain(name);
}
const text = (selector: string): string => document.querySelector<HTMLElement>(selector)!.textContent?.trim() ?? "";

// The languages the phone reports, for one scenario. Returns the undo.
function phoneLanguages(languages: string[]): () => void {
	Object.defineProperty(window.navigator, "languages", { configurable: true, get: () => languages });
	return () => {
		delete (window.navigator as unknown as Record<string, unknown>).languages;
	};
}

// A first visit: this phone has heard no Channel yet.
function forgetHeardLanguage(): void {
	localStorage.removeItem("listen.heardLanguage");
}

// The Channel this phone last heard, which the next visit starts on its own.
function forgetHeardChannel(): void {
	localStorage.removeItem("listen.channel");
}

// The live moment as a native HLS player reports it: the end of the seekable
// range. HappyDOM has no media pipeline, so a scenario states it.
function liveWindow(player: HTMLAudioElement, end: number): void {
	Object.defineProperty(player, "seekable", {
		configurable: true,
		get: () => ({ length: 1, start: () => 0, end: () => end }),
	});
}

// A browser that refuses to start sound without a tap. Returns the switch
// that lets it through, as a Listener's real tap would, and the undo.
function refuseAutoplay(): { allow: () => void; restore: () => void } {
	const real = HTMLMediaElement.prototype.play;
	let refuse = true;
	HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
		if (refuse) return Promise.reject(new DOMException("play() needs a tap", "NotAllowedError"));
		return real.call(this);
	};
	return {
		allow: () => {
			refuse = false;
		},
		restore: () => {
			HTMLMediaElement.prototype.play = real;
		},
	};
}

// The sound moving, as a real media pipeline moves it: HappyDOM has none, so
// a scenario moves the position itself. Returns the switch that stops it,
// which is the element stalling exactly as #12 found it in a real Chromium.
function soundMoves(player: HTMLAudioElement): () => void {
	const timer = setInterval(() => {
		if (!player.paused) player.currentTime += 0.25;
	}, 250);
	return () => clearInterval(timer);
}

// The element failing as Chrome reports a rapid stop and play, or a resume
// after the HLS session expired (docs/issues/hls-playback-dies-on-rapid-replay.md).
// Returns the undo: a fresh session plays.
function mediaFails(player: HTMLAudioElement, code: number): () => void {
	Object.defineProperty(player, "error", {
		configurable: true,
		get: () => ({ code, message: "PipelineStatus::DEMUXER_ERROR_COULD_NOT_PARSE" }),
	});
	player.dispatchEvent(new Event("error"));
	return () => {
		delete (player as unknown as Record<string, unknown>).error;
	};
}

// Every source the element is given from now on, in order: null is a source
// let go of.
function sourcesOf(player: HTMLAudioElement): { seen: (string | null)[]; stop: () => void } {
	const seen: (string | null)[] = [];
	const observer = new MutationObserver(() => seen.push(player.getAttribute("src")));
	observer.observe(player, { attributes: true, attributeFilter: ["src"] });
	return { seen, stop: () => observer.disconnect() };
}

// A source let go of, and then the Channel's playlist attached again.
function rebuilt(seen: (string | null)[], channel: string): boolean {
	const dropped = seen.indexOf(null);
	return dropped !== -1 && seen.slice(dropped + 1).some((src) => src?.includes(`/hls/${channel}-aac/index.m3u8`) ?? false);
}

// Answer the playlist of the named Channels as Live (200), another with a
// status, and the rest as the real server would. `answer` is read on every
// request, so a scenario changes what a Listener's phone hears mid-test.
function standInFor(answer: (channel: string) => number | "unreachable" | "real"): () => void {
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const match = askedUrl(input).pathname.match(/^\/hls\/([a-z]+)\/index\.m3u8$/);
		if (match) {
			const said = answer(match[1]);
			if (said === "unreachable") throw new TypeError("network request failed (simulated)");
			if (said !== "real") return new Response(said === 200 ? "#EXTM3U\n" : "", { status: said });
		}
		return real(input as any, init);
	}) as typeof fetch;
	return () => {
		globalThis.fetch = real;
	};
}

// Answer GET /branding.json with `answer`: a document, a status, or no answer.
function brandingAnswers(answer: object | number | "unreachable"): () => void {
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (askedUrl(input).pathname === "/branding.json") {
			if (answer === "unreachable") throw new TypeError("network request failed (simulated)");
			if (typeof answer === "number") return new Response("", { status: answer });
			return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
		}
		return real(input as any, init);
	}) as typeof fetch;
	return () => {
		globalThis.fetch = real;
	};
}

// The logo band is drawn once /branding.json has answered. A scenario that
// expects no band waits for the Channel List and a moment more first.
async function bandSettled(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 500));
}

describe("the Listen Page is a grid of Channel tiles", () => {
	beforeAll(async () => {
		await bringUpTestStack();
	}, 120000);

	afterAll(async () => {
		await tearDownTestStack();
	}, 60000);

	afterEach(() => {
		closePage();
	});

	test(
		"with nothing Live, every tile says Not live, in Channel List order",
		async () => {
			await openListenPage();
			await waitFor(() => tiles().every((id) => stateOf(id) === "notLive"), 15000, "every tile to be not Live");

			expect(tiles().join(",")).toBe(CHANNEL_LIST);
			// Nothing but the word: no mark, and never "Offline" for a Channel.
			expect(markOf("english")).toBe("Not live");
			expect(tile("english").querySelector("[data-mark] svg, [data-mark] span")).toBeNull();
			expect(document.body.textContent).not.toContain("Offline");
			expect(document.querySelector("#offline")).toBeNull();
		},
		60000,
	);

	test(
		"each state has its mark and its word, and the word is in the tile's accessible name",
		async () => {
			const restore = standInFor((channel) => (channel === "mandarin" || channel === "japanese" ? 200 : 404));
			try {
				await openListenPage();
				await waitFor(() => stateOf("mandarin") === "live", 15000, "mandarin to be Live");

				// Live: a pulsing dot and "Live", on a tile tinted green.
				expect(markOf("mandarin")).toBe("Live");
				const dot = tile("mandarin").querySelector<HTMLElement>("[data-mark] .listen-live-dot")!;
				expect(dot.getAttribute("aria-hidden")).toBe("true");
				expectClasses(tile("mandarin"), ["bg-[#e9f8ef]", "border-2", "border-[#86d3a3]", "dark:bg-[#12291c]", "dark:border-[#2f9e5c]"]);
				expectClasses(markEl("mandarin"), ["text-[#166534]", "dark:text-[#86efac]"]);
				// Not live: "Not live", on a grey tile with a solid grey border.
				expect(markOf("english")).toBe("Not live");
				expectClasses(tile("english"), ["bg-[#f3f4f6]", "border-2", "border-[#d1d5db]", "dark:bg-[#1f2228]", "dark:border-[#3f444d]"]);
				expect(tile("english").className).not.toContain("border-dashed");
				expectClasses(markEl("english"), ["text-[#4b5563]", "dark:text-[#a1a1aa]"]);
				// Green and grey, never red.
				for (const id of tiles()) expect(tile(id).className).not.toMatch(/#(b91c1c|dc2626|ef4444|fecaca)/);

				// Tapped and not Live yet: a clock and "Waiting".
				await tapChannel("cantonese");
				await waitFor(() => stateOf("cantonese") === "waiting", 15000, "cantonese to be waiting");
				expect(markOf("cantonese")).toBe("Waiting");
				expect(tile("cantonese").getAttribute("aria-pressed")).toBe("true");
				// Waiting is grey like Not live, but its border is dashed.
				expectClasses(tile("cantonese"), ["bg-[#f3f4f6]", "border-2", "border-dashed", "border-[#d1d5db]"]);

				// Playing: moving bars and "Playing", and a thicker green border.
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");
				expect(markOf("japanese")).toBe("Playing");
				expect(tile("japanese").querySelectorAll("[data-mark] .listen-bar").length).toBe(3);
				// The playing tile is solid green, the same in dark mode, with
				// white words and its own name in bold.
				expectClasses(tile("japanese"), ["bg-[#166534]", "border-[3px]", "border-[#166534]", "text-white"]);
				expect(tile("japanese").className).not.toContain("dark:");
				expectClasses(tile("japanese").querySelector<HTMLElement>(".channel-name")!, ["font-bold"]);
				expectClasses(tile("japanese").querySelector<HTMLElement>(".channel-name-en")!, ["text-[#d1fae5]"]);
				expectClasses(markEl("japanese"), ["text-white"]);
				expect(tile("japanese").getAttribute("aria-pressed")).toBe("true");
				expect(tile("cantonese").getAttribute("aria-pressed")).toBe("false");
				expect(stateOf("cantonese")).toBe("notLive");

				// A screen reader reads the tile's text, and every mark's picture
				// is hidden from it, so the name it hears is the two names and the
				// word. The chosen tile's changes are also said aloud.
				for (const id of tiles()) {
					for (const svg of Array.from(tile(id).querySelectorAll("svg"))) {
						expect(svg.getAttribute("aria-hidden")).toBe("true");
					}
				}
				expect(tile("japanese").textContent).toContain("日本語");
				expect(tile("japanese").textContent).toContain("Japanese");
				expect(tile("japanese").textContent).toContain("Playing");
				const status = document.querySelector<HTMLElement>("#status")!;
				expect(status.getAttribute("aria-live")).toBe("polite");
				expect(status.textContent).toContain("Playing");
				expect(status.textContent).toContain("日本語");
			} finally {
				restore();
			}
		},
		60000,
	);

	test("the marks stop moving for a Listener who asks for less motion, and dark mode follows the phone", () => {
		// HappyDOM runs no CSS, so this reads the stylesheet the build bundles:
		// both animations end under prefers-reduced-motion.
		const css = readFileSync(`${ROOT}/web/shared/styles.css`, "utf8");
		const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
		expect(reduced).toContain(".listen-live-dot");
		expect(reduced).toContain(".broadcast-live-dot");
		expect(reduced).toContain(".listen-bar");
		expect(reduced).toContain("animation: none");
		// Tailwind's `dark:` variant is prefers-color-scheme unless the
		// stylesheet replaces it with a class or a control. It does not.
		expect(css).not.toContain("@custom-variant dark");
		expect(css).toContain("@media (prefers-color-scheme: dark)");
	});

	test(
		"a Channel moves to the front when it goes Live, with no reload, and a Listener who tapped it keeps their place when it stops",
		async () => {
			await openListenPage();
			await waitFor(() => tiles().every((id) => stateOf(id) === "notLive"), 15000, "nothing Live first");

			await removeTone(LIVE_FIRST_TONE_ROLE);
			await startTone(LIVE_FIRST_TONE_ROLE, "english", 90);
			await waitFor(() => tiles()[0] === "english", 60000, "english to move to the front");
			expect(tiles().join(",")).toBe("english,mandarin,cantonese,tagalog,indonesian,japanese");
			expect(stateOf("english")).toBe("live");

			// A Channel that is not Live can still be tapped. The Listener then
			// waits for it exactly as before, and it stays where it was.
			await tapChannel("japanese");
			await waitFor(() => stateOf("japanese") === "waiting", 30000, "japanese to wait");
			expect(tiles().at(-1)).toBe("japanese");

			// Choosing the Live Channel pins it. Its Interpreter dropping must
			// not move it away from under the Listener's thumb.
			await tapChannel("english");
			await waitFor(() => ["playing", "live"].includes(stateOf("english")), 30000, "english to connect");
			await removeTone(LIVE_FIRST_TONE_ROLE);
			await waitFor(
				() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
				60000,
				"the not-broadcasting wait once the Interpreter dropped",
			);
			// Wait past one more poll of the list, then check nothing moved.
			await new Promise((resolve) => setTimeout(resolve, 7000));
			expect(tiles()[0]).toBe("english");
			expect(stateOf("english")).toBe("waiting");
		},
		240000,
	);

	test(
		"a 5xx counts as not Live, and a phone that cannot reach the server shows the strip and keeps the order",
		async () => {
			let say: (channel: string) => number | "unreachable" = (channel) => (channel === "mandarin" || channel === "tagalog" ? 200 : 404);
			const restore = standInFor((channel) => say(channel));
			try {
				await openListenPage();
				await waitFor(() => tiles().slice(0, 2).join(",") === "mandarin,tagalog", 15000, "two Live Channels first");
				// Order follows the Channel List, not the order they answered.
				expect(tiles().join(",")).toBe("mandarin,tagalog,cantonese,english,indonesian,japanese");

				// The phone loses the network: the strip, no status on any tile,
				// and nothing moves.
				say = () => "unreachable";
				await waitFor(() => document.querySelector("#offline") !== null, 15000, "the phone-offline strip");
				expect(tiles().join(",")).toBe("mandarin,tagalog,cantonese,english,indonesian,japanese");
				expect(tiles().every((id) => stateOf(id) === "none")).toBe(true);

				// MediaMTX is down behind Caddy: Listeners see "not Live", not
				// "the server is down", and not the phone-offline strip either.
				say = (channel) => (channel === "mandarin" ? 502 : channel === "tagalog" ? 200 : 404);
				await waitFor(() => tiles()[0] === "tagalog" && stateOf("mandarin") === "notLive", 15000, "a 502 to count as not Live");
				expect(document.querySelector("#offline")).toBeNull();
				expect(document.body.textContent?.toLowerCase()).not.toContain("server");
			} finally {
				restore();
			}
		},
		90000,
	);

	test(
		"a phone that is offline when the page opens shows the strip, and never claims that a Channel is not Live",
		async () => {
			forgetHeardLanguage();
			let say: "unreachable" | number = "unreachable";
			const restore = standInFor(() => say);
			try {
				await openListenPage();
				await waitFor(() => document.querySelector("#offline") !== null, 15000, "the phone-offline strip");
				expect(tiles().every((id) => stateOf(id) === "none")).toBe(true);
				expect(document.body.textContent).not.toContain("Not live");

				// The network returns and the server says nothing is Live.
				say = 404;
				await waitFor(() => document.querySelector("#offline") === null, 15000, "the strip to go once the server answered");
				expect(tiles().every((id) => stateOf(id) === "notLive")).toBe(true);
			} finally {
				restore();
			}
		},
		60000,
	);

	test(
		"a Channel List that answers with an error status is the server, not the phone: no offline strip, and the page asks again",
		async () => {
			// The server answered, so the phone reached it. A 500 from
			// /channels.json is the server's fault, and the strip, which tells
			// the Listener to check their WiFi, would send them the wrong way.
			let failuresLeft = 2;
			let asked = 0;
			const real = globalThis.fetch;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				if (askedUrl(input).pathname === "/channels.json") {
					asked += 1;
					if (failuresLeft > 0) {
						failuresLeft -= 1;
						return new Response("", { status: 500 });
					}
				}
				return real(input as any, init);
			}) as typeof fetch;
			try {
				window.happyDOM.setURL(`${listenOrigin()}/`);
				unmountPage = mountListenPage(newContainer());
				await waitFor(() => asked >= 1, 15000, "the first ask for the Channel List");
				// Past the first answer, and before the clock asks again.
				await new Promise((resolve) => setTimeout(resolve, 500));
				expect(document.querySelector("#offline")).toBeNull();

				// The clock asks again, and once the list answers the grid is drawn.
				// The strip must not show at any moment on the way.
				let sawStrip = false;
				await waitFor(
					() => {
						if (document.querySelector("#offline") !== null) sawStrip = true;
						return document.querySelectorAll("#channels button").length > 0;
					},
					20000,
					"the grid once the list answers",
				);
				expect(sawStrip).toBe(false);
				expect(asked).toBeGreaterThanOrEqual(3);
			} finally {
				globalThis.fetch = real;
			}
		},
		60000,
	);

	test(
		"the phone-offline message comes first in the language of the last Channel this phone heard, now and on the next visit",
		async () => {
			forgetHeardLanguage();
			const restoreLanguages = phoneLanguages(["ja-JP"]);
			let say: "unreachable" | number = 404;
			const restore = standInFor((channel) => (say === "unreachable" ? say : channel === "tagalog" ? 200 : say));
			try {
				await openListenPage();
				await tapChannel("tagalog");
				await waitFor(() => stateOf("tagalog") === "playing", 15000, "tagalog to play");

				say = "unreachable";
				await waitFor(() => document.querySelector("#offline") !== null, 30000, "the phone-offline strip");
				const langs = () => Array.from(document.querySelectorAll("#offline p")).map((p) => p.getAttribute("lang"));
				expect(langs()).toEqual(["tl", "en"]);

				// The next visit, still offline: Tagalog first, not the phone's
				// Japanese.
				await openListenPage();
				await waitFor(() => document.querySelector("#offline") !== null, 15000, "the strip on the next visit");
				expect(langs()).toEqual(["tl", "en"]);
			} finally {
				restore();
				restoreLanguages();
				forgetHeardLanguage();
			}
		},
		90000,
	);

	test(
		"a phone in English shows the phone-offline message once",
		async () => {
			forgetHeardLanguage();
			const restoreLanguages = phoneLanguages(["de-DE"]);
			const restore = standInFor(() => "unreachable");
			try {
				await openListenPage();
				await waitFor(() => document.querySelector("#offline") !== null, 15000, "the phone-offline strip");
				const lines = Array.from(document.querySelectorAll("#offline p"));
				expect(lines.map((p) => p.getAttribute("lang"))).toEqual(["en"]);
			} finally {
				restore();
				restoreLanguages();
			}
		},
		30000,
	);

	test(
		"tapping the same Channel again, after it went Live, moves it to the front",
		async () => {
			let english = 404;
			const restore = standInFor((channel) => (channel === "english" ? english : 404));
			try {
				await openListenPage();
				await waitFor(() => tiles().every((id) => stateOf(id) === "notLive"), 15000, "nothing Live first");
				await tapChannel("english");
				await waitFor(
					() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
					30000,
					"the not-broadcasting wait",
				);
				expect(tiles().indexOf("english")).toBe(2);

				// The Channel goes Live. The chosen Channel stays where it was
				// pinned, as before.
				english = 200;
				await new Promise((resolve) => setTimeout(resolve, 7000));
				expect(tiles().indexOf("english")).toBe(2);

				// Another Channel, then the same one again: a fresh choice takes
				// its place from what the page last heard.
				await tapChannel("mandarin");
				expect(tiles()[0]).toBe("english");
			} finally {
				restore();
			}
		},
		90000,
	);

	test(
		"a Channel named in the address is chosen, and the grid still asks about every Channel",
		async () => {
			const tracked = trackFetches();
			try {
				await openListenPage("?channel=mandarin");
				expect(tile("mandarin").getAttribute("aria-pressed")).toBe("true");
				await waitFor(
					() => CHANNEL_LIST.split(",").every((id) => tracked.requests.some((url) => url.includes(`/hls/${id}/index.m3u8`))),
					15000,
					"every Channel to be polled",
				);
			} finally {
				tracked.restore();
			}
		},
		60000,
	);

	// --- a tap is the Listener's one action (#29) ----------------------------

	test(
		"a tap on the playing tile stops it, the next tap plays it from the live moment, and a tap on another tile changes Channel",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" || channel === "mandarin" ? 200 : 404));
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				// The tiles are the only control: the platform's own player
				// draws no buttons of its own.
				expect(player.hasAttribute("controls")).toBe(false);

				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");
				expect(player.paused).toBe(false);

				// Stop. The sound stops, and the Channel stays chosen and
				// attached, so the next tap needs no reconnect.
				await tapChannel("japanese");
				expect(status().dataset.state).toBe("stopped");
				expect(player.paused).toBe(true);
				expect(player.getAttribute("src")).toContain("/hls/japanese-aac/");
				expect(tile("japanese").getAttribute("aria-pressed")).toBe("true");
				// The Channel is still Live and one tap plays it: a play mark and
				// a short word, and the picture hidden from a screen reader.
				expect(stateOf("japanese")).toBe("ready");
				expect(markOf("japanese")).toBe("Tap to play");
				expect(tile("japanese").querySelector("[data-mark] svg")!.getAttribute("aria-hidden")).toBe("true");
				expect(status().textContent).toContain("Tap to play");
				// Not on a design board: it looks like a Live tile, tinted green,
				// with the thicker border of the chosen tile.
				expectClasses(tile("japanese"), ["bg-[#e9f8ef]", "border-[3px]", "border-[#86d3a3]"]);
				expectClasses(markEl("japanese"), ["text-[#166534]"]);

				// Stopped means stopped: the page never starts it again on its own.
				await new Promise((resolve) => setTimeout(resolve, 5000));
				expect(player.paused).toBe(true);
				expect(status().dataset.state).toBe("stopped");

				// The Interpreter has carried on meanwhile. Play lands on the
				// live moment, never where the Listener stopped.
				player.currentTime = 10;
				liveWindow(player, 120);
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play again");
				expect(player.paused).toBe(false);
				expect(player.currentTime).toBeGreaterThan(110);

				// Another tile changes Channel, with no reload.
				await tapChannel("mandarin");
				await waitFor(() => stateOf("mandarin") === "playing", 15000, "mandarin to play");
				expect(player.getAttribute("src")).toContain("/hls/mandarin-aac/");
				expect(tile("japanese").getAttribute("aria-pressed")).toBe("false");
				expect(stateOf("japanese")).toBe("live");
			} finally {
				restore();
			}
		},
		60000,
	);

	test(
		"the Interpreter stops while the Listener is stopped: the tile says Not live, and a tap waits and starts on its own",
		async () => {
			let japanese = 200;
			const restore = standInFor((channel) => (channel === "japanese" ? japanese : 404));
			try {
				await openListenPage();
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");
				await tapChannel("japanese");
				expect(stateOf("japanese")).toBe("ready");

				japanese = 404;
				await waitFor(() => stateOf("japanese") === "notLive", 15000, "the tile to say the Interpreter stopped");
				expect(markOf("japanese")).toBe("Not live");
				expect(tile("japanese").getAttribute("aria-pressed")).toBe("true");
				expect(status().dataset.state).toBe("stopped");
				expect(status().textContent).toContain("Not live");

				// A tap on a Channel that is not Live waits for it.
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "waiting", 15000, "japanese to wait");

				// It starts on its own when the Interpreter comes back.
				japanese = 200;
				await waitFor(() => stateOf("japanese") === "playing", 20000, "japanese to start on its own");
			} finally {
				restore();
			}
		},
		60000,
	);

	test(
		"a browser that refuses to start the sound shows Tap to play, and one tap on the tile starts it at the live moment",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" ? 200 : 404));
			const autoplay = refuseAutoplay();
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				await waitFor(() => status().dataset.state === "blocked", 15000, "the browser to refuse the sound");
				expect(player.paused).toBe(true);
				expect(stateOf("japanese")).toBe("ready");
				expect(markOf("japanese")).toBe("Tap to play");

				// The media waited, paused, while the room went on.
				liveWindow(player, 60);
				autoplay.allow();
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "the tap to start the sound");
				expect(player.paused).toBe(false);
				expect(player.currentTime).toBeGreaterThan(50);
			} finally {
				autoplay.restore();
				restore();
			}
		},
		60000,
	);

	// --- playback that dies is rebuilt, with no tap (#12) --------------------

	test(
		"a player that fails with code 4 is rebuilt from the top, with no tap, and the page never blames the phone",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" ? 200 : 404));
			let stopMoving = () => {};
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");
				stopMoving = soundMoves(player);
				const sources = sourcesOf(player);

				const recovered = mediaFails(player, 4);
				await settle();
				// Silence is never called Playing.
				expect(stateOf("japanese")).not.toBe("playing");
				expect(status().dataset.state).not.toBe("playing");

				// The old source is let go of and the playlist attached again:
				// a fresh session, from the top of the playlist.
				await waitFor(() => rebuilt(sources.seen, "japanese"), 10000, "the player to be rebuilt");
				sources.stop();
				recovered();
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play again on its own");

				// Nothing told the Listener their phone or the stream was at fault.
				expect(document.querySelector("#offline")).toBeNull();
				expect(document.body.textContent ?? "").not.toMatch(/codec|device|support|error|fail/i);
			} finally {
				stopMoving();
				restore();
			}
		},
		60000,
	);

	test(
		"a player that stops moving while the Channel is Live is never shown as Playing, and is rebuilt on its own",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" ? 200 : 404));
			let stopMoving = () => {};
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				stopMoving = soundMoves(player);
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");
				// Long enough for the page to hear it moving, ask after ask.
				await new Promise((resolve) => setTimeout(resolve, 5000));
				expect(stateOf("japanese")).toBe("playing");
				const sources = sourcesOf(player);

				// The element sticks: not paused, not moving, no error at all.
				stopMoving();
				await waitFor(() => stateOf("japanese") !== "playing", 5000, "the page to stop saying Playing");
				expect(player.paused).toBe(false);
				await waitFor(() => rebuilt(sources.seen, "japanese"), 15000, "the player to be rebuilt");
				sources.stop();
				expect(stateOf("japanese")).not.toBe("playing");

				stopMoving = soundMoves(player);
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play again on its own");
			} finally {
				stopMoving();
				restore();
			}
		},
		60000,
	);

	test(
		"a player that fails while the Listener is stopped stays stopped, and the next tap plays it",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" ? 200 : 404));
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");
				await tapChannel("japanese");
				expect(status().dataset.state).toBe("stopped");

				const recovered = mediaFails(player, 4);
				// Stopped means stopped, a failure included.
				await new Promise((resolve) => setTimeout(resolve, 5000));
				expect(player.paused).toBe(true);
				expect(status().dataset.state).toBe("stopped");
				recovered();

				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "the tap to play it");
				expect(player.paused).toBe(false);
				expect(player.getAttribute("src")).toContain("/hls/japanese-aac/");
			} finally {
				restore();
			}
		},
		60000,
	);

	test(
		"a code 4 error during play() does not falsely claim Tap to play, and repeated failures back off",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" ? 200 : 404));
			const realPlay = HTMLMediaElement.prototype.play;
			let failAttempts = 3;
			const playTimes: number[] = [];
			let sawBlocked = false;
			let stopMoving = () => {};
			HTMLMediaElement.prototype.play = function (this: HTMLAudioElement) {
				if (this.getAttribute("src")) {
					playTimes.push(Date.now());
					if (failAttempts > 0) {
						failAttempts -= 1;
						Object.defineProperty(this, "error", {
							configurable: true,
							get: () => ({ code: 4, message: "PipelineStatus::DEMUXER_ERROR_COULD_NOT_PARSE" }),
						});
						this.dispatchEvent(new Event("error"));
						return Promise.reject(new DOMException("the source failed", "NotSupportedError"));
					}
				}
				return realPlay.call(this);
			};
			const watcher = setInterval(() => {
				if (status()?.dataset.state === "blocked" || document.querySelector('#channels button[data-channel="japanese"]')?.getAttribute("data-state") === "ready") {
					sawBlocked = true;
				}
			}, 50);
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				// Three failing plays reach #rebuilds === 3 (BACKOFF[1] === 4 s, distinct
				// from WHILE_PLAYING === 2 s). None of them may set "blocked" ("Tap to
				// play") on a detached element, and the 4th attempt must wait ~4 s.
				await waitFor(() => failAttempts === 0, 15000, "the three failing play attempts");
				delete (player as unknown as Record<string, unknown>).error;
				stopMoving = soundMoves(player);
				await waitFor(() => stateOf("japanese") === "playing", 15000, "the fourth session to play");
				expect(sawBlocked).toBe(false);
				expect(playTimes.length).toBeGreaterThanOrEqual(4);
				// Gap between 3rd failing play (#rebuilds=3 -> 4s backoff) and 4th play.
				expect(playTimes[3] - playTimes[2]).toBeGreaterThanOrEqual(3000);
			} finally {
				clearInterval(watcher);
				stopMoving();
				HTMLMediaElement.prototype.play = realPlay;
				restore();
			}
		},
		60000,
	);

	test(
		"tapping a tile while it is recovering detaches and never claims Playing over silence",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" ? 200 : 404));
			let stopMoving = () => {};
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");

				const recovered = mediaFails(player, 4);
				await waitFor(
					() => status().dataset.state === "connecting" && player.getAttribute("src") !== null,
					10000,
					"japanese to reattach in recovery",
				);
				recovered();

				// Tap while rebuilding and still silent: it must detach cleanly and keep
				// refusing to say "Playing" until sound actually moves.
				const sources = sourcesOf(player);
				await tapChannel("japanese");
				await settle();
				expect(stateOf("japanese")).not.toBe("playing");
				expect(status().dataset.state).not.toBe("playing");
				await waitFor(() => rebuilt(sources.seen, "japanese"), 10000, "the tap to detach and reattach");
				sources.stop();
				expect(stateOf("japanese")).not.toBe("playing");

				stopMoving = soundMoves(player);
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play once sound moves");
			} finally {
				stopMoving();
				restore();
			}
		},
		60000,
	);

	test(
		"a buffer that runs dry during an outage rebuilds on reconnect without claiming Playing over silence",
		async () => {
			let answer: number | "unreachable" = 200;
			const restore = standInFor((channel) => (channel === "japanese" ? answer : answer === "unreachable" ? "unreachable" : 404));
			let stopMoving = () => {};
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				stopMoving = soundMoves(player);
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play");
				await new Promise((resolve) => setTimeout(resolve, 4500));
				expect(stateOf("japanese")).toBe("playing");

				// Server goes away, then audio freezes mid-outage while #ask() is backed off.
				answer = "unreachable";
				await waitFor(() => document.querySelector("#offline") !== null, 10000, "the offline strip");
				stopMoving();
				// Wait long enough for the steady clock checks to notice silence during the outage.
				await new Promise((resolve) => setTimeout(resolve, 6500));

				const sources = sourcesOf(player);
				let claimedPlayingWhileSilent = false;
				const watcher = setInterval(() => {
					if (stateOf("japanese") === "playing") claimedPlayingWhileSilent = true;
				}, 50);
				try {
					answer = 200;
					await waitFor(() => rebuilt(sources.seen, "japanese"), 15000, "reconnect to rebuild the stalled player");
					expect(claimedPlayingWhileSilent).toBe(false);
				} finally {
					clearInterval(watcher);
					sources.stop();
				}

				stopMoving = soundMoves(player);
				await waitFor(() => stateOf("japanese") === "playing", 15000, "japanese to play again once rebuilt sound moves");
			} finally {
				stopMoving();
				restore();
			}
		},
		60000,
	);

	test(
		"a refused sound that the browser later lets through, with no tap, also starts at the live moment",
		async () => {
			const restore = standInFor((channel) => (channel === "japanese" ? 200 : 404));
			const autoplay = refuseAutoplay();
			try {
				await openListenPage();
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel("japanese");
				await waitFor(() => status().dataset.state === "blocked", 15000, "the browser to refuse the sound");

				// The element sat paused on an old buffer while the room went on.
				// The browser then allows sound, and the page's own re-ask, not a
				// tap, starts it: it must start at the live moment too.
				player.currentTime = 5;
				liveWindow(player, 60);
				autoplay.allow();
				await waitFor(() => stateOf("japanese") === "playing", 15000, "the re-ask to start the sound");
				expect(player.paused).toBe(false);
				expect(player.currentTime).toBeGreaterThan(50);
			} finally {
				autoplay.restore();
				restore();
			}
		},
		60000,
	);

	test(
		"the page remembers the last Channel this phone heard, and starts it on the next visit",
		async () => {
			const restore = standInFor((channel) => (channel === "tagalog" ? 200 : 404));
			try {
				await openListenPage();
				await tapChannel("tagalog");
				await waitFor(() => stateOf("tagalog") === "playing", 15000, "tagalog to play");

				// The next visit, from the plain address.
				await openListenPage("", { remembered: true });
				expect(tile("tagalog").getAttribute("aria-pressed")).toBe("true");
				expect(new URLSearchParams(location.search).get("channel")).toBe("tagalog");
				await waitFor(() => stateOf("tagalog") === "playing", 15000, "the remembered Channel to start on its own");

				// A link that names a Channel wins over the remembered one.
				await openListenPage("?channel=mandarin", { remembered: true });
				expect(tile("mandarin").getAttribute("aria-pressed")).toBe("true");
				expect(tile("tagalog").getAttribute("aria-pressed")).toBe("false");

				// A remembered Channel that no longer exists is forgotten, and
				// the page stays silent.
				localStorage.setItem("listen.channel", "klingon");
				await openListenPage("", { remembered: true });
				expect(document.querySelectorAll('#channels button[aria-pressed="true"]').length).toBe(0);
				expect(status().dataset.state).toBe("idle");
				expect(document.querySelector<HTMLAudioElement>("#player")!.getAttribute("src")).toBeNull();
			} finally {
				restore();
				forgetHeardChannel();
				forgetHeardLanguage();
			}
		},
		60000,
	);

	// --- the logo band (#39) -------------------------------------------------

	test(
		"the logo band shows the church's logo, with its dark logo for a phone in dark mode",
		async () => {
			// The test stack serves test/branding/: logo.svg and logo-dark.svg.
			const served = (await (await rawFetchWithTimeout(`${listenOrigin()}/branding.json`, 5000))!.json()) as { churchName: string };
			await openListenPage();
			await waitFor(() => document.querySelector("#logoBand") !== null, 15000, "the logo band");

			const band = document.querySelector<HTMLElement>("#logoBand")!;
			// Above the grid.
			expect(band.compareDocumentPosition(document.querySelector("#channels")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
			const source = band.querySelector("picture source")!;
			expect(source.getAttribute("media")).toBe("(prefers-color-scheme: dark)");
			expect(source.getAttribute("srcset")).toBe("/branding/logo-dark.svg");
			const img = band.querySelector("picture img")!;
			expect(img.getAttribute("src")).toBe("/branding/logo.svg");
			// Both logos sit on the same white 96px tile, white in dark mode too.
			const logoTile = band.querySelector<HTMLElement>("[data-logo-tile]")!;
			expect(logoTile.contains(img)).toBe(true);
			expectClasses(logoTile, ["size-24", "rounded-xl", "bg-white"]);
			expect(logoTile.className).not.toContain("dark:");
			expectClasses(img as HTMLElement, ["object-contain"]);
			// The church's name is the logo's alt text, exactly, quotes and all.
			expect(img.getAttribute("alt")).toBe(served.churchName);
			expect(img.getAttribute("alt")).toContain('"Church"');
			expect(img.getAttribute("alt")).toContain("恩典堂");
		},
		30000,
	);

	test(
		"with no dark logo, the light logo sits on a light tile, and no dark source is offered",
		async () => {
			const restore = brandingAnswers({ churchName: "", logo: "/branding/logo.png", logoDark: null });
			try {
				await openListenPage();
				await waitFor(() => document.querySelector("#logoBand") !== null, 15000, "the logo band");
				const band = document.querySelector<HTMLElement>("#logoBand")!;
				expect(band.querySelector("picture, source")).toBeNull();
				const img = band.querySelector("[data-logo-tile] img")!;
				expect(img.getAttribute("src")).toBe("/branding/logo.png");
				expectClasses(band.querySelector<HTMLElement>("[data-logo-tile]")!, ["size-24", "rounded-xl", "bg-white"]);
				// An empty church name makes the logo decoration.
				expect(img.getAttribute("alt")).toBe("");
			} finally {
				restore();
			}
		},
		30000,
	);

	for (const [what, answer] of [
		["no logo", { churchName: "Grace", logo: null, logoDark: null }],
		["a branding document that is not there", 404],
		["a branding request that fails", "unreachable"],
	] as const) {
		test(
			`${what} means no band, and the page still works`,
			async () => {
				const restore = brandingAnswers(answer);
				try {
					await openListenPage();
					await bandSettled();
					expect(document.querySelector("#logoBand")).toBeNull();
					expect(document.querySelector("img")).toBeNull();
					expect(tiles().join(",")).toBe(CHANNEL_LIST);
					// A missing logo is not this phone being offline.
					expect(document.querySelector("#offline")).toBeNull();
				} finally {
					restore();
				}
			},
			30000,
		);
	}

	test(
		"the Broadcast Page shows no logo",
		async () => {
			const tracked = trackFetches();
			try {
				await openBroadcastPage();
				await bandSettled();
				expect(document.querySelector("#logoBand, img")).toBeNull();
				expect(tracked.requests.some((url) => url.includes("/branding"))).toBe(false);
			} finally {
				tracked.restore();
			}
		},
		30000,
	);
});


// --- mute, the media server banner, and the all-Channels panel (issue #33) ---
//
// Its own describe and its own stack, so that a test here may stop the media
// server without any other scenario in this file noticing. Mute itself needs
// a real WebRTC session, so test/page.test.ts covers it; this block covers
// what a Broadcast Page tells an Interpreter about the server and the six
// Channels.
const PANEL_CHANNEL = "english";
const PANEL_TONE_ROLE = "tone-panel";

function panelStatus(channel: string): string | null {
	return document.querySelector<HTMLElement>(`#channel-panel li[data-channel="${channel}"]`)?.dataset.status ?? null;
}

describe("the Broadcast Page tells an Interpreter about the server and the Channels", () => {
	beforeAll(async () => {
		await bringUpTestStack();
	}, 120000);

	afterAll(async () => {
		await tearDownTestStack();
	}, 60000);

	afterEach(() => {
		closePage();
	});

	test(
		"the panel shows all six Channels as Live or not Live",
		async () => {
			await openBroadcastPage();
			await choose("#language", "en");

			const ids = () => Array.from(document.querySelectorAll<HTMLElement>("#channel-panel li")).map((li) => li.dataset.channel);
			await waitFor(() => ids().join(",") === CHANNEL_LIST, 15000, "the panel to list every Channel in the Channel List");
			expect(document.querySelectorAll("#channel-panel button").length).toBe(0);
			await waitFor(() => panelStatus(PANEL_CHANNEL) === "notLive", 15000, "the idle Channel to read as not Live");
			const idleRow = document.querySelector<HTMLElement>(`#channel-panel li[data-channel="${PANEL_CHANNEL}"]`)!;
			expect(idleRow.textContent).toContain("Not live");
			expectClasses(idleRow.querySelector<HTMLElement>(".panel-status")!, ["bg-[#f3f4f6]", "dark:bg-[#1f2228]"]);

			// A Channel somebody else publishes on shows as Live in green (matching
			// the Listen Page, never red), though it is not the Channel this
			// Interpreter selected.
			await removeTone(PANEL_TONE_ROLE);
			await startTone(PANEL_TONE_ROLE, PANEL_CHANNEL, 40);
			await waitFor(() => panelStatus(PANEL_CHANNEL) === "live", 60000, "the panel to show the other Channel as Live");
			const liveRow = document.querySelector<HTMLElement>(`#channel-panel li[data-channel="${PANEL_CHANNEL}"]`)!;
			expect(liveRow.textContent).toContain("Live");
			const liveBadge = liveRow.querySelector<HTMLElement>(".panel-status")!;
			expectClasses(liveBadge, ["bg-[#e9f8ef]", "border-[#86d3a3]", "dark:bg-[#12291c]", "dark:border-[#2f9e5c]"]);
			expect(liveBadge.querySelector(".broadcast-live-dot")).not.toBeNull();

			// ...and goes back to not Live when the publisher stops.
			await removeTone(PANEL_TONE_ROLE);
			await waitFor(() => panelStatus(PANEL_CHANNEL) === "notLive", 120000, "the panel to show the Channel as not Live again");

			// In the Interpreter's own language.
			await choose("#language", "ja");
			const heading = document.querySelector<HTMLElement>("#channel-panel-heading")!.textContent ?? "";
			expect(heading).not.toBe("");
			expect(heading).not.toContain("All channels");
		},
		240000,
	);

	test(
		"a media server that stops in the middle of a poll leaves no Channel called free",
		async () => {
			// The first Channel answered before the server stopped. That answer is
			// out of date by the time the page draws it.
			const restore = standInFor((channel) => (channel === "mandarin" ? 404 : 502));
			try {
				await openBroadcastPage();
				await waitFor(() => !document.querySelector<HTMLElement>("#server-banner")!.hidden, 15000, "the banner");
				expect(CHANNEL_LIST.split(",").map(panelStatus)).toEqual(Array(6).fill("unknown"));
			} finally {
				restore();
			}
		},
		30000,
	);

	test(
		"the page says the media server is not responding, and never calls a Channel free",
		async () => {
			await openBroadcastPage();
			await choose("#language", "en");
			await choose("#channel", "mandarin");
			const banner = () => document.querySelector<HTMLElement>("#server-banner")!;
			const goLive = () => document.querySelector<HTMLButtonElement>("#golive")!;

			// A healthy server: no banner, and a free Channel can be taken.
			await waitFor(() => goLive().disabled === false, 15000, "the go-live button to be enabled on a free Channel");
			expect(banner().hidden).toBe(true);

			try {
				// A real 5xx: Caddy answers 502 for every playlist once the media
				// server is gone.
				await currentStack().stopService("mediamtx", 2);
				await waitFor(() => banner().hidden === false, 30000, "the banner to say the media server is not responding");
				expect(banner().textContent).toContain("The media server is not responding");

				// The page must not call the Channel free: go-live is disabled,
				// no Channel claims to be not Live, the header pill stays Not live,
				// and the page says it cannot tell.
				expect(goLive().disabled).toBe(true);
				expectClasses(banner(), ["bg-[#b91c1c]"]);
				expect(document.querySelector<HTMLElement>("#broadcast-state-pill")!.dataset.state).toBe("notLive");
				const rows = Array.from(document.querySelectorAll<HTMLElement>("#channel-panel li")).map((li) => li.dataset.status);
				expect(rows.length).toBeGreaterThan(0);
				expect(rows.every((status) => status === "unknown")).toBe(true);
				expectClasses(document.querySelector<HTMLElement>("#channel-panel .panel-status")!, ["border-dashed", "border-[#d1d5db]"]);
				expect(document.querySelector<HTMLElement>("#status")!.textContent).toContain("cannot tell");

				// In the Interpreter's own language.
				await choose("#language", "ja");
				expect(banner().textContent).not.toContain("The media server");
				expect(banner().textContent).not.toBe("");
				await choose("#language", "en");
			} finally {
				await currentStack().startService("mediamtx");
			}

			// The server returns: the banner goes, with no reload, and the
			// Channel can be taken again.
			await waitFor(() => banner().hidden === true, 60000, "the banner to clear once the media server is back");
			await waitFor(() => goLive().disabled === false, 15000, "the go-live button to be enabled again");
		},
		200000,
	);
});

