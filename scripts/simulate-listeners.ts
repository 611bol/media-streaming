// Concurrent-Listener simulator (issue #30).
//
// Opens many simulated Listeners against one Channel's AAC encoding, through
// the Listen origin, exactly where a phone reaches it. Each one does what a
// phone's LL-HLS player does on the network, and nothing else: no browser, no
// audio decode. So one ordinary computer can stand in for hundreds of phones.
//
// What one simulated Listener does, in order:
//   1. GET /hls/<channel>-aac/index.m3u8 (the master playlist; the server's
//      cookieCheck redirect is followed, as a browser follows it).
//   2. GET the variant playlist it names, and the initialisation segment.
//   3. Start a few parts behind the live edge, as a player holding
//      PART-HOLD-BACK does, and fetch those parts.
//   4. Loop: a blocking playlist reload (_HLS_msn/_HLS_part) for the next
//      part, then GET every part the playlist names that it has not fetched.
//
// What it reports is about the SERVER: did every request get a 2xx answer,
// and how long playlist reloads took. It never reports or stores anything
// about real Listeners. Its Listener count is the one it was given.
//
// Two ways to run it:
//   - test/stack.test.ts imports simulateListeners() for a small regression
//     check against the test stack.
//   - By hand, on site, at full scale. See docs/issues/load-test-listeners.md:
//
//       BUN_CONFIG_MAX_HTTP_REQUESTS=1024 bun scripts/simulate-listeners.ts \
//         --url http://192.168.1.10:8080 --listeners 100 --seconds 300

export interface LoadOptions {
	/** The Listen origin, e.g. http://192.168.1.10:8080. No trailing path. */
	base: string;
	/** A Channel id from channels.json, e.g. "mandarin". Its -aac encoding is played. */
	channel: string;
	/** How many simulated Listeners to run at once. */
	listeners: number;
	/** How long each Listener keeps listening, once started. */
	seconds: number;
	/** Listeners start spread evenly over this many seconds, as a congregation joins. */
	rampSeconds?: number;
	/** A request that takes longer than this counts as a failure. */
	requestTimeoutMs?: number;
	/** Called every few seconds with the totals so far, for a progress line. */
	onProgress?: (totals: Totals) => void;
}

export interface Failure {
	listener: number;
	kind: "master" | "playlist" | "init" | "part";
	/** The HTTP status, or null when no answer came back in time. */
	status: number | null;
	path: string;
}

export interface ListenerStats {
	playlists: number;
	media: number;
	bytes: number;
	/** Seconds from this Listener's own start to its own stop, ramp excluded. */
	activeSeconds: number;
}

export interface Totals {
	active: number;
	requests: number;
	failures: number;
	bytes: number;
}

export interface LoadReport {
	listeners: ListenerStats[];
	failures: Failure[];
	requests: number;
	bytes: number;
	/** Wall-clock seconds from the first start to the last stop. */
	elapsedSeconds: number;
	/** Blocking playlist reload times, in milliseconds. */
	playlistMs: { p50: number; p95: number; max: number };
}

// How many parts behind the live edge a Listener starts. MediaMTX sets
// PART-HOLD-BACK to about three part durations, and a player starts there.
const START_PARTS_BEHIND = 3;

class Stopped extends Error {}

