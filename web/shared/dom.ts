// A page element guaranteed to be in its own HTML. Both pages build their
// `el` object from this, instead of each defining its own copy: a thrown
// error here beats a silent `null` reaching later code, and reading it here
// once is the same discipline `web/shared/` already keeps for translation
// (i18n.ts) and, via this file, for reaching the page's own markup.
export function required<T extends Element>(selector: string): T {
	const element = document.querySelector<T>(selector);
	if (!element) throw new Error(`missing element: ${selector}`);
	return element;
}
