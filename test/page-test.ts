#!/usr/bin/env bun
// Acceptance tests for what a page shows a person.
//
// The other two scripts test the server. config-test.sh runs the media server
// against the configuration file, and stack-test.sh reads playlists through
// Caddy exactly as a phone does. Neither can reach this ticket's subject: curl
// sees a playlist, and a Listener sees words on a screen. So this script drives
// a real browser against the same running stack, and asserts what is rendered.
//
// It is one seam and only one. Both pages are exercised here — the Listen Page
// on the Listener's plain-HTTP origin, and the Broadcast Page on the
// Interpreter's HTTPS origin — so that neither page's tests are shaped entirely
// around the other's.
//
// The browser is a tool this script drives, not a framework the suite adopts.
// test/assert.ts holds this seam's own assertion vocabulary (test/lib.sh's
// TypeScript equivalent — see its own header for why it is a separate file),
// test/run.sh is still the runner, and the assertions below still read as
// sentences about Listeners and Interpreters. What the browser sees arrives
// here as `key=value` lines from test/browser/probes.ts, and is asserted with
// the same helpers everything else in this seam uses.
//
// --- this seam needs Bun on the host, deliberately -------------------------
//
// test/run.sh's header comment says "nothing else here needs Bun, or anything
// else, on the host" for every seam but the type-check one. That stops being
// true for this seam: this file is TypeScript, run directly by `bun`, so
// whatever machine runs `./test/run.sh` (or this file on its own) needs Bun
// installed. test/typecheck-test.sh avoided that by shelling into an
// `oven/bun` container instead of needing Bun on the host — this script
// cannot do the same for ITSELF, because it is the thing driving Docker
// Compose, `docker run`, and the browser's lifecycle; wrapping it in a
// container of its own would mean mounting the Docker socket into a
// container to control the very Docker daemon that container runs under,
// for no benefit over installing Bun once. This is the documented, deliberate
// cost the ticket that moved this file to TypeScript accepted in exchange for
// running test/browser/probes.ts under Bun instead of hand-writing it twice.
//
// --- but the BROWSER still needs no host install, only a volume once ------
//
// The browser itself stays exactly where it always ran: inside
// zenika/alpine-chrome (see BROWSER_IMAGE, below), which carries Chromium
// built with proprietary codecs (ADR 0006's AAC requirement) and nothing
// else. That image has no Bun. Rather than adding a host or network
// dependency to fetch one into it at test time, ensureBunBinary() below
// copies the `bun` binary out of `oven/bun:1-alpine` — architecture-
// compatible with the Alpine-based browser image — into a small, cached
// Docker volume, once per run, the same way test/typecheck-test.sh caches
// node_modules in a named volume rather than reinstalling it every run.
// runProbe() then bind-mounts that volume into the browser image and runs
// test/browser/probes.ts through it directly, with no image rebuild and no
// network fetch inside the browser container itself.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	assertContains,
	assertEq,
	assertNotContains,
	assertTrue,
	fetchWithTimeout,
	mediamtxImage,
	pollUntil,
	summary,
} from "./assert";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

// The same project, overlay, container names and moved-aside ports the stack
// tests use, so this script cannot disturb a stack left up for a service.
// test/run.sh runs the scripts one after another, so they never contend.
const PROJECT = "mediastreaming-test";
const NETWORK = `${PROJECT}_default`;
const COMPOSE = ["compose", "-p", PROJECT, "-f", "docker-compose.yml", "-f", "test/docker-compose.test.yml"];

// A box with a browser in it. The image is used for its Chromium binary, and
// nothing beyond the Bun binary described above is installed at test time:
// test/browser/cdp.ts drives the browser over the DevTools Protocol with no
// other dependencies at all.
//
// It must be a Chromium built WITH proprietary codecs. Every Listener plays
// the AAC encoding (ADR 0006), and a Chromium built without them cannot
// decode AAC at all — `canPlayType('audio/mp4; codecs="mp4a.40.2"')` answers
// with an empty string, and the Listen Page's "audio actually plays"
// assertions then fail for a reason that has nothing to do with the page.
// Alpine builds its Chromium package with them; the Playwright image, which
// this suite used first, does not. That is the whole reason for this image
// and not that one, AND for using an Alpine-based Bun image below.
const BROWSER_IMAGE = "zenika/alpine-chrome:124-with-node";
// The browser binary inside that image. cdp.ts would find it anyway; naming
// it here keeps the image and its binary a single decision.
const BROWSER_BINARY = "/usr/bin/chromium-browser";

// The image ensureBunBinary() copies `bun` out of, and the volume it is
// copied into. Alpine-based, to match the Alpine-based browser image's musl
// libc — a glibc build of Bun would not run inside it.
const BUN_ALPINE_IMAGE = "oven/bun:1-alpine";
const BUN_VOLUME = "mediastreaming-page-test-bun-bin";

// The origins as a probe reaches them from inside the private compose network,
// by service name, exactly as stack-test.sh reaches `mediamtx`. Nothing has to
// be published to the host for a browser to reach a page.
const LISTEN_ORIGIN = "http://caddy:8080";
const BROADCAST_ORIGIN = "https://caddy:8443";

