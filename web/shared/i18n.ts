// The translation mechanism both pages share, built on Lingui (ADR 0009).
//
// An Interpreter is a volunteer who speaks the language they interpret, and a
// Listener is a congregation member who may read no English at all. So every
// word either page shows is translated, and both pages do it the same way, so
// that a translator learns one thing and a message is worded once.
//
// Translations are data. Each interface language has one catalogue,
// `locales/<language>.json`, a flat object from a message's id to its words.
// Both pages read the same six (ADR 0004). Whole sentences are translated,
// never assembled from fragments: `{name}` marks where a value goes, because
// word order around a name or a number differs by language.
//
// `lingui compile --strict` (package.json's "catalogs" script, run by the
// build and by the type check) turns each catalogue into the `locales/*.ts`
// imported below, and fails when a language misses a message. The compiled
// files are git-ignored: the JSON is the only source.
//
// Nothing here is loaded from the internet, or even fetched at runtime: the
// catalogues are bundled into the page. The building's LAN may have no route
// out.
import { setupI18n } from "@lingui/core";
import type { I18n, Messages } from "@lingui/core";
import { useLingui } from "@lingui/react";

// The English catalogue's shape, imported for its TYPE only (erased before
// this reaches a browser). It gives every message id a real type, so a call
// site that names an id English does not have fails to compile.
import type english from "./locales/en.json";
import { messages as en } from "./locales/en.ts";
import { messages as zhHans } from "./locales/zh-Hans.ts";
import { messages as zhHant } from "./locales/zh-Hant.ts";
import { messages as tl } from "./locales/tl.ts";
import { messages as id } from "./locales/id.ts";
import { messages as ja } from "./locales/ja.ts";

export type MessageKey = keyof typeof english;

// The interface languages, in the order the language control offers them.
// The same list as lingui.config.ts's `locales`.
export const LANGUAGES = ["en", "zh-Hans", "zh-Hant", "tl", "id", "ja"] as const;
export type Language = (typeof LANGUAGES)[number];

const CATALOGS: Record<Language, Messages> = {
	en,
	"zh-Hans": zhHans,
	"zh-Hant": zhHant,
	tl,
	id,
	ja,
};

// The language a page opens in when nothing better is known.
export const FALLBACK: Language = "en";

export function isLanguage(value: string | null | undefined): value is Language {
	return (LANGUAGES as readonly string[]).includes(value ?? "");
}

// A Lingui instance holding every catalogue, active in one language. Each
// page makes its own, so that two pages (or two test scenarios) never share
// a language by accident.
export function createI18n(language: Language): I18n {
	return setupI18n({ locale: language, messages: CATALOGS });
}

// Each language's name for itself. A control reading "Chinese" in English
// helps nobody who needs it.
export const LANGUAGE_NAMES = Object.fromEntries(
	LANGUAGES.map((language) => [language, createI18n(language)._("languageName")]),
) as Record<Language, string>;

// A message in the page's current language, with its values filled in.
export type Translate = (key: MessageKey, values?: Record<string, unknown>) => string;

export function useT(): Translate {
	const { i18n } = useLingui();
	return (key, values) => i18n._(key, values);
}

// Tags a browser reports, and the catalogue each one means. A browser says
// `zh-CN` or `zh-HK`; the catalogues are keyed by script, because that is
// the distinction the congregation actually reads. `fil` and `tl` are the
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

// The best of the languages a page carries, for the languages a browser asks
// for. Used only before anyone has chosen: an explicit choice wins over this.
export function bestLanguage(preferences: readonly string[] | undefined): Language {
	const has = (tag: string) => LANGUAGES.find((one) => one.toLowerCase() === tag.toLowerCase());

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
