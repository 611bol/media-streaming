// The things a probe can do in a browser, named after what a person would do.
//
//   bun probes.ts "<probe>" [argument ...] [-- "<probe>" [argument ...] ...]
//
// A probe opens a page against the running stack, does what its name says, and
// prints what it observed as `key=value` lines. test/page-test.ts reads those
// lines and asserts on them with the same assert* helpers every other script
// in this suite uses (test/assert.ts). The assertion vocabulary stays out of
// this file; only the seeing happens here.
//
// A probe reaches for the page the way a person does — the controls, the words
// on the screen, whether a button can be pressed. It must not reach into the
// peer connection, the constraint object, or any function the page defines, so
// that the page's structure stays free to change without a test changing.
//
// A probe prints nothing but `key=value` on stdout, plus one `# scenario: NAME`
// marker line ahead of each scenario's own lines. Anything a person needs to
// read about a failure goes to stderr, so a failing probe explains itself
// without corrupting the values test/page-test.ts is parsing.
//
// One invocation can run several scenarios in one browser process, one launch,
// separated by a literal `--`. Each still gets its own isolated page
// (browser.newPage(), in cdp.ts) — cookies, localStorage, and in-page state
// never leak from one scenario to the next, only the browser process itself is
// shared. This is what test/page-test.ts's runProbe uses to boot far fewer
// Chromium instances: grouping is safe only when every scenario in one call
// shares the same launch flags and needs no shell-driven stack change between
// it and the next (see test/page-test.ts's own comment on the rule). A
// scenario that throws stops the rest of its batch — the ones after it never
// run — and main() says which one failed.

import { launch, sleep, type Browser, type Page } from "./cdp";

type Probe = ((browser: Browser, args: string[]) => Promise<void>) & {
	launchOptions?: { autoplayPolicy: string };
};

// The origins as they are reached from inside the private compose network,
// which is where this probe runs — the same way test/stack-test.sh reaches
// `mediamtx` by service name. Nothing is published to the host for this.
const LISTEN = process.env.LISTEN_ORIGIN ?? "http://caddy:8080";
const BROADCAST = process.env.BROADCAST_ORIGIN ?? "https://caddy:8443";

// A Channel's playlist appears a little after its publisher is accepted, and
// lingers after one drops, so every wait below is generous. These are the same
// windows test/stack-test.sh polls over.
const PLAYLIST_APPEARS = 60000;
const PLAYLIST_GOES = 120000;

// Print one observation. Newlines would break the parsing, so a value
// carrying any is folded onto one line.
function report(key: string, value: unknown): void {
	process.stdout.write(`${key}=${String(value).replace(/\s+/g, " ").trim()}\n`);
}

// The marker main() prints ahead of each scenario's own `key=value` lines, so
// that two scenarios reporting the same key in one batched invocation are
// never ambiguous: test/page-test.ts's scenarioOutput splits the combined
// output on this exact line before reading any key from it.
function scenarioMarker(name: string): string {
	return `# scenario: ${name}`;
}

// Ask the page itself whether a Channel is answering. The fetch runs in the
// page, on the page's own origin, which is how the page learns it too.
//
// `want` is what the answer has to be for this to resolve true, so that a wait
// for a Channel to stop is expressed as a promise that resolves true, and not
// as a negated promise — a promise is an object, and negating one is always
// false, which waits forever for a reason nothing in the output explains.
function playlistAnswers(path: string, want = true): string {
	return `fetch(${JSON.stringify(path)}, { cache: 'no-store' })
	  .then(r => r.ok ? r.text() : '')
	  .then(t => t.includes('#EXTM3U') === ${want})
	  .catch(() => false)`;
}

// What the page is telling the Interpreter right now: the message it shows,
// and the note under it. This is the part of the page that answers "what is
// happening", so it is what an assertion about a message should read.
const MESSAGE = "document.querySelector('#status').textContent + ' ' + document.querySelector('#note').textContent";

// The values of a dropdown's options, in order, as one comma-separated string.
function optionValues(selector: string): string {
	return `Array.from(document.querySelectorAll(${JSON.stringify(selector)} + ' option'))
	  .map(o => o.value).join(',')`;
}

