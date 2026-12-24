// The real-browser seam: everything that decodes audio, answers
// canPlayType, enforces the browser's own autoplay policy, or publishes over
// WHIP from an actual page. See issue #26 and ADR 0007 for why this seam
// exists beside test/page-ui.test.ts (the HappyDOM seam, which covers
// everything else test/page-test.ts used to check in one file).
//
// This drives the browser through Bun.WebView (experimental — see ADR 0007),
// attached to the same pinned, codec-carrying zenika/alpine-chrome container
// image production and the old test/browser/cdp.ts both used, over that
// container's own DevTools endpoint. Bun.WebView's `backend.url` connects to
// an *already-running* Chrome rather than spawning one, so the container is
// started here with plain `docker run`, exactly as test/page-test.ts started
// it, and Bun only ever attaches.
//
// A real wrinkle Bun.WebView does not document: `--headless=new` (Chromium's
// newer headless mode) ignores `--remote-debugging-address` and always binds
// the DevTools port to 127.0.0.1 *inside the container's own network
// namespace* — unreachable through a published Docker port, since `docker
// run -p` forwards to the container's interface, not its loopback. Plain
// `--headless` (the older mode) honours `--remote-debugging-address=0.0.0.0`
// correctly and was confirmed reachable from the host through a published
// port. This file uses `--headless`, not `--headless=new`, for that reason.
//
// Two containers, not one: Chrome's autoplay policy is a launch flag, so a
// scenario needing the browser's real, strict policy cannot share a Chrome
// process with the lenient scenarios that need every retry-loop play() call
// to be attempted regardless of activation. This mirrors
// test/browser/probes.ts's own `launchOptions`-shaped batching rule.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestStack, docker, dockerPort, fetchWithTimeout, pollUntil, prepareStack, ROOT, type TestStack } from "./helpers";
import { BROADCAST_ORIGIN as SIGN_IN_ORIGIN, PROVIDER_ORIGIN, SignInStack } from "./sign-in";

// Certs and images are made before any hook timer starts (see helpers.ts).
await prepareStack();

const stack = createTestStack();

// The exact image ADR 0006 needed hardware confirmation to trust: Chromium
// built WITH proprietary codecs, so canPlayType('audio/mp4; codecs="mp4a.40.2"')
// answers "probably" instead of "". Must stay this exact image — see the
// task and ADR 0006.
const BROWSER_IMAGE = "zenika/alpine-chrome:124-with-node";
const CHROME_BIN = "chromium-browser";
const DEBUG_PORT = 9222;

const DEFAULT_CHROME_ROLE = "chrome-default";
const STRICT_CHROME_ROLE = "chrome-strict";

// The origins as the browser containers reach them, by service name on the
// private compose network — exactly as production's Interpreter and
// Listener origins are named, and exactly as test/page-test.ts reached them.
const LISTEN_ORIGIN = "http://caddy:8080";
const BROADCAST_ORIGIN = "https://caddy:8443";

const TONE_ROLE = "tone";

// Distinct Channels per scenario, so that no scenario reads the leftovers of
// another. cantonese/japanese/indonesian, occupied by the occupied-Channel
// and idle/offline scenarios in the old file, are free here — this seam
// keeps none of those scenarios (see the report for why).
const FREE_CHANNEL = "mandarin";
const HEARD_CHANNEL = "english";
const HEARD_OTHER_CHANNEL = "tagalog";
const STARTS_AND_STOPS_CHANNEL = "cantonese";
const STALE_TAP_CHANNEL = "indonesian";
const MUTE_CHANNEL = "japanese";

const PLAYLIST_APPEARS = 60000;
const PLAYLIST_GOES = 120000;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// A loud 440 Hz tone as a WAV file, for Chrome's fake microphone. Without it
// the fake device is silent in a headless browser, so the level meter reads
// zero forever and the muted-speech warning (issue #33) can never be seen.
// 48 kHz, mono, 16-bit PCM, which is what Chrome's file capture reads.
const FAKE_MICROPHONE = "/tmp/fake-microphone.wav";

function toneWav(seconds: number): Buffer {
	const rate = 48000;
	const samples = rate * seconds;
	const wav = Buffer.alloc(44 + samples * 2);
	wav.write("RIFF", 0);
	wav.writeUInt32LE(36 + samples * 2, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate * 2, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(samples * 2, 40);
	for (let i = 0; i < samples; i++) {
		wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.5 * 32767), 44 + i * 2);
	}
	return wav;
}

async function startChromeContainer(role: string, autoplayPolicy: string, on: TestStack = stack): Promise<{ name: string; hostPort: number }> {
	const name = on.containerName(role);
	await on.removeContainer(name);
	const { status, output } = await on.runContainer(
		role,
		[
			"-p",
			`127.0.0.1:0:${DEBUG_PORT}`,
			"--entrypoint",
			CHROME_BIN,
			BROWSER_IMAGE,
			"--headless", // NOT --headless=new — see this file's header comment.
			`--remote-debugging-port=${DEBUG_PORT}`,
			"--remote-debugging-address=0.0.0.0",
			"--no-sandbox",
			"--disable-dev-shm-usage",
			// The Interpreter origin is HTTPS with a certificate no browser
			// trusts by default.
			"--ignore-certificate-errors",
			// The address the sign-in returns to. Only the sign-in tests use it.
			`--host-resolver-rules=MAP ${new URL(SIGN_IN_ORIGIN).host} caddy:8443`,
			// A headless browser has no microphone and nobody to grant it.
			"--use-fake-device-for-media-stream",
			"--use-fake-ui-for-media-stream",
			`--use-file-for-fake-audio-capture=${FAKE_MICROPHONE}`,
			`--autoplay-policy=${autoplayPolicy}`,
			"about:blank",
		],
		{ detach: true, attachNetwork: true },
	);
	if (status !== 0) throw new Error(`could not start the ${name} browser container:\n${output}`);

	// Chrome opens the file when a page first asks for the microphone, which is
	// after this copy.
	const dir = mkdtempSync(join(tmpdir(), "fake-microphone-"));
	try {
		// Chrome loops this file for as long as the microphone is open (it stops only
		// when the path ends in `%noloop`), so two seconds serve any test length.
		writeFileSync(join(dir, "fake-microphone.wav"), toneWav(2));
		const copied = await docker(["cp", join(dir, "fake-microphone.wav"), `${name}:${FAKE_MICROPHONE}`]);
		if (copied.status !== 0) throw new Error(`could not give the ${name} browser a fake microphone: ${copied.output}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	const hostPort = await dockerPort(name, DEBUG_PORT);
	return { name, hostPort };
}

async function webSocketDebuggerUrl(hostPort: number): Promise<string> {
	const ready = await pollUntil(30, async () => {
		const res = await fetchWithTimeout(`http://127.0.0.1:${hostPort}/json/version`, 2000);
		return res !== null && res.ok;
	});
	if (!ready) throw new Error(`the browser on port ${hostPort} never opened its debugging port`);
	const res = await fetchWithTimeout(`http://127.0.0.1:${hostPort}/json/version`, 2000);
	const body = (await res!.json()) as { webSocketDebuggerUrl?: string };
	if (!body.webSocketDebuggerUrl) throw new Error(`no webSocketDebuggerUrl from port ${hostPort}`);
	return body.webSocketDebuggerUrl;
}

