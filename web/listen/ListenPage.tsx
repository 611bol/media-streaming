// The Listen Page: a congregation member taps their language and hears it.
//
// This file only draws. What the page knows, its timers and its polls, and
// the <audio> element's source all live in ListenController
// (listen-controller.ts), so that a re-render can never restart a timer or a
// poll, and never replace the <audio> element (ADR 0009).
//
// Every word comes from the Lingui catalogues in web/shared/locales/, and the
// Channel labels from web/listen/channels.json — the hand-authored Channel
// List, which ADR 0004 makes the only source of what Channels exist and what
// they are called. The catalogues must not restate them.
import { useEffect, useLayoutEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "@lingui/react";

import { LANGUAGES, LANGUAGE_NAMES, useT } from "../shared/i18n";
import { channelName } from "../shared/channel";
import type { Channel } from "../shared/channel";
import { useStore } from "../shared/store";
import { cn } from "../shared/lib/utils";
import { Button } from "../shared/ui/button";
import { Label } from "../shared/ui/label";
import { NativeSelect } from "../shared/ui/native-select";
import { ListenController, MESSAGE, sections, waiting } from "./listen-controller";

export function ListenPage({ controller }: { controller: ListenController }) {
	const view = useStore(controller);
	const t = useT();

	// The timers and polls start once and stop once, with the page.
	useEffect(() => {
		controller.start();
		return () => controller.dispose();
	}, [controller]);

	// The document's language, so that a screen reader and the browser's own
	// font selection behave. A layout effect, so it is true by the time the
	// screen shows the words.
	useLayoutEffect(() => {
		document.title = t("listenPageTitle");
		document.documentElement.lang = view.language;
	}, [view.language]);

	const chosen = view.channels.find((channel) => channel.id === view.channel) ?? null;
	const { live, rest } = sections(view);
	const isWaiting = waiting(view.phase);

	// The two phases whose message carries the chosen Channel's name.
	const status = view.failure
		? t(view.failure)
		: t(MESSAGE[view.phase], { channel: chosen ? channelName(chosen) : "" });

	const channelButton = (channel: Channel) => (
		<li key={channel.id}>
			<button
				type="button"
				data-channel={channel.id}
				aria-pressed={channel.id === view.channel}
				onClick={() => controller.chooseChannel(channel.id)}
				className={cn(
					"w-full rounded-lg border border-input bg-background p-4 text-left",
					"aria-pressed:bg-primary aria-pressed:font-semibold aria-pressed:text-primary-foreground",
				)}
			>
				{/* Each Channel in its own script, and in English beside it, so
				    that a Listener recognises their language at a glance. */}
				<span className="channel-name text-lg">{channel.label}</span>
				{channel.labelEn && channel.labelEn !== channel.label ? (
					<span className="channel-name-en text-sm opacity-70"> {channel.labelEn}</span>
				) : null}
			</button>
		</li>
	);

	return (
		<main className="mx-auto max-w-[34rem] px-4 pt-6 pb-12 text-[17px] leading-normal">
			<h1 className="mb-5 text-2xl font-bold">{t("listenHeading")}</h1>

			<div className="mb-5">
				<Label htmlFor="language">{t("languageLabel")}</Label>
				{/* Each language names itself, so a Listener can find theirs
				    without reading a language they do not know. */}
				<NativeSelect
					id="language"
					value={view.language}
					onChange={(event) => controller.chooseLanguage(event.target.value)}
				>
					{LANGUAGES.map((language) => (
						<option key={language} value={language}>
							{LANGUAGE_NAMES[language]}
						</option>
					))}
				</NativeSelect>
			</div>

			{/* A Channel already named in the address (`?channel=<id>`) skips
			    the list on landing, so a Listener arriving by a link meets a
			    single prompt in their own language rather than five other
			    scripts first. This plain link is the way back to it. */}
			<Button
				id="chooseDifferent"
				variant="link"
				className="mb-5 h-auto p-0 text-base font-normal"
				hidden={view.showChannelList}
				onClick={() => controller.showList()}
			>
				{t("chooseDifferentLanguage")}
			</Button>

			<div id="channelListSection" hidden={!view.showChannelList}>
				<h2 className="mt-6 mb-2 font-bold">{t("chooseChannel")}</h2>
				{/* Filled from the hand-authored Channel List, per ADR 0004. The
				    page asks the server nothing about which Channels exist, and an
				    encoding is not a Channel and never appears here. */}
				<div id="channels">
					{/* Said only once the page has asked, and only while no
					    Channel is Live. */}
					<p id="noneLive" className="mb-4 opacity-80" hidden={!view.polled || live.length > 0}>
						{t("listenNoneLive")}
					</p>
					<ul id="liveChannels" className="mb-6 grid list-none gap-2.5 p-0 empty:hidden">
						{live.map(channelButton)}
					</ul>
					{/* Every Channel that is not Live yet. Still tappable: the
					    Listener waits for it and the audio starts by itself. */}
					<details id="otherChannels" hidden={!view.polled || rest.length === 0}>
						<summary id="otherChannelsLabel" className="mb-2.5 cursor-pointer font-semibold">
							{t("listenNotLiveSection", { count: rest.length })}
						</summary>
						<ul id="notLiveChannels" className="mb-6 grid list-none gap-2.5 p-0">
							{rest.map(channelButton)}
						</ul>
					</details>
				</div>
			</div>

			{/* Both of these change without the Listener touching anything,
			    which is what `aria-live` is for: a Listener using a screen
			    reader hears that the translation stopped, or that their phone
			    is off the network, rather than silence they cannot account for. */}
			<p
				id="status"
				data-state={view.phase}
				aria-live="polite"
				className="rounded-md border border-input p-3.5 data-[state=playing]:border-primary data-[state=playing]:font-semibold"
			>
				{status}
			</p>
			<p
				id="countdown"
				aria-live="polite"
				hidden={!isWaiting}
				// The length of the wait now running, and what is left of it: the
				// numbers the Listener is reading, published where a test can
				// read them too.
				data-delay={isWaiting ? view.delay : undefined}
				data-remaining={isWaiting ? Math.max(0, view.remaining) : undefined}
				className="mt-3 text-[0.95rem] opacity-80"
			>
				{isWaiting ? t("retryIn", { seconds: Math.max(0, view.remaining) }) : ""}
			</p>
			<Button id="retry" size="lg" className="mt-3 w-full" hidden={!isWaiting} onClick={() => controller.retry()}>
				{t("retryNow")}
			</Button>
			{/* Shown only in the "blocked" phase: the Channel is Live and
			    loaded, but the browser refused to start it sounding on its own,
			    which every browser is entitled to do for a play() call with no
			    tap behind it. One tap here is inside a real gesture, so it
			    always works, at once. */}
			<Button
				id="tapToListen"
				size="lg"
				className="mt-3 w-full"
				hidden={view.phase !== "blocked"}
				onClick={() => controller.tapToListen()}
			>
				{t("tapToListenButton")}
			</Button>

			{/* The platform's own player, and the whole of background audio.
			    It is one element for the life of the page: it is always
			    rendered, in the same place, and only `hidden` changes, so React
			    never replaces it. Its source is set by the controller, never by
			    a prop. */}
			<audio
				id="player"
				ref={controller.setPlayer}
				controls
				playsInline
				preload="none"
				hidden={!view.playerShown}
				className="mt-4 w-full"
			/>
		</main>
	);
}

// Draws the Listen Page into `container`, with its own controller and its own
// Lingui instance. Returns the function that takes it down again.
export function mountListenPage(container: Element): () => void {
	const root = createRoot(container);
	root.render(<Root />);
	return () => root.unmount();
}

function Root() {
	const controller = useMemo(() => new ListenController(), []);
	return (
		<I18nProvider i18n={controller.i18n}>
			<ListenPage controller={controller} />
		</I18nProvider>
	);
}