// The Listen Page, open and filled from the Channel List. Waiting for the
// Channels to appear rather than for a guessed number of seconds is the same
// rule every other wait in this suite follows.
async function openListenPage(browser: Browser): Promise<Page> {
	const page = await browser.newPage();
	await page.open(LISTEN + "/");
	await page.waitFor("document.querySelectorAll('#channels button').length > 0", 30000, "the Channel List to be rendered");
	return page;
}

// Tap a Channel, exactly as a Listener does.
function tapChannel(page: Page, channel: string): Promise<void> {
	return page.click(`#channels button[data-channel="${channel}"]`);
}

// What the page is telling the Listener right now.
const LISTEN_MESSAGE = "document.querySelector('#status').textContent";

// Audio that is actually playing, as a person would judge it: the player is not
// paused, it has data, and its position is moving. A player that is attached
// and stalled fails this, which is the failure worth catching.
async function audioIsPlaying(page: Page, timeoutMs: number): Promise<boolean> {
	await page.waitFor(
		`(() => { const a = document.querySelector('#player');
		  return !a.paused && a.readyState >= 3 && a.currentTime > 0; })()`,
		timeoutMs,
		"the audio to be playing",
	);
	const first = await page.evaluate("document.querySelector('#player').currentTime");
	await sleep(1500);
	const second = await page.evaluate("document.querySelector('#player').currentTime");
	return second > first;
}

// The lengths of the successive waits the page counts down, read from the
// numbers the Listener is reading. A new wait is recognised by the countdown
// jumping upwards, so that two waits of the same length are still two waits.
async function waitsCountedDown(page: Page, howMany: number, timeoutMs: number): Promise<number[]> {
	const seen: number[] = [];
	const deadline = Date.now() + timeoutMs;
	let previous: number | null = null;

	while (seen.length < howMany && Date.now() < deadline) {
		const countdown = await page.evaluate(
			`(() => { const c = document.querySelector('#countdown');
			  return { delay: c.getAttribute('data-delay'), remaining: c.getAttribute('data-remaining') }; })()`,
		);
		const remaining = Number(countdown.remaining);
		if (countdown.delay !== null && !Number.isNaN(remaining)) {
			if (previous === null || remaining > previous) seen.push(Number(countdown.delay));
			previous = remaining;
		}
		await sleep(150);
	}
	return seen;
}

async function openBroadcastPage(browser: Browser): Promise<Page> {
	const page = await browser.newPage();
	await page.open(BROADCAST + "/");
	// The page asks for a microphone as it loads, and fills its dropdowns from
	// the Channel List and from the machine's devices. Wait for the controls to
	// be populated rather than for a guessed number of seconds.
	await page.waitFor("document.querySelectorAll('#channel option').length > 0", 30000, "the Channel dropdown to be filled");
	return page;
}

