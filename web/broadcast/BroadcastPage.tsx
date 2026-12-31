// The Broadcast Page: an Interpreter chooses an input and goes Live.
//
// This file only draws. What the page knows, the microphone, the level meter,
// the WHIP session and the status poll all live in BroadcastController
// (broadcast-controller.ts), so that a re-render can never restart a poll or
// drop a session (ADR 0009).
//
// Every word comes from the Lingui catalogues in web/shared/locales/, and the
// Channel labels from web/listen/channels.json, per ADR 0004.
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "@lingui/react";
import { MicIcon, MicOffIcon } from "lucide-react";

import { LANGUAGES, LANGUAGE_NAMES, createI18n, useT } from "../shared/i18n";
import type { MessageKey } from "../shared/i18n";
import { channelName } from "../shared/channel";
import { useStore } from "../shared/store";
import { cn } from "../shared/lib/utils";
import { Alert } from "../shared/ui/alert";
import { Badge } from "../shared/ui/badge";
import { Button, buttonVariants } from "../shared/ui/button";
import { Label } from "../shared/ui/label";
import { NativeSelect } from "../shared/ui/native-select";
import { BroadcastController, panelStatusOf, startingLanguage } from "./broadcast-controller";
import type { BroadcastControllerOptions, PanelStatus } from "./broadcast-controller";
import { REAUTH_PATH, isReauthTab } from "./sign-in";
import { SignedInPage } from "./SignedInPage";

const PANEL_WORDS: Record<PanelStatus, MessageKey> = {
	live: "broadcastPanelLive",
	notLive: "broadcastPanelNotLive",
	unknown: "broadcastPanelUnknown",
};

type HeaderPillState = "notLive" | "live" | "liveMuted";

const PILL_WORDS: Record<HeaderPillState, MessageKey> = {
	notLive: "broadcastPanelNotLive",
	live: "broadcastPanelLive",
	liveMuted: "broadcastPillLiveMuted",
};

// Shared palette tokens matching the Listen Page design (#41, #50). Live
// Channels are green, not-Live Channels are grey (never red), and red is
// reserved for live-mic tally ("You are heard"), Stop, and fault alerts.
const LIVE_PILL =
	"border-2 border-[#86d3a3] bg-[#e9f8ef] text-[#166534] dark:border-[#2f9e5c] dark:bg-[#12291c] dark:text-[#86efac]";
const GREY_PILL =
	"border-2 border-[#d1d5db] bg-[#f3f4f6] text-[#4b5563] dark:border-[#3f444d] dark:bg-[#1f2228] dark:text-[#a1a1aa]";
const UNKNOWN_PILL =
	"border-2 border-dashed border-[#d1d5db] bg-transparent text-[#4b5563] dark:border-[#3f444d] dark:text-[#a1a1aa]";

const PANEL_BADGE: Record<PanelStatus, string> = {
	live: LIVE_PILL,
	notLive: GREY_PILL,
	unknown: UNKNOWN_PILL,
};

const FIELD_LABEL = "text-sm font-semibold text-[#374151] dark:text-[#e5e7eb]";
const FIELD_SELECT =
	"h-12 rounded-xl border-2 border-[#d1d5db] bg-[#f3f4f6] text-base font-medium text-[#111827] shadow-none dark:border-[#3f444d] dark:bg-[#1f2228] dark:text-[#f3f4f6]";
const SOLID_ALERT = "rounded-xl border-2 border-[#b91c1c] bg-[#b91c1c] font-bold";

function LiveDot() {
	return <span aria-hidden="true" className="broadcast-live-dot size-2 shrink-0 rounded-full bg-[#22c55e]" />;
}

// The level meter. An Interpreter must be able to see that the input is
// receiving sound before going Live, or a whole service is broadcast into
// silence. Ten readings a second are written straight into these two
// elements, so the meter never re-renders the page; `data-level` is
// rewritten on every reading, the same value included.
function LevelMeter({ controller }: { controller: BroadcastController }) {
	const meter = useRef<HTMLDivElement>(null);
	const fill = useRef<HTMLDivElement>(null);

	useEffect(
		() =>
			controller.onLevel((level) => {
				meter.current?.setAttribute("data-level", String(level));
				if (fill.current) fill.current.style.width = `${level}%`;
			}),
		[controller],
	);

	return (
		<div
			ref={meter}
			id="level"
			data-level="0"
			className="h-5 overflow-hidden rounded-xl border-2 border-[#d1d5db] bg-[#f3f4f6] dark:border-[#3f444d] dark:bg-[#1f2228]"
		>
			<div ref={fill} id="level-fill" className="h-full w-0 bg-[#22c55e] transition-[width] duration-75 ease-linear" />
		</div>
	);
}