// A fresh, isolated tab on an already-running Chrome, attached over its own
// DevTools endpoint rather than spawned. Bun.WebView reuses the one Chrome
// process across calls sharing the same backend.url, opening a new target
// each time — confirmed empirically (see the report).
function newView(wsUrl: string): Bun.WebView {
	return new Bun.WebView({ backend: { type: "chrome", url: wsUrl } });
}

// Network requests a view has asked for, tracked from CDP events. Needed for
// the one assertion that reads WHICH encoding a Listener's page actually
// played — a media element driven through a player library reports a
// `blob:` source, so this is the only place that is visible.
async function trackRequests(view: Bun.WebView): Promise<string[]> {
	const requests: string[] = [];
	await view.navigate("about:blank");
	await view.cdp("Network.enable");
	view.addEventListener("Network.requestWillBeSent", (event) => {
		requests.push((event as any).data.request.url);
	});
	return requests;
}

// waitFor(view, expression, timeoutMs, what) — poll a page expression until
// it is true. Every wait in this suite waits for the thing it needs, never
// for a guessed number of seconds.
async function waitFor(view: Bun.WebView, expression: string, timeoutMs: number, what: string = expression): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError: Error | null = null;
	while (Date.now() < deadline) {
		try {
			if (await view.evaluate(expression)) return;
			lastError = null;
		} catch (err) {
			lastError = err as Error;
		}
		await sleep(200);
	}
	throw new Error(`waited ${timeoutMs}ms and never saw: ${what}` + (lastError ? ` (last error: ${lastError.message})` : ""));
}

// A trusted input event a real Listener's finger would give — Bun.WebView's
// click(selector) dispatches native events, so this earns real activation
// under the browser's strict autoplay policy. click()'s actionability check
// requires the element to be within the viewport, which the default 800x600
// viewport does not guarantee for a button pushed down the page by the
// status text above it — scrollTo() first, exactly as a person would swipe
// to reach a button before tapping it.
async function trustedTap(view: Bun.WebView, selector: string): Promise<void> {
	await view.scrollTo(selector);
	await view.click(selector);
}