const probes: Record<string, Probe> = {
	// A Listener opens the Listen Page and reads it, before touching anything.
	// Plain HTTP, per ADR 0002.
	"a Listener opens the Listen Page": async (browser) => {
		const page = await openListenPage(browser);
		report("title", await page.evaluate("document.title"));
		report("text", await page.text());

		// The Channels the page offers, and the words it offers them in. Both
		// come from the hand-authored Channel List and from nowhere else.
		report(
			"channels",
			await page.evaluate(`Array.from(document.querySelectorAll('#channels button')).map(b => b.dataset.channel).join(',')`),
		);
		report(
			"channelLabels",
			await page.evaluate(`Array.from(document.querySelectorAll('#channels button')).map(b => b.textContent.trim()).join(' | ')`),
		);

		// The page must make no sound until a Channel is chosen. Somebody opening
		// it during prayer must not broadcast into the room, so the player has no
		// source at all rather than a source it happens not to be playing.
		report(
			"silentBeforeAnyChoice",
			await page.evaluate(
				`(() => { const a = document.querySelector('#player');
				  return a.paused && !a.currentSrc && !a.getAttribute('src'); })()`,
			),
		);

		// The page asks the server nothing about which Channels exist. It reads
		// the Channel List, and everything else it fetches is its own assets.
		report("asked", page.requests().join(" "));
	},

	// A stale or mistyped link must not become a dead page. Falling back to the
	// ordinary idle list, with no error, is what makes an outdated QR code
	// harmless rather than a fault somebody has to explain.
	"a Listener opens the Listen Page with an unrecognised Channel named in the address": async (browser) => {
		const page = await browser.newPage();
		await page.open(`${LISTEN}/?channel=does-not-exist`);
		await page.waitFor("document.querySelectorAll('#channels button').length > 0", 30000, "the Channel List to be rendered");

		report("channelListShown", await page.evaluate("!document.querySelector('#channelListSection').hidden"));
		report("phase", await page.evaluate("document.querySelector('#status').dataset.state"));
		report("statusText", await page.evaluate(LISTEN_MESSAGE));
	},

	// The whole point of the page: a Listener taps their language and hears the
	// translation. Both Channels named are Live before this probe starts.
	"a Listener picks a Channel and hears it": async (browser, [channel, other]) => {
		const page = await openListenPage(browser);
		await tapChannel(page, channel);

		report("audioIsPlaying", await audioIsPlaying(page, PLAYLIST_APPEARS));
		report("saysListening", await page.evaluate(LISTEN_MESSAGE));

		// Choosing a Channel is choosing a language, which is the whole point of
		// this page for a Listener who reads nothing else.
		report("pageLanguage", await page.evaluate("document.documentElement.lang"));

		// The address always names the current Channel, so it can be re-shared or
		// bookmarked — written with replaceState, so switching Channel a few
		// times must not grow the browser's history.
		report("urlAfterChoosing", await page.evaluate("location.search"));
		const historyBeforeChange = await page.evaluate("history.length");

		// A marker that a reload would destroy. Changing Channel must switch the
		// audio without one.
		await page.evaluate("window.__sameVisit = true");
		await tapChannel(page, other);
		report("audioIsPlayingAfterChange", await audioIsPlaying(page, PLAYLIST_APPEARS));
		report("sameVisitAfterChange", await page.evaluate("window.__sameVisit === true"));
		report("urlAfterChangingChannel", await page.evaluate("location.search"));
		report("historyLengthUnchangedAfterChange", (await page.evaluate("history.length")) === historyBeforeChange);

		// An explicit language choice is respected from then on, rather than
		// being overwritten the next time the Listener changes Channel.
		await page.choose("#language", "ja");
		await tapChannel(page, channel);
		await audioIsPlaying(page, PLAYLIST_APPEARS);
		report("languageAfterChangingChannel", await page.evaluate("document.documentElement.lang"));

		// WHICH encoding was played. A media element driven through a player
		// library reports a `blob:` source, so what the page really read is
		// visible in what it asked the network for and nowhere else.
		const asked = page.requests();
		report(
			"playedEncodings",
			asked
				.filter((url) => url.includes("index.m3u8"))
				.map((url) => new URL(url).pathname)
				.filter((path, at, all) => all.indexOf(path) === at)
				.join(" "),
		);
		// Segments, as opposed to the playlist the page polls for liveness. A
		// segment fetched from a Channel's own path would mean a Listener was
		// served Opus, which no device in the building is asked to decode.
		const segmentPaths = asked
			.filter((url) => /\.(mp4|m4s|ts)(\?|$)/.test(url))
			.map((url) => new URL(url).pathname.split("/").slice(0, 3).join("/"))
			.filter((path, at, all) => all.indexOf(path) === at);
		report("segmentsFetched", segmentPaths.join(" "));
		report("opusSegmentsFetched", segmentPaths.some((path) => path === `/hls/${channel}` || path === `/hls/${other}`));
	},

	// canPlayType() answers "", "maybe", or "probably", and only "probably" is
	// the platform actually claiming a native HLS demuxer — Safari's genuine
	// answer. "maybe" is a hedge some real browsers give for this MIME type,
	// and a browser that answers it can no more parse a raw .m3u8 file than
	// one that answers "". This probe forces exactly that ambiguous answer,
	// rather than trusting whatever test/browser/cdp.ts's own Chromium build
	// happens to say today, so the regression is caught regardless of which
	// browser version runs this suite.
	"a Listener's browser hedges on native HLS support": async (browser, [channel]) => {
		const page = await openListenPage(browser);
		await page.evaluate(`(() => {
		  const real = HTMLMediaElement.prototype.canPlayType;
		  HTMLMediaElement.prototype.canPlayType = function (type) {
		    return type === "application/vnd.apple.mpegurl" ? "maybe" : real.call(this, type);
		  };
		})()`);

		await tapChannel(page, channel);
		report("audioIsPlaying", await audioIsPlaying(page, PLAYLIST_APPEARS));
		report("wentThroughLibrary", await page.evaluate("typeof window.Hls === 'function'"));
	},

	// hls.js needs MediaSource, which iOS Safari has never shipped — confirmed
	// on a real iOS 16 device: no MediaSource, no ManagedMediaSource,
	// Hls.isSupported() false. Combined with the "maybe" hedge above, this is
	// the exact failure a real Listener hit: attach() took the hls.js branch,
	// hls.js could not run, and nothing was left to fall back to (see issue
	// #25). This probe removes both globals the way iOS Safari's own
	// environment already does, so the regression is caught without needing
	// an iPhone.
	//
	// This test browser cannot actually decode a raw .m3u8 through native
	// <audio src> the way Safari genuinely can — Chromium has no HLS demuxer
	// at all, hedge or no hedge. So this probe does not assert audible
	// playback (only real Safari hardware can prove that; see issue #25's
	// own real-device confirmation). What it proves instead is the bug's
	// exact broken invariant is gone: previously `src` stayed unset forever
	// while the element falsely reported "playing". Here, the fallback sets
	// `src` to the playlist and the element genuinely attempts to load it,
	// which this probe can observe from outside the page either way.
	"a Listener's browser hedges and has no MediaSource, like iOS Safari": async (browser, [channel]) => {
		const page = await openListenPage(browser);
		await page.evaluate(`(() => {
		  const real = HTMLMediaElement.prototype.canPlayType;
		  HTMLMediaElement.prototype.canPlayType = function (type) {
		    return type === "application/vnd.apple.mpegurl" ? "maybe" : real.call(this, type);
		  };
		  delete window.MediaSource;
		  delete window.ManagedMediaSource;
		})()`);

		await tapChannel(page, channel);

		// The fallback is native src, not a player library that cannot run
		// here — and a genuine attempt was made, not the old bug's silent
		// nothing: networkState leaves NETWORK_EMPTY (0) once the element has
		// something to load, whether or not this browser can actually decode
		// it.
		await page.waitFor(
			"document.querySelector('#player').networkState !== 0",
			PLAYLIST_APPEARS,
			"the element to attempt loading the native fallback source",
		);
		report("srcIsPlaylist", await page.evaluate("document.querySelector('#player').src.includes('.m3u8')"));
		report("genuineLoadAttempted", await page.evaluate("document.querySelector('#player').networkState !== 0"));
	},

	// A Listener taps a Channel nobody is broadcasting on. This is the ordinary
	// case of arriving before the Interpreter, and the page must say so and keep
	// trying rather than look broken.
	"a Listener waits for a Channel that is not Live": async (browser, [channel]) => {
		const page = await openListenPage(browser);
		await page.choose("#language", "en");
		await tapChannel(page, channel);

		await page.waitFor(
			"document.querySelector('#status').dataset.state === 'notBroadcasting'",
			30000,
			"the page to say the translation has not started",
		);
		report("notBroadcastingMessage", await page.evaluate(LISTEN_MESSAGE));
		report("retryOffered", await page.evaluate("document.querySelector('#retry').hidden === false"));

		// The schedule, read from the numbers the Listener is reading: 2, 4, 8,
		// 15, and then 15 for as long as the page is open.
		const waits = await waitsCountedDown(page, 5, 90000);
		report("countdowns", waits.join(","));

		// A tap means somebody is watching and expects the next attempt to be
		// prompt, so a manual retry resets the schedule to its shortest wait.
		await page.click("#retry");
		await page.waitFor("document.querySelector('#countdown').dataset.delay === '2'", 20000, "a manual retry to reset the countdown");
		report("countdownAfterManualRetry", "2");

		// The same message in the Listener's own language. A Listener who reads
		// no English needs the moments when something is wrong most of all.
		await page.choose("#language", "ja");
		report("notBroadcastingMessageJa", await page.evaluate(LISTEN_MESSAGE));
	},

	// The other failure, which calls for the opposite response: the phone itself
	// is off the network, and no amount of retrying the server will help.
	"a Listener's phone loses the network": async (browser, [channel]) => {
		const page = await openListenPage(browser);
		await page.choose("#language", "en");

		await page.setOffline(true);
		await tapChannel(page, channel);
		await page.waitFor("document.querySelector('#status').dataset.state === 'offline'", 30000, "the page to say this phone is offline");
		report("offlineMessage", await page.evaluate(LISTEN_MESSAGE));

		await page.choose("#language", "ja");
		report("offlineMessageJa", await page.evaluate(LISTEN_MESSAGE));
		await page.choose("#language", "en");

		// Rejoining the network must recover on its own. The Channel here is
		// idle, so the page moves to the other failure and keeps trying.
		await page.setOffline(false);
		await page.waitFor(
			"document.querySelector('#status').dataset.state === 'notBroadcasting'",
			60000,
			"the page to recover on its own once the network returns",
		);
		report("recoveredWhenNetworkReturned", "true");
		report("notBroadcastingMessage", await page.evaluate(LISTEN_MESSAGE));
	},

	// A Listener waiting when the Interpreter starts, and still there when they
	// stop. Both transitions happen with nobody touching the phone. The shell
	// starts and stops the publisher around this probe, which says when it is
	// waiting so the shell does not have to guess.
	"a Listener waits through an Interpreter starting and stopping": async (browser, [channel]) => {
		const page = await openListenPage(browser);
		await page.choose("#language", "en");
		await tapChannel(page, channel);

		await page.waitFor(
			"document.querySelector('#status').dataset.state === 'notBroadcasting'",
			30000,
			"the page to say the translation has not started",
		);
		report("waitingForInterpreter", "true");

		await audioIsPlaying(page, PLAYLIST_APPEARS + PLAYLIST_GOES);
		report("startedWithNoAction", "true");

		await page.waitFor(
			"document.querySelector('#status').dataset.state === 'notBroadcasting'",
			PLAYLIST_GOES,
			"the page to say the translation stopped",
		);
		report("stoppedWithNoAction", "true");
		report("messageAfterStopping", await page.evaluate(LISTEN_MESSAGE));
	},

	// An Interpreter opens the Broadcast Page and reads it. HTTPS with a
	// certificate the browser is told to accept, because getUserMedia exists
	// only in a secure context.
	"an Interpreter opens the Broadcast Page": async (browser) => {
		const page = await browser.newPage();
		await page.open(BROADCAST + "/");
		report("title", await page.evaluate("document.title"));
		report("text", await page.text());
		// The page cannot ask for a microphone outside a secure context, so a
		// failure here is worth naming before it becomes a puzzle about
		// getUserMedia.
		report("secureContext", await page.evaluate("window.isSecureContext"));
	},

	// The controls an Interpreter is offered before they press anything.
	"an Interpreter looks at the controls": async (browser) => {
		const page = await openBroadcastPage(browser);
		report("channels", await page.evaluate(optionValues("#channel")));
		report("inputCount", await page.evaluate("document.querySelectorAll('#input option').length"));
		report(
			"inputLabels",
			await page.evaluate(`Array.from(document.querySelectorAll('#input option')).map(o => o.textContent).join(' | ')`),
		);
		report("languages", await page.evaluate(optionValues("#language")));
		// The level meter must be running and reading the captured audio, so an
		// Interpreter can confirm the input is receiving sound before going
		// Live.
		//
		// What is asserted is that the meter keeps reading, not that its reading
		// is above zero. The headless browser's fake capture device does not
		// sustain audio between DevTools calls — a graph built inside one call
		// hears the tone, and hears silence the moment that call returns — so a
		// reading above zero is not observable here for reasons that have
		// nothing to do with this page. A meter that stops reading is
		// observable, and that is the failure this catches: the meter reading a
		// steady zero because its graph died is exactly what makes a live input
		// look dead.
		await page.evaluate("document.querySelector('#level').setAttribute('data-level', 'not read yet')");
		await page.waitFor(
			"/^[0-9]+$/.test(document.querySelector('#level').getAttribute('data-level'))",
			20000,
			"the level meter to take a fresh reading of the input",
		);
		report("levelIsRead", "true");
		report("goLiveDisabled", await page.evaluate("document.querySelector('#golive').disabled"));
	},

	// An Interpreter picks a free Channel, goes Live, and stops. This is the
	// whole point of the page, observed the way a Listener observes it: the
	// Channel's playlist starts answering, and then stops.
	"an Interpreter goes Live and then stops": async (browser, [channel]) => {
		const page = await openBroadcastPage(browser);
		await page.choose("#channel", channel);
		await page.waitFor("document.querySelector('#golive').disabled === false", 30000, "the go-live button to be enabled on a free Channel");

		await page.click("#golive");
		await page.waitFor(
			"document.querySelector('#golive').hidden === true && document.querySelector('#stop').hidden === false",
			30000,
			"the page to show that the Interpreter is Live",
		);
		report("saysLive", await page.evaluate(MESSAGE));

		await page.waitFor(playlistAnswers(`/hls/${channel}/index.m3u8`), PLAYLIST_APPEARS);
		report("channelWentLive", "true");

		// The transcode is started by the Interpreter going Live, so it must
		// fire for a browser publisher and not only for the ffmpeg test tone.
		await page.waitFor(playlistAnswers(`/hls/${channel}-aac/index.m3u8`), PLAYLIST_APPEARS);
		report("aacEncodingAppeared", "true");

		await page.click("#stop");
		await page.waitFor("document.querySelector('#golive').hidden === false", 30000, "the page to show that the Interpreter has stopped");

		await page.waitFor(playlistAnswers(`/hls/${channel}/index.m3u8`, false), PLAYLIST_GOES, "the Channel's playlist to stop answering");
		report("channelStopped", "true");
	},

	// An Interpreter selects a Channel somebody else is already broadcasting
	// on. The Channel is occupied by a publisher this probe does not control,
	// which stops on its own; the page must notice both without a reload.
	"an Interpreter meets an occupied Channel": async (browser, [channel]) => {
		const page = await openBroadcastPage(browser);
		await page.choose("#language", "en");
		await page.choose("#channel", channel);

		await page.waitFor("document.querySelector('#golive').disabled === true", 30000, "the go-live button to be disabled on an occupied Channel");
		report("goLiveDisabledWhenOccupied", "true");
		report("occupiedMessageEn", await page.evaluate(MESSAGE));

		// The same message, in an Interpreter's own language. This is the one
		// message on this page an Interpreter is guaranteed to meet at a bad
		// moment.
		await page.choose("#language", "ja");
		await page.waitFor("document.querySelector('#golive').disabled === true", 10000, "the Channel to still be occupied after changing language");
		report("occupiedMessageJa", await page.evaluate(MESSAGE));

		// Nothing on this page may end somebody else's session.
		report(
			"controlsWhileOccupied",
			await page.evaluate(`Array.from(document.querySelectorAll('button')).map(b => b.id || b.textContent).join(' | ')`),
		);

		// The other publisher stops on its own. The page must clear without a
		// reload and without the Interpreter doing anything.
		await page.waitFor(
			"document.querySelector('#golive').disabled === false",
			PLAYLIST_GOES,
			"the occupied state to clear on its own once the other publisher stops",
		);
		report("occupiedStateCleared", "true");
		report("clearedMessage", await page.evaluate(MESSAGE));
	},

	// An Interpreter comes back to a machine they have used before. A desk that
	// is always the Mandarin desk must not need setting up every week.
	"an Interpreter returns to the page they used last": async (browser, [channel, language]) => {
		const first = await openBroadcastPage(browser);
		await first.choose("#channel", channel);
		await first.choose("#language", language);
		// The choice is written as it is made, so give the page the moment it
		// needs before the page goes away.
		await first.waitFor(`document.querySelector('#channel').value === ${JSON.stringify(channel)}`, 10000);
		await first.close();

		const second = await openBroadcastPage(browser);
		report("rememberedChannel", await second.evaluate("document.querySelector('#channel').value"));
		report("rememberedLanguage", await second.evaluate("document.querySelector('#language').value"));
	},

	// The Channel is chosen with click() — an untrusted event, earning no real
	// activation at all — rather than tap(), and this is the one probe that
	// runs at the browser's real, strict autoplay policy (see main(), below).
	// Measured: a genuinely trusted tap earns Chromium's sticky, page-lifetime
	// activation, which the ask()/attach() retry loop later spends without
	// trouble, so that case never reproduces what a real phone does. What
	// every browser actually refuses, no matter how activation is earned, is
	// a play() call from a background timer with no activation behind it at
	// all — the retry loop's own call, every single time — so that is the
	// condition this probe forces the real browser engine to refuse.
	//
	// The page must not claim "now listening" over silence when that happens.
	// It has to say so, and one real tap (tap(), below) has to start audio
	// immediately — the stream was already loaded in the background, so
	// nothing here waits out a reconnect.
	"a Listener's browser refuses to autoplay when the Interpreter arrives": async (browser, [channel]) => {
		const page = await openListenPage(browser);
		await page.choose("#language", "en");
		await tapChannel(page, channel);

		await page.waitFor(
			"document.querySelector('#status').dataset.state === 'notBroadcasting'",
			30000,
			"the page to say the translation has not started",
		);
		report("waitingForInterpreter", "true");

		await page.waitFor(
			"document.querySelector('#status').dataset.state !== 'notBroadcasting'",
			PLAYLIST_APPEARS,
			"the page to notice the Channel went Live",
		);

		report("stateWhenLive", await page.evaluate("document.querySelector('#status').dataset.state"));
		report("playingWhenLive", await page.evaluate("!document.querySelector('#player').paused"));

		await page.tap("#tapToListen");
		const started = await audioIsPlaying(page, 10000);
		report("startedAfterTap", started);
	},

	// A Channel already named in the address (a link, or a QR code built from
	// one) is treated as if it had been tapped, except the full Channel List is
	// skipped: a Listener who followed a link meets one prompt in their own
	// language, not five other scripts first. This is the same real, strict
	// autoplay policy as the probe above, and for the same reason: only under
	// it does a play() call with no gesture behind it end up "blocked" the way
	// a real phone's browser does.
	"a Listener opens the Listen Page with a Channel named in the address": async (browser, [channel]) => {
		const page = await browser.newPage();
		await page.open(`${LISTEN}/?channel=${channel}`);

		await page.waitFor(
			"document.querySelector('#channelListSection').hidden === true",
			30000,
			"the full Channel List to be skipped",
		);
		report("channelListHidden", "true");
		// The address reflects the Channel on this path too, not only a tap from
		// the full list — chooseChannel() is the one shared code path for both.
		report("urlAfterLanding", await page.evaluate("location.search"));
		report("pageLanguage", await page.evaluate("document.documentElement.lang"));

		await page.waitFor(
			"document.querySelector('#status').dataset.state === 'blocked'",
			PLAYLIST_APPEARS,
			"the page to reach the 'tap to listen' prompt",
		);
		report("statusText", await page.evaluate(LISTEN_MESSAGE));

		// One real tap, exactly as a Listener arriving by link would give it.
		await page.tap("#tapToListen");
		report("audioIsPlaying", await audioIsPlaying(page, 10000));

		// The escape hatch: revealing the list must not touch the Channel or its
		// playback, so a Listener who followed the wrong link is never stuck.
		await page.click("#chooseDifferent");
		report("channelListRevealed", await page.evaluate("!document.querySelector('#channelListSection').hidden"));
		report("stillOnSameChannelAfterRevealing", await page.evaluate(`document.querySelector('#channels button[data-channel="${channel}"]').getAttribute('aria-pressed')`));
		report("stillPlayingAfterRevealing", await audioIsPlaying(page, 5000));
	},

	// A half-translated language reaching a service is a failure an Interpreter
	// meets alone, in the one moment they are already blocked. Read the
	// translation table itself and name what is missing.
	"every interface language carries every message": async (browser) => {
		const page = await browser.newPage();
		await page.open(BROADCAST + "/");
		const missing = await page.evaluate(`
		  fetch('/shared/messages.json', { cache: 'no-store' })
		    .then(r => r.json())
		    .then(table => {
		      const languages = Object.keys(table);
		      const keys = new Set(languages.flatMap(l => Object.keys(table[l])));
		      const gaps = [];
		      for (const language of languages) {
		        for (const key of keys) {
		          const value = table[language][key];
		          if (typeof value !== 'string' || value.trim() === '') {
		            gaps.push(language + ':' + key);
		          }
		        }
		      }
		      return { languages: languages.join(','), missing: gaps.join(' ') };
		    })`);
		report("languages", missing.languages);
		report("missing", missing.missing === "" ? "none" : missing.missing);
	},
};

