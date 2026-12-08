// The Listen Page: a congregation member taps their language and hears it.
//
// Three decisions shape this file, and each is recorded elsewhere.
//
// Every Listener plays the AAC encoding, on every device (ADR 0006). So the
// page attaches `<channel>-aac` and never chooses an encoding per phone.
//
// Whether the Channel is Live is read from the Interpreter's own path, not
// from the encoding being played. CONTEXT.md defines a Channel as Live when an
// Interpreter is publishing, whether or not a given encoding has caught up or
// is working at all. Reading liveness from the encoding would make "Live, but
// Listeners hear nothing" invisible; reading it from the Channel keeps it a
// fault somebody can name.
//
// Playback is a real media element. iOS suspends the Web Audio API and WebRTC
// when Safari is backgrounded or the screen locks, and does not suspend a media
// element, which also gets the lock screen's Now Playing controls. Where the
// browser plays HLS natively the page hands the playlist over and stays out of
// the way; where it does not, the same element is driven through a player
// library that is an npm dependency, dynamically imported so Vite bundles it
// and this building's own Caddy still serves it — see playerLibrary() below.

import {
	FALLBACK,
	applyTranslations,
	bestLanguage,
	fill,
	loadMessages,
	translator,
} from "../shared/i18n";
import type { Language, MessageKey, Messages } from "../shared/i18n";
import { required } from "../shared/dom";
import { channelName, channelStatus } from "../shared/channel";
import type { Channel } from "../shared/channel";
import type Hls from "hls.js";

// The retry schedule, in seconds, for a Channel that is not playing. The last
// entry is held for as long as the page is open: a Listener who arrives early,
// or whose Interpreter has not set up yet, must still get audio when it starts,
// and a page that gives up quietly is worse than no page.
const BACKOFF = [2, 4, 8, 15];

// How long the page waits between asks while it IS playing. The Interpreter
// stopping has to reach the Listener promptly, or they sit listening to silence
// believing the translation is still running.
const WHILE_PLAYING = 2;

// How often the page asks about every Channel while the Channel List is on
// screen, in seconds. A Channel that goes Live reaches the top of the list
// within about this long, and fifty Listeners add one small request per
// Channel per interval and nothing while they are playing with the list hidden.
const LIST_POLL = 3;

const el = {
	language: required<HTMLSelectElement>("#language"),
	channelListSection: required<HTMLDivElement>("#channelListSection"),
	noneLive: required<HTMLElement>("#noneLive"),
	liveChannels: required<HTMLUListElement>("#liveChannels"),
	otherChannels: required<HTMLDetailsElement>("#otherChannels"),
	otherChannelsLabel: required<HTMLElement>("#otherChannelsLabel"),
	notLiveChannels: required<HTMLUListElement>("#notLiveChannels"),
	chooseDifferent: required<HTMLButtonElement>("#chooseDifferent"),
	status: required<HTMLElement>("#status"),
	countdown: required<HTMLElement>("#countdown"),
	retry: required<HTMLButtonElement>("#retry"),
	player: required<HTMLAudioElement>("#player"),
	tapToListen: required<HTMLButtonElement>("#tapToListen"),
};

// The one fact the whole page turns on. render() is the only thing that reads
// it.
type Phase = "idle" | "connecting" | "playing" | "blocked" | "notBroadcasting" | "offline";

// The two sections of the Channel List.
type Section = "live" | "rest";

function sectionOf(live: boolean): Section {
	return live ? "live" : "rest";
}

