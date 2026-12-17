// What the Listen Page knows and does: its state, its timers, its polls, and
// the one <audio> element. ListenPage.tsx only draws this and forwards taps.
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
//
// Why a plain class and not React state: a re-render must never restart the
// retry timers or the playlist polls, and React must never replace the
// <audio> element (ADR 0009). The timers start once, in start(), and stop
// once, in dispose(). React receives a snapshot (`ListenView`) and nothing
// else; the element is handed over once, through setPlayer().

import type { I18n } from "@lingui/core";
import type Hls from "hls.js";

import { FALLBACK, bestLanguage, createI18n, isLanguage } from "../shared/i18n";
import type { Language, MessageKey } from "../shared/i18n";
import { channelStatus } from "../shared/channel";
import type { Channel } from "../shared/channel";
import { Store } from "../shared/store";

// The retry schedule, in seconds, for a Channel that is not playing. The last
// entry is held for as long as the page is open: a Listener who arrives early,
// or whose Interpreter has not set up yet, must still get audio when it starts,
// and a page that gives up quietly is worse than no page.
export const BACKOFF = [2, 4, 8, 15];

// How long the page waits between asks while it IS playing. The Interpreter
// stopping has to reach the Listener promptly, or they sit listening to silence
// believing the translation is still running.
export const WHILE_PLAYING = 2;

// How often the page asks about every Channel while the Channel List is on
// screen, in seconds. A Channel that goes Live reaches the top of the list
// within about this long, and fifty Listeners add one small request per
// Channel per interval and nothing while they are playing with the list hidden.
export const LIST_POLL = 3;

// The one fact the whole page turns on.
export type Phase = "idle" | "connecting" | "playing" | "blocked" | "notBroadcasting" | "offline";

// The two sections of the Channel List.
export type Section = "live" | "rest";

function sectionOf(live: boolean): Section {
	return live ? "live" : "rest";
}