export async function simulateListeners(options: LoadOptions): Promise<LoadReport> {
	const { base, channel, listeners, seconds } = options;
	const rampMs = (options.rampSeconds ?? 0) * 1000;
	const timeoutMs = options.requestTimeoutMs ?? 10_000;
	const master = new URL(`/hls/${channel}-aac/index.m3u8`, base).href;

	const stats: ListenerStats[] = Array.from({ length: listeners }, () => ({ playlists: 0, media: 0, bytes: 0, activeSeconds: 0 }));
	const failures: Failure[] = [];
	const playlistMs: number[] = [];
	const totals: Totals = { active: 0, requests: 0, failures: 0, bytes: 0 };

	const started = Date.now();
	const progress = options.onProgress
		? setInterval(() => options.onProgress?.({ ...totals, failures: failures.length }), 5000)
		: null;

	async function runListener(index: number): Promise<void> {
		if (rampMs > 0 && listeners > 1) await sleep((rampMs * index) / (listeners - 1));
		const startedAt = Date.now();
		const stopAt = startedAt + seconds * 1000;
		const me = stats[index];
		totals.active++;

		// One GET. Resolves the response body as text (playlists) or drains
		// it (media). A non-2xx or no answer is recorded and stops this
		// Listener, as a real player would show an error and stop.
		async function get(kind: Failure["kind"], url: string, asText: boolean): Promise<{ url: string; text: string }> {
			const remaining = stopAt - Date.now();
			if (remaining <= 0) throw new Stopped();
			const controller = new AbortController();
			// A request cut off by the end of the run is not a server failure.
			const stopTimer = setTimeout(() => controller.abort("stop"), remaining);
			const failTimer = setTimeout(() => controller.abort("timeout"), timeoutMs);
			totals.requests++;
			try {
				const res = await fetch(url, { signal: controller.signal });
				const body = asText ? await res.text() : new Uint8Array(await res.arrayBuffer());
				const size = typeof body === "string" ? body.length : body.byteLength;
				me.bytes += size;
				totals.bytes += size;
				if (!res.ok) {
					failures.push({ listener: index, kind, status: res.status, path: pathOf(url) });
					throw new Stopped();
				}
				return { url: res.url, text: typeof body === "string" ? body : "" };
			} catch (error) {
				if (error instanceof Stopped) throw error;
				if (controller.signal.reason === "stop") throw new Stopped();
				failures.push({ listener: index, kind, status: null, path: pathOf(url) });
				throw new Stopped();
			} finally {
				clearTimeout(stopTimer);
				clearTimeout(failTimer);
			}
		}

		try {
			const masterRes = await get("master", master, true);
			me.playlists++;
			const variantLine = uriLines(masterRes.text).pop();
			if (!variantLine) {
				failures.push({ listener: index, kind: "master", status: 200, path: "no variant in master playlist" });
				return;
			}
			const variantUrl = new URL(variantLine, masterRes.url);

			let playlist = parsePlaylist((await get("playlist", variantUrl.href, true)).text, variantUrl);
			me.playlists++;
			if (playlist.init) {
				await get("init", playlist.init, false);
				me.media++;
			}

			const fetched = new Set<string>();
			// Mark everything older than the start point as already played.
			for (const part of playlist.parts.slice(0, -START_PARTS_BEHIND)) fetched.add(pathOf(part));

			for (;;) {
				for (const part of playlist.parts) {
					const key = pathOf(part);
					if (fetched.has(key)) continue;
					fetched.add(key);
					await get("part", part, false);
					me.media++;
				}
				const reload = new URL(variantUrl);
				reload.searchParams.set("_HLS_msn", String(playlist.nextMsn));
				reload.searchParams.set("_HLS_part", String(playlist.nextPart));
				const before = Date.now();
				playlist = parsePlaylist((await get("playlist", reload.href, true)).text, variantUrl);
				playlistMs.push(Date.now() - before);
				me.playlists++;
			}
		} catch (error) {
			if (!(error instanceof Stopped)) throw error;
		} finally {
			totals.active--;
			me.activeSeconds = (Date.now() - startedAt) / 1000;
		}
	}

	try {
		await Promise.all(Array.from({ length: listeners }, (_, i) => runListener(i)));
	} finally {
		if (progress) clearInterval(progress);
	}

	playlistMs.sort((a, b) => a - b);
	return {
		listeners: stats,
		failures,
		requests: totals.requests,
		bytes: totals.bytes,
		elapsedSeconds: (Date.now() - started) / 1000,
		playlistMs: {
			p50: percentile(playlistMs, 0.5),
			p95: percentile(playlistMs, 0.95),
			max: playlistMs.at(-1) ?? 0,
		},
	};
}

// The traffic a run measured, in kbit/s. All Listeners together is every
// byte over the whole run. Per Listener is the mean of each Listener's own
// bytes over its own listening time: dividing by the whole run would count a
// Listener that joined late in the ramp as idle before it joined.
export function traffic(report: LoadReport): { allKbps: number; perListenerKbps: number } {
	const kbps = (bytes: number, seconds: number): number => (seconds > 0 ? (bytes * 8) / 1000 / seconds : 0);
	const each = report.listeners.map((l) => kbps(l.bytes, l.activeSeconds));
	return {
		allKbps: kbps(report.bytes, report.elapsedSeconds),
		perListenerKbps: each.length > 0 ? each.reduce((a, b) => a + b, 0) / each.length : 0,
	};
}

