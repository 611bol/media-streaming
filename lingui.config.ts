// Lingui's configuration. See ADR 0009, and CLAUDE.md "The web build".
//
// One catalogue for each interface language, in web/shared/locales/, and both
// pages read the same six (ADR 0004). Each catalogue is a flat JSON object
// from a message's id to its words, so a translator edits data, never markup.
//
// The ids are written by hand, and no source is extracted. The pages call
// Lingui's runtime `i18n._(id)` directly, and never its macros, because
// test/page-ui.test.ts imports the pages under plain Bun, with no Babel step
// to expand a macro.
//
// `lingui compile --strict` turns each catalogue into a `<locale>.ts` beside
// it (git-ignored), and fails when any language misses a message that
// English has.
import { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-json";

export default defineConfig({
	sourceLocale: "en",
	locales: ["en", "zh-Hans", "zh-Hant", "tl", "id", "ja"],
	format: formatter({ style: "minimal" }),
	compileNamespace: "ts",
	catalogs: [
		{
			path: "<rootDir>/web/shared/locales/{locale}",
			include: ["<rootDir>/web"],
		},
	],
});
