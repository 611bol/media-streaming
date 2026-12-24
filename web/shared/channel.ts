// The one Channel shape both pages need. `web/listen/channels.json` is the
// hand-authored Channel List that ADR 0004 makes the only source of what
// Channels exist and what they are called — neither page may restate that
// data, and this file does not: the shape is imported for its TYPE only
// (`import type`, erased before this reaches a browser), the same pattern
// `i18n.ts` uses for the English catalogue. That gives both pages one real type,
// taken from the file itself, instead of two hand-written copies that could
// drift apart.
import type channelsShape from "../listen/channels.json";

export type Channel = (typeof channelsShape.channels)[number];

// How a Channel is named wherever a whole name fits on one line: its own
// label, then the English label in brackets when that is a different word.
export function channelName(channel: Channel): string {
	return channel.labelEn && channel.labelEn !== channel.label
		? `${channel.label} (${channel.labelEn})`
		: channel.label;
}

// What one request for a Channel's own playlist said. Both pages ask this one
// question of the page's own origin, never of the control API (ADR 0004).
//   live     200: an Interpreter is publishing.
//   notLive  404: the server answered and the Channel is not Live.
//   down     5xx: the server behind Caddy is not responding.
//   unknown  any other answer, or no answer at all.
export type ChannelStatus = "live" | "notLive" | "down" | "unknown";

export function playlistUrl(id: string): string {
	return `/hls/${id}/index.m3u8`;
}

export function statusOf(response: Response): ChannelStatus {
	if (response.ok) return "live";
	if (response.status === 404) return "notLive";
	if (response.status >= 500) return "down";
	return "unknown";
}

export async function channelStatus(id: string): Promise<ChannelStatus> {
	try {
		return statusOf(await fetch(playlistUrl(id), { cache: "no-store" }));
	} catch {
		return "unknown";
	}
}