interface Playlist {
	init: string | null;
	/** Every EXT-X-PART URI, oldest first, as absolute URLs. */
	parts: string[];
	/** The media sequence number and part index of the next part to wait for. */
	nextMsn: number;
	nextPart: number;
}

// Reads the parts of an LL-HLS media playlist that a player needs to keep
// up: the parts, and where the next part will be. Full segments are not
// fetched: at the live edge a player fetches parts, and a segment is the
// same audio again.
function parsePlaylist(text: string, base: URL): Playlist {
	let mediaSequence = 0;
	let segments = 0;
	let partsSinceSegment = 0;
	let init: string | null = null;
	const parts: string[] = [];
	const lines = text.split("\n").map((l) => l.trim());
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) mediaSequence = Number(line.split(":")[1]);
		else if (line.startsWith("#EXT-X-MAP:")) init = attribute(line, "URI", base);
		else if (line.startsWith("#EXT-X-PART:")) {
			const uri = attribute(line, "URI", base);
			if (uri) parts.push(uri);
			partsSinceSegment++;
		} else if (line.startsWith("#EXTINF:")) {
			segments++;
			partsSinceSegment = 0;
		}
	}
	return { init, parts, nextMsn: mediaSequence + segments, nextPart: partsSinceSegment };
}

function attribute(line: string, name: string, base: URL): string | null {
	const match = line.match(new RegExp(`${name}="([^"]*)"`));
	return match ? new URL(match[1], base).href : null;
}

function uriLines(text: string): string[] {
	return text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("#"));
}

// The path alone. The session query changes for every Listener, and the
// path is what a maintainer needs in a failure report.
function pathOf(url: string): string {
	return new URL(url).pathname;
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- command line -----------------------------------------------------------

function parseArgs(argv: string[]): LoadOptions {
	const value = (name: string): string | undefined => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const url = value("url");
	const listeners = Number(value("listeners"));
	if (!url || !Number.isInteger(listeners) || listeners < 1) {
		console.error(
			"usage: bun scripts/simulate-listeners.ts --url http://<server-lan-ip>:8080 --listeners <n>\n" +
				"         [--channel mandarin] [--seconds 300] [--ramp 30] [--json]",
		);
		process.exit(2);
	}
	return {
		base: url,
		channel: value("channel") ?? "mandarin",
		listeners,
		seconds: Number(value("seconds") ?? 300),
		rampSeconds: Number(value("ramp") ?? 30),
	};
}

if (import.meta.main) {
	const options = parseArgs(process.argv.slice(2));
	const json = process.argv.includes("--json");
	console.error(
		`simulating ${options.listeners} Listeners on ${options.channel}-aac at ${options.base} ` +
			`for ${options.seconds}s each, starting over ${options.rampSeconds}s`,
	);
	const report = await simulateListeners({
		...options,
		onProgress: (t) =>
			console.error(
				`  ${new Date().toISOString()}  active ${t.active}  requests ${t.requests}  failures ${t.failures}`,
			),
	});
	if (json) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		const { allKbps, perListenerKbps } = traffic(report);
		const starved = report.listeners.filter((l) => l.media < 2).length;
		console.log(`Listeners:            ${report.listeners.length}`);
		console.log(`elapsed:              ${report.elapsedSeconds.toFixed(1)} s`);
		console.log(`requests:             ${report.requests}`);
		console.log(`failures:             ${report.failures.length}`);
		console.log(`Listeners with no audio: ${starved}`);
		console.log(`traffic, all Listeners: ${allKbps.toFixed(0)} kbit/s`);
		console.log(`traffic, per Listener:  ${perListenerKbps.toFixed(1)} kbit/s`);
		console.log(
			`playlist reload ms:   p50 ${report.playlistMs.p50}  p95 ${report.playlistMs.p95}  max ${report.playlistMs.max}`,
		);
		for (const f of report.failures.slice(0, 20)) {
			console.log(`  failure: Listener ${f.listener} ${f.kind} ${f.status ?? "no answer"} ${f.path}`);
		}
		if (report.failures.length > 20) console.log(`  ... and ${report.failures.length - 20} more`);
	}
	process.exit(report.failures.length === 0 ? 0 : 1);
}
