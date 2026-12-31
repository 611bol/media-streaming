// What the Broadcast Page knows and does: an Interpreter chooses an input and
// goes Live. BroadcastPage.tsx only draws this and forwards clicks.
//
// Publishing is WHIP over the browser's own WebRTC. The page builds a peer
// connection, posts the offer to the Channel's WHIP endpoint, and keeps the
// session URL the response returns so it can delete it on stop. Only the
// signalling travels through Caddy; after the exchange the audio goes straight
// to the media server's UDP port. The page does not need to know that, and
// whoever debugs it does.
//
// Why a plain class and not React state: the microphone, the level meter's
// Web Audio graph, the WebRTC session and the status poll must outlive any one
// render, and a re-render must never restart a poll (ADR 0009). They start
// once, in start(). dispose() stops only the status poll, the level meter's
// timer, the `pagehide` listener and the idle-activity listeners. It does not
// end a Live session, close the Web Audio graph or release the microphone:
// stop() does that. React receives a snapshot (`BroadcastView`) and nothing else.

import type { I18n } from "@lingui/core";

import { bestLanguage, createI18n, isLanguage } from "../shared/i18n";
import type { Language, MessageKey } from "../shared/i18n";
import type { Channel, ChannelStatus } from "../shared/channel";
import { Store } from "../shared/store";
import { RequestQueue } from "./request-queue";
import { channelStatusSignedIn, signInRefused } from "./sign-in";

// How often the page asks whether each Channel is Live. Two seconds is short
// enough that an Interpreter waiting for a colleague to stop sees the button
// enable without reloading, and that a Channel which dropped shows in the
// panel promptly. It is long enough to be nothing on a LAN.
//
// The media server logs one line per Channel per ask, and the page keeps asking
// while its own Interpreter is Live, so the panel stays true. So a Broadcast
// Page that is Live or in use all morning is the loudest thing in that log
// (an idle, non-Live page pauses after IDLE_POLL_MS). That is log volume, not load.
const STATUS_INTERVAL = 2000;

// How often the level meter is read. A meter driven by requestAnimationFrame
// stops when the tab is not visible, and an Interpreter minimising the window
// mid-service must not make the meter look like a dead input.
const LEVEL_INTERVAL = 100;

// The meter level (0 to 100) at which an Interpreter is taken to be speaking,
// and how long that reading is held. Speech has gaps between words, and a
// warning that flickered on each gap would be read as a fault. The hold keeps
// the warning steady until the Interpreter has been quiet for a moment.
const SPEECH_LEVEL = 15;
const SPEECH_HOLD = 1500;

// How long Stop waits for the server to answer before it ends the broadcast
// from this side anyway.
const STOP_TIMEOUT = 3000;

// How long a turn may go unanswered before:
//   - the panel stops showing what older answers said (per request), and
//   - a waiting Go Live or Stop press aborts the turn in progress (from when
//     that turn started — the whole poll turn, or an earlier press).
// With nobody waiting, a poll is NEVER given up. It may be renewing the sign-in
// while the provider is silent, and oauth2-proxy then stops the renewal too: the
// page would never hear the 401 that says the sign-in has expired. It may also be
// holding the browser's password prompt open, after Staff turned the fallback on,
// and an abort can close that prompt.
const UNANSWERED = 10000;

// How long the page's own Go Live or Stop request may take in the end. Far more
// than oauth2-proxy needs to give up a silent provider (docker-compose.yml).
const PRESS_TIMEOUT = 60000;

// How long an idle, non-Live Broadcast Page keeps polling before pausing. A
// tab left open on an awake Mac would otherwise poll every 2 seconds and renew
// the sign-in forever (ADR 0008 / story 5). While Live, polling never pauses.
const IDLE_POLL_MS = 30 * 60 * 1000;

export interface BroadcastControllerOptions {
	// Test override; production always uses IDLE_POLL_MS.
	idlePollMs?: number;
}

// What this machine remembers, and where. Client-side only: ADR 0001 is about
// server-side state, and a desk that is always the Mandarin desk should not
// need setting up every week.
const REMEMBERED_CHANNEL = "broadcast.channel";
const REMEMBERED_LANGUAGE = "broadcast.language";