export function BroadcastPage({ controller }: { controller: BroadcastController }) {
	const view = useStore(controller);
	const t = useT();

	// The microphone, the meter and the poll start once and stop once, with the
	// page.
	useEffect(() => {
		controller.start().catch(() => {});
		return () => controller.dispose();
	}, [controller]);

	useLayoutEffect(() => {
		document.title = t("pageTitle");
		document.documentElement.lang = view.language;
	}, [view.language]);

	// The button is disabled on an occupied Channel, before it is pressed. The
	// server refuses a second publisher outright, so offering the button anyway
	// would produce a confusing failure at the worst possible moment. A server
	// that is not responding is not a Channel that is free, so it is disabled
	// then too, and the banner below says why.
	const goLiveDisabled =
		view.starting || (!view.live && view.occupied) || !view.hasStream || view.serverDown || view.signInExpired;

	// The warning shows while the Interpreter is Muted and the meter has read
	// speech lately. Unmuting clears it at once.
	const warningShown = view.live && view.muted && view.speechHeard;

	// Muted is a kind of Live, so the header pill stays green while Muted and
	// stays Not live during connecting or server-down.
	const pillState: HeaderPillState = view.live ? (view.muted ? "liveMuted" : "live") : "notLive";

	return (
		// Full-window background matching the Listen Page, with a 320px minimum
		// width so narrow browser windows scroll instead of crushing controls.
		<div className="broadcast-page min-h-dvh min-w-[20rem] bg-white text-[17px] leading-[1.4] text-[#111827] dark:bg-[#0f1115] dark:text-[#f3f4f6]">
			{/* Full-bleed header band matching the Listen Page's top band, with
			    no church logo (#39 keeps the logo on the Listen Page only). */}
			<header
				id="broadcast-header"
				className="border-b-2 border-[#d1d5db] bg-[#eef2f7] dark:border-[#3f444d] dark:bg-[#1a1d23]"
			>
				<div className="mx-auto flex max-w-[34rem] flex-wrap items-center justify-between gap-3 px-4 py-4">
					<div className="flex flex-wrap items-center gap-2.5">
						<h1 className="text-[22px] font-bold tracking-tight text-[#111827] dark:text-[#f3f4f6]">
							{t("heading")}
						</h1>
						<Badge
							id="broadcast-state-pill"
							variant="outline"
							data-state={pillState}
							className={cn(
								"gap-1.5 rounded-full px-2.5 py-0.5 text-sm font-semibold",
								pillState === "notLive" ? GREY_PILL : LIVE_PILL,
							)}
						>
							{pillState !== "notLive" ? <LiveDot /> : null}
							{t(PILL_WORDS[pillState])}
						</Badge>
					</div>
					<div>
						<Label htmlFor="language" className="sr-only">
							{t("languageLabel")}
						</Label>
						{/* Each language names itself, so an Interpreter can find theirs
						    without reading a language they do not know. */}
						<NativeSelect
							id="language"
							value={view.language}
							onChange={(event) => controller.chooseLanguage(event.target.value)}
							wrapperClassName="w-auto"
							className="h-9 rounded-lg border-2 border-[#d1d5db] bg-white py-1 pr-8 pl-2.5 text-sm font-medium text-[#111827] shadow-none dark:border-[#3f444d] dark:bg-[#1f2228] dark:text-[#f3f4f6]"
						>
							{LANGUAGES.map((language) => (
								<option key={language} value={language}>
									{LANGUAGE_NAMES[language]}
								</option>
							))}
						</NativeSelect>
					</div>
				</div>
			</header>

			<main className="mx-auto max-w-[34rem] px-4 pt-6 pb-12">
				<div className="mb-5">
					<Label htmlFor="channel" className={FIELD_LABEL}>
						{t("channelLabel")}
					</Label>
					{/* Filled from the hand-authored Channel List, per ADR 0004. It
					    offers the Channels that exist and nothing else, so a Channel
					    cannot be invented by mistyping. Encodings never appear here:
					    they are not Channels. */}
					<NativeSelect
						id="channel"
						value={view.channel}
						onChange={(event) => controller.chooseChannel(event.target.value)}
						className={FIELD_SELECT}
					>
						{view.channels.map((channel) => (
							<option key={channel.id} value={channel.id}>
								{channelName(channel)}
							</option>
						))}
					</NativeSelect>
				</div>

				<div className="mb-5">
					<Label htmlFor="input" className={FIELD_LABEL}>
						{t("inputLabel")}
					</Label>
					{/* Named as the operating system names them, so the Interpreter
					    can recognise the interface fed from the mixer. */}
					<NativeSelect
						id="input"
						value={view.input}
						onChange={(event) => controller.chooseInput(event.target.value)}
						className={FIELD_SELECT}
					>
						{view.inputs.map((input) => (
							<option key={input.deviceId} value={input.deviceId}>
								{input.label}
							</option>
						))}
					</NativeSelect>
				</div>

				<div className="mb-5">
					<Label htmlFor="level" className={FIELD_LABEL}>
						{t("levelLabel")}
					</Label>
					<LevelMeter controller={controller} />
				</div>

				<Button
					id="golive"
					size="lg"
					className="w-full rounded-xl bg-[#166534] font-bold text-white shadow-none hover:bg-[#14532d] dark:hover:bg-[#15803d]"
					hidden={view.live}
					disabled={goLiveDisabled}
					onClick={controller.goLive}
				>
					{t("goLive")}
				</Button>

				{/* Mute sits above Stop so an Interpreter never hits Stop when
				    reaching to unmute (#50). Round, in the colours of a production
				    room: green and crossed while Muted, red while the Interpreter is
				    heard. The words carry the state too, so that nobody depends on a
				    colour. `aria-pressed` is true while Muted. */}
				<button
					id="mute"
					type="button"
					hidden={!view.live}
					data-state={view.muted ? "muted" : "heard"}
					aria-pressed={view.muted}
					onClick={controller.toggleMute}
					className={cn(
						"mx-auto mt-6 flex size-40 flex-col items-center justify-center gap-1.5 rounded-full p-4 text-center text-[0.95rem] font-semibold text-white transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
						view.muted ? "bg-[#166534] hover:bg-[#14532d]" : "bg-[#b91c1c] hover:bg-[#991b1b]",
					)}
				>
					{view.muted ? (
						<MicOffIcon className="icon-muted size-10" aria-hidden="true" />
					) : (
						<MicIcon className="icon-heard size-10" aria-hidden="true" />
					)}
					<span id="mute-label">{t(view.muted ? "broadcastMuteMuted" : "broadcastMuteHeard")}</span>
				</button>
				<Alert id="muted-warning" role="alert" variant="solid" className={cn("mt-4", SOLID_ALERT)} hidden={!warningShown}>
					{t("broadcastMutedSpeech")}
				</Alert>

				<Alert
					id="status"
					data-state={view.live ? "live" : "idle"}
					className={cn(
						"mt-5 rounded-xl border-2 px-4 py-3 text-base",
						view.live
							? "border-[#86d3a3] bg-[#e9f8ef] font-semibold text-[#111827] dark:border-[#2f9e5c] dark:bg-[#12291c] dark:text-[#f3f4f6]"
							: "border-[#d1d5db] bg-[#f3f4f6] text-[#374151] dark:border-[#3f444d] dark:bg-[#1f2228] dark:text-[#e5e7eb]",
					)}
				>
					{t(view.message)}
				</Alert>
				{/* The recovery window is stated rather than left as a surprise. An
				    Interpreter whose browser crashed meets their own stale session
				    here. */}
				<p id="note" className="mt-3 text-sm text-[#4b5563] dark:text-[#a1a1aa]">
					{view.occupied && !view.live ? t("recoveryNote") : ""}
				</p>
				<Alert id="server-banner" role="alert" variant="solid" className={cn("mt-3", SOLID_ALERT)} hidden={!view.serverDown}>
					{t("broadcastServerDown")}
				</Alert>

				{/* Just above Stop, because it is why Stop is disabled. While Live
				    the sign-in opens in a new tab: this tab holds the broadcast, and
				    to leave it would end the audio. */}
				{view.signInExpired ? (
					<div id="sign-in-banner" role="alert" className={cn("mt-3 px-4 py-3 text-white", SOLID_ALERT)}>
						<p id="sign-in-message">
							{t(view.live ? "signInExpiredLive" : "signInExpired")}
						</p>
						<a
							id="sign-in-again"
							{...(view.live ? { href: REAUTH_PATH, target: "_blank", rel: "noopener" } : { href: "/" })}
							className={cn(
								buttonVariants({ size: "lg" }),
								"mt-3 w-full rounded-xl bg-white font-bold text-[#b91c1c] shadow-none hover:bg-[#fee2e2]",
							)}
						>
							{t(view.live ? "signInAgain" : "signIn")}
						</a>
					</div>
				) : null}

				<Button
					id="stop"
					size="lg"
					variant="outline"
					className="mt-4 w-full rounded-xl border-2 border-[#b91c1c] bg-transparent font-semibold text-[#b91c1c] shadow-none hover:bg-[#b91c1c]/10 hover:text-[#b91c1c] dark:text-[#fca5a5] dark:hover:bg-[#b91c1c]/20 dark:hover:text-[#fca5a5]"
					hidden={!view.live}
					disabled={view.signInExpired}
					onClick={controller.stop}
				>
					{t("stop")}
				</Button>

				<section>
					<h2 id="channel-panel-heading" className="mt-8 mb-3 text-lg font-bold text-[#111827] dark:text-[#f3f4f6]">
						{t("broadcastPanelHeading")}
					</h2>
					{/* All six Channels in a read-only vertical list (never tiles, so it
					    never looks tappable). A colour never stands alone: every row also
					    says Live, Not live, or Unknown in words. A Channel the poll has
					    not reached yet reads as unknown, never as not Live. */}
					<ul
						id="channel-panel"
						aria-labelledby="channel-panel-heading"
						className="m-0 list-none divide-y divide-[#d1d5db] overflow-hidden rounded-xl border-2 border-[#d1d5db] bg-white p-0 dark:divide-[#3f444d] dark:border-[#3f444d] dark:bg-[#0f1115]"
					>
						{view.channels.map((channel) => {
							const status = panelStatusOf(view.statuses[channel.id]);
							return (
								<li
									key={channel.id}
									data-channel={channel.id}
									data-status={status}
									className="flex items-center justify-between gap-4 px-4 py-3"
								>
									<span className="panel-name text-base font-medium text-[#111827] dark:text-[#f3f4f6]">
										{channelName(channel)}
									</span>{" "}
									<Badge
										variant="outline"
										className={cn(
											"panel-status gap-1.5 rounded-full px-2.5 py-0.5 text-sm font-semibold",
											PANEL_BADGE[status],
										)}
									>
										{status === "live" ? <LiveDot /> : null}
										{t(PANEL_WORDS[status])}
									</Badge>
								</li>
							);
						})}
					</ul>
				</section>
			</main>
		</div>
	);
}

// Draws the Broadcast Page into `container`, with its own controller and its
// own Lingui instance. In the tab a new sign-in opened, draws the signed-in
// view alone instead, with no controller. Returns the function that takes it
// down again.
export function mountBroadcastPage(container: Element, options?: BroadcastControllerOptions): () => void {
	const root = createRoot(container);
	root.render(isReauthTab(window.location.search) ? <SignedInRoot /> : <Root options={options} />);
	return () => root.unmount();
}

function Root({ options }: { options?: BroadcastControllerOptions }) {
	const controller = useMemo(() => new BroadcastController(options), []);
	return (
		<I18nProvider i18n={controller.i18n}>
			<BroadcastPage controller={controller} />
		</I18nProvider>
	);
}

function SignedInRoot() {
	const language = useMemo(startingLanguage, []);
	const i18n = useMemo(() => createI18n(language), [language]);
	return (
		<I18nProvider i18n={i18n}>
			<SignedInPage language={language} />
		</I18nProvider>
	);
}