// Everything the page knows. `phase` is the one fact the whole page turns on,
// and render() is the only thing that reads it.
const state = {
	messages: null as Messages | null,
	translate: ((key: MessageKey) => key) as (key: MessageKey) => string,
	language: FALLBACK as string,
	// An explicit choice is respected from then on. Choosing a Channel sets the
	// language only while the Listener has not said otherwise.
	languageChosen: false,
	channels: [] as Channel[],
	channel: null as string | null,
	// False only while landing on a Channel already named in the address, so
	// that a Listener who followed a link meets one prompt in their own
	// language rather than the full list first. The "choose a different
	// language" link sets this back to true and never anything else does.
	showChannelList: true,
	// "idle", "connecting", "playing", "blocked", "notBroadcasting" or "offline".
	phase: "idle" as Phase,
	// Which entry of BACKOFF the next wait uses.
	attempt: 0,
	// The wait now running: its full length, and what is left of it.
	delay: 0,
	remaining: 0,
	// True while an ask is in flight, so a slow answer cannot start a second.
	asking: false,
	// What the page last heard about each Channel's own playlist. A Channel with
	// no entry has not been heard from, and is shown as not Live.
	live: new Map<string, boolean>(),
	// False until the server has answered one question about the list, so the
	// page does not claim "nothing is Live" before it has heard anything. A
	// phone that cannot reach the server leaves it false.
	polled: false,
	// The section the chosen Channel was in when the Listener chose it, which is
	// where it stays for as long as it is chosen. null: not yet known.
	pinned: null as Section | null,
	// True while a round of questions about the list is in flight.
	listAsking: false,
	// The sections as last drawn, so a poll that changes nothing moves nothing.
	layout: "",
	// One <li> per Channel, built once.
	items: new Map<string, HTMLLIElement>(),
	hls: null as Hls | null,
};

// --- what the page says -------------------------------------------------

// The message for each phase. One place decides what the page shows, from what
// the page knows, so the words and the controls can never disagree.
const MESSAGE: Record<Phase, MessageKey> = {
	idle: "listenIdle",
	connecting: "connecting",
	playing: "nowListening",
	// The Channel is Live and loaded, but the browser itself refused to start
	// it sounding — every browser reserves that refusal for a play() call with
	// no user gesture behind it, which is exactly what the retry loop's own
	// calls are. One tap is what the button this phase shows is for.
	blocked: "tapToListen",
	notBroadcasting: "notBroadcasting",
	offline: "phoneOffline",
};

// The two phases whose message carries the chosen Channel's name and so is
// built with fill() rather than read as-is.
function namesTheChannel(phase: Phase): boolean {
	return phase === "playing" || phase === "blocked";
}

// The two phases in which the page is waiting rather than playing. Both show a
// countdown and a retry button; they differ in what they say is wrong, which is
// the whole point of telling them apart.
function waiting(): boolean {
	return state.phase === "notBroadcasting" || state.phase === "offline";
}

function chosenChannel(): Channel | null {
	return state.channels.find((channel) => channel.id === state.channel) ?? null;
}

// The Channel List is the only source of Channel labels, per ADR 0004. The
// translation table carries the page's own words and must not restate them.
function channelLabel(channel: Channel | null): string {
	if (!channel) return "";
	return channelName(channel);
}

function render(): void {
	const t = state.translate;

	document.title = t("listenPageTitle");
	// The document's language, so that a screen reader and the browser's own
	// font selection behave.
	document.documentElement.lang = state.language;
	applyTranslations(document, t);

	for (const button of el.channelListSection.querySelectorAll("button")) {
		button.setAttribute("aria-pressed", String(button.dataset.channel === state.channel));
	}

	renderChannelList();
	el.channelListSection.hidden = !state.showChannelList;
	el.chooseDifferent.hidden = state.showChannelList;

	el.status.textContent = namesTheChannel(state.phase)
		? fill(t(MESSAGE[state.phase]), { channel: channelLabel(chosenChannel()) })
		: t(MESSAGE[state.phase]);
	el.status.dataset.state = state.phase;

	el.tapToListen.hidden = state.phase !== "blocked";

	el.countdown.hidden = !waiting();
	el.retry.hidden = !waiting();
	renderCountdown();
}

// The Channel List, split in two: Live Channels first, the rest collapsed below.
// Each section follows the Channel List's own order, so a language is always in
// the same place; the page derives the sections from the list and never adds or
// removes a Channel (ADR 0004).
//
// The chosen Channel is pinned. It stays in the section it was in when it was
// chosen, so the screen a Listener is reading never moves away from them, and
// its own wait, message and retry schedule carry on as they always did.
function isShownInLive(channel: Channel): boolean {
	if (channel.id === state.channel) return state.pinned === "live";
	return state.live.get(channel.id) ?? false;
}

