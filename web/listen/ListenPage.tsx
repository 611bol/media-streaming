// The Listen Page: a logo band, then a grid of Channel tiles (#41). The
// Listener's one action is to tap the Channel they want.
//
// This file only draws. What the page knows, its timers and its polls, and
// the <audio> element's source all live in ListenController
// (listen-controller.ts), so that a re-render can never restart a timer or a
// poll, and never replace the <audio> element (ADR 0009).
//
// The page has as little text as possible. The Channel names come from
// web/listen/channels.json — the hand-authored Channel List, which ADR 0004
// makes the only source of what Channels exist and what they are called. Each
// tile's state is a mark and one short English word (MARK_WORD). The one
// translated message is the phone-offline message, from the Lingui
// catalogues in web/shared/locales/.
import { useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";

import { FALLBACK, createI18n } from "../shared/i18n";
import type { Language } from "../shared/i18n";
import type { Channel } from "../shared/channel";
import { useStore } from "../shared/store";
import { cn } from "../shared/lib/utils";
import { ListenController, MARK_WORD, grid, tileState } from "./listen-controller";
import type { Branding, ListenView, TileState } from "./listen-controller";

export function ListenPage({ controller }: { controller: ListenController }) {
	const view = useStore(controller);

	// The timers and polls start once and stop once, with the page.
	useEffect(() => {
		void controller.start();
		return () => controller.dispose();
	}, [controller]);

	const offline = view.reachable === false;
	const chosen = view.channels.find((channel) => channel.id === view.channel) ?? null;
	const chosenState = chosen ? tileState(view, chosen) : null;

	return (
		// The page's own background fills the whole window, also beside the
		// column on a wide screen.
		<div className="min-h-dvh bg-white listen-page text-[17px] leading-[1.4] text-[#111827] dark:bg-[#0f1115] dark:text-[#f3f4f6]">
			<main className="mx-auto min-h-dvh max-w-[34rem] pb-8">
				{view.branding ? <LogoBand branding={view.branding} /> : null}

				{offline ? <OfflineStrip language={view.offlineLanguage} /> : null}

				{/* Filled from the hand-authored Channel List, per ADR 0004. The page
				    asks the server nothing about which Channels exist, and an
				    encoding is not a Channel and never appears here. */}
				<div id="channels" data-columns="2" className="mt-5 grid grid-cols-2 gap-3 px-4">
					{grid(view).map((channel) => (
						<Tile
							key={channel.id}
							channel={channel}
							state={tileState(view, channel)}
							chosen={channel.id === view.channel}
							onTap={() => controller.tap(channel.id)}
						/>
					))}
				</div>

				{/* What the chosen tile now says, for a screen reader: its state
				    changes without the Listener touching anything, which is what
				    `aria-live` is for. The retry schedule's numbers are published on
				    it too, where a test can read them; nobody reads them on screen. */}
				<p
					id="status"
					aria-live="polite"
					className="sr-only"
					data-state={view.phase}
					data-delay={waitingPhase(view) ? view.delay : undefined}
					data-remaining={waitingPhase(view) ? Math.max(0, view.remaining) : undefined}
				>
					{chosen && chosenState && chosenState !== "none" ? (
						<>
							<span lang={chosen.language}>{chosen.label}</span>
							{chosen.labelEn !== chosen.label ? <span lang="en"> {chosen.labelEn}</span> : null}
							<span lang="en">: {MARK_WORD[chosenState]}</span>
						</>
					) : null}
				</p>

				{/* The platform's own player, and the whole of background audio.
				    It is one element for the life of the page: it is always
				    rendered, in the same place, and only `hidden` changes, so React
				    never replaces it. Its source is set by the controller, never by
				    a prop. It draws no controls: a tap on a tile is the Listener's
				    one action (#29). The lock screen's Now Playing controls still
				    work, because they belong to this element. */}
				<audio
					id="player"
					ref={controller.setPlayer}
					playsInline
					preload="none"
					hidden={!view.playerShown}
					className="mx-4 mt-5 block w-[calc(100%-2rem)]"
				/>
			</main>
		</div>
	);
}

function waitingPhase(view: ListenView): boolean {
	return view.phase === "notBroadcasting" || view.phase === "offline";
}

// The church's logo (#39), on a white rounded tile in the middle of the band.
// The tile is white in dark mode too, so a light logo always reads. With a dark
// logo, the phone picks it in dark mode, on the same tile.
function LogoBand({ branding }: { branding: Branding }) {
	const image = (
		<img
			src={branding.logo!}
			alt={branding.churchName}
			className="block size-full object-contain"
		/>
	);
	return (
		<header id="logoBand" className="flex justify-center bg-[#eef2f7] px-4 pt-7 pb-6 dark:bg-[#1a1d23]">
			<div
				data-logo-tile
				className="flex size-24 items-center justify-center overflow-hidden rounded-xl bg-white"
			>
				{branding.logoDark ? (
					<picture className="block size-full">
						<source media="(prefers-color-scheme: dark)" srcSet={branding.logoDark} />
						{image}
					</picture>
				) : (
					image
				)}
			</div>
		</header>
	);
}

// This phone cannot reach the server. Red, with a crossed-out Wi-Fi symbol,
// so that it never looks like a Channel that is not Live. First in the
// language of the last Channel this phone heard (or the phone's own), then in
// English.
function OfflineStrip({ language }: { language: Language }) {
	const [first, english] = useMemo(
		() => [createI18n(language)._("phoneOffline"), createI18n(FALLBACK)._("phoneOffline")],
		[language],
	);
	return (
		<div
			id="offline"
			role="alert"
			className="mt-3 flex items-start gap-3 bg-[#b91c1c] px-4 py-3.5 text-white"
		>
			<svg
				width="28"
				height="28"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="2.2"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
				className="shrink-0"
			>
				<path d="M2 2l20 20" />
				<path d="M8.5 16.4a5 5 0 0 1 7 0" />
				<path d="M5 12.9a10 10 0 0 1 5.2-2.8" />
				<path d="M14.8 10.2A10 10 0 0 1 19 12.9" />
				<path d="M1.5 9.3a15 15 0 0 1 4.6-2.9" />
				<path d="M10.7 5.1A15 15 0 0 1 22.5 9.3" />
				<circle cx="12" cy="20" r="0.8" fill="currentColor" />
			</svg>
			<div className="flex flex-col gap-1.5">
				{language === FALLBACK ? (
					<p lang="en" className="m-0 text-[17px] font-bold">{english}</p>
				) : (
					<>
						<p lang={language} className="m-0 text-[17px] font-bold">{first}</p>
						<p lang="en" className="m-0 text-[15px]">{english}</p>
					</>
				)}
			</div>
		</div>
	);
}

// Each state's look (the design of 2026-12-17). A Live Channel is tinted
// green; the playing Channel is solid green; every other tile is grey, and a
// waiting tile's border is dashed. Green and grey, never red: a Channel that
// is not Live is not a fault, and green and grey stay distinct for a
// colour-blind Listener.
const GREY = "bg-[#f3f4f6] text-[#374151] dark:bg-[#1f2228] dark:text-[#e5e7eb]";
const GREY_BORDER = "border-[#d1d5db] dark:border-[#3f444d]";
const TINT = "bg-[#e9f8ef] text-[#111827] dark:bg-[#12291c] dark:text-[#f3f4f6]";
const TINT_BORDER = "border-[#86d3a3] dark:border-[#2f9e5c]";

const TILE: Record<TileState, string> = {
	live: cn(TINT, "border-2", TINT_BORDER),
	// Not on a board: the chosen Channel is Live and silent. It is a Live
	// tile with a play triangle, and the thicker border of a chosen tile.
	ready: cn(TINT, "border-[3px]", TINT_BORDER),
	playing: "border-[3px] border-[#166534] bg-[#166534] text-white",
	waiting: cn(GREY, "border-2 border-dashed", GREY_BORDER),
	notLive: cn(GREY, "border-2", GREY_BORDER),
	none: cn(GREY, "border-2", GREY_BORDER),
};

// The English name under the Channel's own name.
const NAME_EN: Record<TileState, string> = {
	live: "text-[#4b5563] dark:text-[#a1a1aa]",
	ready: "text-[#4b5563] dark:text-[#a1a1aa]",
	playing: "text-[#d1fae5]",
	waiting: "text-[#4b5563] dark:text-[#a1a1aa]",
	notLive: "text-[#4b5563] dark:text-[#a1a1aa]",
	none: "text-[#4b5563] dark:text-[#a1a1aa]",
};

function Tile({
	channel,
	state,
	chosen,
	onTap,
}: {
	channel: Channel;
	state: TileState;
	chosen: boolean;
	onTap: () => void;
}) {
	return (
		<button
			type="button"
			data-channel={channel.id}
			data-state={state}
			aria-pressed={chosen}
			onClick={onTap}
			className={cn(
				"flex min-h-32 flex-col justify-between gap-2 rounded-xl p-3.5 text-left",
				TILE[state],
				// The phone is offline, or the chosen Channel stopped while the
				// Listener had stopped it: the chosen tile keeps a dark outline.
				(state === "none" || state === "notLive") && chosen && "border-[3px] border-[#111827] dark:border-[#f3f4f6]",
			)}
		>
			{/* Each Channel in its own script, and in English below it, so that
			    a Listener recognises their language at a glance. */}
			<span className="flex flex-col">
				<span
					lang={channel.language}
					className={cn("channel-name text-[22px]", state === "playing" ? "font-bold" : "font-semibold")}
				>
					{channel.label}
				</span>
				<span lang="en" className={cn("channel-name-en text-sm", NAME_EN[state])}>
					{channel.labelEn}
				</span>
			</span>
			<Mark state={state} />
		</button>
	);
}

// The state's mark and its word. The mark is decoration; the word is what a
// screen reader says.
function Mark({ state }: { state: TileState }) {
	return (
		<span
			lang="en"
			data-mark={state}
			className={cn(
				"inline-flex min-h-5 items-center gap-2 text-sm font-semibold",
				(state === "live" || state === "ready") && "text-[#166534] dark:text-[#86efac]",
				state === "playing" && "text-white",
				(state === "waiting" || state === "notLive" || state === "none") && "text-[#4b5563] dark:text-[#a1a1aa]",
			)}
		>
			{state === "live" ? (
				<span aria-hidden="true" className="listen-live-dot size-2.5 rounded-full bg-[#22c55e]" />
			) : null}
			{state === "playing" ? (
				<svg width="18" height="16" viewBox="0 0 18 16" aria-hidden="true">
					<rect className="listen-bar" x="1" y="2" width="4" height="14" rx="1" fill="currentColor" />
					<rect className="listen-bar listen-bar-2" x="7" y="2" width="4" height="14" rx="1" fill="currentColor" />
					<rect className="listen-bar listen-bar-3" x="13" y="2" width="4" height="14" rx="1" fill="currentColor" />
				</svg>
			) : null}
			{state === "ready" ? (
				<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
					<path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" fill="currentColor" />
				</svg>
			) : null}
			{state === "waiting" ? (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2.2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<circle cx="12" cy="12" r="9" />
					<path d="M12 7v5l3 2" />
				</svg>
			) : null}
			{MARK_WORD[state]}
		</span>
	);
}

// Draws the Listen Page into `container`, with its own controller. Returns
// the function that takes it down again.
export function mountListenPage(container: Element): () => void {
	const root = createRoot(container);
	root.render(<Root />);
	return () => root.unmount();
}

function Root() {
	const controller = useMemo(() => new ListenController(), []);
	return <ListenPage controller={controller} />;
}
