// The Broadcast Page: an Interpreter chooses an input and goes Live.
//
// Publishing is WHIP over the browser's own WebRTC. The page builds a peer
// connection, posts the offer to the Channel's WHIP endpoint, and keeps the
// session URL the response returns so it can delete it on stop. Only the
// signalling travels through Caddy; after the exchange the audio goes straight
// to the media server's UDP port. The page does not need to know that, and
// whoever debugs it does.

import { FALLBACK, applyTranslations, bestLanguage, loadMessages, translator } from "../shared/i18n";
import type { Language, MessageKey, Messages } from "../shared/i18n";
import { required } from "../shared/dom";
import type { Channel } from "../shared/channel";

// How often the page asks whether each Channel is Live. Two seconds is short
// enough that an Interpreter waiting for a colleague to stop sees the button
// enable without reloading, and that a Channel which dropped shows in the
// panel promptly. It is long enough to be nothing on a LAN.
//
// The media server logs one line per Channel per ask, and the page keeps asking
// while its own Interpreter is Live, so the panel stays true. So a Broadcast
// Page left open all morning is the loudest thing in that log. That is log
// volume, not load.
const OCCUPANCY_INTERVAL = 2000;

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

// What this machine remembers, and where. Client-side only: ADR 0001 is about
// server-side state, and a desk that is always the Mandarin desk should not
// need setting up every week.
const REMEMBERED_CHANNEL = "broadcast.channel";
const REMEMBERED_LANGUAGE = "broadcast.language";

const el = {
	language: required<HTMLSelectElement>("#language"),
	channel: required<HTMLSelectElement>("#channel"),
	input: required<HTMLSelectElement>("#input"),
	level: required<HTMLElement>("#level"),
	levelFill: required<HTMLElement>("#level-fill"),
	goLive: required<HTMLButtonElement>("#golive"),
	stop: required<HTMLButtonElement>("#stop"),
	status: required<HTMLElement>("#status"),
	note: required<HTMLElement>("#note"),
	panel: required<HTMLElement>("#channel-panel"),
	banner: required<HTMLElement>("#server-banner"),
	mute: required<HTMLButtonElement>("#mute"),
	muteLabel: required<HTMLElement>("#mute-label"),
	warning: required<HTMLElement>("#muted-warning"),
};

// What one read of a Channel's playlist can mean. `live` is a 200 and `notLive`
// is a 404. `down` is a 5xx: the media server is not responding properly, which
// says nothing about the Channel. `unknown` is everything else, including no
// answer at all. Only `notLive` may ever be read as "free".
type ChannelStatus = "live" | "notLive" | "down" | "unknown";

interface AppState {
	messages: Messages | null;
	translate: (key: MessageKey) => string;
	language: string;
	stream: MediaStream | null;
	// The level meter's graph. Held here so that nothing in it is collected;
	// see meter() for why that matters.
	audio: AudioContext | null;
	analyser: AnalyserNode | null;
	samples: Float32Array | null;
	source: MediaStreamAudioSourceNode | null;
	silence: GainNode | null;
	// `ReturnType<typeof setInterval>`, not `number`: this project's tsconfig
	// pulls in `@types/node` alongside DOM, and Node's `setInterval` returns a
	// `Timeout` object rather than a number — the type has to match whichever
	// global actually resolves here.
	levelTimer: ReturnType<typeof setInterval> | null;
	connection: RTCPeerConnection | null;
	// The track the connection sends: a clone of the microphone's own track.
	// Muting disables this clone and never the original, which the level meter
	// reads. A disabled track reads as silence to everything downstream, so
	// muting the original would blind the meter and the muted-speech warning.
	sendTrack: MediaStreamTrack | null;
	// Muted is a kind of Live. The session is up and the Channel is held, and
	// the sending track sends silence.
	muted: boolean;
	// When the meter last read speech, in milliseconds; 0 for never.
	speechAt: number;
	sessionUrl: string | null;
	live: boolean;
	starting: boolean;
	occupied: boolean;
	occupancyKnown: boolean;
	// The Channel List, and what the last poll found on each of its Channels.
	channels: Channel[];
	statuses: Record<string, ChannelStatus>;
	// True while any Channel's playlist answers 5xx: the media server is not
	// responding properly, whatever the Channel is doing.
	serverDown: boolean;
	message: MessageKey;
}

