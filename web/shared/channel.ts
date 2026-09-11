// The one Channel shape both pages need. `web/listen/channels.json` is the
// hand-authored Channel List that ADR 0004 makes the only source of what
// Channels exist and what they are called — neither page may restate that
// data, and this file does not: the shape is imported for its TYPE only
// (`import type`, erased before this reaches a browser), the same pattern
// `i18n.ts` uses for `messages.json`. That gives both pages one real type,
// taken from the file itself, instead of two hand-written copies that could
// drift apart.
import type channelsShape from "../listen/channels.json";

export type Channel = (typeof channelsShape.channels)[number];
