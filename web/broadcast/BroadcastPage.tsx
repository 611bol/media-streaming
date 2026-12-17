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

import { LANGUAGES, LANGUAGE_NAMES, useT } from "../shared/i18n";
import type { MessageKey } from "../shared/i18n";
import { channelName } from "../shared/channel";
import { useStore } from "../shared/store";
import { cn } from "../shared/lib/utils";
import { Alert } from "../shared/ui/alert";
import { Badge } from "../shared/ui/badge";
import { Button } from "../shared/ui/button";
import { Label } from "../shared/ui/label";
import { NativeSelect } from "../shared/ui/native-select";
import { BroadcastController, panelStatusOf } from "./broadcast-controller";
import type { PanelStatus } from "./broadcast-controller";

const PANEL_WORDS: Record<PanelStatus, MessageKey> = {
	live: "broadcastPanelLive",
	notLive: "broadcastPanelNotLive",
	unknown: "broadcastPanelUnknown",
};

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
		<div ref={meter} id="level" data-level="0" className="h-5 overflow-hidden rounded-md border border-input">
			<div ref={fill} id="level-fill" className="h-full w-0 bg-current transition-[width] duration-75 ease-linear" />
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
		view.starting || (!view.live && view.occupied) || !view.hasStream || view.serverDown;

	// The warning shows while the Interpreter is Muted and the meter has read
	// speech lately. Unmuting clears it at once.
	const warningShown = view.live && view.muted && view.speechHeard;

	return (
		<main className="mx-auto max-w-[34rem] px-4 pt-6 pb-12">
			<h1 className="mb-6 text-2xl font-bold">{t("heading")}</h1>

			<div className="mb-5">
				<Label htmlFor="language">{t("languageLabel")}</Label>
				{/* Each language names itself, so an Interpreter can find theirs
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

			<div className="mb-5">
				<Label htmlFor="channel">{t("channelLabel")}</Label>
				{/* Filled from the hand-authored Channel List, per ADR 0004. It
				    offers the Channels that exist and nothing else, so a Channel
				    cannot be invented by mistyping. Encodings never appear here:
				    they are not Channels. */}
				<NativeSelect
					id="channel"
					value={view.channel}
					onChange={(event) => controller.chooseChannel(event.target.value)}
				>
					{view.channels.map((channel) => (
						<option key={channel.id} value={channel.id}>
							{channelName(channel)}
						</option>
					))}
				</NativeSelect>
			</div>

			<div className="mb-5">
				<Label htmlFor="input">{t("inputLabel")}</Label>
				{/* Named as the operating system names them, so the Interpreter
				    can recognise the interface fed from the mixer. */}
				<NativeSelect
					id="input"
					value={view.input}
					onChange={(event) => controller.chooseInput(event.target.value)}
				>
					{view.inputs.map((input) => (
						<option key={input.deviceId} value={input.deviceId}>
							{input.label}
						</option>
					))}
				</NativeSelect>
			</div>

			<div className="mb-5">
				<Label htmlFor="level">{t("levelLabel")}</Label>
				<LevelMeter controller={controller} />
			</div>

			<Button
				id="golive"
				size="lg"
				className="w-full"
				hidden={view.live}
				disabled={goLiveDisabled}
				onClick={controller.goLive}
			>
				{t("goLive")}
			</Button>
			<Button id="stop" size="lg" variant="destructive" className="w-full" hidden={!view.live} onClick={controller.stop}>
				{t("stop")}
			</Button>

			{/* Mute. Round, in the colours of a production room: green and
			    crossed while Muted, red while the Interpreter is heard. The words
			    carry the state too, so that nobody depends on a colour.
			    `aria-pressed` is true while Muted. */}
			<button
				id="mute"
				type="button"
				hidden={!view.live}
				data-state={view.muted ? "muted" : "heard"}
				aria-pressed={view.muted}
				onClick={controller.toggleMute}
				className={cn(
					"mx-auto mt-5 flex size-40 flex-col items-center justify-center gap-1.5 rounded-full p-4 text-[0.95rem] font-semibold text-white",
					view.muted ? "bg-muted-button" : "bg-heard",
				)}
			>
				{view.muted ? (
					<MicOffIcon className="icon-muted size-10" aria-hidden="true" />
				) : (
					<MicIcon className="icon-heard size-10" aria-hidden="true" />
				)}
				<span id="mute-label">{t(view.muted ? "broadcastMuteMuted" : "broadcastMuteHeard")}</span>
			</button>
			<Alert id="muted-warning" role="alert" variant="destructive" className="mt-3 border-2" hidden={!warningShown}>
				{t("broadcastMutedSpeech")}
			</Alert>

			<Alert
				id="status"
				data-state={view.live ? "live" : "idle"}
				className="mt-5 data-[state=live]:border-live data-[state=live]:font-semibold"
			>
				{t(view.message)}
			</Alert>
			{/* The recovery window is stated rather than left as a surprise. An
			    Interpreter whose browser crashed meets their own stale session
			    here. */}
			<p id="note" className="mt-3 text-sm opacity-75">
				{view.occupied && !view.live ? t("recoveryNote") : ""}
			</p>
			<Alert id="server-banner" role="alert" variant="solid" className="mt-3" hidden={!view.serverDown}>
				{t("broadcastServerDown")}
			</Alert>

			<section>
				<h2 id="channel-panel-heading" className="mt-8 mb-2 text-lg font-bold">
					{t("broadcastPanelHeading")}
				</h2>
				{/* All six Channels. A colour never stands alone: every row also
				    says Live, Not live, or Unknown in words. A Channel the poll has
				    not reached yet reads as unknown, never as not Live. */}
				<ul id="channel-panel" aria-labelledby="channel-panel-heading" className="m-0 list-none p-0">
					{view.channels.map((channel) => {
						const status = panelStatusOf(view.statuses[channel.id]);
						return (
							<li
								key={channel.id}
								data-channel={channel.id}
								data-status={status}
								className="flex items-center justify-between gap-4 border-b py-2"
							>
								<span className="panel-name">{channelName(channel)}</span>{" "}
								<Badge
									className="panel-status"
									variant={status === "live" ? "destructive" : status === "notLive" ? "secondary" : "outline"}
								>
									{t(PANEL_WORDS[status])}
								</Badge>
							</li>
						);
					})}
				</ul>
			</section>
		</main>
	);
}

// Draws the Broadcast Page into `container`, with its own controller and its
// own Lingui instance. Returns the function that takes it down again.
export function mountBroadcastPage(container: Element): () => void {
	const root = createRoot(container);
	root.render(<Root />);
	return () => root.unmount();
}

function Root() {
	const controller = useMemo(() => new BroadcastController(), []);
	return (
		<I18nProvider i18n={controller.i18n}>
			<BroadcastPage controller={controller} />
		</I18nProvider>
	);
}