// Everything the page knows. `live` is the fact the whole page turns on: while
// it is true the Channel is occupied by this Interpreter, and the occupancy
// poll must not read that as somebody else.
const state: AppState = {
	messages: null,
	translate: (key) => key,
	language: FALLBACK,
	stream: null,
	audio: null,
	analyser: null,
	samples: null,
	source: null,
	silence: null,
	levelTimer: null,
	connection: null,
	sendTrack: null,
	muted: true,
	speechAt: 0,
	sessionUrl: null,
	live: false,
	starting: false,
	occupied: false,
	occupancyKnown: false,
	channels: [],
	statuses: {},
	serverDown: false,
	message: "statusIdle",
};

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

// --- what the page says -------------------------------------------------

// One place decides what the page shows, from what the page knows. Every other
// function changes the facts and calls this, so the controls and the words can
// never disagree with each other.
function render(): void {
	const t = state.translate;

	document.title = t("pageTitle");
	document.documentElement.lang = state.language;
	applyTranslations(document, t);

	el.goLive.hidden = state.live;
	el.stop.hidden = !state.live;

	// The button is disabled on an occupied Channel, before it is pressed. The
	// server refuses a second publisher outright, so offering the button anyway
	// would produce a confusing failure at the worst possible moment.
	el.goLive.disabled =
		state.starting || (!state.live && state.occupied) || !state.stream || state.serverDown;

	// A server that is not responding is not a Channel that is free. The banner
	// says so in words, and the go-live button above is disabled with it.
	el.banner.hidden = !state.serverDown;
	el.banner.textContent = t("broadcastServerDown");

	// The button is a toggle. Its state is in its colour, its icon, its words,
	// and `aria-pressed`, which is true while Muted.
	el.mute.hidden = !state.live;
	el.mute.dataset.state = state.muted ? "muted" : "heard";
	el.mute.setAttribute("aria-pressed", String(state.muted));
	el.muteLabel.textContent = t(state.muted ? "broadcastMuteMuted" : "broadcastMuteHeard");
	el.warning.textContent = t("broadcastMutedSpeech");
	renderWarning();

	el.status.textContent = t(state.message);
	el.status.dataset.state = state.live ? "live" : "idle";

	// The recovery window is stated rather than left as a surprise. An
	// Interpreter whose browser crashed meets their own stale session here.
	el.note.textContent = state.occupied && !state.live ? t("recoveryNote") : "";

	renderPanel();
}

// The warning shows while the Interpreter is Muted and the meter has read
// speech lately. Unmuting clears it at once, because it asks the state first.
function renderWarning(): void {
	el.warning.hidden = !(state.live && state.muted && Date.now() - state.speechAt < SPEECH_HOLD);
}

const PANEL_WORDS: Record<ChannelStatus, MessageKey> = {
	live: "broadcastPanelLive",
	notLive: "broadcastPanelNotLive",
	down: "broadcastPanelUnknown",
	unknown: "broadcastPanelUnknown",
};

// The panel shows what the last poll found on every Channel. A Channel the
// poll has not reached yet reads as unknown, never as not Live.
function renderPanel(): void {
	for (const row of el.panel.querySelectorAll<HTMLElement>("li[data-channel]")) {
		const status = state.statuses[row.dataset.channel as string] ?? "unknown";
		row.dataset.status = status === "down" ? "unknown" : status;
		row.querySelector(".panel-status")!.textContent = state.translate(PANEL_WORDS[status]);
	}
}

function say(message: MessageKey): void {
	state.message = message;
	render();
}

// --- the language -------------------------------------------------------

// The interface language is chosen explicitly and remembered on this machine.
// It does not follow the selected Channel: an Interpreter machine is a fixed
// desk used by the same person each week, and re-translating the page while
// somebody browses the Channel dropdown would be worse than a setting they set
// once.
function useLanguage(language: string): void {
	state.language = language;
	// `language` arrives at runtime — from localStorage, from a browser's
	// `navigator.languages`, from `<select>.value` — never proven at compile
	// time to be one of the table's own keys. `fillLanguages` only ever offers
	// this function a value drawn from `Object.keys(state.messages)`, so the
	// cast is safe in practice, not just convenient.
	state.translate = translator(state.messages!, language as Language);
	el.language.value = language;
	render();
}

