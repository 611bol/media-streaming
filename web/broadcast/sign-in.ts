// How the Broadcast Page sees that its sign-in has expired (ADR 0008).
//
// oauth2-proxy stands in front of everything this page asks for. Once the
// sign-in has expired it answers each request 401 by itself, and the media
// server never hears of it. So a 401 says nothing about a Channel, and nothing
// about the media server's health. The Listen Page has no sign-in and uses none
// of this.
import { playlistUrl, statusOf } from "../shared/channel";
import type { ChannelStatus } from "../shared/channel";

export type SignInAwareStatus = ChannelStatus | "signInExpired";

// Where "Sign in again" leads while Live, and how that tab is recognised. The
// provider sends the browser back to the address that was asked for.
export const REAUTH_PATH = "/?reauth=1";

export function isReauthTab(search: string): boolean {
	return new URLSearchParams(search).has("reauth");
}

// True when the answer is the sign-in's refusal: a 401, or a redirect to the
// provider, which only a request made with `redirect: "manual"` can see.
//
// Only use it with that option on a request the media server never redirects,
// such as WHIP or the Channel List. See channelStatusSignedIn() for the playlists.
export function signInRefused(response: Response): boolean {
	return response.status === 401 || response.type === "opaqueredirect";
}

// channelStatus(), able to tell an expired sign-in apart.
//
// The media server answers every playlist request with a redirect of its own,
// the `cookieCheck` 302 (see the Caddyfile). So a redirect alone means nothing
// here, and this request must follow it: with `redirect: "manual"` every
// healthy Channel would read as an expired sign-in. A redirect to the provider
// leaves this origin, and the browser refuses to follow it. That failure looks
// the same as a network that is down, so only then does the page probe
// `/channels.json` (which Caddy serves directly and never redirects) without
// following redirects. A redirect or 401 there proves the sign-in expired,
// while a short network blip followed by MediaMTX's own 302 stays `unknown`.
export async function channelStatusSignedIn(id: string, signal?: AbortSignal): Promise<SignInAwareStatus> {
	try {
		const response = await fetch(playlistUrl(id), { cache: "no-store", signal });
		return signInRefused(response) ? "signInExpired" : statusOf(response);
	} catch {
		try {
			const response = await fetch("/channels.json", { cache: "no-store", redirect: "manual", signal });
			return signInRefused(response) ? "signInExpired" : "unknown";
		} catch {
			return "unknown";
		}
	}
}