// The message for each phase. One place decides what the page shows, from what
// the page knows, so the words and the controls can never disagree.
export const MESSAGE: Record<Phase, MessageKey> = {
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

// Everything the page shows is drawn from this, and from nothing else.
export interface ListenView {
	language: Language;
	channels: Channel[];
	// The chosen Channel's id, or null before a tap.
	channel: string | null;
	// False only while landing on a Channel already named in the address, so
	// that a Listener who followed a link meets one prompt in their own
	// language rather than the full list first. The "choose a different
	// language" link sets this back to true and nothing else does.
	showChannelList: boolean;
	phase: Phase;
	// A fault that replaces the phase's own message: the Channel List could
	// not be loaded at all.
	failure: MessageKey | null;
	// The wait now running: its full length, and what is left of it.
	delay: number;
	remaining: number;
	// What the page last heard about each Channel's own playlist. A Channel with
	// no entry has not been heard from, and is shown as not Live.
	live: Readonly<Record<string, boolean>>;
	// False until the server has answered one question about the list, so the
	// page does not claim "nothing is Live" before it has heard anything. A
	// phone that cannot reach the server leaves it false.
	polled: boolean;
	// The section the chosen Channel was in when the Listener chose it, which is
	// where it stays for as long as it is chosen. null: not yet known.
	pinned: Section | null;
	// Whether the platform's own player is on screen: only once something is
	// attached to it.
	playerShown: boolean;
}

// The two phases in which the page is waiting rather than playing. Both show a
// countdown and a retry button; they differ in what they say is wrong, which is
// the whole point of telling them apart.
export function waiting(phase: Phase): boolean {
	return phase === "notBroadcasting" || phase === "offline";
}

// The Channel List, split in two: Live Channels first, the rest collapsed below.
// Each section follows the Channel List's own order, so a language is always in
// the same place; the page derives the sections from the list and never adds or
// removes a Channel (ADR 0004).
//
// The chosen Channel is pinned. It stays in the section it was in when it was
// chosen, so the screen a Listener is reading never moves away from them, and
// its own wait, message and retry schedule carry on as they always did.
export function sections(view: ListenView): { live: Channel[]; rest: Channel[] } {
	const inLive = (channel: Channel) =>
		channel.id === view.channel ? view.pinned === "live" : (view.live[channel.id] ?? false);
	return {
		live: view.channels.filter(inLive),
		rest: view.channels.filter((channel) => !inLive(channel)),
	};
}

declare global {
	interface Window {
		Hls?: typeof Hls;
	}
}

// The player library. hls.js is an npm dependency (package.json), pinned at
// 1.5.20's "light" build — dropping alternate audio tracks, subtitles and EME,
// none of which a single mono voice needs. It is imported dynamically, so Vite
// bundles it as its own chunk rather than folding it into the page's main
// bundle, and that chunk is fetched only where the browser cannot play the
// playlist itself — and, like every other asset this page loads, only from
// this building's own Caddy, never a CDN.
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

export class ListenController extends Store<ListenView> {
	readonly i18n: I18n;

	// An explicit choice is respected from then on. Choosing a Channel sets the
	// language only while the Listener has not said otherwise.
	#languageChosen = false;
	// Which entry of BACKOFF the next wait uses.
	#attempt = 0;
	// True while an ask about the chosen Channel is in flight, so a slow answer
	// cannot start a second.
	#asking = false;
	// True while a round of questions about the list is in flight.
	#listAsking = false;
	#hls: Hls | null = null;
	#player: HTMLAudioElement | null = null;
	#clock: ReturnType<typeof setInterval> | null = null;
	#disposed = false;

	constructor() {
		// Before any choice is made, open in the browser's preferred language
		// where the page carries one, and in English otherwise.
		const language = bestLanguage(navigator.languages);
		super({
			language,
			channels: [],
			channel: null,
			showChannelList: true,
			phase: "idle",
			failure: null,
			delay: 0,
			remaining: 0,
			live: {},
			polled: false,
			pinned: null,
			playerShown: false,
		});
		this.i18n = createI18n(language);
	}

	protected override set(patch: Partial<ListenView>): void {
		// A scenario or a page that has gone away must not keep drawing.
		if (this.#disposed) return;
		super.set(patch);
	}

	// The <audio> element, handed over once by the component that renders it.
	// React renders it once and never replaces it: iOS background audio
	// depends on that one element (CLAUDE.md).
	setPlayer = (player: HTMLAudioElement | null): void => {
		if (player) this.#player = player;
	};

	#playerElement(): HTMLAudioElement {
		if (!this.#player) throw new Error("the Listen Page has no <audio> element");
		return this.#player;
	}

	// --- the language -----------------------------------------------------

	useLanguage(language: string): void {
		// A Channel's own `language` field is a plain string from the
		// hand-authored Channel List (ADR 0004). One this page has no
		// catalogue for falls back to English rather than showing ids.
		const chosen = isLanguage(language) ? language : FALLBACK;
		this.i18n.activate(chosen);
		this.set({ language: chosen });
	}

	chooseLanguage(language: string): void {
		this.#languageChosen = true;
		this.useLanguage(language);
	}

	// --- start and stop ---------------------------------------------------

	async start(): Promise<void> {
		try {
			const response = await fetch("/channels.json", { cache: "no-store" });
			if (!response.ok) throw new Error(`the Channel List answered ${response.status}`);
			const { channels } = (await response.json()) as { channels: Channel[] };
			if (this.#disposed) return;
			this.set({ channels });
		} catch {
			this.set({ phase: "idle", failure: "channelsUnavailable" });
			return;
		}

		// A Channel already named in the address is treated exactly as if it had
		// been tapped, except the full Channel List is not shown first. An unknown
		// or outdated id is not an error: it falls back to the plain idle list.
		const requested = new URLSearchParams(location.search).get("channel");
		const named = requested ? this.state.channels.find((one) => one.id === requested) : undefined;
		if (named) {
			this.set({ showChannelList: false });
			this.chooseChannel(named.id);
		} else {
			// The page makes no sound until a Channel is chosen. Somebody opening it
			// during prayer must not broadcast into the room, so nothing is attached
			// and the player has no source at all.
			this.set({ phase: "idle" });
		}
		this.#askAboutList();

		// One clock drives the countdown, the asks, and the list poll, so the
		// number the Listener reads and the moment of the next attempt cannot
		// drift apart.
		let ticks = 0;
		this.#clock = setInterval(() => {
			this.#tick();
			ticks += 1;
			if (ticks % LIST_POLL === 0) this.#askAboutList();
		}, 1000);
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#clock) clearInterval(this.#clock);
		this.#clock = null;
		this.#hls?.destroy();
		this.#hls = null;
	}

	// --- the Channels -----------------------------------------------------

	// The address always names the current Channel, so it can be re-shared,
	// bookmarked, or printed as a QR code by anyone. `replaceState`, not
	// `pushState`: switching Channel a few times must not turn the back button
	// into a way to step through them.
	#reflectChannelInAddress(id: string): void {
		const url = new URL(location.href);
		url.searchParams.set("channel", id);
		history.replaceState(null, "", url);
	}

	// One tap. It starts the audio, and it puts the page into that Channel's
	// language, because choosing a Channel is choosing a language — that is the
	// whole point of this page for someone who reads nothing else.
	//
	// It must run synchronously inside the tap: see primePlayback().
	chooseChannel(id: string): void {
		const channel = this.state.channels.find((one) => one.id === id);
		if (!channel) return;

		const changed = this.state.channel !== id;
		// Every tap is a fresh choice, the same Channel again included: the Listener
		// may have come back from "choose a different language" long after the
		// Channel's section changed.
		const heard = this.state.live[id];
		this.set({ channel: id, pinned: heard === undefined ? null : sectionOf(heard) });
		this.#reflectChannelInAddress(id);

		if (!this.#languageChosen && channel.language) this.useLanguage(channel.language);

		// Changing Channel switches the audio, with no reload. The old encoding is
		// let go first so that two are never attached at once.
		if (changed) this.#detach();

		this.#primePlayback();

		this.#attempt = 0;
		this.set({ phase: "connecting" });
		this.#ask();
	}

	// The escape hatch from the reduced landing view. Revealing the list does not
	// itself change the current Channel or its playback.
	showList(): void {
		this.set({ showChannelList: true });
		this.#askAboutList();
	}

	// A tap means somebody is watching and expects the next attempt to be prompt,
	// so a manual retry resets the schedule rather than joining the queue. It is
	// also, itself, a real gesture — see primePlayback() — so it re-unlocks the
	// element in case the earlier tap that chose this Channel never got the
	// chance to.
	retry(): void {
		this.#primePlayback();
		this.#attempt = 0;
		this.#ask();
	}

	// The one tap a blocked Listener needs. Unlike every play() call the retry
	// loop makes, this one runs synchronously inside a real tap, so the browser
	// honours it — the media is already loaded, so sound starts at once, with no
	// reconnect wait.
	async tapToListen(): Promise<void> {
		try {
			await this.#playerElement().play();
			this.#attempt = 0;
			this.set({ phase: "playing" });
			this.#wait(WHILE_PLAYING);
		} catch {
			// Still refused. Stays in "blocked"; the button stays offered.
		}
	}

	// One round of questions about every Channel, as often as LIST_POLL says and
	// only while the list is on screen. The chosen Channel is asked about too, so
	// that what the page knows of it stays fresh; it is pinned, so it does not
	// move. A request that gets no answer at all leaves that Channel as it was, so
	// a walk past a thick wall does not empty the list. `polled` waits for a real
	// answer for the same reason.
	async #askAboutList(): Promise<void> {
		if (this.#listAsking || !this.state.showChannelList) return;
		this.#listAsking = true;
		const heard: Record<string, boolean> = {};
		try {
			await Promise.all(
				this.state.channels.map(async (channel) => {
					const live = await channelIsLive(channel.id);
					if (live !== null) heard[channel.id] = live;
				}),
			);
		} finally {
			this.#listAsking = false;
		}
		if (Object.keys(heard).length === 0) return;
		this.set({ live: { ...this.state.live, ...heard }, polled: true });
	}

	// --- playing it -------------------------------------------------------

	// A tap is a real user gesture; the checks in ask() below are not — they cross
	// a network round trip first (channelIsLive), and by the time attach() calls
	// play() the browser, Safari especially, no longer treats it as gesture-driven
	// and silently refuses to start audio. That was a real bug: the page said
	// "listening" while nothing played until a Listener pressed the player's own
	// button.
	//
	// Calling play() here, synchronously, before that round trip, fixes it. Safari
	// and Chrome remember that THIS element was played from a real tap and keep
	// honouring programmatic play() calls on it afterwards, even with no source
	// yet and even once the gesture itself has passed. So this call is expected to
	// fail — there is nothing to play yet — and is thrown away; what matters is
	// that it happened inside the click.
	#primePlayback(): void {
		this.#playerElement().play().catch(() => {});
	}

	#attached(): boolean {
		return Boolean(this.#hls) || Boolean(this.#playerElement().getAttribute("src"));
	}

	// The AAC encoding of the chosen Channel, and never any other. Every Listener
	// plays it on every device; see ADR 0006.
	async #attach(channel: string): Promise<void> {
		const player = this.#playerElement();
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
		if (player.canPlayType("application/vnd.apple.mpegurl") === "probably") {
			player.src = playlist;
		} else {
			const HlsCtor = await playerLibrary();
			// hls.js needs MediaSource, which iOS Safari has never shipped —
			// confirmed on a real iOS 16 device: no MediaSource, no
			// ManagedMediaSource, Hls.isSupported() false. Its own canPlayType()
			// hedge of "maybe" is Safari being unsure about the MIME type, not a
			// real "this device cannot play it". With no player library able to
			// run, native src is the only path left, so it is attempted rather
			// than leaving the element with nothing to play.
			if (HlsCtor.isSupported()) {
				this.#hls = new HlsCtor({ lowLatencyMode: true });
				this.#hls.loadSource(playlist);
				// The same media element either way, so background playback and the
				// lock screen controls work the same on both paths.
				this.#hls.attachMedia(player);
			} else {
				player.src = playlist;
			}
		}

		this.set({ playerShown: true });
		// A page that cannot start playing on its own is not a failure worth a
		// message: the element is on the page with its own controls.
		await player.play().catch(() => {});
	}

	#detach(): void {
		const player = this.#playerElement();
		player.pause();
		if (this.#hls) {
			this.#hls.destroy();
			this.#hls = null;
		}
		player.removeAttribute("src");
		player.load();
		this.set({ playerShown: false });
	}

	// --- is anybody broadcasting? -----------------------------------------

	// Start a wait. `seconds` is how long, and the countdown is shown for the two
	// phases that are waiting rather than playing.
	#wait(seconds: number): void {
		this.set({ delay: seconds, remaining: seconds });
	}

	// The next wait after a failure: 2, 4, 8, 15, and then 15 for as long as the
	// page is open.
	#nextBackoff(): number {
		const seconds = BACKOFF[Math.min(this.#attempt, BACKOFF.length - 1)];
		this.#attempt += 1;
		return seconds;
	}

	async #ask(): Promise<void> {
		const asked = this.state.channel;
		if (!asked || this.#asking) return;
		this.#asking = true;
		const live = await channelIsLive(asked);
		this.#asking = false;
		if (this.#disposed) return;

		// The Listener changed Channel while this ask was in flight, so its answer
		// is about a Channel nobody is on any more. Acting on it would show one
		// Channel's state under another Channel's name.
		if (this.state.channel !== asked) return;

		// Remember what was heard, so that the Channel falls into the right section
		// if the Listener moves on. A Channel reached by a link has no section yet;
		// its first answer fixes it.
		if (live !== null) {
			this.set({
				live: { ...this.state.live, [asked]: live },
				pinned: this.state.pinned ?? sectionOf(live),
			});
		}

		const player = this.#playerElement();
		if (live === true) {
			this.#attempt = 0;
			if (!this.#attached()) {
				try {
					await this.#attach(asked);
				} catch {
					// attach() failed outright. Leave nothing half-attached behind
					// — detach() clears the library and paused goes back to true —
					// so the next poll sees attached() as false and tries again,
					// rather than a broken attempt permanently faking "playing".
					this.#detach();
				}
			} else if (player.paused) {
				// Attached, Live, and still not sounding: an earlier play() was
				// refused. This asks again on every re-ask while playing or blocked
				// (WHILE_PLAYING) instead of giving up once attached, in case the
				// browser starts allowing it — even though the tap-to-listen
				// button is what a Listener should actually rely on.
				await player.play().catch(() => {});
			}
			// The truth, read off the element itself rather than assumed: a play()
			// call issued from here is never gesture-backed, and every browser is
			// entitled to refuse exactly that. Claiming "now listening" over
			// silence was a real bug; `paused` is what actually happened.
			this.set({ phase: player.paused ? "blocked" : "playing" });
			this.#wait(WHILE_PLAYING);
			return;
		}

		if (live === false) {
			// The Channel is confirmed not Live, so there is nothing to play. The
			// offline case deliberately does not do this: the player recovers on its
			// own when the phone rejoins the network, and cutting it off would turn a
			// walk past a thick wall into the end of the service.
			if (this.#attached()) this.#detach();
			this.set({ phase: "notBroadcasting" });
		} else {
			this.set({ phase: "offline" });
		}
		this.#wait(this.#nextBackoff());
	}

	#tick(): void {
		if (!this.state.channel || this.#asking) return;
		const remaining = this.state.remaining - 1;
		if (remaining <= 0) {
			this.#ask();
			return;
		}
		this.set({ remaining });
	}
}
