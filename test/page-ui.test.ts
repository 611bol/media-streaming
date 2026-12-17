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
			// This file's own helpers (bringUpStack's polling, and the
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
import { COMPOSE_ARGS, COMPOSE_NETWORK, docker, LISTEN, mediamtxImage, pollUntil, ROOT, run, tearDownStack, prepareStack } from "./helpers";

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

// helpers.ts's own bringUpStack() calls fetchWithTimeout, which by the time
// this file calls it would already be using HappyDOM's fetch — so this is a
// local equivalent built on rawFetchWithTimeout instead (see nativeFetch's
// comment). tearDownStack has no fetch in it at all, so that one is reused
// as-is.
async function bringUpTestStack(): Promise<void> {
	const { status } = await docker([...COMPOSE_ARGS, "up", "-d"]);
	if (status !== 0) {
		throw new Error("could not start the stack; is another copy already using :18080/:18443?");
	}
	const up = await pollUntil(30, async () => (await rawFetchWithTimeout(`${LISTEN}/channels.json`, 2000))?.ok ?? false);
	if (!up) throw new Error("the stack came up but never answered channels.json");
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
class FakePeerConnection extends EventTarget {
	iceGatheringState = "complete";
	connectionState = "new";
	localDescription: { type: string; sdp: string } | null = null;
	senders: Array<{ track: FakeMediaStreamTrack }> = [];
	addTrack(track: FakeMediaStreamTrack): void {
		this.senders.push({ track });
	}
	getSenders(): Array<{ track: FakeMediaStreamTrack }> {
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
	get: () => location.protocol === "https:" || location.hostname === "localhost",
});

// The origins as this process reaches them: published host ports, not the
// compose network's service names, because this file runs on the host, not
// inside a container — unlike test/browser/probes.ts and test/page.test.ts's
// Chrome containers.
const LISTEN_ORIGIN = LISTEN;
const BROADCAST_ORIGIN = "https://localhost:18443";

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
// can be reading the leftovers of another one, and so this file cannot
// collide with test/page.test.ts's own choices even though both run against
// the same test stack (never concurrently — see CLAUDE.md's
// --shard/--parallel gotcha).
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
const NOT_BROADCASTING_JA = "まだ始まって";
const PHONE_OFFLINE_JA = "接続していません";
const OCCUPIED_MESSAGE_JA = "すでに";

const FFMPEG_IMAGE = mediamtxImage(ROOT);
const TONE = "mediastreaming-page-ui-test-tone";

function startTone(name: string, channel: string, seconds: number): Promise<{ output: string; status: number }> {
	return docker([
		"run", "--rm", "-d", "--name", name, "--network", COMPOSE_NETWORK, "--entrypoint", "ffmpeg", FFMPEG_IMAGE,
		"-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-ac", "2", "-c:a", "libopus", "-b:a", "32k", "-t", String(seconds),
		"-f", "whip", `http://mediamtx:8889/${channel}/whip`,
	]);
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

// Every URL a page instance asked for, resolved to an absolute URL exactly as
// a real Network panel would show it — the page itself only ever calls fetch
// with a path relative to its own origin. Needed for the one assertion that
// reads WHAT the page asked the network for and nothing else.
function trackFetches(): { requests: string[]; restore: () => void } {
	const requests: string[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		requests.push(new URL(raw, location.href).href);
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

async function openListenPage(search = ""): Promise<void> {
	window.happyDOM.setURL(`${LISTEN_ORIGIN}/${search}`);
	unmountPage = mountListenPage(newContainer());
	await waitFor(
		() => document.querySelectorAll("#channels button").length > 0,
		15000,
		"the Channel List to be rendered",
	);
}

async function openBroadcastPage(): Promise<void> {
	window.happyDOM.setURL(`${BROADCAST_ORIGIN}/`);
	unmountPage = mountBroadcastPage(newContainer());
	await waitFor(
		() => (document.querySelectorAll("#channel option").length > 0),
		15000,
		"the Channel dropdown to be filled",
	);
}

// The lengths of the successive waits the page counts down, read from the
// numbers the Listener is reading. A new wait is recognised by the countdown
// jumping upwards, so that two waits of the same length are still two waits.
async function waitsCountedDown(howMany: number, timeoutMs: number): Promise<number[]> {
	const seen: number[] = [];
	const deadline = Date.now() + timeoutMs;
	let previous: number | null = null;
	const countdown = document.querySelector<HTMLElement>("#countdown")!;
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
				delete japanese.retryNow;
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
				japanese.retryNow = "再試行";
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
		await docker(["rm", "-f", TONE]);
		await tearDownStack();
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

			expect(document.title).toContain("Listen");
			expect(document.body.textContent).toContain("Listen");

			// The Channel List is the only source of what Channels exist, per
			// ADR 0004. The page renders what it names, and an encoding is not
			// a Channel.
			const channels = Array.from(document.querySelectorAll<HTMLButtonElement>("#channels button"))
				.map((b) => b.dataset.channel)
				.join(",");
			expect(channels).toBe(CHANNEL_LIST);
			expect(channels).not.toContain("-aac");

			// Each Channel in its own script as well as in English.
			const channelLabels = Array.from(document.querySelectorAll<HTMLButtonElement>("#channels button"))
				.map((b) => b.textContent?.trim())
				.join(" | ");
			expect(channelLabels).toContain("普通话");
			expect(channelLabels).toContain("Mandarin");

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
			expect(tracked.requests.every((url) => url.startsWith(LISTEN_ORIGIN))).toBe(true);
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
			// back to the ordinary idle list, with no error, is what makes an
			// outdated QR code harmless rather than a fault somebody has to
			// explain.
			await openListenPage("?channel=does-not-exist");

			expect(document.querySelector<HTMLDivElement>("#channelListSection")!.hidden).toBe(false);
			expect(document.querySelector<HTMLElement>("#status")!.dataset.state).toBe("idle");
			expect(document.querySelector<HTMLElement>("#status")!.textContent).toContain("Choose your language");
		},
		30000,
	);

	test(
		"a Listener waits for a Channel that is not Live",
		async () => {
			await openListenPage();
			await choose("#language", "en");
			await tapChannel(IDLE_CHANNEL);

			await waitFor(
				() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
				30000,
				"the page to say the translation has not started",
			);
			expect(document.querySelector<HTMLElement>("#status")!.textContent).toContain("The translation has not started yet.");
			expect(document.querySelector<HTMLButtonElement>("#retry")!.hidden).toBe(false);

			// The numbers in the spec and the numbers in the page cannot drift
			// apart: 2, 4, 8, 15, and then held at 15 for as long as the page
			// is open.
			const waits = await waitsCountedDown(5, 90000);
			expect(waits.join(",")).toBe("2,4,8,15,15");

			// A tap means somebody is watching and expects the next attempt to
			// be prompt, so a manual retry resets the schedule to its
			// shortest wait.
			await click("#retry");
			await waitFor(
				() => document.querySelector<HTMLElement>("#countdown")!.getAttribute("data-delay") === "2",
				20000,
				"a manual retry to reset the countdown",
			);

			// The same message in the Listener's own language.
			await choose("#language", "ja");
			const messageJa = document.querySelector<HTMLElement>("#status")!.textContent ?? "";
			expect(messageJa).not.toContain("The translation has not started");
			expect(messageJa).toContain(NOT_BROADCASTING_JA);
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
			// phone with no radio signal, which is the one fact the page's
			// own channelIsLive() actually reacts to.
			await openListenPage();
			await choose("#language", "en");

			let offline = false;
			const real = globalThis.fetch;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				if (offline) throw new TypeError("network request failed (simulated offline)");
				return real(input as any, init);
			}) as typeof fetch;

			try {
				offline = true;
				await tapChannel(OFFLINE_CHANNEL);
				await waitFor(
					() => document.querySelector<HTMLElement>("#status")!.dataset.state === "offline",
					30000,
					"the page to say this phone is offline",
				);
				const offlineMessage = document.querySelector<HTMLElement>("#status")!.textContent ?? "";
				expect(offlineMessage).toContain("This phone is not connected");
				// The two must never be merged into one "something went wrong".
				expect(offlineMessage).not.toContain("The translation has not started");

				await choose("#language", "ja");
				const offlineMessageJa = document.querySelector<HTMLElement>("#status")!.textContent ?? "";
				expect(offlineMessageJa).not.toContain("This phone is not connected");
				expect(offlineMessageJa).toContain(PHONE_OFFLINE_JA);
				await choose("#language", "en");

				// Rejoining the network must recover on its own, with no tap.
				// The Channel here is idle, so the page moves to the other
				// failure and keeps trying.
				offline = false;
				await waitFor(
					() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
					60000,
					"the page to recover on its own once the network returns",
				);
				const recovered = document.querySelector<HTMLElement>("#status")!.textContent ?? "";
				expect(recovered).toContain("The translation has not started yet.");
			} finally {
				globalThis.fetch = real;
			}
		},
		120000,
	);

	test(
		"an Interpreter opens the Broadcast Page",
		async () => {
			await openBroadcastPage();
			expect(document.title).toContain("Broadcast");
			expect(document.body.textContent).toContain("Broadcast");
			// The page cannot ask for a microphone outside a secure context, so
			// a failure here is worth naming before it becomes a puzzle about
			// getUserMedia.
			expect(window.isSecureContext).toBe(true);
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
			await docker(["rm", "-f", TONE]);
			await startTone(TONE, OCCUPIED_CHANNEL, 60);
			const wentLive = await pollUntil(40, () => servedPlaylist(`${LISTEN_ORIGIN}/hls/${OCCUPIED_CHANNEL}/index.m3u8`));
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
			await docker(["rm", "-f", TONE]);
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
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const url = new URL(raw, location.href);
				const method = init?.method ?? "GET";
				calls.push({ url: url.href, method, keepalive: init?.keepalive === true });
				if (url.pathname === `/${WHIP_CHANNEL}/whip` && method === "POST") {
					return new Response("v=0 fake answer", { status: 201, headers: { Location: `/${WHIP_CHANNEL}/whip/session-1` } });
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
				await click("#golive");
				await waitFor(() => document.querySelector<HTMLButtonElement>("#stop")!.hidden === false, 15000, "the page to be Live");

				// Going Live starts Muted, and the track sent is a clone of the
				// microphone's, disabled before it is added.
				const sent = clones[clones.length - 1];
				expect(clones.length).toBe(before + 1);
				expect(sent.enabled).toBe(false);
				const mute = document.querySelector<HTMLButtonElement>("#mute")!;
				expect(mute.hidden).toBe(false);
				expect(mute.dataset.state).toBe("muted");
				expect(text("#status")).toContain("muted");

				// Unmuting enables the clone only. The meter reads the original,
				// which is never disabled.
				await click("#mute");
				expect(sent.enabled).toBe(true);
				expect(mute.dataset.state).toBe("heard");
				expect(mute.getAttribute("aria-pressed")).toBe("false");
				expect(text("#status")).toContain("You are live");
				await click("#mute");
				expect(sent.enabled).toBe(false);

				// Closing the page deletes the session, with a request that
				// outlives the page.
				window.dispatchEvent(new Event("pagehide"));
				const deleted = calls.find((call) => call.method === "DELETE");
				expect(deleted?.url).toBe(`${BROADCAST_ORIGIN}/${WHIP_CHANNEL}/whip/session-1`);
				expect(deleted?.keepalive).toBe(true);

				// Stop ends it as well, and ends the sending track.
				await click("#stop");
				await waitFor(() => document.querySelector<HTMLButtonElement>("#golive")!.hidden === false, 15000, "the page to stop");
				expect(sent.stopped).toBe(true);
				expect(mute.hidden).toBe(true);
			} finally {
				globalThis.fetch = real;
			}
		},
		60000,
	);

	test(
		"a re-render never restarts the Listen Page's retry timers or polls, and never replaces its <audio> element",
		async () => {
			const tracked = trackFetches();
			try {
				await openListenPage();
				await choose("#language", "en");
				const player = document.querySelector<HTMLAudioElement>("#player")!;
				await tapChannel(IDLE_CHANNEL);
				await waitFor(
					() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
					30000,
					"the page to say the translation has not started",
				);

				// Re-render the page many times while it counts down, by changing
				// the language back and forth. The schedule carries on exactly as
				// it would have.
				const counted = waitsCountedDown(3, 30000);
				const listPolls = () => tracked.requests.filter((url) => url.includes(`/hls/${UNOCCUPIED_CHANNEL_FOR_HISTORY}/index.m3u8`)).length;
				const pollsBefore = listPolls();
				const started = Date.now();
				for (let round = 0; round < 40; round += 1) {
					await choose("#language", round % 2 === 0 ? "ja" : "en");
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				const seconds = (Date.now() - started) / 1000;
				expect((await counted).join(",")).toBe("2,4,8");

				// The list poll runs once every LIST_POLL (3) seconds, however
				// often the page draws. One round more is allowed for the edges.
				expect(listPolls() - pollsBefore).toBeLessThanOrEqual(Math.ceil(seconds / 3) + 1);

				// The same <audio> element, through the whole scenario.
				expect(document.querySelector("#player")).toBe(player);
				await tapChannel(OFFLINE_CHANNEL);
				await choose("#language", "ja");
				expect(document.querySelector("#player")).toBe(player);
			} finally {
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


// --- Listen Page: Live Channels first (issue #32) ---------------------------
//
// A Listener who opens the page sees the Channels that are Live at the top and
// the rest in a collapsed section. Every assertion below is about what is on
// the screen: which Channel is in which section, in what order, with what
// words. Liveness is made real with the ffmpeg test tone where it can be, and
// answered by a stand-in for the one case a tone cannot make (a 5xx, and a
// phone that cannot reach the server at all).

const LIVE_FIRST_TONE = "mediastreaming-page-ui-live-first-tone";

function idsIn(selector: string): string[] {
	return Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`)).map((b) => b.dataset.channel!);
}

const liveSection = (): string[] => idsIn("#liveChannels");
const collapsedSection = (): string[] => idsIn("#notLiveChannels");
const text = (selector: string): string => document.querySelector<HTMLElement>(selector)!.textContent?.trim() ?? "";
const sectionIsOpen = (): boolean => document.querySelector<HTMLDetailsElement>("#otherChannels")!.open;

// Answer the playlist of the named Channels as Live (200), another with a
// status, and the rest as the real server would. `answer` is read on every
// request, so a scenario changes what a Listener's phone hears mid-test.
function standInFor(answer: (channel: string) => number | "unreachable" | "real"): () => void {
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const match = new URL(raw, location.href).pathname.match(/^\/hls\/([a-z]+)\/index\.m3u8$/);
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

describe("the Listen Page shows Live Channels first", () => {
	beforeAll(async () => {
		await bringUpTestStack();
	}, 120000);

	afterAll(async () => {
		await docker(["rm", "-f", LIVE_FIRST_TONE]);
		await tearDownStack();
	}, 60000);

	afterEach(() => {
		closePage();
	});

	test(
		"with nothing Live, the page says so and keeps every Channel in the collapsed section, in Channel List order",
		async () => {
			await openListenPage();
			await waitFor(() => !document.querySelector<HTMLElement>("#noneLive")!.hidden, 15000, "the no-translation message");

			expect(text("#noneLive")).toContain("No translation has started yet");
			expect(liveSection()).toEqual([]);
			expect(collapsedSection().join(",")).toBe(CHANNEL_LIST);
			expect(text("#otherChannelsLabel")).toBe("Not broadcasting yet (6)");
			// Collapsed until a Listener opens it.
			expect(sectionIsOpen()).toBe(false);

			// The same words in the Listener's own language.
			await choose("#language", "ja");
			expect(text("#noneLive")).not.toContain("No translation has started yet");
			expect(text("#noneLive")).not.toBe("");
			expect(text("#otherChannelsLabel")).not.toContain("Not broadcasting yet");
			expect(text("#otherChannelsLabel")).toContain("6");
		},
		60000,
	);

	test(
		"a Channel moves to the top when it goes Live, with no reload, and a Listener who tapped it keeps their place when it stops",
		async () => {
			await openListenPage();
			await waitFor(() => !document.querySelector<HTMLElement>("#noneLive")!.hidden, 15000, "the empty state first");

			await docker(["rm", "-f", LIVE_FIRST_TONE]);
			await startTone(LIVE_FIRST_TONE, "english", 90);
			await waitFor(() => liveSection().join(",") === "english", 60000, "english to appear at the top");

			expect(document.querySelector<HTMLElement>("#noneLive")!.hidden).toBe(true);
			expect(collapsedSection().join(",")).toBe("mandarin,cantonese,tagalog,indonesian,japanese");
			expect(text("#otherChannelsLabel")).toBe("Not broadcasting yet (5)");

			// A Channel in the collapsed section can still be tapped. The
			// Listener then waits for it exactly as before.
			await tapChannel("japanese");
			await waitFor(
				() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
				30000,
				"the existing not-broadcasting wait for a collapsed Channel",
			);
			expect(collapsedSection()).toContain("japanese");

			// Choosing the Live Channel pins it. Its Interpreter dropping must
			// not move it away from under the Listener's thumb.
			await tapChannel("english");
			await waitFor(() => ["playing", "blocked"].includes(document.querySelector<HTMLElement>("#status")!.dataset.state!), 30000, "english to connect");
			await docker(["rm", "-f", LIVE_FIRST_TONE]);
			await waitFor(
				() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
				60000,
				"the existing not-broadcasting message once the Interpreter dropped",
			);
			// Wait past one more poll of the list, then check nothing moved.
			await new Promise((resolve) => setTimeout(resolve, 7000));
			expect(liveSection()).toEqual(["english"]);
		},
		240000,
	);

	test(
		"a 5xx counts as not Live, and a phone that cannot reach the server leaves the list as it was",
		async () => {
			let say: Record<string, number | "unreachable"> = { mandarin: 200, tagalog: 200 };
			const restore = standInFor((channel) => say[channel] ?? 404);
			try {
				await openListenPage();
				await waitFor(() => liveSection().join(",") === "mandarin,tagalog", 15000, "two Live Channels at the top");
				// Order follows the Channel List, not the order they answered.
				expect(collapsedSection().join(",")).toBe("cantonese,english,indonesian,japanese");

				// The phone loses the network: nothing moves.
				say = { mandarin: "unreachable", tagalog: "unreachable" };
				await new Promise((resolve) => setTimeout(resolve, 7000));
				expect(liveSection().join(",")).toBe("mandarin,tagalog");
				expect(document.querySelector<HTMLElement>("#noneLive")!.hidden).toBe(true);

				// MediaMTX is down behind Caddy: Listeners see "not Live", not
				// "the server is down".
				say = { mandarin: 502, tagalog: 200 };
				await waitFor(() => liveSection().join(",") === "tagalog", 15000, "a 502 to count as not Live");
				expect(collapsedSection()).toContain("mandarin");
				expect(document.body.textContent?.toLowerCase()).not.toContain("server");
			} finally {
				restore();
			}
		},
		90000,
	);

	test(
		"a phone that is offline when the page opens does not claim that no translation has started",
		async () => {
			let say: "unreachable" | number = "unreachable";
			const restore = standInFor(() => say);
			try {
				await openListenPage();
				// Long enough for the first ask and one more poll.
				await new Promise((resolve) => setTimeout(resolve, 5000));
				expect(document.querySelector<HTMLElement>("#noneLive")!.hidden).toBe(true);
				expect(document.querySelector<HTMLElement>("#otherChannels")!.hidden).toBe(true);

				// The network returns and the server says nothing is Live.
				say = 404;
				await waitFor(() => !document.querySelector<HTMLElement>("#noneLive")!.hidden, 15000, "the no-translation message once the server answered");
				expect(text("#noneLive")).toContain("No translation has started yet");
			} finally {
				restore();
			}
		},
		60000,
	);

	test(
		"tapping the same Channel again, after it went Live, puts it in the Live section",
		async () => {
			let english = 404;
			const restore = standInFor((channel) => (channel === "english" ? english : 404));
			try {
				await openListenPage();
				await waitFor(() => !document.querySelector<HTMLElement>("#noneLive")!.hidden, 15000, "the empty state first");
				await tapChannel("english");
				await waitFor(
					() => document.querySelector<HTMLElement>("#status")!.dataset.state === "notBroadcasting",
					30000,
					"the not-broadcasting wait",
				);
				expect(collapsedSection()).toContain("english");

				// The Channel goes Live. The chosen Channel stays where it was
				// pinned, as before.
				english = 200;
				await new Promise((resolve) => setTimeout(resolve, 7000));

				// The same tap again is a fresh choice: it takes its section
				// from what the page last heard.
				await tapChannel("english");
				expect(liveSection()).toContain("english");
			} finally {
				restore();
			}
		},
		90000,
	);

	test(
		"the page polls the list only while the list is on screen",
		async () => {
			const tracked = trackFetches();
			try {
				await openListenPage("?channel=mandarin");
				expect(document.querySelector<HTMLDivElement>("#channelListSection")!.hidden).toBe(true);
				// Long enough for several list polls, were any being made.
				await new Promise((resolve) => setTimeout(resolve, 8000));
				const polled = new Set(
					tracked.requests.filter((url) => url.includes("/index.m3u8")).map((url) => new URL(url).pathname),
				);
				expect(Array.from(polled)).toEqual(["/hls/mandarin/index.m3u8"]);

				// Revealing the list starts polling every Channel again.
				await click("#chooseDifferent");
				await waitFor(
					() => CHANNEL_LIST.split(",").every((id) => tracked.requests.some((url) => url.includes(`/hls/${id}/index.m3u8`))),
					15000,
					"every Channel to be polled once the list is visible",
				);
			} finally {
				tracked.restore();
			}
		},
		60000,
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
const PANEL_TONE = "mediastreaming-page-ui-panel-tone";
const MEDIA_SERVER = "mediamtx-test";

function panelStatus(channel: string): string | null {
	return document.querySelector<HTMLElement>(`#channel-panel li[data-channel="${channel}"]`)?.dataset.status ?? null;
}

describe("the Broadcast Page tells an Interpreter about the server and the Channels", () => {
	beforeAll(async () => {
		await bringUpTestStack();
	}, 120000);

	afterAll(async () => {
		await docker(["rm", "-f", PANEL_TONE]);
		await tearDownStack();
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
			await waitFor(() => panelStatus(PANEL_CHANNEL) === "notLive", 15000, "the idle Channel to read as not Live");
			expect(document.querySelector<HTMLElement>(`#channel-panel li[data-channel="${PANEL_CHANNEL}"]`)!.textContent).toContain("Not live");

			// A Channel somebody else publishes on shows as Live, though it is
			// not the Channel this Interpreter selected.
			await docker(["rm", "-f", PANEL_TONE]);
			await startTone(PANEL_TONE, PANEL_CHANNEL, 40);
			await waitFor(() => panelStatus(PANEL_CHANNEL) === "live", 60000, "the panel to show the other Channel as Live");
			expect(document.querySelector<HTMLElement>(`#channel-panel li[data-channel="${PANEL_CHANNEL}"]`)!.textContent).toContain("Live");

			// ...and goes back to not Live when the publisher stops.
			await docker(["rm", "-f", PANEL_TONE]);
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
				await docker(["stop", "-t", "2", MEDIA_SERVER]);
				await waitFor(() => banner().hidden === false, 30000, "the banner to say the media server is not responding");
				expect(banner().textContent).toContain("The media server is not responding");

				// The page must not call the Channel free: go-live is disabled,
				// no Channel claims to be not Live, and the page says it cannot tell.
				expect(goLive().disabled).toBe(true);
				const rows = Array.from(document.querySelectorAll<HTMLElement>("#channel-panel li")).map((li) => li.dataset.status);
				expect(rows.length).toBeGreaterThan(0);
				expect(rows.every((status) => status === "unknown")).toBe(true);
				expect(document.querySelector<HTMLElement>("#status")!.textContent).toContain("cannot tell");

				// In the Interpreter's own language.
				await choose("#language", "ja");
				expect(banner().textContent).not.toContain("The media server");
				expect(banner().textContent).not.toBe("");
				await choose("#language", "en");
			} finally {
				await docker(["start", MEDIA_SERVER]);
			}

			// The server returns: the banner goes, with no reload, and the
			// Channel can be taken again.
			await waitFor(() => banner().hidden === true, 60000, "the banner to clear once the media server is back");
			await waitFor(() => goLive().disabled === false, 15000, "the go-live button to be enabled again");
		},
		200000,
	);
});