function renderChannelList(): void {
	const live = state.channels.filter(isShownInLive);
	const rest = state.channels.filter((channel) => !isShownInLive(channel));

	const layout = `${live.map((c) => c.id).join(",")}|${rest.map((c) => c.id).join(",")}`;
	if (layout !== state.layout) {
		state.layout = layout;
		el.liveChannels.replaceChildren(...live.map((c) => state.items.get(c.id)!));
		el.notLiveChannels.replaceChildren(...rest.map((c) => state.items.get(c.id)!));
	}

	el.noneLive.hidden = !state.polled || live.length > 0;
	el.otherChannels.hidden = !state.polled || rest.length === 0;
	el.otherChannelsLabel.textContent = fill(state.translate("listenNotLiveSection"), { count: rest.length });
}

// One round of questions about every Channel, as often as LIST_POLL says and
// only while the list is on screen. The chosen Channel is asked about too, so
// that what the page knows of it stays fresh; it is pinned, so it does not
// move. A request that gets no answer at all leaves that Channel as it was, so
// a walk past a thick wall does not empty the list. `polled` waits for a real
// answer for the same reason.
async function askAboutList(): Promise<void> {
	if (state.listAsking || !state.showChannelList) return;
	state.listAsking = true;
	try {
		await Promise.all(
			state.channels.map(async (channel) => {
				const live = await channelIsLive(channel.id);
				if (live === null) return;
				state.live.set(channel.id, live);
				state.polled = true;
			}),
		);
	} finally {
		state.listAsking = false;
	}
	render();
}

// The countdown is a whole translated sentence with a number in it, never a
// sentence built from pieces: word order around a number differs by language.
//
// `data-delay` is the length of the wait now running and `data-remaining` is
// what is left of it. Both are the numbers the Listener is reading, published
// where a test can read them too.
function renderCountdown(): void {
	if (!waiting()) {
		el.countdown.removeAttribute("data-delay");
		el.countdown.removeAttribute("data-remaining");
		el.countdown.textContent = "";
		return;
	}
	el.countdown.dataset.delay = String(state.delay);
	el.countdown.dataset.remaining = String(Math.max(0, state.remaining));
	el.countdown.textContent = fill(state.translate("retryIn"), {
		seconds: Math.max(0, state.remaining),
	});
}

// --- the language -------------------------------------------------------

function useLanguage(language: string): void {
	state.language = language;
	// bestLanguage() and a Channel's own `language` field both hand this a
	// plain string — the Channel List is hand-authored (ADR 0004) and not
	// itself checked against `Language` — so a language this page has no
	// table for falls back inside translator() rather than being rejected
	// here.
	state.translate = translator(state.messages!, language as Language);
	el.language.value = language;
	render();
}

function fillLanguages(): void {
	const messages = state.messages!;
	const available = Object.keys(messages) as Language[];
	for (const language of available) {
		const option = document.createElement("option");
		option.value = language;
		// Each language names itself. A control reading "Chinese" in English
		// helps nobody who needs it.
		option.textContent = messages[language].languageName;
		el.language.append(option);
	}

	// Before any choice is made, open in the browser's preferred language where
	// the page carries one, and in English otherwise.
	useLanguage(bestLanguage(available, navigator.languages));

	el.language.addEventListener("change", () => {
		state.languageChosen = true;
		useLanguage(el.language.value);
	});
}

// --- the Channels -------------------------------------------------------