// The Listener origin as this script reaches it, for the fetch-shaped waits.
const LISTEN = "http://localhost:18080";

// The Channel this script publishes on from the page, and the one it occupies
// with somebody else's publisher. They are different Channels so that the two
// scenarios cannot interfere with each other.
const FREE_CHANNEL = "mandarin";
const OCCUPIED_CHANNEL = "cantonese";

// The Channels the Listener's half of this script uses. They are all different
// from the two above, and from each other, so that no scenario can be reading
// the leftovers of another one.
const HEARD_CHANNEL = "english";
const HEARD_OTHER_CHANNEL = "tagalog";
const IDLE_CHANNEL = "indonesian";
const OFFLINE_CHANNEL = "japanese";
// The Channel an Interpreter starts and stops on while a Listener waits. It is
// the one the Broadcast Page tests above have already finished with.
const STARTS_AND_STOPS_CHANNEL = "mandarin";
// The Channel the stale-tap scenario further below uses, once the scenario
// above has itself finished with it.
const STALE_TAP_CHANNEL = "mandarin";

const FFMPEG_IMAGE = mediamtxImage(ROOT);
const TONE = "mediastreaming-page-test-tone";

// The Channel List, read from the file that is the Channel List, so that this
// script cannot drift from it. ADR 0004: it is hand-authored, and it is the
// only source of what Channels exist.
const CHANNEL_LIST = (JSON.parse(readFileSync(`${ROOT}/web/listen/channels.json`, "utf8")) as { channels: Array<{ id: string }> }).channels
	.map((c) => c.id)
	.join(",");

// The interface languages both pages carry: the six languages the congregation
// reads. Six, not seven — English is one of the Channels.
const INTERFACE_LANGUAGES = "en,zh-Hans,zh-Hant,tl,id,ja";

// A fragment of the occupied-Channel message in Japanese. Asserting that the
// message is not in English is not enough on its own: a blank message would
// pass that and fail an Interpreter.
const OCCUPIED_MESSAGE_JA = "すでに";

// The same, for the two messages a Listener meets when there is no audio. A
// blank message would pass "not in English" and fail a congregation member.
const NOT_BROADCASTING_JA = "まだ始まって";
const PHONE_OFFLINE_JA = "接続していません";

// run(command, args) — like bash's `"$@" >/dev/null 2>&1`: fire a command,
// discard its output, and report only whether it succeeded.
function run(command: string, args: string[]): boolean {
	return spawnSync(command, args, { stdio: "ignore" }).status === 0;
}

function docker(args: string[]): boolean {
	return run("docker", args);
}

// A test tone on a Channel, so that a Channel is Live without an interpreter.
// The WHIP muxer rejects mono, hence `-ac 2`.
function startTone(name: string, channel: string, seconds: number): void {
	docker([
		"run", "--rm", "-d", "--name", name, "--network", NETWORK, "--entrypoint", "ffmpeg", FFMPEG_IMAGE,
		"-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-ac", "2", "-c:a", "libopus", "-b:a", "32k", "-t", String(seconds),
		"-f", "whip", `http://mediamtx:8889/${channel}/whip`,
	]);
}

function removeContainers(...names: string[]): void {
	docker(["rm", "-f", ...names]);
}

let stackUp = false;
let cleanedUp = false;

// Runs once, however main() left: passed, failed, threw, or the process was
// interrupted. The same job bash's `trap cleanup EXIT` did.
async function cleanup(): Promise<void> {
	if (cleanedUp) return;
	cleanedUp = true;
	removeContainers(TONE, `${TONE}-heard`, `${TONE}-other`, `${TONE}-startstop`, `${TONE}-staletap`);
	if (stackUp) run("docker", [...COMPOSE, "down", "-v", "--remove-orphans"]);
}

// A person can interrupt this suite exactly as they could interrupt the bash
// version, and it must leave the same way: containers and the stack torn
// down, not left running beside whatever they run next.
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
	process.on(signal, () => {
		cleanup().finally(() => process.exit(code));
	});
}

// The condition the waits below wait for, named so that a wait reads as the
// thing it is waiting for rather than as a loop.
async function servedPlaylist(url: string): Promise<boolean> {
	const res = await fetchWithTimeout(url, 3000);
	if (!res || !res.ok) return false;
	return (await res.text()).includes("#EXTM3U");
}

// ensureBunBinary() — see this file's header for why. Copies `bun` out of an
// Alpine-based Bun image into a small, cached volume, once per run. Returns
// whether it succeeded; the caller decides what to do about a failure, since
// process.exit() here would skip the cleanup main()'s caller runs.
function ensureBunBinary(): boolean {
	docker(["volume", "create", BUN_VOLUME]);
	const ok = docker([
		"run", "--rm", "-v", `${BUN_VOLUME}:/out`, BUN_ALPINE_IMAGE,
		"sh", "-c", 'cp "$(command -v bun)" /out/bun && chmod +x /out/bun',
	]);
	if (!ok) {
		console.error(`page-test: could not copy a bun binary out of ${BUN_ALPINE_IMAGE}.`);
	}
	return ok;
}

