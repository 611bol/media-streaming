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
//
// `messages.json`'s shape is imported for its TYPE only (`import type`, erased
// before this ever reaches a browser). That gives every message key a real
// type — `MessageKey` below — taken from the file itself, so a call site
// passing a key that does not exist there fails to compile, instead of
// silently rendering the key's own name at runtime.
//
// That guard only reaches a call written in a `.ts` file. `web/broadcast/`
// and `web/listen/` stay plain JavaScript in this ticket, checked with
// `checkJs: false` (tsconfig.json), so a bad key typed into `translate(...)`
// there still compiles clean — the one place a maintainer would actually make
// this typo today. The guard becomes real at every call site once those two
// files move to TypeScript.
import type messagesShape from "./messages.json";

export type Messages = typeof messagesShape;
export type Language = keyof Messages;
export type MessageKey = keyof Messages[typeof FALLBACK];

// The language every other language falls back to, message by message. A
// missing translation shows English rather than blank text: a page an
// Interpreter cannot read is bad, and a page with nothing on it is worse.
export const FALLBACK = "en";

// Tags a browser reports, and the language table entry each one means. A
// browser says `zh-CN` or `zh-TW`; the table is keyed by script, because that
// is the distinction the congregation actually reads. `fil` and `tl` are the
// same language under two codes.
const ALIASES: Record<string, string> = {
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
// The response is trusted to match `Messages`: nothing on the wire enforces
// that, but `messages.json` is the same file the type above is drawn from.
export async function loadMessages(): Promise<Messages> {
	const response = await fetch("/shared/messages.json", { cache: "no-store" });
	if (!response.ok) {
		throw new Error(`the translation table answered ${response.status}`);
	}
	return (await response.json()) as Messages;
}

// The best of the languages a page carries, for the languages a browser asks
// for. Used only before anyone has chosen: an explicit choice wins over this
// and is remembered.
export function bestLanguage(available: readonly string[], preferences: readonly string[] | undefined): string {
	const has = (tag: string) => available.find((one) => one.toLowerCase() === tag.toLowerCase());

	for (const preference of preferences ?? []) {
		const asked = preference.toLowerCase();

		const exact = has(asked);
		if (exact) return exact;

		const aliased = ALIASES[asked] ?? ALIASES[asked.split("-")[0]];
		const aliasedMatch = aliased ? has(aliased) : undefined;
		if (aliasedMatch) return aliasedMatch;

		const base = has(asked.split("-")[0]);
		if (base) return base;
	}
	return FALLBACK;
}

// A function from a message key to that message, in one language.
export function translator(table: Messages, language: Language): (key: MessageKey) => string {
	const chosen = table[language] ?? {};
	const fallback = table[FALLBACK] ?? {};
	return (key) => chosen[key] ?? fallback[key] ?? key;
}

// A translated sentence with a value in it. The sentence is translated whole,
// with `{name}` marking where the value goes, because word order around a name
// or a number differs by language and a sentence built from pieces is one no
// language actually uses.
export function fill(template: string, values: Record<string, unknown>): string {
	return template.replace(/\{(\w+)\}/g, (whole, name) =>
		name in values ? String(values[name]) : whole,
	);
}

// Put the translations into the page. Every element carrying `data-message`
// is filled from the table, which is what keeps user-visible text out of the
// markup and inside the data a translator edits. The key comes from markup,
// not from a literal at a call site, so it cannot be checked against
// `MessageKey` the way a hand-written call can — this is the one trusted
// boundary between the page's HTML and the translation table.
export function applyTranslations(root: ParentNode, translate: (key: MessageKey) => string): void {
	for (const element of root.querySelectorAll<HTMLElement>("[data-message]")) {
		element.textContent = translate(element.dataset.message as MessageKey);
	}
}