// An untrusted click via page JavaScript — el.click() from evaluate() earns
// NO activation at all, which is what most of this seam needs: choosing a
// Channel must not itself satisfy the autoplay policy the retry loop's own
// unattended play() call is later, correctly, refused under. Confirmed
// empirically that Bun.WebView's own click() IS a trusted native event
// (isTrusted: true) and el.click() from evaluate() is not — see the report.
async function untrustedClick(view: Bun.WebView, selector: string): Promise<void> {
	const clicked = await view.evaluate(
		`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
	);
	if (!clicked) throw new Error(`nothing on the page matches ${selector}`);
}

async function choose(view: Bun.WebView, selector: string, value: string): Promise<void> {
	const chosen = await view.evaluate(
		`(() => { const el = document.querySelector(${JSON.stringify(selector)});
		  if (!el) return false;
		  el.value = ${JSON.stringify(value)};
		  el.dispatchEvent(new Event('change', { bubbles: true }));
		  return el.value === ${JSON.stringify(value)}; })()`,
	);
	if (!chosen) throw new Error(`could not choose ${value} in ${selector}`);
}

function tileSelector(channel: string): string {
	return `#channels button[data-channel="${channel}"]`;
}

// What a Channel's tile shows: live, playing, waiting, notLive or none.
function tileState(channel: string): string {
	return `document.querySelector('${tileSelector(channel)}').dataset.state`;
}

// The word on a Channel's tile.
function markWord(channel: string): string {
	return `document.querySelector('${tileSelector(channel)} [data-mark]').textContent.trim()`;
}

function tapChannel(view: Bun.WebView, channel: string): Promise<void> {
	return untrustedClick(view, tileSelector(channel));
}

const LISTEN_MESSAGE = "document.querySelector('#status').textContent";
const BROADCAST_MESSAGE = "document.querySelector('#status').textContent + ' ' + document.querySelector('#note').textContent";

// Every tab of one browser container shares one profile, so the Channel one
// scenario heard is the Channel the next scenario's page would start on its
// own (#29). A first visit, unless a scenario asks for the next visit.
async function openListenPage(view: Bun.WebView, { remembered = false } = {}): Promise<void> {
	if (!remembered) {
		await view.navigate(LISTEN_ORIGIN + "/channels.json");
		await view.evaluate("localStorage.removeItem('listen.channel')");
	}
	await view.navigate(LISTEN_ORIGIN + "/");
	await waitFor(view, "document.querySelectorAll('#channels button').length > 0", 30000, "the Channel List to be rendered");
}

async function openBroadcastPage(view: Bun.WebView): Promise<void> {
	await view.navigate(BROADCAST_ORIGIN + "/");
	await waitFor(view, "document.querySelectorAll('#channel option').length > 0", 30000, "the Channel dropdown to be filled");
}

// Audio that is actually playing, as a person would judge it: the player is
// not paused, it has data, and its position is moving. A player that is
// attached and stalled fails this, which is the failure worth catching.
async function audioIsPlaying(view: Bun.WebView, timeoutMs: number): Promise<boolean> {
	await waitFor(
		view,
		`(() => { const a = document.querySelector('#player'); return !a.paused && a.readyState >= 3 && a.currentTime > 0; })()`,
		timeoutMs,
		"the audio to be playing",
	);
	const first = await view.evaluate<number>("document.querySelector('#player').currentTime");
	await sleep(1500);
	const second = await view.evaluate<number>("document.querySelector('#player').currentTime");
	return second > first;
}

function playlistAnswers(path: string, want = true): string {
	return `fetch(${JSON.stringify(path)}, { cache: 'no-store' })
	  .then(r => r.ok ? r.text() : '')
	  .then(t => t.includes('#EXTM3U') === ${want})
	  .catch(() => false)`;
}

async function servedPlaylist(url: string): Promise<boolean> {
	const res = await fetchWithTimeout(url, 3000);
	if (!res || !res.ok) return false;
	return (await res.text()).includes("#EXTM3U");
}

function startTone(role: string, channel: string, seconds: number): Promise<{ name: string; output: string; status: number }> {
	return stack.startTestTone(role, channel, seconds);
}

let defaultWsUrl = "";
let strictWsUrl = "";

beforeAll(async () => {
	if (!existsSync(`${ROOT}/certs/broadcast.crt`) || !existsSync(`${ROOT}/certs/broadcast.key`)) {
		throw new Error(
			"certs/broadcast.crt and certs/broadcast.key are missing. Caddy will not start without them. " +
				"Generate a local-CA certificate with mkcert, or a placeholder with openssl (see CLAUDE.md).",
		);
	}

	await docker(["image", "inspect", BROWSER_IMAGE]).then(async ({ status }) => {
		if (status !== 0) {
			const pulled = await docker(["pull", BROWSER_IMAGE]);
			if (pulled.status !== 0) throw new Error(`could not fetch ${BROWSER_IMAGE}`);
		}
	});

	await stack.up();

	const [defaultChrome, strictChrome] = await Promise.all([
		startChromeContainer(DEFAULT_CHROME_ROLE, "no-user-gesture-required"),
		startChromeContainer(STRICT_CHROME_ROLE, "user-gesture-required"),
	]);
	[defaultWsUrl, strictWsUrl] = await Promise.all([
		webSocketDebuggerUrl(defaultChrome.hostPort),
		webSocketDebuggerUrl(strictChrome.hostPort),
	]);

	// The two Channels "a Listener picks a Channel and hears it", "...hedges
	// on native HLS support", "...hedges and has no MediaSource", and "...
	// opens the Listen Page with a Channel named in the address" all share,
	// Live for the whole file's run so no scenario has to wait for its own
	// AAC encoding to catch up.
	await Promise.all([
		startTone(`${TONE_ROLE}-heard`, HEARD_CHANNEL, 600),
		startTone(`${TONE_ROLE}-other`, HEARD_OTHER_CHANNEL, 600),
	]);
	for (const ch of [HEARD_CHANNEL, HEARD_OTHER_CHANNEL]) {
		const ok = await pollUntil(60, () => servedPlaylist(`${stack.listenUrl}/hls/${ch}-aac/index.m3u8`));
		if (!ok) throw new Error(`the test tone on ${ch} never reached its AAC encoding`);
	}
}, 300000);

afterAll(async () => {
	await Promise.all([stack.down(), auth.down()]);
}, 60000);

// --- the controls an Interpreter is offered ---------------------------------
//
// Needs a real getUserMedia (fake device) and a real Web Audio level meter —
// neither exists in a DOM emulator, so this stays here.
test(
	"an Interpreter looks at the controls",
	async () => {
		const view = newView(defaultWsUrl);
		try {
			await openBroadcastPage(view);

			await waitFor(
				view,
				"document.querySelectorAll('#input option').length > 0",
				15000,
				"the audio input dropdown to be populated",
			);
			const inputCount = await view.evaluate<number>("document.querySelectorAll('#input option').length");
			expect(inputCount).toBeGreaterThanOrEqual(1);

			const inputLabels = await view.evaluate<string>(
				`Array.from(document.querySelectorAll('#input option')).map(o => o.textContent).join(' | ')`,
			);
			expect(inputLabels).not.toContain("default-");

			// The meter must keep reading, not read a fixed value — see
			// probes.ts's own note on why "keeps reading" and not "reads
			// loud" is the assertion that matters here.
			await view.evaluate("document.querySelector('#level').setAttribute('data-level', 'not read yet')");
			await waitFor(
				view,
				"/^[0-9]+$/.test(document.querySelector('#level').getAttribute('data-level'))",
				20000,
				"the level meter to take a fresh reading of the input",
			);

			const goLiveDisabled = await view.evaluate<boolean>("document.querySelector('#golive').disabled");
			expect(goLiveDisabled).toBe(false);
		} finally {
			view.close();
		}
	},
	60000,
);

// --- an Interpreter goes Live and then stops, from a real WHIP publish -----
test(
	"an Interpreter goes Live and then stops",
	async () => {
		const view = newView(defaultWsUrl);
		try {
			await openBroadcastPage(view);
			await choose(view, "#channel", FREE_CHANNEL);
			await waitFor(view, "document.querySelector('#golive').disabled === false", 30000, "the go-live button to be enabled on a free Channel");

			await untrustedClick(view, "#golive");
			await waitFor(
				view,
				"document.querySelector('#golive').hidden === true && document.querySelector('#stop').hidden === false",
				30000,
				"the page to show that the Interpreter is Live",
			);
			const saysLive = await view.evaluate<string>(BROADCAST_MESSAGE);
			expect(saysLive).toContain("You are live");

			await waitFor(view, playlistAnswers(`/hls/${FREE_CHANNEL}/index.m3u8`), PLAYLIST_APPEARS, "the Channel to go Live");

			// The transcode is started by the Interpreter going Live, so it
			// must fire for a browser publisher, not only the ffmpeg tone.
			await waitFor(view, playlistAnswers(`/hls/${FREE_CHANNEL}-aac/index.m3u8`), PLAYLIST_APPEARS, "the AAC encoding to appear");

			await untrustedClick(view, "#stop");
			await waitFor(view, "document.querySelector('#golive').hidden === false", 30000, "the page to show that the Interpreter has stopped");
			await waitFor(
				view,
				playlistAnswers(`/hls/${FREE_CHANNEL}/index.m3u8`, false),
				PLAYLIST_GOES,
				"the Channel's playlist to stop answering",
			);
		} finally {
			view.close();
		}
	},
	180000,
);

// Measures the audio a page's <audio> element plays: the highest sample seen
// since the last call to peak(). It taps captureStream(), so playback itself
// is untouched.
const LEVEL_PROBE = `(() => {
	const audio = document.querySelector('#player');
	const context = new AudioContext();
	const analyser = context.createAnalyser();
	analyser.fftSize = 2048;
	context.createMediaStreamSource(audio.captureStream()).connect(analyser);
	context.resume();
	let highest = 0;
	const samples = new Float32Array(analyser.fftSize);
	setInterval(() => {
		analyser.getFloatTimeDomainData(samples);
		for (const sample of samples) highest = Math.max(highest, Math.abs(sample));
	}, 50);
	window.__level = { peak: () => { const seen = highest; highest = 0; return seen; } };
	return true;
})()`;

// --- an Interpreter mutes and unmutes, over one WHIP session (issue #33) ----
//
// Mute is client-side only: the page disables the outgoing track, so the
// session stays up, the Channel stays Live, and the media server never learns
// of it. That needs a real WebRTC session, and a real (fake-device) microphone
// whose signal the level meter can read.
test(
	"an Interpreter goes Live muted, unmutes, and mutes again, on one session",
	async () => {
		const view = newView(defaultWsUrl);
		const listener = newView(defaultWsUrl);
		const mute = (state: string) =>
			`(() => { const b = document.querySelector('#mute'); return b.hidden === false && b.dataset.state === '${state}' && b.getAttribute('aria-pressed') === '${state === "muted"}'; })()`;
		const MUTE_LABEL = "document.querySelector('#mute').textContent";
		const whipPosts = `performance.getEntriesByType('resource').filter(e => e.name.endsWith('/${MUTE_CHANNEL}/whip')).length`;
		try {
			await openBroadcastPage(view);
			await choose(view, "#channel", MUTE_CHANNEL);
			await waitFor(view, "document.querySelector('#golive').disabled === false", 30000, "the go-live button to be enabled on a free Channel");
			expect(await view.evaluate<boolean>("document.querySelector('#mute').hidden")).toBe(true);

			await untrustedClick(view, "#golive");
			await waitFor(view, "document.querySelector('#stop').hidden === false", 30000, "the page to show that the Interpreter is Live");

			// Going Live starts Muted, and says so in words as well as colour.
			await waitFor(view, mute("muted"), 5000, "the button to show Muted");
			expect(await view.evaluate<string>(MUTE_LABEL)).toContain("Muted");
			expect(await view.evaluate<string>(BROADCAST_MESSAGE)).toContain("muted");

			// A Muted Channel is still Live, and its AAC encoding keeps answering.
			await waitFor(view, playlistAnswers(`/hls/${MUTE_CHANNEL}/index.m3u8`), PLAYLIST_APPEARS, "the Muted Channel to be Live");
			await waitFor(view, playlistAnswers(`/hls/${MUTE_CHANNEL}-aac/index.m3u8`), PLAYLIST_APPEARS, "the Muted Channel's AAC encoding to appear");

			// The fake microphone has signal, so speaking while Muted is warned about.
			await waitFor(view, "document.querySelector('#muted-warning').hidden === false", 20000, "the muted-speech warning");
			expect(await view.evaluate<string>("document.querySelector('#muted-warning').textContent")).toContain("muted");

			// Story 11: a Listener on the Muted Channel hears silence, then the
			// translation once the Interpreter unmutes, with no action of theirs.
			// The level is read off the decoded audio the <audio> element plays.
			await openListenPage(listener);
			await tapChannel(listener, MUTE_CHANNEL);
			expect(await audioIsPlaying(listener, PLAYLIST_APPEARS)).toBe(true);
			await listener.evaluate(LEVEL_PROBE);
			await sleep(4000);
			expect(await listener.evaluate<number>("window.__level.peak()")).toBeLessThan(0.01);

			// Unmute: red, heard, no warning, and no new session.
			await untrustedClick(view, "#mute");
			await waitFor(listener, "window.__level.peak() > 0.1", 45000, "the Listener to hear the unmuted Interpreter");
			await waitFor(view, mute("heard"), 5000, "the button to show that the Interpreter is heard");
			expect(await view.evaluate<string>(MUTE_LABEL)).toContain("heard");
			expect(await view.evaluate<string>(BROADCAST_MESSAGE)).not.toContain("muted");
			expect(await view.evaluate<boolean>("document.querySelector('#muted-warning').hidden")).toBe(true);

			// Mute again, instantly, and the Channel is still Live.
			await untrustedClick(view, "#mute");
			await waitFor(view, mute("muted"), 5000, "the button to show Muted again");
			await waitFor(view, playlistAnswers(`/hls/${MUTE_CHANNEL}/index.m3u8`), 5000, "the Channel to stay Live while Muted");
			expect(await view.evaluate<number>(whipPosts)).toBe(1);

			// Stopping removes the button, and the next Go Live starts Muted again.
			await untrustedClick(view, "#stop");
			await waitFor(view, "document.querySelector('#golive').hidden === false", 30000, "the page to show that the Interpreter has stopped");
			expect(await view.evaluate<boolean>("document.querySelector('#mute').hidden")).toBe(true);
			await waitFor(view, playlistAnswers(`/hls/${MUTE_CHANNEL}/index.m3u8`, false), PLAYLIST_GOES, "the Channel's playlist to stop answering");
		} finally {
			listener.close();
			view.close();
		}
	},
	240000,
);

// --- a Listener taps a language and hears it --------------------------------
//
// The whole point of the Listen Page: real audio, actually decoded, and
// ADR 0006's one-codec rule confirmed from what the page actually asked for.
test(
	"a Listener picks a Channel and hears it",
	async () => {
		const view = newView(defaultWsUrl);
		try {
			const requests = await trackRequests(view);
			await openListenPage(view);
			await tapChannel(view, HEARD_CHANNEL);

			const playing = await audioIsPlaying(view, PLAYLIST_APPEARS);
			expect(playing).toBe(true);

			const saysListening = await view.evaluate<string>(LISTEN_MESSAGE);
			expect(saysListening).toContain("English");

			await view.evaluate("window.__sameVisit = true");
			await tapChannel(view, HEARD_OTHER_CHANNEL);
			expect(await audioIsPlaying(view, PLAYLIST_APPEARS)).toBe(true);
			expect(await view.evaluate<boolean>("window.__sameVisit === true")).toBe(true);

			const playedEncodings = requests
				.filter((url) => url.includes("index.m3u8"))
				.map((url) => new URL(url).pathname)
				.filter((path, at, all) => all.indexOf(path) === at);
			expect(playedEncodings).toContain(`/hls/${HEARD_OTHER_CHANNEL}-aac/index.m3u8`);
			expect(playedEncodings).toContain(`/hls/${HEARD_OTHER_CHANNEL}/index.m3u8`);

			const segmentPaths = requests
				.filter((url) => /\.(mp4|m4s|ts)(\?|$)/.test(url))
				.map((url) => new URL(url).pathname.split("/").slice(0, 3).join("/"))
				.filter((path, at, all) => all.indexOf(path) === at);
			const opusSegmentsFetched = segmentPaths.some((path) => path === `/hls/${HEARD_CHANNEL}` || path === `/hls/${HEARD_OTHER_CHANNEL}`);
			expect(opusSegmentsFetched).toBe(false);
		} finally {
			view.close();
		}
	},
	120000,
);

// --- a browser that hedges "maybe" on native HLS support --------------------
test(
	"a Listener's browser hedges on native HLS support",
	async () => {
		const view = newView(defaultWsUrl);
		try {
			await openListenPage(view);
			await view.evaluate(`(() => {
			  const real = HTMLMediaElement.prototype.canPlayType;
			  HTMLMediaElement.prototype.canPlayType = function (type) {
			    return type === "application/vnd.apple.mpegurl" ? "maybe" : real.call(this, type);
			  };
			})()`);

			await tapChannel(view, HEARD_CHANNEL);
			expect(await audioIsPlaying(view, PLAYLIST_APPEARS)).toBe(true);
			expect(await view.evaluate<boolean>("typeof window.Hls === 'function'")).toBe(true);
		} finally {
			view.close();
		}
	},
	90000,
);

// --- a browser that hedges AND has no MediaSource, like iOS Safari ---------
//
// This browser cannot itself decode raw HLS the way Safari can (Chromium has
// no HLS demuxer at all), so this does not assert audible playback — see
// issue #25 for the real-device confirmation. What it proves is the fallback
// branch is genuinely taken: real HTMLMediaElement.src assignment and real
// networkState transitions, neither of which a DOM emulator can be trusted
// to reproduce faithfully.
test(
	"a Listener's browser hedges and has no MediaSource, like iOS Safari",
	async () => {
		const view = newView(defaultWsUrl);
		try {
			await openListenPage(view);
			await view.evaluate(`(() => {
			  const real = HTMLMediaElement.prototype.canPlayType;
			  HTMLMediaElement.prototype.canPlayType = function (type) {
			    return type === "application/vnd.apple.mpegurl" ? "maybe" : real.call(this, type);
			  };
			  delete window.MediaSource;
			  delete window.ManagedMediaSource;
			  // #12 detaches a failing native source right away on "error" (clearing
			  // src and resetting networkState to 0), so record the real assignment
			  // and networkState transition as Chromium fires them instead of racing
			  // them with a 200 ms poll.
			  const player = document.querySelector("#player");
			  const seen = { srcs: [], states: [] };
			  window.__nativeFallback = seen;
			  const record = () => {
			    if (player.src) seen.srcs.push(player.src);
			    if (player.networkState !== 0) seen.states.push(player.networkState);
			  };
			  new MutationObserver(record).observe(player, { attributes: true, attributeFilter: ["src"] });
			  for (const ev of ["loadstart", "error"]) player.addEventListener(ev, record);
			})()`);

			await tapChannel(view, HEARD_CHANNEL);

			await waitFor(
				view,
				"window.__nativeFallback.states.length > 0 && window.__nativeFallback.srcs.some((s) => s.includes('.m3u8'))",
				PLAYLIST_APPEARS,
				"the element to attempt loading the native fallback source",
			);
			const seen = await view.evaluate<{ srcs: string[]; states: number[] }>("window.__nativeFallback");
			expect(seen.srcs.some((s) => s.includes(".m3u8"))).toBe(true);
			expect(seen.states.some((n) => n !== 0)).toBe(true);
		} finally {
			view.close();
		}
	},
	90000,
);

// --- an Interpreter starts and stops while a Listener waits -----------------
//
// Uses real audio decode as the very proof that "started with no action"
// means something: a page merely changing a state label is not this claim.
test(
	"an Interpreter starts and stops while a Listener waits",
	async () => {
		const view = newView(defaultWsUrl);
		try {
			await openListenPage(view);
			await tapChannel(view, STARTS_AND_STOPS_CHANNEL);

			await waitFor(
				view,
				"document.querySelector('#status').dataset.state === 'notBroadcasting'",
				30000,
				"the page to say the translation has not started",
			);

			await startTone(`${TONE_ROLE}-startstop`, STARTS_AND_STOPS_CHANNEL, 300);
			expect(await audioIsPlaying(view, PLAYLIST_APPEARS + PLAYLIST_GOES)).toBe(true);

			await stack.removeContainer(stack.containerName(`${TONE_ROLE}-startstop`));
			await waitFor(
				view,
				"document.querySelector('#status').dataset.state === 'notBroadcasting'",
				PLAYLIST_GOES,
				"the page to say the translation stopped",
			);
			// The tile says it is waiting for its Interpreter, with a clock.
			expect(await view.evaluate<string>(tileState(STARTS_AND_STOPS_CHANNEL))).toBe("waiting");
		} finally {
			view.close();
		}
	},
	240000,
);

// --- a browser that refuses to autoplay, then one real tap starts it -------
//
// The strict-policy container: choosing the Channel is an untrusted click
// (no activation earned), so the retry loop's own unattended play() call is
// genuinely refused by the real browser engine — exactly the case a real
// phone hits. One real, trusted tap recovers instantly.
test(
	"a Listener's browser refuses to autoplay when the Interpreter arrives",
	async () => {
		const view = newView(strictWsUrl);
		try {
			await openListenPage(view);
			await tapChannel(view, STALE_TAP_CHANNEL);

			await waitFor(
				view,
				"document.querySelector('#status').dataset.state === 'notBroadcasting'",
				30000,
				"the page to say the translation has not started",
			);

			await startTone(`${TONE_ROLE}-staletap`, STALE_TAP_CHANNEL, 60);
			await waitFor(
				view,
				"document.querySelector('#status').dataset.state !== 'notBroadcasting'",
				PLAYLIST_APPEARS,
				"the page to notice the Channel went Live",
			);

			expect(await view.evaluate<string>("document.querySelector('#status').dataset.state")).toBe("blocked");
			expect(await view.evaluate<boolean>("!document.querySelector('#player').paused")).toBe(false);
			// The tile says one tap plays it.
			expect(await view.evaluate<string>(tileState(STALE_TAP_CHANNEL))).toBe("ready");
			expect(await view.evaluate<string>(markWord(STALE_TAP_CHANNEL))).toBe("Tap to play");

			// One more real tap on the chosen tile starts it.
			await trustedTap(view, tileSelector(STALE_TAP_CHANNEL));
			expect(await audioIsPlaying(view, 10000)).toBe(true);
		} finally {
			await stack.removeContainer(stack.containerName(`${TONE_ROLE}-staletap`));
			view.close();
		}
	},
	120000,
);

// --- a Listener opens the Listen Page with a Channel named in the address ---
//
// ADR 0007's worked example: stays WHOLE, bundled with its surrounding UI
// assertions. Its own comment in the old probes.ts says it needs the real,
// strict autoplay policy, and it asserts audioIsPlaying === true — splitting
// the UI assertions away from that one assertion was considered and
// rejected, because they are one continuous browser session telling one
// story, not two ideas sharing a scenario name.
test(
	"a Listener opens the Listen Page with a Channel named in the address",
	async () => {
		const view = newView(strictWsUrl);
		try {
			await view.navigate(`${LISTEN_ORIGIN}/?channel=${HEARD_OTHER_CHANNEL}`);

			// The grid, with the named Channel already chosen.
			await waitFor(
				view,
				`document.querySelector('${tileSelector(HEARD_OTHER_CHANNEL)}')?.getAttribute('aria-pressed') === 'true'`,
				30000,
				"the named Channel to be chosen",
			);
			expect(await view.evaluate<string>("location.search")).toBe(`?channel=${HEARD_OTHER_CHANNEL}`);

			await waitFor(
				view,
				"document.querySelector('#status').dataset.state === 'blocked'",
				PLAYLIST_APPEARS,
				"the page to reach the 'tap to listen' prompt",
			);
			// Live, and not sounding yet: the tile says one tap plays it.
			expect(await view.evaluate<string>(tileState(HEARD_OTHER_CHANNEL))).toBe("ready");

			// One real tap on the tile, exactly as a Listener arriving by link
			// would give it.
			await trustedTap(view, tileSelector(HEARD_OTHER_CHANNEL));
			expect(await audioIsPlaying(view, 10000)).toBe(true);
			expect(await view.evaluate<string>(tileState(HEARD_OTHER_CHANNEL))).toBe("playing");
			expect(
				await view.evaluate<string>(`document.querySelector('#channels button[data-channel="${HEARD_OTHER_CHANNEL}"]').getAttribute('aria-pressed')`),
			).toBe("true");
			expect(await audioIsPlaying(view, 5000)).toBe(true);
		} finally {
			view.close();
		}
	},
	90000,
);

// --- a tap stops, and the next tap plays from the live moment (#29) --------
//
// Needs real decode: a stale buffer is a position the real media pipeline
// holds, and only a real pipeline can show the page skipping past it.
test(
	"a Listener stops, and plays again from the live moment, not from where they stopped",
	async () => {
		const view = newView(defaultWsUrl);
		const position = "document.querySelector('#player').currentTime";
		try {
			await openListenPage(view);
			await tapChannel(view, HEARD_CHANNEL);
			expect(await audioIsPlaying(view, PLAYLIST_APPEARS)).toBe(true);

			// A tap on the playing tile stops it.
			await tapChannel(view, HEARD_CHANNEL);
			await waitFor(view, "document.querySelector('#status').dataset.state === 'stopped'", 5000, "the page to stop");
			expect(await view.evaluate<boolean>("document.querySelector('#player').paused")).toBe(true);
			expect(await view.evaluate<string>(tileState(HEARD_CHANNEL))).toBe("ready");
			const stoppedAt = await view.evaluate<number>(position);

			// The room carries on. Nothing starts the sound again on its own.
			await sleep(12000);
			expect(await view.evaluate<boolean>("document.querySelector('#player').paused")).toBe(true);

			// The next tap plays the live moment: about twelve seconds on, not
			// where the Listener stopped.
			await tapChannel(view, HEARD_CHANNEL);
			expect(await audioIsPlaying(view, 10000)).toBe(true);
			expect(await view.evaluate<string>(tileState(HEARD_CHANNEL))).toBe("playing");
			expect((await view.evaluate<number>(position)) - stoppedAt).toBeGreaterThan(8);
		} finally {
			view.close();
		}
	},
	120000,
);

// --- the next visit starts the last Channel this phone heard (#29) ----------
//
// The strict policy, as a phone's: the next visit's own attempt is refused,
// and one tap on the tile starts it.
test(
	"a Listener's next visit starts the last Channel this phone heard",
	async () => {
		const first = newView(strictWsUrl);
		try {
			await openListenPage(first);
			await trustedTap(first, tileSelector(HEARD_CHANNEL));
			expect(await audioIsPlaying(first, PLAYLIST_APPEARS)).toBe(true);
		} finally {
			first.close();
		}

		const next = newView(strictWsUrl);
		try {
			await openListenPage(next, { remembered: true });
			await waitFor(
				next,
				`document.querySelector('${tileSelector(HEARD_CHANNEL)}').getAttribute('aria-pressed') === 'true'`,
				30000,
				"the remembered Channel to be chosen",
			);
			expect(await next.evaluate<string>("location.search")).toBe(`?channel=${HEARD_CHANNEL}`);
			await waitFor(next, "document.querySelector('#status').dataset.state === 'blocked'", PLAYLIST_APPEARS, "the browser to refuse the sound");
			expect(await next.evaluate<string>(markWord(HEARD_CHANNEL))).toBe("Tap to play");

			await trustedTap(next, tileSelector(HEARD_CHANNEL));
			expect(await audioIsPlaying(next, 10000)).toBe(true);
		} finally {
			next.close();
		}
	},
	120000,
);

// --- the Listen origin goes away mid-service, and comes back (#12) ----------
//
// Found by hand while proving #46: with the Listen origin gone for about 25 s,
// hls.js gives up on the stream, the element sits at the end of its buffer, and
// nothing ever fetches another part. The page used to say "Playing" over that
// silence for as long as the page was open. Needs a real player library and a
// real media pipeline, so it lives here and not in page-ui.test.ts.
const RECOVER_CHANNEL = STARTS_AND_STOPS_CHANNEL;
const OUTAGE_MS = 25000;

// Whether the page claims Playing while the element's position does not move.
async function playingOverSilence(view: Bun.WebView): Promise<boolean> {
	const first = await view.evaluate<number>("document.querySelector('#player').currentTime");
	await sleep(1500);
	const [second, state] = await view.evaluate<[number, string]>(
		"[document.querySelector('#player').currentTime, document.querySelector('#status').dataset.state]",
	);
	return state === "playing" && !(second > first);
}

test(
	"the Listen origin goes away for 25 s and comes back: the audio resumes on its own, at the live moment",
	async () => {
		const recoverTone = stack.containerName(`${TONE_ROLE}-recover`);
		await stack.removeContainer(recoverTone);
		await startTone(`${TONE_ROLE}-recover`, RECOVER_CHANNEL, 300);
		expect(await pollUntil(60, () => servedPlaylist(`${stack.listenUrl}/hls/${RECOVER_CHANNEL}-aac/index.m3u8`))).toBe(true);

		const view = newView(defaultWsUrl);
		try {
			await openListenPage(view);
			await tapChannel(view, RECOVER_CHANNEL);
			expect(await audioIsPlaying(view, PLAYLIST_APPEARS)).toBe(true);

			try {
				const stopped = await stack.stopService("caddy", 2);
				expect(stopped.status).toBe(0);
				await waitFor(view, "document.querySelector('#offline') !== null", 60000, "the phone-offline strip to show");
				// The outage itself is the scenario: hls.js must have given up.
				await sleep(OUTAGE_MS);
			} finally {
				await stack.startService("caddy");
			}
			// Caddy's ephemeral host port was re-resolved on start and answers again.
			expect(await pollUntil(30, async () => (await fetchWithTimeout(`${stack.listenUrl}/channels.json`, 2000))?.ok ?? false)).toBe(true);
			await waitFor(view, "document.querySelector('#offline') === null", 60000, "the phone-offline strip to clear");

			// From here on, the page never says Playing over silence...
			const deadline = Date.now() + 30000;
			let resumed = false;
			while (Date.now() < deadline) {
				expect(await playingOverSilence(view)).toBe(false);
				const state = await view.evaluate<string>("document.querySelector('#status').dataset.state");
				if (state === "playing") {
					resumed = true;
					break;
				}
			}
			// ...and the audio comes back with nobody touching anything.
			expect(resumed).toBe(true);
			expect(await audioIsPlaying(view, 10000)).toBe(true);
			expect(await view.evaluate<string>(tileState(RECOVER_CHANNEL))).toBe("playing");
			// At the live moment, not where the buffer ran out.
			const behind = await view.evaluate<number>(
				"(() => { const a = document.querySelector('#player'); const s = a.seekable; return s.end(s.length - 1) - a.currentTime; })()",
			);
			expect(behind).toBeLessThan(10);
		} finally {
			await stack.removeContainer(recoverTone);
			view.close();
		}
	},
	240000,
);

// A wait for a playlist that carries no sign-in. A wait on the Broadcast Page's
// own origin would send requests beside the page's poll, and two requests that
// meet when a renewal is due end the sign-in (test/mock-oidc/server.ts).
async function playlistOnListenOrigin(path: string, want: boolean, timeoutMs: number, what: string): Promise<void> {
	const seen = await pollUntil(timeoutMs / 1000, async () => (await servedPlaylist(auth.listenUrl + path)) === want);
	if (!seen) throw new Error(`waited ${timeoutMs}ms and never saw: ${what}`);
}

// --- an Interpreter signs in, and goes Live through the sign-in (issue #55) --
//
// This test and every one below it use the sign-in stack: a stack of their own,
// behind oauth2-proxy and a mock provider, with a browser of its own on that
// stack's private network. Needs a real browser: WHIP needs
// WebRTC, and only a browser's own cookie store shows what happens when the
// page's own requests meet a renewal at the same time.
const auth = new SignInStack();
let signInBrowser: Promise<{ wsUrl: string; hostPort: number }> | null = null;

// The first test that needs them starts them, so that no other test waits.
function bringUpSignIn(): Promise<{ wsUrl: string; hostPort: number }> {
	signInBrowser ??= (async () => {
		await auth.upWithoutProvider();
		await auth.startProvider();
		const { hostPort } = await startChromeContainer(DEFAULT_CHROME_ROLE, "no-user-gesture-required", auth);
		return { wsUrl: await webSocketDebuggerUrl(hostPort), hostPort };
	})();
	return signInBrowser;
}

test(
	"an Interpreter signs in, goes Live, stays signed in past several access tokens, and stops",
	async () => {
		const { wsUrl } = await bringUpSignIn();
		const view = newView(wsUrl);
		// Every WHIP exchange, as the browser saw it.
		const whip: { method: string; path: string; status: number; location?: string }[] = [];
		const asked = new Map<string, { method: string; body?: string }>();
		const refused: string[] = [];
		let offer = "";
		try {
			await view.navigate("about:blank");
			await view.cdp("Network.enable");
			view.addEventListener("Network.requestWillBeSent", (event) => {
				const { requestId, request } = (event as any).data;
				asked.set(requestId, { method: request.method });
				if (request.method === "POST" && request.url.endsWith("/whip")) offer = request.postData ?? "";
			});
			view.addEventListener("Network.responseReceived", (event) => {
				const { requestId, response } = (event as any).data;
				const path = new URL(response.url).pathname;
				if (response.status === 401) refused.push(path);
				if (!/^\/[^/]+\/whip/.test(path)) return;
				const location = Object.entries(response.headers).find(([name]) => name.toLowerCase() === "location")?.[1];
				whip.push({ method: asked.get(requestId)!.method, path, status: response.status, location: location as string | undefined });
			});

			// The page's own address leads to the provider, and back to the page.
			await view.navigate(SIGN_IN_ORIGIN + "/");
			await waitFor(view, `location.origin === '${PROVIDER_ORIGIN}' && document.querySelector('#sign-in') !== null`, 15000, "the provider's sign-in page");
			await view.click("#sign-in");
			await waitFor(view, `location.href === '${SIGN_IN_ORIGIN}/' && document.querySelectorAll('#channel option').length > 0`, 30000, "the Broadcast Page after the sign-in");

			await choose(view, "#channel", FREE_CHANNEL);
			await waitFor(view, "document.querySelector('#golive').disabled === false", 30000, "the go-live button to be enabled");
			await untrustedClick(view, "#golive");
			await waitFor(view, "document.querySelector('#stop').hidden === false", 30000, "the page to show that the Interpreter is Live");
			await playlistOnListenOrigin(`/hls/${FREE_CHANNEL}-aac/index.m3u8`, true, PLAYLIST_APPEARS, "Listeners to be served the Interpreter");

			const [post] = whip;
			expect(post).toMatchObject({ method: "POST", path: `/${FREE_CHANNEL}/whip`, status: 201 });
			expect(post.location).toMatch(new RegExp(`^/${FREE_CHANNEL}/whip/[0-9a-f-]+$`));

			// The page sends every ICE candidate in its offer, so it never needs a
			// PATCH. Another WHIP client may, so the browser sends one here, for this
			// same session.
			const line = (start: string) => offer.split("\r\n").find((l) => l.startsWith(start));
			const fragment = [line("a=ice-ufrag:"), line("a=ice-pwd:"), line("m=audio"), line("a=mid:"), line("a=candidate:"), ""].join("\r\n");
			const patched = await view.evaluate<number>(
				`fetch(${JSON.stringify(post.location)}, { method: 'PATCH', headers: { 'Content-Type': 'application/trickle-ice-sdpfrag', 'If-Match': '*' }, body: ${JSON.stringify(fragment)} }).then(r => r.status)`,
			);
			expect(patched).toBe(204);

			// The page asks about all six Channels every two seconds. Stay Live past
			// three access tokens, with a provider that takes a refresh token once.
			const before = await auth.grants();
			await sleep(32000);
			const after = await auth.grants();
			expect(after.refresh_token - before.refresh_token).toBeGreaterThanOrEqual(3);
			expect(after.rejected).toBe(0);
			expect(after.authorization_code).toBe(1);
			expect(refused).toEqual([]);

			await untrustedClick(view, "#stop");
			await waitFor(view, "document.querySelector('#golive').hidden === false", 30000, "the page to show that the Interpreter has stopped");
			await playlistOnListenOrigin(`/hls/${FREE_CHANNEL}/index.m3u8`, false, 15000, "the Channel to be free as soon as the session is deleted");
			expect(whip.map(({ method, path }) => [method, path])).toEqual([
				["POST", `/${FREE_CHANNEL}/whip`],
				["PATCH", post.location!],
				["DELETE", post.location!],
			]);
			// Stop deletes the session while it is still open, so it is found.
			expect(whip[2].status).toBe(200);
		} finally {
			view.close();
		}
	},
	240000,
);

// A tab the page opened on its own, which Bun.WebView cannot attach to: it only
// drives tabs it made. So this speaks to the tab's own DevTools endpoint, as
// much as one scenario needs.
type OpenedTab = { cdp: (method: string, params?: object) => Promise<any>; evaluate: <T>(expression: string) => Promise<T>; close: () => Promise<void> };

async function openedTab(hostPort: number, matches: (url: string) => boolean): Promise<OpenedTab> {
	type Target = { type: string; url: string; webSocketDebuggerUrl: string };
	let found: Target | undefined;
	await pollUntil(20, async () => {
		const targets = (await (await fetch(`http://127.0.0.1:${hostPort}/json/list`)).json()) as Target[];
		found = targets.find((target) => target.type === "page" && matches(target.url));
		return found !== undefined;
	});
	if (!found) throw new Error("the page never opened the new tab");

	const socket = new WebSocket(found.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.onopen = resolve;
		socket.onerror = reject;
	});
	let last = 0;
	const waiting = new Map<number, (answer: any) => void>();
	socket.onmessage = (event) => {
		const answer = JSON.parse(String(event.data));
		waiting.get(answer.id)?.(answer);
		waiting.delete(answer.id);
	};
	const cdp = async (method: string, params: object = {}): Promise<any> => {
		const id = ++last;
		const answer = await new Promise<any>((resolve, reject) => {
			waiting.set(id, resolve);
			setTimeout(() => reject(new Error(`${method} was never answered`)), 10000);
			socket.send(JSON.stringify({ id, method, params }));
		});
		if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
		return answer.result;
	};
	return {
		cdp,
		evaluate: async (expression) => {
			const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
			if (exceptionDetails) throw new Error(exceptionDetails.text);
			return result.value;
		},
		close: async () => {
			await cdp("Page.close").catch(() => {});
			socket.close();
		},
	};
}

