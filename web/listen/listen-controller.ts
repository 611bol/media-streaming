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

import type Hls from "hls.js";

import { bestLanguage, isLanguage } from "../shared/i18n";
import type { Language } from "../shared/i18n";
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

// How often the page asks about every Channel, in seconds. The grid is always
// on screen, so this poll always runs, playing or not. A Channel that goes
// Live reaches the top of the grid within about this long, and fifty Listeners
// add one small request per Channel per interval.
export const LIST_POLL = 3;

// How many asks in a row (WHILE_PLAYING apart) the element may sit still,
// not paused, before the page rebuilds playback (#12). An element that played
// and then stops moving is silent, whatever its state says: hls.js that gave
// up on a stream during an outage leaves it exactly like that, for good. One
// ask that finds it still already stops the page saying "Playing".
export const STALL_ASKS = 2;

// How many asks a rebuilt player may take to start moving before the page
// rebuilds it again. Longer than STALL_ASKS: a fresh session has a playlist,
// an initialisation segment and the first parts to fetch first.
export const RECOVERY_ASKS = 5;

// The one fact the whole page turns on.
//   stopped   the Listener tapped the playing tile. The Channel stays chosen
//             and attached, and nothing starts it again but another tap.
export type Phase = "idle" | "connecting" | "playing" | "blocked" | "stopped" | "notBroadcasting" | "offline";

// The two sections of the Channel List.
export type Section = "live" | "rest";

function sectionOf(live: boolean): Section {
	return live ? "live" : "rest";
}

// What one Channel tile shows (#41). Each has its own mark and one short
// English word, and the word is part of the tile's accessible name, so a
// screen reader says it too.
//   live      the Channel is Live, and this phone is not playing it
//   playing   the chosen Channel is sounding on this phone
//   ready     the chosen Channel is Live and silent, and one tap on it plays
//             it: the Listener stopped it, or the browser refused to start
//             it without a tap (#29)
//   waiting   the chosen Channel was tapped and is not Live yet
//   notLive   the Channel is not Live. Never "Offline": that is this phone.
//   none      this phone cannot reach the server, so nothing is known
export type TileState = "live" | "playing" | "ready" | "waiting" | "notLive" | "none";

// The words. They are English only, and deliberately not in the Lingui
// catalogues: #41 keeps one translated message on the Listen Page, the
// phone-offline message, and the marks carry the meaning for everyone else.
export const MARK_WORD: Record<TileState, string> = {
	live: "Live",
	playing: "Playing",
	ready: "Tap to play",
	waiting: "Waiting",
	notLive: "Not live",
	none: "",
};

// The church's logo, as GET /branding.json describes it (#39). `logo: null`
// means no band. `logoDark` is null whenever `logo` is. `churchName` is the
// logo's alt text, and "" makes it decoration.
export interface Branding {
	churchName: string;
	logo: string | null;
	logoDark: string | null;
}

// Where the page remembers the language of the last Channel this phone heard,
// so that the phone-offline message is first in that language on a later
// visit too. A per-phone convenience: a phone that refuses storage simply
// falls back to its own language.
const HEARD_LANGUAGE_KEY = "listen.heardLanguage";

function rememberedLanguage(): Language | null {
	try {
		const stored = localStorage.getItem(HEARD_LANGUAGE_KEY);
		return isLanguage(stored) ? stored : null;
	} catch {
		return null;
	}
}

function rememberLanguage(language: Language): void {
	try {
		localStorage.setItem(HEARD_LANGUAGE_KEY, language);
	} catch {
		// Storage refused. The message falls back to the phone's language.
	}
}

// Where the page remembers the last Channel this phone heard, so that the
// next visit starts it on its own (#29). Kept on the phone, never sent
// anywhere. A Channel named in the address wins over it.
const HEARD_CHANNEL_KEY = "listen.channel";

function rememberedChannel(): string | null {
	try {
		return localStorage.getItem(HEARD_CHANNEL_KEY);
	} catch {
		return null;
	}
}

function rememberChannel(id: string): void {
	try {
		localStorage.setItem(HEARD_CHANNEL_KEY, id);
	} catch {
		// Storage refused. The next visit starts with nothing chosen.
	}
}

function forgetChannel(): void {
	try {
		localStorage.removeItem(HEARD_CHANNEL_KEY);
	} catch {
		// Nothing to forget.
	}
}