interface ScenarioCall {
	name: string;
	args: string[];
}

// The args a `docker run` needs to run one or more scenarios, in one browser
// process, through test/browser/probes.ts. See probes.ts's own header for the
// "--"-separated batching syntax and the rule for when batching is safe.
function probeDockerArgs(calls: ScenarioCall[]): string[] {
	const scenarioArgs: string[] = [];
	calls.forEach((call, index) => {
		if (index > 0) scenarioArgs.push("--");
		scenarioArgs.push(call.name, ...call.args);
	});
	return [
		"run", "--rm", "--init", "--network", NETWORK,
		"-v", `${ROOT}/test/browser:/probe:ro`,
		"-v", `${BUN_VOLUME}:/bun:ro`,
		"-e", `LISTEN_ORIGIN=${LISTEN_ORIGIN}`,
		"-e", `BROADCAST_ORIGIN=${BROADCAST_ORIGIN}`,
		"-e", `CHROME_PATH=${BROWSER_BINARY}`,
		"--entrypoint", "/bun/bun",
		BROWSER_IMAGE, "run", "/probe/probes.ts",
		...scenarioArgs,
	];
}

// scenarioOutput(batchOutput, name)
//
// The slice of a (possibly batched) runProbe call that belongs to one named
// scenario, found by the "# scenario: NAME" marker probes.ts prints ahead of
// each scenario's own lines. Needed only because a batched call can report
// the same key name from more than one scenario (both "a Listener opens the
// Listen Page" and "an Interpreter opens the Broadcast Page" report `title`,
// for example); reading the right slice first keeps probeValue unambiguous. A
// solo runProbe call has exactly one slice, so this is safe to use always.
function scenarioOutput(batchOutput: string, name: string): string {
	const marker = `# scenario: ${name}`;
	const lines = batchOutput.split("\n");
	const start = lines.indexOf(marker);
	if (start === -1) return "";
	const rest = lines.slice(start + 1);
	const next = rest.findIndex((line) => line.startsWith("# scenario: "));
	return (next === -1 ? rest : rest.slice(0, next)).join("\n");
}

// probeValue(output, key)
function probeValue(output: string, key: string): string {
	const match = output.match(new RegExp(`^${key}=(.*)$`, "m"));
	return match ? match[1] : "";
}

// Every diagnostic line — anything that is not a `key=value` line or a
// scenario marker — printed for a person reading the log, exactly as the
// bash version's `grep -v ... | sed 's/^/     | /'` did.
function printDiagnostics(output: string): void {
	for (const line of output.split("\n")) {
		if (line === "" || /^[a-zA-Z]+=/.test(line) || line.startsWith("# scenario: ")) continue;
		console.log(`     | ${line}`);
	}
}

// runProbe(...calls) — runs one or more scenarios in one browser process and
// waits for the whole batch to finish, returning its combined stdout+stderr
// (matching the bash version's `run_probe ... 2>&1`).
function runProbe(...calls: ScenarioCall[]): Promise<string> {
	return new Promise((resolve) => {
		const child = spawn("docker", probeDockerArgs(calls), { stdio: ["ignore", "pipe", "pipe"] });
		let buffer = "";
		child.stdout.on("data", (chunk) => (buffer += chunk.toString()));
		child.stderr.on("data", (chunk) => (buffer += chunk.toString()));
		child.on("close", () => resolve(buffer));
	});
}

// A single scenario, run in the background, whose output can be watched WHILE
// it is still running — needed by the two scenarios below where a shell
// action (starting or stopping a test tone) has to happen partway through the
// scenario's own lifecycle, timed off a marker the probe itself reports.
function runProbeInBackground(name: string, args: string[]): { sawLine(pattern: RegExp, timeoutSeconds: number): Promise<boolean>; result: Promise<string> } {
	const child = spawn("docker", probeDockerArgs([{ name, args }]), { stdio: ["ignore", "pipe", "pipe"] });
	let buffer = "";
	child.stdout.on("data", (chunk) => (buffer += chunk.toString()));
	child.stderr.on("data", (chunk) => (buffer += chunk.toString()));
	const result = new Promise<string>((resolve) => child.on("close", () => resolve(buffer)));

	return {
		sawLine: (pattern, timeoutSeconds) => pollUntil(timeoutSeconds, () => pattern.test(buffer)),
		result,
	};
}