// --- a sign-in expires while Live (issue #52) --------------------------------
//
// Runs on the stack and in the browser that the test above started. If it runs
// alone, it starts them itself.
test(
	"a sign-in expires while an Interpreter is Live: Listeners still hear them, and a sign-in in a new tab gives Stop back",
	async () => {
		const { wsUrl, hostPort } = await bringUpSignIn();
		const view = newView(wsUrl);
		const listener = newView(wsUrl);
		let tab: OpenedTab | null = null;
		const deletes: number[] = [];
		const deleteIds = new Set<string>();
		const disabled = (id: string) => `document.querySelector('${id}').disabled`;
		const panel = `document.querySelector('#channel-panel li[data-channel="${MUTE_CHANNEL}"]').dataset.status`;
		try {
			await view.navigate("about:blank");
			await view.cdp("Network.enable");
			// The tests share one browser profile, and the one above left a session.
			await view.cdp("Network.clearBrowserCookies");
			view.addEventListener("Network.requestWillBeSent", (event) => {
				const { requestId, request } = (event as any).data;
				if (request.method === "DELETE") deleteIds.add(requestId);
			});
			view.addEventListener("Network.responseReceived", (event) => {
				const { requestId, response } = (event as any).data;
				if (deleteIds.has(requestId)) deletes.push(response.status);
			});

			await view.navigate(SIGN_IN_ORIGIN + "/");
			await waitFor(view, "document.querySelector('#sign-in') !== null", 15000, "the provider's sign-in page");
			await view.click("#sign-in");
			await waitFor(view, `location.href === '${SIGN_IN_ORIGIN}/' && document.querySelectorAll('#channel option').length > 0`, 30000, "the Broadcast Page after the sign-in");
			await view.evaluate("window.__sameVisit = true");
			await choose(view, "#channel", MUTE_CHANNEL);
			await waitFor(view, `${disabled("#golive")} === false`, 30000, "the go-live button to be enabled");
			await untrustedClick(view, "#golive");
			await waitFor(view, "document.querySelector('#stop').hidden === false", 30000, "the page to show that the Interpreter is Live");
			await untrustedClick(view, "#mute");
			await playlistOnListenOrigin(`/hls/${MUTE_CHANNEL}-aac/index.m3u8`, true, PLAYLIST_APPEARS, "the AAC encoding to appear");
			// A healthy sign-in shows no banner, though every playlist redirects once.
			await waitFor(view, `${panel} === 'live'`, 10000, "the panel to show the Channel as Live");
			expect(await view.evaluate<boolean>("document.querySelector('#sign-in-banner') === null")).toBe(true);

			await openListenPage(listener);
			await tapChannel(listener, MUTE_CHANNEL);
			expect(await audioIsPlaying(listener, PLAYLIST_APPEARS)).toBe(true);
			await listener.evaluate(LEVEL_PROBE);
			await waitFor(listener, "window.__level.peak() > 0.1", 30000, "the Listener to hear the Interpreter");

			// Staff end the sign-in. It holds until the access token runs out.
			await auth.revokeEverySignIn();
			await waitFor(view, "document.querySelector('#sign-in-banner') !== null", 30000, "the page to say the sign-in has expired");
			expect(await view.evaluate<string>("document.querySelector('#sign-in-message').textContent")).toBe(
				"Your sign-in has expired. Your audio is still live.",
			);
			expect(await view.evaluate<number>(`fetch('/hls/${MUTE_CHANNEL}/index.m3u8').then(r => r.status)`)).toBe(401);
			expect(await view.evaluate<boolean>(disabled("#stop"))).toBe(true);
			expect(await view.evaluate<boolean>("document.querySelector('#server-banner').hidden")).toBe(true);

			// Mute still works, and the Listener is the judge of it. A Listener is a
			// few seconds behind, so each level is waited for. Sound that comes back
			// after a silence was sent after the sign-in expired.
			await untrustedClick(view, "#mute");
			await waitFor(
				listener,
				"new Promise(done => { window.__level.peak(); setTimeout(() => done(window.__level.peak() < 0.01), 1500); })",
				45000,
				"the Listener to hear silence",
			);
			await untrustedClick(view, "#mute");
			await waitFor(listener, "window.__level.peak() > 0.1", 45000, "the Listener to hear the Interpreter again");
			expect(await audioIsPlaying(listener, 10000)).toBe(true);
			expect(await view.evaluate<boolean>("window.__sameVisit === true")).toBe(true);
			expect(await view.evaluate<boolean>(disabled("#stop"))).toBe(true);

			// A new tab, through the provider, and back. The page in it is watched
			// from before its first script runs.
			await trustedTap(view, "#sign-in-again");
			tab = await openedTab(hostPort, (url) => url.startsWith(PROVIDER_ORIGIN));
			await tab.cdp("Page.enable");
			await tab.cdp("Page.addScriptToEvaluateOnNewDocument", {
				source: `window.__microphone = 0;
				  if (navigator.mediaDevices) {
				    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
				    navigator.mediaDevices.getUserMedia = (asked) => { window.__microphone += 1; return real(asked); };
				  }`,
			});
			await tab.evaluate("document.querySelector('#sign-in').click()");
			const back = await pollUntil(20, () => tab!.evaluate<boolean>("document.querySelector('#signed-in') !== null").catch(() => false));
			expect(back).toBe(true);
			expect(await tab.evaluate<string>("location.href")).toBe(`${SIGN_IN_ORIGIN}/?reauth=1`);
			expect(await tab.evaluate<string>("document.querySelector('#signed-in').textContent")).toContain("Close this tab");
			await sleep(3000);
			expect(await tab.evaluate<number>("window.__microphone")).toBe(0);
			expect(
				await tab.evaluate<string[]>("performance.getEntriesByType('resource').map(e => new URL(e.name).pathname).filter(p => !p.startsWith('/assets/') && p !== '/favicon.ico')"),
			).toEqual([]);

			// The Live tab recovers with nobody touching it, on the same visit.
			await waitFor(view, "document.querySelector('#sign-in-banner') === null", 15000, "the banner to clear");
			await waitFor(view, `${panel} === 'live'`, 10000, "the panel to come back");
			expect(await view.evaluate<boolean>(disabled("#stop"))).toBe(false);
			expect(await view.evaluate<boolean>("window.__sameVisit === true")).toBe(true);
			await waitFor(listener, "window.__level.peak() > 0.1", 10000, "the Listener to hear the Interpreter throughout");

			await untrustedClick(view, "#stop");
			await waitFor(view, "document.querySelector('#golive').hidden === false", 30000, "the page to show that the Interpreter has stopped");
			expect(deletes).toEqual([200]);
			await playlistOnListenOrigin(`/hls/${MUTE_CHANNEL}/index.m3u8`, false, 15000, "the Channel to be free as soon as the session is deleted");
		} finally {
			await tab?.close();
			listener.close();
			view.close();
		}
	},
	240000,
);

