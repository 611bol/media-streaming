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

// Print one observation. Newlines would break the shell's parsing, so a value
// carrying any is folded onto one line.
function report(key, value) {
	process.stdout.write(`${key}=${String(value).replace(/\s+/g, " ").trim()}\n`);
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
