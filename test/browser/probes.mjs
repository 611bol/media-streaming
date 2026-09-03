// The things a probe can do in a browser, named after what a person would do.
//
//   node probes.mjs "<probe>" [argument ...]
//
// A probe opens a page against the running stack, does what its name says, and
// prints what it observed as `key=value` lines. test/page-test.sh reads those
// lines and asserts on them with the same assert_* helpers every other script
// in this suite uses. The assertion vocabulary stays in bash; only the seeing
// happens here.
//
// A probe reaches for the page the way a person does — the controls, the words
// on the screen, whether a button can be pressed. It must not reach into the
// peer connection, the constraint object, or any function the page defines, so
// that the page's structure stays free to change without a test changing.
//
// A probe prints nothing but `key=value` on stdout. Anything a person needs to
// read about a failure goes to stderr, so a failing probe explains itself
// without corrupting the values the shell is parsing.

import { launch } from "./cdp.mjs";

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

// Print one observation. Newlines would break the shell's parsing, so a value
// carrying any is folded onto one line.
function report(key, value) {
	process.stdout.write(`${key}=${String(value).replace(/\s+/g, " ").trim()}\n`);
}

// Ask the page itself whether a Channel is answering. The fetch runs in the
// page, on the page's own origin, which is how the page learns it too.
//
// `want` is what the answer has to be for this to resolve true, so that a wait
// for a Channel to stop is expressed as a promise that resolves true, and not
// as a negated promise — a promise is an object, and negating one is always
// false, which waits forever for a reason nothing in the output explains.
function playlistAnswers(path, want = true) {
	return `fetch(${JSON.stringify(path)}, { cache: 'no-store' })
	  .then(r => r.ok ? r.text() : '')
	  .then(t => t.includes('#EXTM3U') === ${want})
	  .catch(() => false)`;
}

// What the page is telling the Interpreter right now: the message it shows,
// and the note under it. This is the part of the page that answers "what is
// happening", so it is what an assertion about a message should read.
const MESSAGE =
	"document.querySelector('#status').textContent + ' ' + document.querySelector('#note').textContent";

// The values of a dropdown's options, in order, as one comma-separated string.
function optionValues(selector) {
	return `Array.from(document.querySelectorAll(${JSON.stringify(selector)} + ' option'))
	  .map(o => o.value).join(',')`;
}

async function openBroadcastPage(browser) {
	const page = await browser.newPage();
	await page.open(BROADCAST + "/");
	// The page asks for a microphone as it loads, and fills its dropdowns from
	// the Channel List and from the machine's devices. Wait for the controls to
	// be populated rather than for a guessed number of seconds.
	await page.waitFor(
		"document.querySelectorAll('#channel option').length > 0",
		30000,
		"the Channel dropdown to be filled",
	);
	return page;
}

const probes = {
	// A Listener opens the Listen Page and reads it. Plain HTTP, per ADR 0002.
	"a Listener opens the Listen Page": async (browser) => {
		const page = await browser.newPage();
		await page.open(LISTEN + "/");
		report("title", await page.evaluate("document.title"));
		report("text", await page.text());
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
			await page.evaluate(
				`Array.from(document.querySelectorAll('#input option')).map(o => o.textContent).join(' | ')`,
			),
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
		await page.evaluate(
			"document.querySelector('#level').setAttribute('data-level', 'not read yet')",
		);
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
		await page.waitFor(
			"document.querySelector('#golive').disabled === false",
			30000,
			"the go-live button to be enabled on a free Channel",
		);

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
		await page.waitFor(
			"document.querySelector('#golive').hidden === false",
			30000,
			"the page to show that the Interpreter has stopped",
		);

		await page.waitFor(
			playlistAnswers(`/hls/${channel}/index.m3u8`, false),
			PLAYLIST_GOES,
			"the Channel's playlist to stop answering",
		);
		report("channelStopped", "true");
	},

	// An Interpreter selects a Channel somebody else is already broadcasting
	// on. The Channel is occupied by a publisher this probe does not control,
	// which stops on its own; the page must notice both without a reload.
	"an Interpreter meets an occupied Channel": async (browser, [channel]) => {
		const page = await openBroadcastPage(browser);
		await page.choose("#language", "en");
		await page.choose("#channel", channel);

		await page.waitFor(
			"document.querySelector('#golive').disabled === true",
			30000,
			"the go-live button to be disabled on an occupied Channel",
		);
		report("goLiveDisabledWhenOccupied", "true");
		report("occupiedMessageEn", await page.evaluate(MESSAGE));

		// The same message, in an Interpreter's own language. This is the one
		// message on this page an Interpreter is guaranteed to meet at a bad
		// moment.
		await page.choose("#language", "ja");
		await page.waitFor(
			"document.querySelector('#golive').disabled === true",
			10000,
			"the Channel to still be occupied after changing language",
		);
		report("occupiedMessageJa", await page.evaluate(MESSAGE));

		// Nothing on this page may end somebody else's session.
		report(
			"controlsWhileOccupied",
			await page.evaluate(
				`Array.from(document.querySelectorAll('button')).map(b => b.id || b.textContent).join(' | ')`,
			),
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
		await first.waitFor(
			`document.querySelector('#channel').value === ${JSON.stringify(channel)}`,
			10000,
		);
		await first.close();

		const second = await openBroadcastPage(browser);
		report("rememberedChannel", await second.evaluate("document.querySelector('#channel').value"));
		report("rememberedLanguage", await second.evaluate("document.querySelector('#language').value"));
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

async function main() {
	const name = process.argv[2];
	const probe = probes[name];
	if (!probe) {
		console.error(`no such probe: ${name}`);
		console.error("known probes:");
		for (const known of Object.keys(probes)) console.error(`  ${known}`);
		process.exit(2);
	}

	const browser = await launch();
	try {
		await probe(browser, process.argv.slice(3));
	} finally {
		await browser.close();
	}
}

main().catch((err) => {
	console.error(`  the probe failed: ${err.message}`);
	process.exit(1);
});