function fillLanguages(): void {
	const messages = state.messages!;
	// Plain strings, not `Language[]`: `chosen`, below, is an untrusted string
	// recalled from localStorage, and checking it against this list is what
	// decides whether it is actually one of the table's keys.
	const available = Object.keys(messages);
	for (const language of available) {
		const option = document.createElement("option");
		option.value = language;
		// Each language names itself. A control reading "Chinese" in English
		// helps nobody who needs it.
		option.textContent = messages[language as Language].languageName;
		el.language.append(option);
	}

	const chosen = recall(REMEMBERED_LANGUAGE);
	// Before any choice is made, open in the browser's preferred language where
	// the page carries one, and in English otherwise.
	useLanguage(
		chosen && available.includes(chosen)
			? chosen
			: bestLanguage(available, navigator.languages),
	);

	el.language.addEventListener("change", () => {
		remember(REMEMBERED_LANGUAGE, el.language.value);
		useLanguage(el.language.value);
	});
}

// --- the Channels -------------------------------------------------------

function channelName(channel: Channel): string {
	return channel.labelEn && channel.labelEn !== channel.label
		? `${channel.label} (${channel.labelEn})`
		: channel.label;
}

async function fillChannels(): Promise<void> {
	const response = await fetch("/channels.json", { cache: "no-store" });
	if (!response.ok) throw new Error(`the Channel List answered ${response.status}`);
	const { channels } = (await response.json()) as { channels: Channel[] };

	for (const channel of channels) {
		const option = document.createElement("option");
		option.value = channel.id;
		// The Channel List is the only source of Channel labels, per ADR 0004.
		// The translation table must not restate them, which would be a second
		// list to keep in sync.
		option.textContent = channelName(channel);
		el.channel.append(option);

		const row = document.createElement("li");
		row.dataset.channel = channel.id;
		const name = document.createElement("span");
		name.className = "panel-name";
		name.textContent = channelName(channel);
		const status = document.createElement("span");
		status.className = "panel-status";
		row.append(name, " ", status);
		el.panel.append(row);
	}
	state.channels = channels;
	render();

	const chosen = recall(REMEMBERED_CHANNEL);
	if (chosen && channels.some((channel) => channel.id === chosen)) {
		el.channel.value = chosen;
	}

	el.channel.addEventListener("change", () => {
		remember(REMEMBERED_CHANNEL, el.channel.value);
		state.occupancyKnown = false;
		say("statusIdle");
		refreshStatuses();
	});
}

// --- the microphone -----------------------------------------------------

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

async function useInput(deviceId: string | null): Promise<void> {
	const stream = await navigator.mediaDevices.getUserMedia(audioConstraints(deviceId));

	// While Live, changing input must not interrupt the broadcast, so the track
	// is swapped inside the existing connection rather than reconnecting.
	const sender = state.connection?.getSenders().find((one) => one.track?.kind === "audio");
	if (sender) {
		// The new input joins the connection as a clone, in the state the
		// Interpreter left the button in. A change of input must never unmute.
		const sendTrack = stream.getAudioTracks()[0].clone();
		sendTrack.enabled = !state.muted;
		await sender.replaceTrack(sendTrack);
		state.sendTrack?.stop();
		state.sendTrack = sendTrack;
	}

	for (const track of state.stream?.getTracks() ?? []) track.stop();
	state.stream = stream;
	meter(stream);
	render();
}

async function fillInputs(): Promise<void> {
	// A browser names no device until it has given the page a microphone, so
	// the permission has to come first. That same stream drives the level
	// meter, which is why the page has one from the moment it loads.
	await useInput(null);

	const devices = await navigator.mediaDevices.enumerateDevices();
	el.input.replaceChildren();
	for (const device of devices.filter((one) => one.kind === "audioinput")) {
		const option = document.createElement("option");
		option.value = device.deviceId;
		// Named as the operating system names them. Nothing here is translated:
		// these words come from the Interpreter's own machine.
		option.textContent = device.label || device.deviceId;
		el.input.append(option);
	}

	const active = (state.stream as MediaStream).getAudioTracks()[0]?.getSettings().deviceId;
	if (active) el.input.value = active;

	el.input.addEventListener("change", () => {
		useInput(el.input.value).catch(() => say("noMicrophone"));
	});
}