function remember(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {
		// A browser with storage refused still works; it just forgets.
	}
}

function recall(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

// The interface language is chosen explicitly and remembered on this machine.
// Before any choice is made, open in the browser's preferred language where the
// page carries one, and in English otherwise.
export function startingLanguage(): Language {
	const chosen = recall(REMEMBERED_LANGUAGE);
	return isLanguage(chosen) ? chosen : bestLanguage(navigator.languages);
}

// The single most consequential lines on this page. All three of these default
// to on, they are tuned for conference calls, and on a sermon they pump and
// duck. The congregation must hear the line feed from the mixer, not a
// conference call filter's idea of it.
function audioConstraints(deviceId: string | null): MediaStreamConstraints {
	return {
		audio: {
			echoCancellation: false,
			noiseSuppression: false,
			autoGainControl: false,
			...(deviceId ? { deviceId: { exact: deviceId } } : {}),
		},
		video: false,
	};
}

// WHIP wants one offer carrying every candidate, so wait for the gathering to
// finish. It is capped: a network that never finishes gathering must not leave
// an Interpreter looking at a button that does nothing.
function gathered(connection: RTCPeerConnection): Promise<void> {
	if (connection.iceGatheringState === "complete") return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(cap);
			connection.removeEventListener("icegatheringstatechange", check);
			resolve();
		};
		const check = () => {
			if (connection.iceGatheringState === "complete") done();
		};
		const cap = setTimeout(done, 5000);
		connection.addEventListener("icegatheringstatechange", check);
	});
}

export interface AudioInput {
	deviceId: string;
	label: string;
}

// What the panel says about a Channel. A 5xx says nothing about a Channel, so
// the panel shows it as unknown.
export type PanelStatus = "live" | "notLive" | "unknown";

export function panelStatusOf(status: ChannelStatus | undefined): PanelStatus {
	return status === "live" || status === "notLive" ? status : "unknown";
}

// Everything the page shows is drawn from this, and from nothing else.
// `live` is the fact the whole page turns on: while it is true the Channel is
// occupied by this Interpreter, and the occupancy poll must not read that as
// somebody else.
export interface BroadcastView {
	language: Language;
	// The Channel List, and the Channel chosen from it.
	channels: Channel[];
	channel: string;
	// The inputs the operating system names, and the one in use.
	inputs: AudioInput[];
	input: string;
	hasStream: boolean;
	live: boolean;
	starting: boolean;
	// Muted is a kind of Live. The session is up and the Channel is held, and
	// the sending track sends silence.
	muted: boolean;
	// True while the meter has read speech within the last SPEECH_HOLD.
	speechHeard: boolean;
	occupied: boolean;
	// What the last poll found on each Channel.
	statuses: Readonly<Record<string, ChannelStatus>>;
	// True while any Channel's playlist answers 5xx: the media server is not
	// responding properly, whatever the Channel is doing.
	serverDown: boolean;
	// True from the moment oauth2-proxy refuses a request until a poll reaches
	// the media server again. A broadcast already Live carries on: its audio does
	// not pass through the sign-in (ADR 0008). The page must never reload then,
	// because the WebRTC session lives in it.
	signInExpired: boolean;
	message: MessageKey;
}

export class BroadcastController extends Store<BroadcastView> {
	readonly i18n: I18n;

