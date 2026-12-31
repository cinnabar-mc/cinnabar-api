import { clip } from "./policy";

/** Longest Discord may take to accept one post, so a stalled webhook can't hold up the cron. */
const POST_TIMEOUT_MS = 10_000;
/** Release notes run to 4,000 characters and escaping can double them; Discord takes 4,096. */
const MAX_NOTES = 1500;

/** A committed publication or pull of a publicly visible mod. Everything here is already public on its listing. */
export interface Announcement {
  id: number;
  at: number;
  slug: string;
  name: string;
  summary: string;
  category: string;
  creator: string;
  version: string;
  notes: string;
  /** The version published before this one, or null for the mod's first. */
  previous: string | null;
  /** Why staff pulled the version, or null when it was published. */
  pulled: string | null;
  /** Hash of the icon, when the public media route still serves it. */
  icon: string | null;
  /** Whether the mod's page still shows a published version. */
  listed: boolean;
}

/** Shows creator text literally: no formatting, mentions, custom emoji or links. List dashes stay. */
const plain = (text: string): string => text.replace(/[\\*_~`|<>[\]()#:@]/g, "\\$&");

/** The Discord webhook message for one announcement. `site` and `api` are the public origins. */
export function announcementMessage(a: Announcement, site: string, api: string) {
  const kind = a.pulled !== null ? "Version pulled" : a.previous !== null ? "Mod update" : "New mod";
  const notes = a.notes.length > MAX_NOTES ? `${clip(a.notes, MAX_NOTES)}…` : a.notes;
  const field = (name: string, value: string) => ({ name, value: plain(value), inline: true });
  return {
    username: "Cinnabar Marketplace",
    avatar_url: `${site}/apple-touch-icon.png`,
    allowed_mentions: { parse: [] },
    embeds: [{
      author: { name: kind },
      title: plain(kind === "New mod" ? a.name : `${a.name} ${a.version}`),
      ...(a.listed ? { url: `${site}/mods/#/mod/${a.slug}` } : {}),
      description: plain(a.pulled ?? (a.previous !== null && notes ? notes : a.summary)),
      color: a.pulled !== null ? 0xf0b232 : a.previous !== null ? 0x3ba55d : 0xb8281e,
      ...(a.icon ? { thumbnail: { url: `${api}/v1/mods/media/${a.icon}` } } : {}),
      fields: [
        field("Creator", a.creator),
        ...(kind === "New mod" ? [...(a.category ? [field("Category", a.category)] : []), field("Version", a.version)] : []),
        ...(kind === "Mod update" ? [field("Previous", a.previous!)] : []),
      ],
      footer: { text: "Cinnabar Marketplace" },
      timestamp: new Date(a.at).toISOString(),
    }],
  };
}

/** Posts one message. False means try again later; a message Discord calls malformed never will be accepted, so it counts as done. */
export async function postAnnouncement(webhook: string, message: ReturnType<typeof announcementMessage>): Promise<boolean> {
  try {
    const response = await fetch(webhook, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message), signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
    await response.body?.cancel();
    return response.ok || response.status === 400;
  } catch {
    return false;
  }
}