// Runs the whole suite and returns the process exit code it earned. Exiting
// is left to the caller: process.exit() here would skip the cleanup below it
// runs under, the same reason bash's `trap cleanup EXIT` has to be a trap and
// not the last line of the script.
async function main(): Promise<number> {
	// --- the certificate has to exist before anything else can work ---------
	//
	// certs/ is not in version control, so a fresh checkout has none. Caddy
	// then refuses to start at all, and every assertion in this file fails at
	// once for a reason that looks nothing like its cause. Say it here instead.
	if (!existsSync(`${ROOT}/certs/broadcast.crt`) || !existsSync(`${ROOT}/certs/broadcast.key`)) {
		console.error("page-test: certs/broadcast.crt and certs/broadcast.key are missing.");
		console.error("  Caddy will not start without them, and the Broadcast Page is HTTPS only.");
		console.error("  certs/ is deliberately not in version control, so a fresh checkout has none.");
		console.error("  Generate a local-CA certificate with mkcert, or a placeholder with:");
		console.error("    openssl req -x509 -newkey rsa:2048 -nodes -days 825 \\");
		console.error("      -keyout certs/broadcast.key -out certs/broadcast.crt -subj '/CN=broadcast.local'");
		return 1;
	}

	// --- the browser image ---------------------------------------------------
	if (!docker(["image", "inspect", BROWSER_IMAGE])) {
		console.log("== fetching the browser image (once; it is large)");
		if (!docker(["pull", BROWSER_IMAGE])) {
			console.error(`page-test: could not fetch ${BROWSER_IMAGE}.`);
			return 1;
		}
	}

	console.log("== preparing a bun binary for the browser image");
	if (!ensureBunBinary()) return 1;

	// --- bring the stack up ---------------------------------------------------
	console.log("== starting the stack");
	if (!run("docker", [...COMPOSE, "up", "-d"])) {
		console.error("could not start the stack; is another copy already using :8080?");
		spawnSync("docker", [...COMPOSE, "up", "-d"], { stdio: "inherit" });
		return 1;
	}
	stackUp = true;

	await pollUntil(30, async () => {
		const res = await fetchWithTimeout(`${LISTEN}/channels.json`, 2000);
		return res !== null && res.ok;
	});

	// --- the Listener's page, the Interpreter's page, its controls, and a
	//     full go-live-then-stop cycle ---------------------------------------
	//
	// These four scenarios share one Chromium process: none needs a
	// non-default launch option, and nothing shell-driven has to happen to the
	// stack between any two of them (see probeDockerArgs's own comment, and
	// probes.ts, for the rule).
	const batch1 = await runProbe(
		{ name: "a Listener opens the Listen Page", args: [] },
		{ name: "a Listener opens the Listen Page with an unrecognised Channel named in the address", args: [] },
		{ name: "an Interpreter opens the Broadcast Page", args: [] },
		{ name: "an Interpreter looks at the controls", args: [] },
		{ name: "an Interpreter goes Live and then stops", args: [FREE_CHANNEL] },
	);

	console.log("\n== what a Listener sees");
	const listenerSaw = scenarioOutput(batch1, "a Listener opens the Listen Page");
	printDiagnostics(listenerSaw);

	assertContains("a Listener reaching the Listen Page is shown a page, not an error", probeValue(listenerSaw, "title"), "Listen");
	assertContains("the Listen Page renders words a Listener can read", probeValue(listenerSaw, "text"), "Listen");

	// The Channel List is the only source of what Channels exist, per ADR
	// 0004. The page renders what it names, and an encoding is not a Channel.
	assertEq("the Listen Page offers exactly the Channels the Channel List names", probeValue(listenerSaw, "channels"), CHANNEL_LIST);
	assertNotContains("the Listen Page does not offer an encoding as a Channel", probeValue(listenerSaw, "channels"), "-aac");

	// Each Channel in its own script as well as in English, so that a Listener
	// who reads no English recognises their language at a glance.
	assertContains("each Channel is labelled in its own script", probeValue(listenerSaw, "channelLabels"), "普通话");
	assertContains("each Channel is labelled in English as well", probeValue(listenerSaw, "channelLabels"), "Mandarin");

	// A Listener chooses a language and nothing else. These words are the
	// whole vocabulary this page must never use.
	for (const word of ["aac", "opus", "codec", "stream", "encoding"]) {
		assertNotContains(`the word '${word}' appears nowhere a Listener can see`, probeValue(listenerSaw, "text"), word);
	}

	// A stale or mistyped link in the address must not become a dead page.
	console.log("\n== a Listener follows a link naming an unrecognised Channel");
	const unrecognised = scenarioOutput(batch1, "a Listener opens the Listen Page with an unrecognised Channel named in the address");
	printDiagnostics(unrecognised);

	assertEq("an unrecognised Channel in the address still shows the full Channel List", probeValue(unrecognised, "channelListShown"), "true");
	assertEq("an unrecognised Channel in the address is not treated as a fault", probeValue(unrecognised, "phase"), "idle");
	assertContains("the page reads as its ordinary idle state, not an error", probeValue(unrecognised, "statusText"), "Choose your language");

	// Opening the page during prayer must not broadcast into the room.
	assertEq("the page makes no sound until a Channel is chosen", probeValue(listenerSaw, "silentBeforeAnyChoice"), "true");

	// The page reads the hand-authored Channel List and asks the server
	// nothing about which Channels exist.
	assertContains("the page reads the Channel List", probeValue(listenerSaw, "asked"), "/channels.json");
	assertNotContains("the page asks the server nothing about which Channels exist", probeValue(listenerSaw, "asked"), "/v3/");

	// Every asset the page needs is served from the building's own LAN. A page
	// that needs a route out of the building to play a stream inside it is
	// broken by design.
	assertNotContains("the page loads nothing from the internet", probeValue(listenerSaw, "asked"), "://cdn");
	assertNotContains("the page loads nothing from outside its own origin", probeValue(listenerSaw, "asked"), "https://");

	console.log("\n== what an Interpreter sees");
	const interpreterSaw = scenarioOutput(batch1, "an Interpreter opens the Broadcast Page");
	printDiagnostics(interpreterSaw);

	assertContains("an Interpreter reaching the Broadcast Page over HTTPS is shown a page", probeValue(interpreterSaw, "title"), "Broadcast");
	assertContains("the Broadcast Page renders words an Interpreter can read", probeValue(interpreterSaw, "text"), "Broadcast");

	// The page cannot ask for a microphone outside a secure context, so a page
	// that loads but is insecure would fail later as a puzzle about
	// getUserMedia.
	assertEq("the Broadcast Page is a secure context, so it may ask for a microphone", probeValue(interpreterSaw, "secureContext"), "true");

	console.log("\n== the controls on the Broadcast Page");
	const controls = scenarioOutput(batch1, "an Interpreter looks at the controls");

	// The Channel dropdown offers the Channels the Channel List names, and no
	// others. An Interpreter cannot invent a Channel by mistyping, and the
	// AAC encodings are not Channels and must never be offered as one.
	assertEq("the Channel dropdown offers exactly the Channels the Channel List names", probeValue(controls, "channels"), CHANNEL_LIST);
	assertNotContains("the Channel dropdown does not offer an encoding as a Channel", probeValue(controls, "channels"), "-aac");

	// The Interpreter must be able to pick the input fed from the mixer,
	// named as their machine names it. The browser here has one fake device.
	const inputCount = Number(probeValue(controls, "inputCount"));
	assertTrue("the page offers the machine's audio inputs", inputCount >= 1, "the input dropdown was empty; the page may not have been granted a microphone");
	assertNotContains("the audio inputs are named as the machine names them, not by identifier", probeValue(controls, "inputLabels"), "default-");

	// Confirming that an input is receiving sound, before going Live,
	// prevents a whole service broadcast into silence. See the note in
	// probes.ts for why this asserts that the meter keeps reading rather
	// than that its reading is loud: the headless browser's fake microphone
	// cannot be heard from here, and a meter that has stopped reading is the
	// failure that actually matters.
	assertEq("the level meter keeps reading the input, so a live input never looks dead", probeValue(controls, "levelIsRead"), "true");

	// Nothing is occupied here, so the button an Interpreter came to press
	// must be pressable. The occupied case is asserted further down; this is
	// the other half of it, and without it a page that disabled the button
	// always would pass.
	assertEq("the go-live button is enabled on a free Channel", probeValue(controls, "goLiveDisabled"), "false");

	console.log("\n== an Interpreter goes Live and then stops");
	const liveRun = scenarioOutput(batch1, "an Interpreter goes Live and then stops");

	assertEq("an Interpreter can go Live on a free Channel from the page alone", probeValue(liveRun, "channelWentLive"), "true");
	assertContains("the page says plainly that the Interpreter is Live", probeValue(liveRun, "saysLive"), "You are live");

	// The transcode is started by the Interpreter going Live. This proves it
	// fires for a browser publisher and not only for the ffmpeg test tone.
	assertEq("the AAC encoding appears once a browser publisher is Live", probeValue(liveRun, "aacEncodingAppeared"), "true");

	assertEq("stopping ends the Channel, so Listeners are told the translation stopped", probeValue(liveRun, "channelStopped"), "true");

	// --- an Interpreter meets an occupied Channel -----------------------------
	//
	// The server refuses a second publisher outright, so the page must refuse
	// before the button is pressed rather than produce a confusing failure at
	// the worst possible moment. The other publisher here stops on its own,
	// so the page has to notice both the start and the end with no reload and
	// no coordination.
	console.log("\n== an Interpreter meets an occupied Channel");

	docker([
		"run", "--rm", "-d", "--name", TONE, "--network", NETWORK, "--entrypoint", "ffmpeg", FFMPEG_IMAGE,
		"-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-ac", "2", "-c:a", "libopus", "-b:a", "32k", "-t", "40",
		"-f", "whip", `http://mediamtx:8889/${OCCUPIED_CHANNEL}/whip`,
	]);

	if (!(await pollUntil(40, () => servedPlaylist(`${LISTEN}/hls/${OCCUPIED_CHANNEL}/index.m3u8`)))) {
		console.error("  the test tone never went Live. Publisher output:");
		spawnSync("docker", ["logs", TONE], { stdio: "inherit" });
	}

	const occupied = await runProbe({ name: "an Interpreter meets an occupied Channel", args: [OCCUPIED_CHANNEL] }).then((out) =>
		scenarioOutput(out, "an Interpreter meets an occupied Channel"),
	);

	assertEq("the go-live button is disabled on an occupied Channel", probeValue(occupied, "goLiveDisabledWhenOccupied"), "true");

	// The wording is required, not a matter of taste. It has to say what to do.
	assertContains(
		"an occupied Channel says who is broadcasting and what to do about it",
		probeValue(occupied, "occupiedMessageEn"),
		"Someone is already broadcasting on this channel. If you wish to broadcast, you have to request them to end their session first.",
	);

	// The same message in the Interpreter's own language. An emergency must
	// not also be a reading test.
	assertNotContains("the occupied message appears in the selected language, not in English", probeValue(occupied, "occupiedMessageJa"), "Someone is already broadcasting");
	assertContains("the occupied message is translated rather than left blank", probeValue(occupied, "occupiedMessageJa"), OCCUPIED_MESSAGE_JA);

	// Kicking is not a feature, anywhere. A control that ends somebody else's
	// session must not exist, even disabled, even hidden behind a
	// confirmation.
	assertNotContains("the page offers no way to displace a Live Interpreter", probeValue(occupied, "controlsWhileOccupied"), "override");
	assertNotContains("the page offers no way to force a Channel", probeValue(occupied, "controlsWhileOccupied"), "force");

	assertEq("the occupied state clears on its own once the other Interpreter stops", probeValue(occupied, "occupiedStateCleared"), "true");

	removeContainers(TONE);

	// --- the machine remembers how it was left --------------------------------
	console.log("\n== an Interpreter returns to a machine they have used before");

	const returned = await runProbe({ name: "an Interpreter returns to the page they used last", args: ["japanese", "ja"] }).then((out) =>
		scenarioOutput(out, "an Interpreter returns to the page they used last"),
	);

	assertEq("reopening the page selects the Channel used last", probeValue(returned, "rememberedChannel"), "japanese");
	assertEq("reopening the page keeps the interface language chosen last", probeValue(returned, "rememberedLanguage"), "ja");

	// --- a Listener hears the translation --------------------------------------
	//
	// The whole point of the Listen Page, asserted in a browser rather than
	// inferred from a playlist: a Listener taps their language and audio
	// actually plays.
	console.log("\n== a Listener taps a language and hears it");

	startTone(`${TONE}-heard`, HEARD_CHANNEL, 180);
	startTone(`${TONE}-other`, HEARD_OTHER_CHANNEL, 180);

	for (const ch of [HEARD_CHANNEL, HEARD_OTHER_CHANNEL]) {
		if (!(await pollUntil(60, () => servedPlaylist(`${LISTEN}/hls/${ch}-aac/index.m3u8`)))) {
			console.error(`  the test tone on ${ch} never reached its AAC encoding.`);
			spawnSync("docker", ["logs", `${TONE}-heard`], { stdio: "inherit" });
		}
	}

	// These two share one Chromium process: both are already run back-to-back
	// against the same two already-started test tones, with no shell action
	// needed between them — the first candidate this rule was written for.
	const batch2 = await runProbe(
		{ name: "a Listener picks a Channel and hears it", args: [HEARD_CHANNEL, HEARD_OTHER_CHANNEL] },
		{ name: "a Listener's browser hedges on native HLS support", args: [HEARD_CHANNEL] },
		{ name: "a Listener's browser hedges and has no MediaSource, like iOS Safari", args: [HEARD_CHANNEL] },
	);

	const heard = scenarioOutput(batch2, "a Listener picks a Channel and hears it");
	printDiagnostics(heard);

	assertEq("choosing a Channel with an Interpreter publishing plays audio", probeValue(heard, "audioIsPlaying"), "true");
	assertContains("the page says which translation the Listener is hearing", probeValue(heard, "saysListening"), "English");

	// Every Listener plays the AAC encoding, on every device (ADR 0006), and
	// liveness is read from the Interpreter's own path. Both are visible in
	// what the page asked the network for, and in nothing else: a media
	// element driven through a player library reports a `blob:` source.
	assertContains("the encoding played is the Channel's AAC encoding", probeValue(heard, "playedEncodings"), `/hls/${HEARD_CHANNEL}-aac/index.m3u8`);
	assertContains("liveness is read from the Interpreter's own path", probeValue(heard, "playedEncodings"), `/hls/${HEARD_CHANNEL}/index.m3u8`);
	assertEq("no Listener is served the Opus encoding", probeValue(heard, "opusSegmentsFetched"), "false");

	// Choosing a Channel is choosing a language, which is the point of this
	// page for a Listener who reads nothing else.
	assertEq("choosing a Channel puts the page into that Channel's language", probeValue(heard, "pageLanguage"), "en");

	// The address always names the current Channel, written with
	// replaceState, so switching Channel a few times must not grow history.
	assertEq("choosing a Channel names it in the address", probeValue(heard, "urlAfterChoosing"), `?channel=${HEARD_CHANNEL}`);

	assertEq("changing Channel switches the audio", probeValue(heard, "audioIsPlayingAfterChange"), "true");
	assertEq("changing Channel needs no reload", probeValue(heard, "sameVisitAfterChange"), "true");
	assertEq("changing Channel updates the address to name the new one", probeValue(heard, "urlAfterChangingChannel"), `?channel=${HEARD_OTHER_CHANNEL}`);
	assertEq("changing Channel a few times does not grow the browser's history", probeValue(heard, "historyLengthUnchangedAfterChange"), "true");

	// A browser that hedges "maybe" rather than answering "probably" or ""
	// must still hear it, by falling to the player library instead of a raw
	// <audio src> the browser cannot actually parse.
	const hedged = scenarioOutput(batch2, "a Listener's browser hedges on native HLS support");
	printDiagnostics(hedged);

	assertEq("a browser that only hedges support still gets real audio", probeValue(hedged, "audioIsPlaying"), "true");
	assertEq("a hedging browser is served through the player library, not raw HLS", probeValue(hedged, "wentThroughLibrary"), "true");

	// iOS Safari hedges AND has no MediaSource for the player library to run
	// on at all (issue #25) — the fallback has to be native src, the one path
	// left that can possibly work. This test browser cannot itself decode raw
	// HLS the way Safari can, so this only proves the fallback was taken and
	// genuinely attempted, not that it played; see issue #25 for the
	// real-device confirmation that it actually plays on iOS Safari.
	const noMediaSource = scenarioOutput(batch2, "a Listener's browser hedges and has no MediaSource, like iOS Safari");
	printDiagnostics(noMediaSource);

	assertEq("with no MediaSource, the fallback is native src, not a player library that cannot run", probeValue(noMediaSource, "srcIsPlaylist"), "true");
	assertEq("the native fallback is genuinely attempted, not silently left empty", probeValue(noMediaSource, "genuineLoadAttempted"), "true");

	// An explicit choice is respected from then on, rather than being
	// overwritten the next time the Listener changes Channel.
	assertEq("an explicit language choice survives a Channel change", probeValue(heard, "languageAfterChangingChannel"), "ja");

	// A Channel already named in the address — a link, or a QR code built from
	// one — while it is still Live from the block above. Its own Chromium
	// process: this is the one other probe needing the real, strict autoplay
	// policy, which cannot share a launch with the lenient probes above.
	console.log("\n== a Listener opens the Listen Page with a Channel named in the address");
	const landedByUrlOutput = await runProbe({ name: "a Listener opens the Listen Page with a Channel named in the address", args: [HEARD_OTHER_CHANNEL] });
	const landedByUrl = scenarioOutput(landedByUrlOutput, "a Listener opens the Listen Page with a Channel named in the address");
	printDiagnostics(landedByUrl);

	assertEq("landing with a Channel named in the address skips the full Channel List", probeValue(landedByUrl, "channelListHidden"), "true");
	assertEq("landing on a Channel named in the address keeps naming it there too", probeValue(landedByUrl, "urlAfterLanding"), `?channel=${HEARD_OTHER_CHANNEL}`);
	assertEq("the reduced landing view is worded in that Channel's language", probeValue(landedByUrl, "pageLanguage"), "tl");
	assertContains("the reduced landing view shows the tap-to-listen prompt in that language", probeValue(landedByUrl, "statusText"), "Pindutin para makinig");
	assertEq("one tap starts the audio, exactly as a manual choice would", probeValue(landedByUrl, "audioIsPlaying"), "true");

	assertEq("the 'choose a different language' link reveals the full Channel List", probeValue(landedByUrl, "channelListRevealed"), "true");
	assertEq("revealing the list does not change the current Channel", probeValue(landedByUrl, "stillOnSameChannelAfterRevealing"), "true");
	assertEq("revealing the list does not stop playback", probeValue(landedByUrl, "stillPlayingAfterRevealing"), "true");

	removeContainers(`${TONE}-heard`, `${TONE}-other`);

	// --- the two failure states --------------------------------------------------
	//
	// They call for opposite responses — wait, or go and fix your phone — so a
	// page that shows one message for both sends people to the wrong remedy
	// during a service, when nobody can ask for help.

	// These two share one Chromium process: both use default launch options
	// and neither needs a shell-driven stack change before the other.
	const batch3 = await runProbe(
		{ name: "a Listener waits for a Channel that is not Live", args: [IDLE_CHANNEL] },
		{ name: "a Listener's phone loses the network", args: [OFFLINE_CHANNEL] },
	);

	console.log("\n== a Listener meets a Channel that is not Live");
	const waited = scenarioOutput(batch3, "a Listener waits for a Channel that is not Live");
	printDiagnostics(waited);

	assertContains("an idle Channel says the translation has not started", probeValue(waited, "notBroadcastingMessage"), "The translation has not started yet.");
	assertEq("a Listener is offered a way to try immediately", probeValue(waited, "retryOffered"), "true");

	// The numbers in the spec and the numbers in the page cannot drift apart.
	assertEq("the countdown runs 2, 4, 8, 15, and then holds at 15", probeValue(waited, "countdowns"), "2,4,8,15,15");
	assertEq("a manual retry resets the countdown to two seconds", probeValue(waited, "countdownAfterManualRetry"), "2");

	assertNotContains("the message appears in the Listener's language, not in English", probeValue(waited, "notBroadcastingMessageJa"), "The translation has not started");
	assertContains("the message is translated rather than left blank", probeValue(waited, "notBroadcastingMessageJa"), NOT_BROADCASTING_JA);

	console.log("\n== a Listener's own phone is offline");
	const offline = scenarioOutput(batch3, "a Listener's phone loses the network");
	printDiagnostics(offline);

	assertContains("a phone that cannot reach the server says so", probeValue(offline, "offlineMessage"), "This phone is not connected");
	// The two must never be merged into one "something went wrong".
	assertNotContains("the offline message is not the not-broadcasting message", probeValue(offline, "offlineMessage"), "The translation has not started");
	assertNotContains("the offline message appears in the Listener's language", probeValue(offline, "offlineMessageJa"), "This phone is not connected");
	assertContains("the offline message is translated rather than left blank", probeValue(offline, "offlineMessageJa"), PHONE_OFFLINE_JA);

	assertEq("a phone rejoining the network recovers with no tap", probeValue(offline, "recoveredWhenNetworkReturned"), "true");
	assertContains("a recovered phone is told the truth about the Channel", probeValue(offline, "notBroadcastingMessage"), "The translation has not started yet.");

	// --- an Interpreter starts and stops while a Listener waits ------------------
	//
	// Neither transition may need the Listener to touch anything. The probe
	// runs beside this script and says when it is waiting, so that the
	// publisher starts on the probe's readiness rather than on a guessed
	// number of seconds.
	console.log("\n== an Interpreter starts and stops while a Listener waits");

	const startStopProbe = runProbeInBackground("a Listener waits through an Interpreter starting and stopping", [STARTS_AND_STOPS_CHANNEL]);

	if (await startStopProbe.sawLine(/^waitingForInterpreter=true$/m, 90)) {
		startTone(`${TONE}-startstop`, STARTS_AND_STOPS_CHANNEL, 300);
		// Once the Listener is hearing it, the Interpreter drops. The
		// publisher is killed rather than asked to leave, which is the worse
		// of the two cases: the Channel is held until the session times out.
		if (await startStopProbe.sawLine(/^startedWithNoAction=true$/m, 120)) {
			removeContainers(`${TONE}-startstop`);
		}
	}

	const startedAndStopped = await startStopProbe.result;
	printDiagnostics(startedAndStopped);

	assertEq("an Interpreter starting moves a waiting page to playing, with no tap", probeValue(startedAndStopped, "startedWithNoAction"), "true");
	assertEq("an Interpreter stopping moves a playing page to 'not broadcasting'", probeValue(startedAndStopped, "stoppedWithNoAction"), "true");
	assertContains("a Listener is told the translation stopped, in plain words", probeValue(startedAndStopped, "messageAfterStopping"), "The translation has not started yet.");

	// --- a stale tap meets a browser that refuses to autoplay -----------------
	//
	// Every probe above runs with the autoplay check disabled
	// (test/browser/cdp.ts), because click() cannot earn real user
	// activation and most probes do not need it. This scenario is the
	// exception: it proves what happens on a real browser, where starting
	// audible playback from a background timer, with no gesture behind it,
	// is refused — not a bug in this page, a restriction every browser
	// enforces. The page has to say so, and one tap has to recover instantly.
	console.log("\n== a Listener's browser blocks autoplay, then one tap starts it");

	const staleTapProbe = runProbeInBackground("a Listener's browser refuses to autoplay when the Interpreter arrives", [STALE_TAP_CHANNEL]);

	if (await staleTapProbe.sawLine(/^waitingForInterpreter=true$/m, 90)) {
		startTone(`${TONE}-staletap`, STALE_TAP_CHANNEL, 60);
	}

	const staleTap = await staleTapProbe.result;
	removeContainers(`${TONE}-staletap`);
	printDiagnostics(staleTap);

	assertEq("a browser that refuses autoplay is told so, not left claiming it is playing", probeValue(staleTap, "stateWhenLive"), "blocked");
	assertEq("nothing is actually sounding while blocked", probeValue(staleTap, "playingWhenLive"), "false");
	assertEq("one tap on the offered button starts real playback, with no reconnect wait", probeValue(staleTap, "startedAfterTap"), "true");

	// --- the translations are complete ----------------------------------------
	//
	// A language missing a message must fail here rather than fall back
	// silently in front of an Interpreter who reads no English.
	console.log("\n== the translations");

	const translations = await runProbe({ name: "every interface language carries every message", args: [] }).then((out) =>
		scenarioOutput(out, "every interface language carries every message"),
	);

	assertEq("every interface language carries every message the pages can show", probeValue(translations, "missing"), "none");
	assertEq("the interface languages are the six the congregation reads", probeValue(translations, "languages"), INTERFACE_LANGUAGES);

	return summary("page-test") ? 0 : 1;
}

// cleanup() has to run whatever main() does — pass or fail, throw or return —
// exactly as bash's `trap cleanup EXIT` ran regardless of how the script
// left. Only after it has run does this process actually exit.
main()
	.catch((err) => {
		console.error(err);
		return 1;
	})
	.then(async (code) => {
		await cleanup();
		process.exit(code);
	});