async function fillChannels(): Promise<void> {
	const response = await fetch("/channels.json", { cache: "no-store" });
	if (!response.ok) throw new Error(`the Channel List answered ${response.status}`);
	const { channels } = (await response.json()) as { channels: Channel[] };
	state.channels = channels;

	for (const channel of channels) {
		const item = document.createElement("li");
		state.items.set(channel.id, item);
		const button = document.createElement("button");
		button.type = "button";
		button.dataset.channel = channel.id;
		button.setAttribute("aria-pressed", "false");

		// Each Channel in its own script, and in English beside it, so that a
		// Listener recognises their language at a glance.
		const name = document.createElement("span");
		name.className = "channel-name";
		name.textContent = channel.label;
		button.append(name);

		if (channel.labelEn && channel.labelEn !== channel.label) {
			const english = document.createElement("span");
			english.className = "channel-name-en";
			english.textContent = ` ${channel.labelEn}`;
			button.append(english);
		}

		button.addEventListener("click", () => chooseChannel(channel.id));
		item.append(button);
	}
	renderChannelList();
}

// The address always names the current Channel, so it can be re-shared,
// bookmarked, or printed as a QR code by anyone. `replaceState`, not
// `pushState`: switching Channel a few times must not turn the back button
// into a way to step through them.
function reflectChannelInAddress(id: string): void {
	const url = new URL(location.href);
	url.searchParams.set("channel", id);
	history.replaceState(null, "", url);
}

// One tap. It starts the audio, and it puts the page into that Channel's
// language, because choosing a Channel is choosing a language — that is the
// whole point of this page for someone who reads nothing else.
function chooseChannel(id: string): void {
	const channel = state.channels.find((one) => one.id === id);
	if (!channel) return;

	const changed = state.channel !== id;
	state.channel = id;
	// Every tap is a fresh choice, the same Channel again included: the Listener
	// may have come back from "choose a different channel" long after the
	// Channel's section changed.
	const heard = state.live.get(id);
	state.pinned = heard === undefined ? null : sectionOf(heard);
	reflectChannelInAddress(id);

	if (!state.languageChosen && channel.language) useLanguage(channel.language);

	// Changing Channel switches the audio, with no reload. The old encoding is
	// let go first so that two are never attached at once.
	if (changed) detach();

	primePlayback();

	state.attempt = 0;
	setPhase("connecting");
	ask();
}

// A tap is a real user gesture; the checks in ask() below are not — they cross
// a network round trip first (channelIsLive), and by the time attach() calls
// play() the browser, Safari especially, no longer treats it as gesture-driven
// and silently refuses to start audio. That was this bug: the page said
// "listening" while nothing played until a Listener pressed the player's own
// button.
//
// Calling play() here, synchronously, before that round trip, fixes it. Safari
// and Chrome remember that THIS element was played from a real tap and keep
// honouring programmatic play() calls on it afterwards, even with no source
// yet and even once the gesture itself has passed. So this call is expected to
// fail — there is nothing to play yet — and is thrown away; what matters is
// that it happened inside the click.
function primePlayback(): void {
	el.player.play().catch(() => {});
}

// --- playing it ---------------------------------------------------------

declare global {
	interface Window {
		Hls?: typeof Hls;
	}
}

// The player library. hls.js is an npm dependency (package.json), pinned at
// 1.5.20's "light" build — the same build that was once hand-vendored, still
// dropping alternate audio tracks, subtitles and EME, none of which a single
// mono voice needs. It is imported dynamically, so Vite bundles it as its own
// chunk rather than folding it into the page's main bundle, and that chunk is
// fetched only where the browser cannot play the playlist itself — and, like
// every other asset this page loads, only from this building's own Caddy,
// never a CDN. Loading it from the internet would make a page that plays a
// local stream depend on a route out of the building.
let libraryLoading: Promise<typeof Hls> | null = null;
function playerLibrary(): Promise<typeof Hls> {
	if (window.Hls) return Promise.resolve(window.Hls);
	libraryLoading ??= import("hls.js/dist/hls.light.mjs").then((module) => {
		const HlsCtor = (module as { default: typeof Hls }).default;
		window.Hls = HlsCtor;
		return HlsCtor;
	});
	return libraryLoading;
}

function attached(): boolean {
	return Boolean(state.hls) || Boolean(el.player.getAttribute("src"));
}