	#occupancyKnown = false;
	#stream: MediaStream | null = null;
	// The level meter's graph. Held here so that nothing in it is collected;
	// see #meter() for why that matters.
	#audio: AudioContext | null = null;
	#analyser: AnalyserNode | null = null;
	#samples: Float32Array | null = null;
	#source: MediaStreamAudioSourceNode | null = null;
	#silence: GainNode | null = null;
	#levelTimer: ReturnType<typeof setInterval> | null = null;
	#statusTimer: ReturnType<typeof setInterval> | null = null;
	#levelListeners = new Set<(level: number) => void>();
	// When the meter last read speech, in milliseconds; 0 for never.
	#speechAt = 0;
	#connection: RTCPeerConnection | null = null;
	// The track the connection sends: a clone of the microphone's own track.
	// Muting disables this clone and never the original, which the level meter
	// reads. A disabled track reads as silence to everything downstream, so
	// muting the original would blind the meter and the muted-speech warning.
	#sendTrack: MediaStreamTrack | null = null;
	#sessionUrl: string | null = null;
	// True while Stop waits for the server's answer.
	#stopping = false;
	// Serializes polls, WHIP POST and WHIP DELETE so two requests never spend
	// the same single-use refresh token at once (ADR 0008).
	#queue = new RequestQueue({ unansweredMs: UNANSWERED, pressTimeoutMs: PRESS_TIMEOUT });
	// The poll now waiting or in flight, if any. A caller that arrives meanwhile
	// shares it, so a slow server never makes a line of polls. Go Live, Stop,
	// dispose() or the idle pause clears it so a late answer is discarded.
	#statusPoll: Promise<void> | null = null;
	readonly #idlePollMs: number;
	#lastActivityAt = Date.now();
	#pollPausedForIdle = false;
	#disposed = false;

	constructor(options: BroadcastControllerOptions = {}) {
		const language = startingLanguage();
		super({
			language,
			channels: [],
			channel: "",
			inputs: [],
			input: "",
			hasStream: false,
			live: false,
			starting: false,
			muted: true,
			speechHeard: false,
			occupied: false,
			statuses: {},
			serverDown: false,
			signInExpired: false,
			message: "statusIdle",
		});
		this.#idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
		this.i18n = createI18n(language);
	}

	protected override set(patch: Partial<BroadcastView>): void {
		if (this.#disposed) return;
		super.set(patch);
	}

	#say(message: MessageKey): void {
		this.set({ message });
	}

	// The level, 0 to 100, every LEVEL_INTERVAL. The meter writes it straight
	// into its own element, so ten readings a second never re-render the page.
	onLevel(listener: (level: number) => void): () => void {
		this.#levelListeners.add(listener);
		return () => this.#levelListeners.delete(listener);
	}

	// --- the language -----------------------------------------------------

	// It does not follow the selected Channel: an Interpreter machine is a fixed
	// desk used by the same person each week, and re-translating the page while
	// somebody browses the Channel dropdown would be worse than a setting they
	// set once.
	chooseLanguage(language: string): void {
		if (!isLanguage(language)) return;
		this.#noteActivity();
		remember(REMEMBERED_LANGUAGE, language);
		this.i18n.activate(language);
		this.set({ language });
	}

	// --- start and stop ---------------------------------------------------

