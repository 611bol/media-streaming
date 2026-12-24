// What the tab opened by "Sign in again" shows once the Interpreter is back
// from the provider (issue #52). The broadcast is still running in the other
// tab, so this one only says to go back to it. It has no controller: it asks
// for no microphone, no Channel List and no status.
import { useLayoutEffect } from "react";

import { useT } from "../shared/i18n";
import type { Language } from "../shared/i18n";

export function SignedInPage({ language }: { language: Language }) {
	const t = useT();

	useLayoutEffect(() => {
		document.title = t("signedInHeading");
		document.documentElement.lang = language;
	}, [language]);

	return (
		<main
			id="signed-in"
			className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-white px-4 text-center text-[17px] leading-[1.4] text-[#111827] dark:bg-[#0f1115] dark:text-[#f3f4f6]"
		>
			<h1 className="text-[22px] font-bold tracking-tight">{t("signedInHeading")}</h1>
			<p className="max-w-[34rem]">{t("signedInCloseTab")}</p>
		</main>
	);
}