// --- the provider goes silent while Live (review of #34) ---------------------
//
// An internet link that drops every packet. oauth2-proxy then holds each request
// while it tries to renew, and only a page that waits for it hears of the end.
test(
	"a provider that goes silent while an Interpreter is Live: the page still says when the sign-in has expired, and the audio goes on",
	async () => {
		const { wsUrl } = await bringUpSignIn();
		const view = newView(wsUrl);
		let restore = async () => {};
		try {
			await view.navigate("about:blank");
			// The tests share one browser profile.
			await view.cdp("Network.enable");
			await view.cdp("Network.clearBrowserCookies");
			await view.navigate(SIGN_IN_ORIGIN + "/");
			await waitFor(view, "document.querySelector('#sign-in') !== null", 15000, "the provider's sign-in page");
			await view.click("#sign-in");
			await waitFor(view, `location.href === '${SIGN_IN_ORIGIN}/' && document.querySelectorAll('#channel option').length > 0`, 30000, "the Broadcast Page after the sign-in");
			await choose(view, "#channel", MUTE_CHANNEL);
			await waitFor(view, "document.querySelector('#golive').disabled === false", 30000, "the go-live button to be enabled");
			await untrustedClick(view, "#golive");
			await waitFor(view, "document.querySelector('#stop').hidden === false", 30000, "the page to show that the Interpreter is Live");
			await playlistOnListenOrigin(`/hls/${MUTE_CHANNEL}/index.m3u8`, true, PLAYLIST_APPEARS, "the Channel to be Live");

			restore = await auth.silenceProvider();
			await waitFor(view, "document.querySelector('#sign-in-banner') !== null", 60000, "the page to say the sign-in has expired");
			expect(await view.evaluate<string>("document.querySelector('#sign-in-message').textContent")).toBe(
				"Your sign-in has expired. Your audio is still live.",
			);
			expect(await view.evaluate<boolean>("document.querySelector('#server-banner').hidden")).toBe(true);
			expect(await servedPlaylist(`${auth.listenUrl}/hls/${MUTE_CHANNEL}/index.m3u8`)).toBe(true);
		} finally {
			await restore();
			view.close();
		}
	},
	180000,
);