// The two probes above that need the browser's real autoplay policy rather
// than the lenient default every other probe relies on. Attached to the
// function itself so main() need not know the probe's name.
probes["a Listener's browser refuses to autoplay when the Interpreter arrives"].launchOptions = {
	autoplayPolicy: "user-gesture-required",
};
probes["a Listener opens the Listen Page with a Channel named in the address"].launchOptions = {
	autoplayPolicy: "user-gesture-required",
};

interface ScenarioCall {
	name: string;
	args: string[];
}

// argv, split on literal "--" into one group per scenario: the scenario name
// first, its own arguments after. A single scenario with no "--" at all is
// one group, so `bun probes.ts "name" arg1 arg2` still works exactly as it
// always has.
function parseScenarioCalls(argv: string[]): ScenarioCall[] {
	const groups: string[][] = [[]];
	for (const token of argv) {
		if (token === "--") groups.push([]);
		else groups[groups.length - 1].push(token);
	}
	return groups
		.filter((group) => group.length > 0)
		.map(([name, ...args]) => ({ name, args }));
}

// Look up every requested scenario before anything launches, so an unknown
// name or a mismatched launchOptions fails loudly and immediately rather than
// partway through a batch.
function resolveScenarioCalls(calls: ScenarioCall[]): Array<ScenarioCall & { probe: Probe }> {
	const resolved = calls.map((call) => {
		const probe = probes[call.name];
		if (!probe) {
			console.error(`no such probe: ${call.name}`);
			console.error("known probes:");
			for (const known of Object.keys(probes)) console.error(`  ${known}`);
			process.exit(2);
		}
		return { ...call, probe };
	});

	// Every scenario in one invocation must share the same launch options.
	// Chrome's launch flags apply to the whole browser process, not to a
	// single page, so two scenarios wanting different flags cannot share one
	// process — and today only the autoplay-policy scenario wants anything
	// other than the default, so mixing it into a batch is always the bug,
	// never the intent.
	const distinctOptions = new Set(resolved.map((call) => JSON.stringify(call.probe.launchOptions ?? null)));
	if (distinctOptions.size > 1) {
		console.error("these scenarios cannot share one browser process — they ask for different launch options:");
		for (const call of resolved) {
			console.error(`  ${call.name}: ${JSON.stringify(call.probe.launchOptions ?? "(default)")}`);
		}
		process.exit(2);
	}

	return resolved;
}

async function main(): Promise<void> {
	const calls = resolveScenarioCalls(parseScenarioCalls(process.argv.slice(2)));
	if (calls.length === 0) {
		console.error("no probe given");
		process.exit(2);
	}

	const browser = await launch(calls[0].probe.launchOptions);
	try {
		for (const call of calls) {
			process.stdout.write(`${scenarioMarker(call.name)}\n`);
			try {
				await call.probe(browser, call.args);
			} catch (err) {
				// A scenario that throws stops the rest of its batch. Naming it
				// here is what lets a batched failure read the way a single-probe
				// failure always has, rather than as an unattributed timeout
				// somewhere in a merged stream of output.
				console.error(`  scenario "${call.name}" failed: ${(err as Error).message}`);
				process.exit(1);
			}
		}
	} finally {
		await browser.close();
	}
}

main().catch((err) => {
	console.error(`  the probe failed: ${err.message}`);
	process.exit(1);
});