	async start(): Promise<void> {
		this.#resetIdle();
		// Closing the page ends the session too. Otherwise the Channel stays held
		// until the session times out, and the Interpreter cannot come back to it.
		window.addEventListener("pagehide", this.#onPageHide);
		window.addEventListener("pointerdown", this.#onActivity);
		window.addEventListener("keydown", this.#onActivity);
		window.addEventListener("focus", this.#onActivity);
		document.addEventListener("visibilitychange", this.#onVisibilityChange);

		try {
			await this.#fillChannels();
		} catch {
			this.#say("channelsUnavailable");
			return;
		}
		if (this.state.signInExpired) return;

		try {
			await this.#fillInputs();
		} catch {
			this.#say("noMicrophone");
			return;
		}
		if (this.#disposed) return;

		this.#say("statusIdle");
		await this.refreshStatuses();
		if (this.#disposed) return;
		this.#statusTimer = setInterval(() => this.#scheduledPoll(), STATUS_INTERVAL);
	}

	dispose(): void {
		this.#disposed = true;
		this.#statusPoll = null;
		window.removeEventListener("pagehide", this.#onPageHide);
		window.removeEventListener("pointerdown", this.#onActivity);
		window.removeEventListener("keydown", this.#onActivity);
		window.removeEventListener("focus", this.#onActivity);
		document.removeEventListener("visibilitychange", this.#onVisibilityChange);
		if (this.#statusTimer) clearInterval(this.#statusTimer);
		if (this.#levelTimer) clearInterval(this.#levelTimer);
		this.#statusTimer = null;
		this.#levelTimer = null;
	}

	#onActivity = (): void => {
		this.#noteActivity();
	};

	#onVisibilityChange = (): void => {
		if (document.visibilityState === "visible") this.#noteActivity();
	};

	#resetIdle(): void {
		this.#lastActivityAt = Date.now();
		this.#pollPausedForIdle = false;
	}

	#noteActivity(): void {
		const wasPaused = this.#pollPausedForIdle;
		this.#resetIdle();
		if (wasPaused && !this.#disposed) {
			this.refreshStatuses();
		}
	}

	#scheduledPoll(): void {
		if (this.#disposed) return;
		if (this.state.live || this.state.starting) {
			this.#resetIdle();
			this.refreshStatuses();
			return;
		}
		if (Date.now() - this.#lastActivityAt >= this.#idlePollMs) {
			if (!this.#pollPausedForIdle) {
				this.#pollPausedForIdle = true;
				// Drop any poll still in flight so late answers cannot refill the panel.
				this.#statusPoll = null;
				// Clear stale Channel states while paused, but keep `serverDown` so
				// Go Live stays disabled until a fresh poll proves recovery.
				this.#showStatuses({}, this.state.serverDown);
			}
			return;
		}
		this.refreshStatuses();
	}

	// `keepalive` is what lets the request outlive the page.
	#onPageHide = (): void => {
		if (this.#sessionUrl) {
			fetch(this.#sessionUrl, { method: "DELETE", keepalive: true }).catch(() => {});
		}
	};

	// --- one request at a time --------------------------------------------

	// Two requests skip the queue. #fillChannels() runs before the first poll, so
	// it is alone. The DELETE of a page that is closing has no later turn to take.
	#pressInTurn(request: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
		this.#statusPoll = null;
		return this.#queue.enqueuePress(request);
	}

	// --- the Channels -----------------------------------------------------

	async #fillChannels(): Promise<void> {
		const response = await fetch("/channels.json", { cache: "no-store", redirect: "manual" });
		if (signInRefused(response)) {
			this.set({ signInExpired: true });
			return;
		}
		if (!response.ok) throw new Error(`the Channel List answered ${response.status}`);
		const { channels } = (await response.json()) as { channels: Channel[] };
		const chosen = recall(REMEMBERED_CHANNEL);
		const channel = channels.some((one) => one.id === chosen) ? (chosen as string) : (channels[0]?.id ?? "");
		this.set({ channels, channel });
	}

	chooseChannel(channel: string): void {
		this.#resetIdle();
		remember(REMEMBERED_CHANNEL, channel);
		this.#occupancyKnown = false;
		this.set({ channel, message: "statusIdle" });
		this.refreshStatuses();
	}

	// --- the microphone ---------------------------------------------------

	async #useInput(deviceId: string | null): Promise<void> {
		const stream = await navigator.mediaDevices.getUserMedia(audioConstraints(deviceId));

		// While Live, changing input must not interrupt the broadcast, so the track
		// is swapped inside the existing connection rather than reconnecting.
		const sender = this.#connection?.getSenders().find((one) => one.track?.kind === "audio");
		if (sender) {
			// The new input joins the connection as a clone, in the state the
			// Interpreter left the button in. A change of input must never unmute.
			const sendTrack = stream.getAudioTracks()[0].clone();
			sendTrack.enabled = !this.state.muted;
			await sender.replaceTrack(sendTrack);
			// Mute or Stop may have been pressed during the swap.
			sendTrack.enabled = !this.state.muted;
			this.#sendTrack?.stop();
			this.#sendTrack = sendTrack;
		}

		for (const track of this.#stream?.getTracks() ?? []) track.stop();
		this.#stream = stream;
		this.#meter(stream);
		this.set({ hasStream: true });
	}

	async #fillInputs(): Promise<void> {
		// A browser names no device until it has given the page a microphone, so
		// the permission has to come first. That same stream drives the level
		// meter, which is why the page has one from the moment it loads.
		await this.#useInput(null);

		const devices = await navigator.mediaDevices.enumerateDevices();
		// Named as the operating system names them. Nothing here is translated:
		// these words come from the Interpreter's own machine.
		const inputs = devices
			.filter((one) => one.kind === "audioinput")
			.map((device) => ({ deviceId: device.deviceId, label: device.label || device.deviceId }));
		const active = this.#stream?.getAudioTracks()[0]?.getSettings().deviceId;
		this.set({ inputs, input: active ?? inputs[0]?.deviceId ?? "" });
	}

	chooseInput(deviceId: string): void {
		this.#noteActivity();
		this.set({ input: deviceId });
		this.#useInput(deviceId).catch(() => this.#say("noMicrophone"));
	}

	// The level meter, driven from the same captured audio the Interpreter is
	// about to broadcast. It answers one question before they go Live: is this
	// input receiving sound at all?
	//
	// Every node it builds is held on this object, and that is load-bearing
	// rather than tidy. A Web Audio graph whose nodes nothing references is
	// collected even while it is connected and running, and the meter then
	// reads a steady zero — which looks exactly like a dead input, at the one
	// moment the meter exists to rule that out.
	#meter(stream: MediaStream): void {
		this.#audio ??= new AudioContext();
		// A context may open suspended. Nothing is played out of it — this graph
		// only measures — so there is no gesture to wait for.
		this.#audio.resume().catch(() => {});

		if (!this.#analyser) {
			this.#analyser = this.#audio.createAnalyser();
			this.#analyser.fftSize = 1024;
			this.#samples = new Float32Array(this.#analyser.fftSize);

			// The analyser must lead somewhere, or it is never pulled and reads a
			// steady silence — which looks exactly like the dead input this meter
			// exists to rule out. So it runs on through a gain of zero to the
			// speakers. Nothing is heard: the Interpreter's own voice coming back
			// out of the machine at the sound desk would feed straight into the
			// mixer.
			this.#silence = this.#audio.createGain();
			this.#silence.gain.value = 0;
			this.#analyser.connect(this.#silence);
			this.#silence.connect(this.#audio.destination);
		}

		// Changing input re-points the meter at the new stream.
		this.#source?.disconnect();
		this.#source = this.#audio.createMediaStreamSource(stream);
		this.#source.connect(this.#analyser);

		if (this.#levelTimer) clearInterval(this.#levelTimer);
		this.#levelTimer = setInterval(() => {
			const analyser = this.#analyser as AnalyserNode;
			const samples = this.#samples as Float32Array;
			analyser.getFloatTimeDomainData(samples);
			let sum = 0;
			for (const sample of samples) sum += sample * sample;
			// Root mean square, scaled so that ordinary speech fills much of the
			// bar rather than a tenth of it.
			const level = Math.min(100, Math.round(Math.sqrt(sum / samples.length) * 300));
			for (const listener of this.#levelListeners) listener(level);
			if (level >= SPEECH_LEVEL) this.#speechAt = Date.now();
			const speechHeard = Date.now() - this.#speechAt < SPEECH_HOLD;
			if (speechHeard !== this.state.speechHeard) this.set({ speechHeard });
		}, LEVEL_INTERVAL);
	}

	// --- whether each Channel is Live -------------------------------------

	// Read from each Channel's own playlist on this page's own origin, not from
	// the control API, so ADR 0004 is untouched and no control API is exposed. A
	// 200 means Live and a 404 means not Live.
	//
	// This is ADVISORY. The playlist appears slightly after a publisher starts and
	// lingers briefly after one drops, so the answer can be stale. It drives the
	// UI only. The real enforcement is `overridePublisher: false` in the server
	// configuration, which refuses a second publisher outright.
	//
	// One poll reads all six Channels: the panel shows them all, and the selected
	// one is the Channel whose answer decides whether the go-live button is
	// enabled.
	refreshStatuses(): Promise<void> {
		if (this.#disposed) return Promise.resolve();
		if (this.#statusPoll) return this.#statusPoll;
		const poll: Promise<void> = this.#queue
			.enqueue((signal) => this.#pollStatuses(signal, () => !this.#disposed && this.#statusPoll === poll))
			.finally(() => {
				if (this.#statusPoll === poll) this.#statusPoll = null;
			});
		this.#statusPoll = poll;
		return poll;
	}

	// `wanted` turns false when Go Live, Stop, dispose() or the idle pause runs.
	// What this poll has learned is then out of date and must not be shown after it.
	async #pollStatuses(signal: AbortSignal, wanted: () => boolean): Promise<void> {
		// One Channel after another, never together, for the reason RequestQueue gives.
		// A renewal can become due between any two of these, so to send the first
		// one ahead of the others is not enough.
		let statuses: Record<string, ChannelStatus> = {};
		for (const { id } of this.state.channels) {
			if (!wanted()) return;
			const unanswered = setTimeout(() => {
				if (wanted()) this.#showStatuses({}, this.state.serverDown);
			}, UNANSWERED);
			const answer = await channelStatusSignedIn(id, signal);
			clearTimeout(unanswered);
			if (!wanted()) return;
			// About the sign-in, not about a Channel: the others would say the same.
			if (answer === "signInExpired") {
				this.#markSignInExpired();
				return;
			}
			statuses[id] = answer;
		}
		if (!wanted()) return;
		const answers = Object.values(statuses);

		// Only an answer from the media server shows that the sign-in is good
		// again. A 5xx may come from in front of it, and no answer shows nothing.
		if (answers.includes("live") || answers.includes("notLive")) this.set({ signInExpired: false });

		// The panel is told about every Channel, always. But while this Interpreter
		// is Live the playlist is answering because of them. Reading that as
		// somebody else would disable the page against its own user.
		const serverDown = answers.includes("down");
		// The server may have stopped in the middle of this poll. The answers from
		// before that are out of date, and must not call a Channel free.
		if (serverDown) statuses = {};
		this.#showStatuses(statuses, serverDown);
	}

	// A Channel that `statuses` does not name is one the page knows nothing about.
	#showStatuses(statuses: Record<string, ChannelStatus>, serverDown = false): void {
		if (this.state.live || this.state.starting) {
			this.set({ statuses, serverDown });
			return;
		}

		const selected = statuses[this.state.channel];
		if (selected !== "live" && selected !== "notLive") {
			this.#occupancyKnown = false;
			this.set({ statuses, serverDown, occupied: false, message: "occupancyUnknown" });
			return;
		}

		// A Channel that has become free again since the last look, or a first
		// answer, is news worth showing. An unchanged answer is not, so a message
		// the Interpreter is reading is left alone.
		const occupied = selected === "live";
		const changed = !this.#occupancyKnown || occupied !== this.state.occupied;
		this.#occupancyKnown = true;
		this.set({
			statuses,
			serverDown,
			occupied,
			...(changed ? { message: occupied ? "occupied" : "statusIdle" } : {}),
		});
	}

	// The page now knows nothing about any Channel or about the media server, so
	// it stops saying anything about them. While Live, nothing else changes: the
	// session, the sending track and the message stay as they are.
	#markSignInExpired(): void {
		const idle = !this.state.live && !this.state.starting;
		const news = !this.state.signInExpired;
		this.#occupancyKnown = false;
		this.set({
			signInExpired: true,
			statuses: {},
			serverDown: false,
			occupied: false,
			...(idle && news ? { message: "statusIdle" } : {}),
		});
	}

	// --- going Live -------------------------------------------------------

	goLive = async (): Promise<void> => {
		const stream = this.#stream;
		if (this.state.live || this.state.starting || !stream) return;
		this.#resetIdle();
		this.set({ starting: true, message: "statusStarting" });

		const channel = this.state.channel;
		const connection = new RTCPeerConnection({ iceServers: [] });
		this.#connection = connection;

		// A connection that drops must be reported in words. An Interpreter left
		// speaking into a silent stall has no way to know.
		connection.addEventListener("connectionstatechange", () => {
			if (this.state.live && ["failed", "closed"].includes(connection.connectionState)) {
				const message = this.#stopping ? "statusIdle" : "connectionFailed";
				this.#teardown();
				this.#say(message);
			}
		});

		try {
			// Going Live starts Muted. The track is disabled before it is added, so
			// not one frame of the room reaches the Channel before the Interpreter
			// chooses to be heard.
			this.set({ muted: true });
			this.#sendTrack = stream.getAudioTracks()[0].clone();
			this.#sendTrack.enabled = false;
			connection.addTrack(this.#sendTrack, stream);
			await connection.setLocalDescription(await connection.createOffer());
			await gathered(connection);

			const response = await this.#pressInTurn((signal) =>
				fetch(`/${channel}/whip`, {
					method: "POST",
					redirect: "manual",
					signal,
					headers: { "Content-Type": "application/sdp" },
					// Non-null, not optional: setLocalDescription() above guarantees this
					// is set. Sending `undefined` on a null localDescription would post
					// an empty offer to the WHIP endpoint instead of failing loudly.
					body: connection.localDescription!.sdp,
				}),
			);

			if (signInRefused(response)) {
				this.#teardown();
				this.set({ starting: false, message: "statusIdle" });
				this.#markSignInExpired();
				return;
			}

			if (!response.ok) {
				// The server refuses a second publisher. That is the enforcement the
				// occupancy poll is only a hint about, so ask again and say which of
				// the two things happened.
				this.#teardown();
				this.set({ starting: false });
				// Any poll that waits now begins after the refusal, so its answer is new.
				await this.refreshStatuses();
				if (!this.state.occupied) this.#say("connectionFailed");
				return;
			}

			// The session resource, to be deleted on stop. A session left behind
			// holds the Channel until it times out on ICE disconnect, and during
			// that time the Interpreter cannot retake their own Channel.
			const location = response.headers.get("Location");
			this.#sessionUrl = location ? new URL(location, window.location.href).href : null;

			await connection.setRemoteDescription({ type: "answer", sdp: await response.text() });

			this.set({ live: true, starting: false, message: "broadcastStatusMuted" });
		} catch {
			this.#teardown();
			this.set({ starting: false, message: "connectionFailed" });
		}
	};

	// Mute and unmute only enable and disable the sending track. The WebRTC
	// session stays up and the media server keeps the path, so unmuting is
	// instant and nobody waits for a reconnect.
	toggleMute = (): void => {
		if (!this.state.live || !this.#sendTrack || this.#stopping) return;
		const muted = !this.state.muted;
		this.#sendTrack.enabled = !muted;
		this.set({ muted, message: muted ? "broadcastStatusMuted" : "statusLive" });
	};

	#teardown(): void {
		this.set({ live: false, muted: true });
		this.#sendTrack?.stop();
		this.#sendTrack = null;
		this.#sessionUrl = null;
		this.#stopping = false;
		if (this.#connection) {
			this.#connection.close();
			this.#connection = null;
		}
	}

	// The server ends the session first, and then the page lets go of it. An
	// expired sign-in refuses the DELETE, and the page must still hold the
	// session then, or nobody could end it cleanly after signing in again. The
	// congregation stops hearing the Interpreter at once in every case.
	stop = async (): Promise<void> => {
		if (!this.state.live || this.#stopping) return;
		this.#resetIdle();
		this.#stopping = true;
		const connection = this.#connection;
		// Muted in the state too, not only on the track: a change of input during
		// the wait reads the state, and the page must not say "You are heard".
		if (this.#sendTrack) this.#sendTrack.enabled = false;
		this.set({ muted: true, message: "broadcastStatusMuted" });
		const refused = await this.#deleteSession();

		// The connection dropped meanwhile, and was let go of then. The Interpreter
		// may be going Live again already, on a connection that is not this one's.
		if (this.#connection !== connection) {
			if (refused) this.#markSignInExpired();
			return;
		}

		if (refused) {
			// Still Live, and still Muted: nothing unmutes while #stopping is true.
			this.#stopping = false;
			this.#markSignInExpired();
			return;
		}

		this.#teardown();
		this.#occupancyKnown = false;
		this.#say("statusIdle");
		this.refreshStatuses();
	};

	// True when the sign-in refused it. A server that does not answer, or not in
	// time, must not keep an Interpreter Live who pressed Stop. The time includes
	// the wait for a turn. A DELETE that comes too late still goes out in its turn,
	// before any new Go Live.
	async #deleteSession(): Promise<boolean> {
		const url = this.#sessionUrl;
		if (!url) return false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), STOP_TIMEOUT);
		});
		const answer = this.#pressInTurn((signal) => fetch(url, { method: "DELETE", redirect: "manual", signal })).catch(() => null);
		const response = await Promise.race([answer, timeout]);
		clearTimeout(timer);
		return response !== null && signInRefused(response);
	}
}