// How far behind the end of a native player's seekable range "the live
// moment" is. The end itself is the newest part the server has; starting
// exactly there leaves nothing buffered. About PART-HOLD-BACK
// (2.5 × hlsPartDuration in mediamtx.yml: ~0.54s at 200ms parts).
const LIVE_HOLD_BACK = 0.6;

function brandingFrom(value: unknown): Branding | null {
	if (!value || typeof value !== "object") return null;
	const { churchName, logo, logoDark } = value as Record<string, unknown>;
	const url = (one: unknown) => (typeof one === "string" && one !== "" ? one : null);
	const light = url(logo);
	if (!light) return null;
	return {
		churchName: typeof churchName === "string" ? churchName : "",
		logo: light,
		logoDark: url(logoDark),
	};
}

// Everything the page shows is drawn from this, and from nothing else.
export interface ListenView {
	channels: Channel[];
	// The chosen Channel's id, or null before a tap.
	channel: string | null;
	phase: Phase;
	// The wait now running: its full length, and what is left of it.
	delay: number;
	remaining: number;
	// What the page last heard about each Channel's own playlist. A Channel with
	// no entry has not been heard from, and is shown as not Live.
	live: Readonly<Record<string, boolean>>;
	// Whether the last request this page made reached the server. null: no
	// request has come back yet. false is the one state the phone-offline
	// strip shows for, and the only one: a 404 or a 5xx is the server
	// answering, so it is never this.
	reachable: boolean | null;
	// The section the chosen Channel was in when the Listener chose it, which is
	// where it stays for as long as it is chosen. null: not yet known.
	pinned: Section | null;
	// Whether the platform's own player is on screen: only once something is
	// attached to it.
	playerShown: boolean;
	// The logo band, or null for no band (#39).
	branding: Branding | null;
	// The language the phone-offline message is shown in first: that of the
	// last Channel this phone heard, else the phone's own language.
	offlineLanguage: Language;
}

// The two phases in which the page is waiting rather than playing. The page
// shows no countdown and no retry button: the wait is published on #status
// only. They differ in what is wrong, which is the whole point of telling them
// apart: "Waiting" on the tile, or the phone-offline strip.
export function waiting(phase: Phase): boolean {
	return phase === "notBroadcasting" || phase === "offline";
}

// The Channel List, split in two: Live Channels first, then the rest.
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

// The grid's order: Live Channels first, then the rest, each in Channel List
// order, with the chosen Channel pinned (see sections()).
export function grid(view: ListenView): Channel[] {
	const { live, rest } = sections(view);
	return [...live, ...rest];
}