// The AAC encoding of the chosen Channel, and never any other. Every Listener
// plays it on every device; see ADR 0006.
async function attach(channel: string): Promise<void> {
	const playlist = `/hls/${channel}-aac/index.m3u8`;

	// canPlayType() answers one of three ways: "", "maybe", or "probably".
	// Only "probably" is the platform actually claiming a native HLS demuxer —
	// this is how Safari answers, and it is the platform's own player all the
	// way down from there. "maybe" is a deliberate hedge some browsers give
	// for a MIME type they do not specifically recognise, not a yes: treating
	// it as native support handed a browser that cannot parse .m3u8 files a
	// raw playlist URL as its <audio src>, which fails at once with
	// MEDIA_ERR_SRC_NOT_SUPPORTED and stays failed — no tap, retry, or reload
	// changes a source the element has already rejected.
	if (el.player.canPlayType("application/vnd.apple.mpegurl") === "probably") {
		el.player.src = playlist;
	} else {
		const HlsCtor = await playerLibrary();
		// hls.js needs MediaSource, which iOS Safari has never shipped —
		// confirmed on a real iOS 16 device: no MediaSource, no
		// ManagedMediaSource, Hls.isSupported() false. Its own
		// canPlayType() hedge of "maybe" is Safari being unsure about the
		// MIME type, not a real "this device cannot play it" — the device
		// genuinely can, just not through hls.js. With no player library
		// able to run, native src is the only path left, so it is
		// attempted rather than leaving the element with nothing to play
		// and no way to ever notice.
		if (HlsCtor.isSupported()) {
			state.hls = new HlsCtor({ lowLatencyMode: true });
			state.hls.loadSource(playlist);
			// The same media element either way, so background playback and the
			// lock screen controls work the same on both paths.
			state.hls.attachMedia(el.player);
		} else {
			el.player.src = playlist;
		}
	}

	el.player.hidden = false;
	// A page that cannot start playing on its own is not a failure worth a
	// message: the element is on the page with its own controls.
	await el.player.play().catch(() => {});
}

function detach(): void {
	el.player.pause();
	if (state.hls) {
		state.hls.destroy();
		state.hls = null;
	}
	el.player.removeAttribute("src");
	el.player.load();
	el.player.hidden = true;
}

// --- is anybody broadcasting? -------------------------------------------

// The two failure states are told apart by their causes, never guessed at.
// "Not broadcasting" is the server answering that the Channel is not Live.
// "This phone is offline" is the request not reaching the server at all. They
// call for opposite responses — wait, or go and fix your phone — so the page
// must never report one when it means the other.
//
// Returns true for Live, false for not Live (a 5xx included: Listeners have no
// "server down" state), and null for could not ask.
async function channelIsLive(channel: string): Promise<boolean | null> {
	const status = await channelStatus(channel);
	if (status === "unknown") return null;
	return status === "live";
}

function setPhase(phase: Phase): void {
	state.phase = phase;
	render();
}

// Start a wait. `seconds` is how long, and the countdown is shown for the two
// phases that are waiting rather than playing.
function wait(seconds: number): void {
	state.delay = seconds;
	state.remaining = seconds;
	renderCountdown();
}

// The next wait after a failure: 2, 4, 8, 15, and then 15 for as long as the
// page is open.
function nextBackoff(): number {
	const seconds = BACKOFF[Math.min(state.attempt, BACKOFF.length - 1)];
	state.attempt += 1;
	return seconds;
}