// The level meter, driven from the same captured audio the Interpreter is
// about to broadcast. It answers one question before they go Live: is this
// input receiving sound at all?
//
// Every node it builds is held on `state`, and that is load-bearing rather
// than tidy. A Web Audio graph whose nodes nothing references is collected
// even while it is connected and running, and the meter then reads a steady
// zero — which looks exactly like a dead input, at the one moment the meter
// exists to rule that out.
function meter(stream: MediaStream): void {
	state.audio ??= new AudioContext();
	// A context may open suspended. Nothing is played out of it — this graph
	// only measures — so there is no gesture to wait for.
	state.audio.resume().catch(() => {});

	if (!state.analyser) {
		state.analyser = state.audio.createAnalyser();
		state.analyser.fftSize = 1024;
		state.samples = new Float32Array(state.analyser.fftSize);

		// The analyser must lead somewhere, or it is never pulled and reads a
		// steady silence — which looks exactly like the dead input this meter
		// exists to rule out. So it runs on through a gain of zero to the
		// speakers. Nothing is heard: the Interpreter's own voice coming back
		// out of the machine at the sound desk would feed straight into the
		// mixer.
		state.silence = state.audio.createGain();
		state.silence.gain.value = 0;
		state.analyser.connect(state.silence);
		state.silence.connect(state.audio.destination);
	}

	// Changing input re-points the meter at the new stream.
	state.source?.disconnect();
	state.source = state.audio.createMediaStreamSource(stream);
	state.source.connect(state.analyser);

	clearInterval(state.levelTimer ?? undefined);
	state.levelTimer = setInterval(() => {
		const analyser = state.analyser as AnalyserNode;
		const samples = state.samples as Float32Array;
		analyser.getFloatTimeDomainData(samples);
		let sum = 0;
		for (const sample of samples) sum += sample * sample;
		// Root mean square, scaled so that ordinary speech fills much of the
		// bar rather than a tenth of it.
		const level = Math.min(100, Math.round(Math.sqrt(sum / samples.length) * 300));
		el.level.dataset.level = String(level);
		el.levelFill.style.width = `${level}%`;
		if (level >= SPEECH_LEVEL) state.speechAt = Date.now();
		renderWarning();
	}, LEVEL_INTERVAL);
}

// --- whether each Channel is Live ---------------------------------------

async function statusOf(channel: string): Promise<ChannelStatus> {
	try {
		const response = await fetch(`/hls/${channel}/index.m3u8`, { cache: "no-store" });
		if (response.ok) return "live";
		if (response.status === 404) return "notLive";
		if (response.status >= 500) return "down";
		return "unknown";
	} catch {
		// The page could not ask. It must not claim a Channel is free, and it
		// must not claim it is occupied either.
		return "unknown";
	}
}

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
async function refreshStatuses(): Promise<void> {
	const ids = state.channels.map((channel) => channel.id);
	const answers = await Promise.all(ids.map(statusOf));
	ids.forEach((id, index) => {
		state.statuses[id] = answers[index];
	});
	state.serverDown = answers.includes("down");

	// The panel is told about every Channel, always. But while this Interpreter
	// is Live the playlist is answering because of them. Reading that as
	// somebody else would disable the page against its own user.
	if (state.live || state.starting) {
		render();
		return;
	}

	const selected = state.statuses[el.channel.value];
	if (selected !== "live" && selected !== "notLive") {
		state.occupancyKnown = false;
		state.occupied = false;
		say("occupancyUnknown");
		return;
	}

	// A Channel that has become free again since the last look, or a first
	// answer, is news worth showing. An unchanged answer is not, so a message
	// the Interpreter is reading is left alone.
	const occupied = selected === "live";
	const changed = !state.occupancyKnown || occupied !== state.occupied;
	state.occupancyKnown = true;
	state.occupied = occupied;
	if (changed) say(occupied ? "occupied" : "statusIdle");
	else render();
}

// --- going Live ---------------------------------------------------------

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