// What one tile shows. One place decides it, from what the page knows, so the
// marks and the words can never disagree.
export function tileState(view: ListenView, channel: Channel): TileState {
	// The phone cannot reach the server: nothing it last heard is still known.
	if (view.reachable === false) return "none";
	const live = view.live[channel.id] ?? false;
	if (channel.id !== view.channel) return live ? "live" : "notLive";
	if (view.phase === "playing") return "playing";
	if (view.phase === "notBroadcasting") return "waiting";
	// Stopped, or refused by the browser: one tap plays it while it is Live.
	// While it is not, the mark says so, so a Listener who stopped learns that
	// the Interpreter stopped too.
	if (view.phase === "stopped" || view.phase === "blocked") return live ? "ready" : "notLive";
	// Tapped, and the answer is not in yet.
	return live ? "live" : "waiting";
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
	// True while this controller itself calls play() or pause(). In a real
	// browser the element's "play" and "pause" events fire after the call
	// returns, when this is false again, so it guards only a DOM that fires
	// them inside the call (HappyDOM does). The real guard is the phase: the
	// listeners act only on a pause while "playing" and a play while
	// "stopped", and every call the page makes either happens in another phase
	// or changes the phase in the same synchronous step, before the event
	// arrives.
	#ownMedia = false;
	// What the page knows about whether the sound is really moving (#12). The
	// element's position at the last ask, or null when there is nothing to
	// compare with yet: just attached, or just moved to the live moment.
	#lastTime: number | null = null;
	// Whether the element has moved since it was attached. Only then can a
	// still element be a stall: one that has not started yet is not one.
	#moved = false;
	// Asks in a row that found the element still.
	#still = 0;
	// True from a rebuild until the rebuilt player is heard moving. Until
	// then the chosen tile never says "Playing".
	#recovering = false;
	// Rebuilds in a row with no sound between them, for their schedule.
	#rebuilds = 0;
	// Bumped whenever playback is detached, stopped, or switched, so an
	// in-flight attach() or play() cannot clobber a newer phase or schedule.
	#session = 0;

	constructor() {
		super({
			channels: [],
			channel: null,
			phase: "idle",
			delay: 0,
			remaining: 0,
			live: {},
			reachable: null,
			pinned: null,
			playerShown: false,
			branding: null,
			// The last Channel this phone heard, else the phone's own language
			// where it is one of the six, else English.
			offlineLanguage: rememberedLanguage() ?? bestLanguage(navigator.languages),
		});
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
		if (!player || player === this.#player) return;
		this.#player = player;
		player.addEventListener("pause", this.#pausedElsewhere);
		player.addEventListener("play", this.#playedElsewhere);
		player.addEventListener("error", this.#failed);
	};

	// The element failed (#12). In this project that is nearly always
	// MediaError code 4, MEDIA_ERR_SRC_NOT_SUPPORTED, and it is not a fault
	// of the phone or the codec: a rapid stop and play, or a resume after the
	// server closed an idle HLS session, hands the demuxer something that is
	// not media. The real codec fault, iOS and Opus, was code 3, and every
	// Listener now plays AAC (ADR 0006). So the page never names a cause to
	// the Listener. It rebuilds playback from the top of the playlist, on a
	// fresh session — see docs/issues/hls-playback-dies-on-rapid-replay.md.
	#failed = (): void => {
		if (!this.#attached()) return;
		this.#rebuild();
	};

	// The page has no player controls of its own, but the lock screen's Now
	// Playing controls, and a phone call, still pause and play the element.
	// A pause from there is a Stop, exactly as a tap on the playing tile is,
	// so the page never fights it by starting the sound again.
	#pausedElsewhere = (): void => {
		if (this.#ownMedia || this.state.phase !== "playing") return;
		if (this.#playerElement().ended) return;
		this.#session += 1;
		this.set({ phase: "stopped" });
	};

	// And a play from there, while stopped, is a resume: from the live moment.
	#playedElsewhere = (): void => {
		if (this.#ownMedia || this.state.phase !== "stopped") return;
		this.#toLiveEdge();
		this.#attempt = 0;
		this.#playing();
		this.#wait(WHILE_PLAYING);
	};

	// play() and pause() on the element, marked as the page's own.
	#play(): Promise<void> {
		this.#ownMedia = true;
		try {
			return this.#playerElement().play();
		} finally {
			this.#ownMedia = false;
		}
	}

	#pause(): void {
		this.#ownMedia = true;
		try {
			this.#playerElement().pause();
		} finally {
			this.#ownMedia = false;
		}
	}

	#playerElement(): HTMLAudioElement {
		if (!this.#player) throw new Error("the Listen Page has no <audio> element");
		return this.#player;
	}

	// --- start and stop ---------------------------------------------------

	async start(): Promise<void> {
		// The logo band is asked for beside the Channel List, never before it:
		// a page with no logo is still a working page.
		void this.#loadBranding();

		// One clock drives the countdown, the asks, and the list poll, so the
		// moment of the next attempt and the number published for it cannot
		// drift apart. It starts before the Channel List is in, so that a phone
		// that could not load the list keeps trying to.
		let ticks = 0;
		this.#clock = setInterval(() => {
			ticks += 1;
			if (this.state.channels.length === 0) {
				if (ticks % LIST_POLL === 0) void this.#loadChannels();
				return;
			}
			// Check movement on a steady cadence, even while #ask() is backed
			// off during an outage, so a buffer that ran dry mid-outage is
			// never mistaken for live audio when the server answers again (#12).
			if (ticks % WHILE_PLAYING === 0 && this.#player && this.#attached() && !this.#player.paused) {
				this.#observe(this.#player);
			}
			this.#tick();
			if (ticks % LIST_POLL === 0) void this.#askAboutList();
		}, 1000);

		await this.#loadChannels();
	}

	// The Channel List. A request that gets no answer at all is this phone not
	// reaching the server (the page itself came from it), so it shows the
	// phone-offline strip. An error status, or a body that is not the list, is
	// the server answering: the phone reached it, so the strip stays away. In
	// both cases the list stays empty and the clock asks again.
	async #loadChannels(): Promise<void> {
		let response: Response;
		try {
			response = await fetch("/channels.json", { cache: "no-store" });
		} catch {
			this.set({ reachable: false });
			return;
		}
		let channels: Channel[];
		try {
			if (!response.ok) throw new Error(`the Channel List answered ${response.status}`);
			({ channels } = (await response.json()) as { channels: Channel[] });
		} catch {
			this.set({ reachable: true });
			return;
		}
		if (this.#disposed || this.state.channels.length > 0) return;
		this.set({ channels, reachable: true });

		// A Channel already named in the address is treated exactly as if it had
		// been tapped. An unknown or outdated id is not an error: nothing is
		// chosen, and the grid is as it always is.
		const requested = new URLSearchParams(location.search).get("channel");
		const named = requested ? channels.find((one) => one.id === requested) : undefined;
		// Failing that, the last Channel this phone heard (#29). One that no
		// longer exists is forgotten.
		const recalled = rememberedChannel();
		const remembered = recalled ? channels.find((one) => one.id === recalled) : undefined;
		if (recalled && !remembered) forgetChannel();
		// The page makes no sound until a Channel is chosen. Somebody opening it
		// during prayer for the first time must not broadcast into the room, so
		// with no Channel named and none remembered nothing is attached and the
		// player has no source at all. Either attempt may still be refused by
		// the browser, with no tap behind it: the tile then says "Tap to play".
		const chosen = named ?? remembered;
		if (chosen) this.chooseChannel(chosen.id);
		void this.#askAboutList();
	}

	// GET /branding.json (#39). Anything but a usable answer is no band: a
	// missing logo is not a fault, and the page never says so.
	async #loadBranding(): Promise<void> {
		try {
			const response = await fetch("/branding.json", { cache: "no-store" });
			if (!response.ok) return;
			const branding = brandingFrom(await response.json());
			this.set({ branding });
		} catch {
			// No band.
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#session += 1;
		if (this.#clock) clearInterval(this.#clock);
		this.#clock = null;
		this.#hls?.destroy();
		this.#hls = null;
		if (this.#player) {
			this.#player.removeEventListener("pause", this.#pausedElsewhere);
			this.#player.removeEventListener("play", this.#playedElsewhere);
			this.#player.removeEventListener("error", this.#failed);
		}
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

	// A tap on a Channel tile: the one action a Listener has (#29). The tile
	// only ever calls this.
	//
	//   another tile        chooses that Channel: it plays, or waits until it
	//                       is Live and then starts on its own
	//   the playing tile    stops it
	//   the stopped tile    plays it again, from the live moment
	//   the refused tile    starts the sound the browser would not start
	//                       without a tap
	//   the waiting tile    asks again now, and the schedule starts again at
	//                       its shortest wait
	//
	// It must run synchronously inside the tap: see primePlayback().
	tap(id: string): void {
		if (id !== this.state.channel) {
			this.chooseChannel(id);
			return;
		}
		switch (this.state.phase) {
			case "playing":
				this.#stop();
				return;
			case "blocked":
				void this.tapToListen();
				return;
			case "stopped":
				this.#resume(id);
				return;
			default:
				this.chooseChannel(id);
		}
	}

	// Stop. The element pauses and keeps its source, so the next tap needs no
	// reconnect; nothing starts it again but a tap. The list poll keeps
	// asking about the Channel, so its tile shows it if the Interpreter stops
	// meanwhile.
	#stop(): void {
		this.#session += 1;
		this.set({ phase: "stopped" });
		this.#pause();
	}

	// Play again after a Stop. When the page last heard the Channel was not
	// Live, or nothing is attached any more, it starts afresh: it waits for
	// the Channel and starts on its own once it is Live.
	#resume(id: string): void {
		if (this.state.live[id] === false || !this.#attached()) {
			this.chooseChannel(id);
			return;
		}
		this.#attempt = 0;
		this.set({ phase: "connecting" });
		void this.tapToListen();
	}

	// One tap. It starts the audio. It must run synchronously inside the tap:
	// see primePlayback(). The same Channel again is a manual retry: a tap
	// means somebody is watching and expects the next attempt to be prompt, so
	// the schedule starts again at its shortest wait rather than joining the
	// queue, and the tap re-unlocks the element.
	chooseChannel(id: string): void {
		const channel = this.state.channels.find((one) => one.id === id);
		if (!channel) return;

		const changed = this.state.channel !== id;
		// A stopped Channel chosen again starts afresh, on the live moment.
		const stopped = this.state.phase === "stopped";
		// Tapping a Channel that is already recovering or stalled detaches it
		// too, so the tap starts a fresh session rather than claiming "Playing"
		// over silence.
		const stalled = !changed && (this.#recovering || this.#still > 0);
		// Every tap is a fresh choice, the same Channel again included: the
		// Channel's section may have changed since it was last chosen.
		const heard = this.state.live[id];
		this.set({ channel: id, pinned: heard === undefined ? null : sectionOf(heard) });
		this.#reflectChannelInAddress(id);

		// Changing Channel switches the audio, with no reload. The old encoding is
		// let go first so that two are never attached at once.
		if (changed || stopped || stalled) this.#detach();

		this.#session += 1;
		this.#attempt = 0;
		this.#recovering = stalled;
		this.#rebuilds = 0;
		this.set({ phase: "connecting" });
		this.#primePlayback();
		void this.#ask();
	}

	// The one tap a blocked or stopped Listener needs. Unlike every play()
	// call the retry loop makes, this one runs synchronously inside a real
	// tap, so the browser honours it — the media is already loaded, so sound
	// starts at once, with no reconnect wait. It starts from the live moment,
	// never from what the element buffered while it was silent.
	async tapToListen(): Promise<void> {
		const channel = this.state.channel;
		const session = this.#session;
		// Another tap changed the Channel, stopped it, or a rebuild detached it
		// while play() was pending: that newer state wins.
		const overtaken = () =>
			this.#disposed ||
			this.state.channel !== channel ||
			this.state.phase === "stopped" ||
			this.#session !== session;
		this.#toLiveEdge();
		try {
			await this.#play();
		} catch (error) {
			// Still refused. Another tap on the tile tries again. Any other
			// failure is the media failing, not the browser refusing: the
			// element's own error rebuilds it (#failed), and the next ask reads
			// what happened.
			if (!overtaken() && (error as DOMException | null)?.name === "NotAllowedError") this.set({ phase: "blocked" });
			return;
		}
		if (overtaken()) return;
		this.#attempt = 0;
		// A rebuilt player is "Playing" only once it is heard moving (#12).
		if (this.#recovering) this.set({ phase: "connecting" });
		else this.#playing();
		this.#wait(WHILE_PLAYING);
	}

	// Moves the element to the live moment. Starting or resuming always lands
	// there, never on a stale buffer (#29); nothing corrects the position while
	// the sound is already playing. hls.js knows the live moment itself; a
	// native player reports it as the end of its seekable range.
	#toLiveEdge(): void {
		const player = this.#playerElement();
		// The position jumps here, which is not the sound moving or sticking.
		this.#lastTime = null;
		this.#still = 0;
		try {
			if (this.#hls) {
				const edge = this.#hls.liveSyncPosition;
				if (edge !== null && Number.isFinite(edge)) player.currentTime = edge;
				return;
			}
			const seekable = player.seekable;
			if (!seekable || seekable.length === 0) return;
			const last = seekable.length - 1;
			const end = seekable.end(last);
			if (Number.isFinite(end)) player.currentTime = Math.max(seekable.start(last), end - LIVE_HOLD_BACK);
		} catch {
			// A player that cannot seek yet starts where it is.
		}
	}

	// The chosen Channel is sounding. It is the Channel the next visit starts
	// on its own, and its language becomes the one the phone-offline message
	// is shown in first, now and on a later visit.
	#playing(): void {
		const channel = this.state.channels.find((one) => one.id === this.state.channel);
		if (channel) rememberChannel(channel.id);
		const language = channel && isLanguage(channel.language) ? channel.language : null;
		if (language && language !== this.state.offlineLanguage) rememberLanguage(language);
		this.set({ phase: "playing", ...(language ? { offlineLanguage: language } : {}) });
	}

	// One round of questions about every Channel, as often as LIST_POLL says. The
	// chosen Channel is asked about too, so that what the page knows of it stays
	// fresh; it is pinned, so it does not move. A request that gets no answer at
	// all leaves that Channel as it was, so a walk past a thick wall does not
	// reorder the grid; a round in which nothing answered is this phone off the
	// network.
	async #askAboutList(): Promise<void> {
		if (this.#listAsking) return;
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
		if (Object.keys(heard).length === 0) {
			this.set({ reachable: false });
			return;
		}
		const wasOffline = this.state.phase === "offline";
		this.set({ live: { ...this.state.live, ...heard }, reachable: true });
		if (!this.#disposed && wasOffline && this.state.channel && !this.#asking) void this.#ask();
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
		this.#play().catch(() => {});
	}

	#attached(): boolean {
		return Boolean(this.#hls) || Boolean(this.#playerElement().getAttribute("src"));
	}

	// The AAC encoding of the chosen Channel, and never any other. Every Listener
	// plays it on every device; see ADR 0006.
	async #attach(channel: string, session: number): Promise<void> {
		if (this.#disposed || this.#session !== session) return;
		const player = this.#playerElement();
		const playlist = `/hls/${channel}-aac/index.m3u8`;
		this.#lastTime = null;
		this.#moved = false;
		this.#still = 0;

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
			if (this.#disposed || this.#session !== session || this.#attached()) return;
			// hls.js needs MediaSource, which iOS Safari has never shipped —
			// confirmed on a real iOS 16 device: no MediaSource, no
			// ManagedMediaSource, Hls.isSupported() false. Its own canPlayType()
			// hedge of "maybe" is Safari being unsure about the MIME type, not a
			// real "this device cannot play it". With no player library able to
			// run, native src is the only path left, so it is attempted rather
			// than leaving the element with nothing to play.
			if (HlsCtor.isSupported()) {
				const hls = new HlsCtor({
					lowLatencyMode: true,
					// Allow smooth playback-rate catch-up so a Listener who joins slightly
					// behind the live edge (or drifts after a brief Wi-Fi hiccup) converges
					// back to PART-HOLD-BACK instead of staying permanently behind.
					// Leave liveSyncDuration / liveMaxLatencyDuration unset so PART-HOLD-BACK
					// from the server playlist continues to drive targetLatency.
					maxLiveSyncPlaybackRate: 1.2,
					// Bound retained past audio so a 90-minute service does not grow memory.
					backBufferLength: 10,
				});
				this.#hls = hls;
				// A fatal error is hls.js giving up on the stream for good, which
				// leaves the element silent, at the end of its buffer, forever.
				// The page rebuilds it, after hls.js has finished telling.
				hls.on(HlsCtor.Events.ERROR, (_event, data) => {
					if (!data.fatal) return;
					setTimeout(() => {
						if (this.#hls === hls) this.#failed();
					}, 0);
				});
				hls.loadSource(playlist);
				// The same media element either way, so background playback and the
				// lock screen controls work the same on both paths.
				this.#hls.attachMedia(player);
			} else {
				player.src = playlist;
			}
		}

		if (this.#disposed || this.#session !== session) return;
		this.set({ playerShown: true });
		// A browser may refuse this play(), with no tap behind it. That is not a
		// failure worth a message: ask() reads `paused`, and the tile says
		// "Tap to play".
		await this.#play().catch(() => {});
	}

	// Playback is rebuilt from the top: the old player and its HLS session are
	// let go, and the next ask attaches the Channel again, on a fresh session,
	// at the live moment (#12). Nobody has to tap anything. The first rebuild
	// asks at once; one that follows another with no sound between them waits
	// on the retry schedule, so a stream that keeps failing is not hammered.
	// A Listener who stopped stays stopped: their next tap attaches afresh.
	#rebuild(): void {
		if (this.#disposed) return;
		this.#detach();
		if (this.state.phase === "stopped") return;
		this.#recovering = true;
		this.set({ phase: "connecting" });
		this.#rebuilds += 1;
		if (this.#rebuilds === 1) {
			this.#wait(WHILE_PLAYING);
			void this.#ask();
		} else {
			this.#wait(BACKOFF[Math.min(this.#rebuilds - 2, BACKOFF.length - 1)]);
		}
	}

	// Reads whether the sound moved since the last check, and keeps count of
	// the checks in a row that found it still. Only an element that is not
	// paused is checked: a paused one is not meant to move.
	#observe(player: HTMLAudioElement): void {
		const now = player.currentTime;
		const prev = this.#lastTime;
		this.#lastTime = now;
		// First check after attach() or #toLiveEdge() establishes the baseline
		// rather than treating the missing previous sample as a stall (except
		// while recovering, where a rebuilt player must start moving within
		// RECOVERY_ASKS checks).
		if (prev === null) {
			if (this.#recovering) this.#still += 1;
			return;
		}
		if (now > prev) {
			this.#moved = true;
			this.#still = 0;
			this.#recovering = false;
			this.#rebuilds = 0;
		} else if (this.#moved || this.#recovering) {
			this.#still += 1;
			if (this.state.phase === "playing") this.set({ phase: "connecting" });
		}
	}

	#detach(): void {
		this.#session += 1;
		this.#lastTime = null;
		this.#moved = false;
		this.#still = 0;
		const player = this.#playerElement();
		this.#pause();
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
		// Channel's state under another Channel's name. And a Listener who
		// stopped meanwhile stays stopped.
		if (this.state.channel !== asked || this.state.phase === "stopped") return;

		// Remember what was heard, so that the Channel falls into the right section
		// if the Listener moves on. A Channel reached by a link has no section yet;
		// its first answer fixes it.
		if (live !== null) {
			this.set({
				live: { ...this.state.live, [asked]: live },
				pinned: this.state.pinned ?? sectionOf(live),
				reachable: true,
			});
		}

		const player = this.#playerElement();

		if (live === true) {
			this.#attempt = 0;
			if (this.#attached() && !player.paused && (this.#recovering || this.#still > 0)) {
				// Attached, not paused, and silent: it played and then stuck, or
				// a rebuild has not started moving yet. Never "Playing" over that.
				if (this.#still >= (this.#recovering ? RECOVERY_ASKS : STALL_ASKS)) {
					this.#rebuild();
					return;
				}
				this.set({ phase: "connecting" });
				this.#wait(WHILE_PLAYING);
				return;
			}
			const session = this.#session;
			if (!this.#attached()) {
				try {
					await this.#attach(asked, session);
				} catch {
					// attach() failed outright. Leave nothing half-attached behind
					// — detach() clears the library and paused goes back to true —
					// so the next poll sees attached() as false and tries again,
					// rather than a broken attempt permanently faking "playing" or
					// claiming "Tap to play" over a sourceless element.
					if (this.#disposed || this.state.channel !== asked || this.#session !== session) return;
					this.#detach();
					this.set({ phase: "connecting" });
					this.#wait(WHILE_PLAYING);
					return;
				}
			} else if (player.paused) {
				// Attached, Live, and still not sounding: an earlier play() was
				// refused. This asks again on every re-ask while playing or blocked
				// (WHILE_PLAYING) instead of giving up once attached, in case the
				// browser starts allowing it — even though the tap-to-listen
				// button is what a Listener should actually rely on. The element
				// sat paused on an old buffer, so this start lands on the live
				// moment too, as a tap's does.
				this.#toLiveEdge();
				await this.#play().catch(() => {});
			}
			// A Stop, Channel switch, or #failed()->#rebuild() while attach() or
			// play() was pending bumped #session: that newer state (and its
			// backoff schedule) wins.
			if (this.#disposed || this.state.channel !== asked || this.#session !== session) return;
			// The truth, read off the element itself rather than assumed: a play()
			// call issued from here is never gesture-backed, and every browser is
			// entitled to refuse exactly that. Claiming "now listening" over
			// silence was a real bug; `paused` is what actually happened.
			// A rebuilt player is "Playing" only once it is heard moving.
			if (player.paused) this.set({ phase: "blocked" });
			else if (this.#recovering) this.set({ phase: "connecting" });
			else this.#playing();
			this.#wait(WHILE_PLAYING);
			return;
		}

		if (live === false) {
			// The Channel is confirmed not Live, so there is nothing to play. The
			// offline case deliberately does not do this: the player recovers on its
			// own when the phone rejoins the network, and cutting it off would turn a
			// walk past a thick wall into the end of the service.
			if (this.#attached()) this.#detach();
			this.#recovering = false;
			this.#rebuilds = 0;
			this.set({ phase: "notBroadcasting" });
		} else {
			this.set({ phase: "offline", reachable: false });
		}
		this.#wait(this.#nextBackoff());
	}

	#tick(): void {
		// Stopped: only a tap starts it again. The list poll still runs.
		if (!this.state.channel || this.#asking || this.state.phase === "stopped") return;
		const remaining = this.state.remaining - 1;
		if (remaining <= 0) {
			void this.#ask();
			return;
		}
		this.set({ remaining });
	}
}
