// The translation mechanism both pages share.
//
// An Interpreter is a volunteer who speaks the language they interpret, and a
// Listener is a congregation member who may read no English at all. So every
// word either page shows is translated, and both pages do it the same way, so
// that a translator learns one thing and a message is worded once.
//
// Translations are data. They live in messages.json, keyed by language and
// then by message, and no user-visible text is written into either page's
// markup. Whole sentences are translated, never assembled from fragments:
// word order around a name or a number differs by language, and concatenation
// produces sentences no language actually uses.
//
// Nothing here is loaded from the internet. The building's LAN may have no
// route out, and a page that needs the internet to work on a local network is
// broken by design.

// The language every other language falls back to, message by message. A
// missing translation shows English rather than blank text: a page an
// Interpreter cannot read is bad, and a page with nothing on it is worse.
export const FALLBACK = "en";

// Tags a browser reports, and the language table entry each one means. A
// browser says `zh-CN` or `zh-TW`; the table is keyed by script, because that
// is the distinction the congregation actually reads. `fil` and `tl` are the
// same language under two codes.
const ALIASES = {
	"zh-cn": "zh-Hans",
	"zh-sg": "zh-Hans",
	"zh-my": "zh-Hans",
	"zh-hans": "zh-Hans",
	zh: "zh-Hans",
	"zh-tw": "zh-Hant",
	"zh-hk": "zh-Hant",
	"zh-mo": "zh-Hant",
	"zh-hant": "zh-Hant",
	fil: "tl",
	tl: "tl",
};

// The translation table, as data, from the origin the page was served from.
export async function loadMessages() {
	const response = await fetch("/shared/messages.json", { cache: "no-store" });
	if (!response.ok) {
		throw new Error(`the translation table answered ${response.status}`);
	}
	return response.json();
}

// The best of the languages a page carries, for the languages a browser asks
// for. Used only before anyone has chosen: an explicit choice wins over this
// and is remembered.
export function bestLanguage(available, preferences) {
	const has = (tag) => available.find((one) => one.toLowerCase() === tag.toLowerCase());

	for (const preference of preferences ?? []) {
		const asked = preference.toLowerCase();

		const exact = has(asked);
		if (exact) return exact;

		const aliased = ALIASES[asked] ?? ALIASES[asked.split("-")[0]];
		if (aliased && has(aliased)) return has(aliased);

		const base = has(asked.split("-")[0]);
		if (base) return base;
	}
	return FALLBACK;
}

// A function from a message key to that message, in one language.
export function translator(table, language) {
	const chosen = table[language] ?? {};
	const fallback = table[FALLBACK] ?? {};
	return (key) => chosen[key] ?? fallback[key] ?? key;
}

// A translated sentence with a value in it. The sentence is translated whole,
// with `{name}` marking where the value goes, because word order around a name
// or a number differs by language and a sentence built from pieces is one no
// language actually uses.
export function fill(template, values) {
	return template.replace(/\{(\w+)\}/g, (whole, name) =>
		name in values ? String(values[name]) : whole,
	);
}

// Put the translations into the page. Every element carrying `data-message`
// is filled from the table, which is what keeps user-visible text out of the
// markup and inside the data a translator edits.
export function applyTranslations(root, translate) {
	for (const element of root.querySelectorAll("[data-message]")) {
		element.textContent = translate(element.dataset.message);
	}
}