async function ask(): Promise<void> {
	if (!state.channel || state.asking) return;
	const asked = state.channel;
	state.asking = true;
	const live = await channelIsLive(asked);
	state.asking = false;

	// The Listener changed Channel while this ask was in flight, so its answer
	// is about a Channel nobody is on any more. Acting on it would show one
	// Channel's state under another Channel's name.
	if (state.channel !== asked) return;

	// Remember what was heard, so that the Channel falls into the right section
	// if the Listener moves on. A Channel reached by a link has no section yet;
	// its first answer fixes it.
	if (live !== null) {
		state.live.set(asked, live);
		if (state.pinned === null) state.pinned = sectionOf(live);
	}

	if (live === true) {
		state.attempt = 0;
		if (!attached()) {
			try {
				await attach(state.channel);
			} catch {
				// attach() failed outright. Leave nothing half-attached behind
				// — detach() clears state.hls and paused goes back to true —
				// so the next poll sees attached() as false and tries again,
				// rather than a broken attempt permanently faking "playing".
				detach();
			}
		} else if (el.player.paused) {
			// Attached, Live, and still not sounding: an earlier play() was
			// refused. This asks again on every re-ask while playing or blocked
			// (WHILE_PLAYING, below) instead of giving up once attached, so a
			// stream that becomes available keeps being tried rather than
			// silently staying muted — in case the browser starts allowing it
			// (some do, once the page has been used a while) even though the
			// button below is what a Listener should actually rely on.
			await el.player.play().catch(() => {});
		}
		// The truth, read off the element itself rather than assumed: a play()
		// call issued from here is never gesture-backed, and every browser is
		// entitled to refuse exactly that. Claiming "now listening" over
		// silence was the bug; el.player.paused is what actually happened.
		setPhase(el.player.paused ? "blocked" : "playing");
		wait(WHILE_PLAYING);
		return;
	}

	if (live === false) {
		// The Channel is confirmed not Live, so there is nothing to play. The
		// offline case deliberately does not do this: the player recovers on its
		// own when the phone rejoins the network, and cutting it off would turn a
		// walk past a thick wall into the end of the service.
		if (attached()) detach();
		setPhase("notBroadcasting");
	} else {
		setPhase("offline");
	}
	wait(nextBackoff());
}

// One clock drives the countdown and the asks alike, so the number the Listener
// reads and the moment of the next attempt cannot drift apart.
function tick(): void {
	if (!state.channel || state.asking) return;
	state.remaining -= 1;
	if (state.remaining <= 0) {
		ask();
		return;
	}
	renderCountdown();
}

// A tap means somebody is watching and expects the next attempt to be prompt,
// so a manual retry resets the schedule rather than joining the queue. It is
// also, itself, a real gesture — see primePlayback() — so it re-unlocks the
// element in case the earlier tap that chose this Channel never got the
// chance to.
el.retry.addEventListener("click", () => {
	primePlayback();
	state.attempt = 0;
	ask();
});

// The escape hatch from the reduced landing view. Revealing the list does not
// itself change the current Channel or its playback.
el.chooseDifferent.addEventListener("click", () => {
	state.showChannelList = true;
	render();
	askAboutList();
});

// The one tap a blocked Listener needs. Unlike every play() call above, this
// one runs synchronously inside a real tap, so the browser honours it — the
// media is already loaded, so sound starts at once, with no reconnect wait.
el.tapToListen.addEventListener("click", async () => {
	try {
		await el.player.play();
		state.attempt = 0;
		setPhase("playing");
		wait(WHILE_PLAYING);
	} catch {
		// Still refused. Stays in "blocked"; the button stays offered.
	}
});

// --- start --------------------------------------------------------------

async function start(): Promise<void> {
	state.messages = await loadMessages();
	fillLanguages();

	try {
		await fillChannels();
	} catch {
		setPhase("idle");
		el.status.textContent = state.translate("channelsUnavailable");
		return;
	}

	// A Channel already named in the address is treated exactly as if it had
	// been tapped, except the full Channel List is not shown first. An unknown
	// or outdated id is not an error: it falls back to today's plain idle list.
	const requested = new URLSearchParams(location.search).get("channel");
	const named = requested ? state.channels.find((one) => one.id === requested) : undefined;
	if (named) {
		state.showChannelList = false;
		chooseChannel(named.id);
	} else {
		// The page makes no sound until a Channel is chosen. Somebody opening it
		// during prayer must not broadcast into the room, so nothing is attached
		// and the player has no source at all.
		setPhase("idle");
	}
	askAboutList();

	let ticks = 0;
	setInterval(() => {
		tick();
		ticks += 1;
		if (ticks % LIST_POLL === 0) askAboutList();
	}, 1000);
}

start().catch(() => {
	el.status.textContent = state.translate("channelsUnavailable");
});