async function goLive(): Promise<void> {
	if (state.live || state.starting || !state.stream) return;
	state.starting = true;
	say("statusStarting");

	const channel = el.channel.value;
	const connection = new RTCPeerConnection({ iceServers: [] });
	state.connection = connection;

	// A connection that drops must be reported in words. An Interpreter left
	// speaking into a silent stall has no way to know.
	connection.addEventListener("connectionstatechange", () => {
		if (state.live && ["failed", "closed"].includes(connection.connectionState)) {
			teardown();
			say("connectionFailed");
		}
	});

	try {
		// Going Live starts Muted. The track is disabled before it is added, so
		// not one frame of the room reaches the Channel before the Interpreter
		// chooses to be heard.
		state.muted = true;
		state.sendTrack = state.stream.getAudioTracks()[0].clone();
		state.sendTrack.enabled = false;
		connection.addTrack(state.sendTrack, state.stream);
		await connection.setLocalDescription(await connection.createOffer());
		await gathered(connection);

		const response = await fetch(`/${channel}/whip`, {
			method: "POST",
			headers: { "Content-Type": "application/sdp" },
			// Non-null, not optional: setLocalDescription() above guarantees this
			// is set. Sending `undefined` on a null localDescription would post
			// an empty offer to the WHIP endpoint instead of failing loudly, the
			// same way `required()` on a missing DOM element throws rather than
			// letting a silent null travel further.
			body: connection.localDescription!.sdp,
		});

		if (!response.ok) {
			// The server refuses a second publisher. That is the enforcement the
			// occupancy poll is only a hint about, so ask again and say which of
			// the two things happened.
			teardown();
			state.starting = false;
			await refreshStatuses();
			if (!state.occupied) say("connectionFailed");
			return;
		}

		// The session resource, to be deleted on stop. A session left behind
		// holds the Channel until it times out on ICE disconnect, and during
		// that time the Interpreter cannot retake their own Channel.
		const location = response.headers.get("Location");
		state.sessionUrl = location ? new URL(location, window.location.href).href : null;

		await connection.setRemoteDescription({ type: "answer", sdp: await response.text() });

		state.live = true;
		state.starting = false;
		say("broadcastStatusMuted");
	} catch {
		teardown();
		state.starting = false;
		say("connectionFailed");
	}
}

// Mute and unmute only enable and disable the sending track. The WebRTC
// session stays up and the media server keeps the path, so unmuting is
// instant and nobody waits for a reconnect.
function toggleMute(): void {
	if (!state.live || !state.sendTrack) return;
	state.muted = !state.muted;
	state.sendTrack.enabled = !state.muted;
	say(state.muted ? "broadcastStatusMuted" : "statusLive");
}

function teardown(): void {
	state.live = false;
	state.muted = true;
	state.sendTrack?.stop();
	state.sendTrack = null;
	state.sessionUrl = null;
	if (state.connection) {
		state.connection.close();
		state.connection = null;
	}
}

async function stop(): Promise<void> {
	const sessionUrl = state.sessionUrl;
	teardown();
	state.occupancyKnown = false;
	say("statusIdle");
	if (sessionUrl) {
		await fetch(sessionUrl, { method: "DELETE" }).catch(() => {});
	}
	refreshStatuses();
}

// Closing the page ends the session too. Otherwise the Channel stays held
// until the session times out, and the Interpreter cannot come back to it.
// `keepalive` is what lets the request outlive the page.
window.addEventListener("pagehide", () => {
	if (state.sessionUrl) {
		fetch(state.sessionUrl, { method: "DELETE", keepalive: true }).catch(() => {});
	}
});

// --- start --------------------------------------------------------------

el.goLive.addEventListener("click", goLive);
el.stop.addEventListener("click", stop);
el.mute.addEventListener("click", toggleMute);

async function start(): Promise<void> {
	state.messages = await loadMessages();
	fillLanguages();

	try {
		await fillChannels();
	} catch {
		say("channelsUnavailable");
		return;
	}

	try {
		await fillInputs();
	} catch {
		say("noMicrophone");
		return;
	}

	say("statusIdle");
	await refreshStatuses();
	setInterval(refreshStatuses, OCCUPANCY_INTERVAL);
}

start().catch(() => say("channelsUnavailable"));
