import schema from "../../schema/v1.json";
import { pngError } from "../marketplace/icon";
import { clip, trimmed } from "../marketplace/policy";
import { validatorFor } from "../protocol";

const { $defs } = schema;
export const MAX_SKIN_BYTES = 64 * 1024;
export const MAX_WS_SKIN_BYTES = 10 * 1024;
export const MAX_WS_SKIN_BASE64 = $defs.ProfileSkin.properties.png_base64.maxLength;

/** The byte width of each scanline, including its filter, in PNG storage order. */
function pngScanlines(bytes: Uint8Array, width: number, height: number): number[] {
  const channels = [1, 0, 3, 1, 2, 0, 4];
  const bits = bytes[24]! * channels[bytes[25]!]!;
  const passes = bytes[28] === 0 ? [[0, 0, 1, 1]] as const
    : [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;
  const lines: number[] = [];
  for (const [startX, startY, stepX, stepY] of passes) {
    const columns = Math.ceil((width - startX) / stepX);
    if (columns <= 0) continue;
    const line = 1 + Math.ceil(columns * bits / 8);
    for (let y = startY; y < height; y += stepY) lines.push(line);
  }
  return lines;
}

/** After framing validation, inflates the joined IDAT stream within the scanline budget and checks each filter. */
async function validPixels(bytes: Uint8Array, view: DataView, lines: number[]): Promise<boolean> {
  const compressed = new Uint8Array(bytes.length);
  let size = 0;
  for (let offset = 33; offset < bytes.length;) {
    const length = view.getUint32(offset), data = offset + 8;
    if (view.getUint32(offset + 4) === 0x49444154) { // IDAT
      compressed.set(bytes.subarray(data, data + length), size);
      size += length;
    }
    offset = data + length + 4;
  }

  const pixels = new Uint8Array(lines.reduce((total, line) => total + line, 0));
  const reader = new Blob([compressed.subarray(0, size)]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > pixels.length) {
        await reader.cancel();
        return false;
      }
      pixels.set(value, offset);
      offset += value.length;
    }
  } catch {
    return false;
  }
  if (offset !== pixels.length) return false;
  offset = 0;
  for (const line of lines) {
    if (pixels[offset]! > 4) return false;
    offset += line;
  }
  return true;
}

/** Accepts a bounded still PNG in a supported player texture layout. */
export async function skinError(bytes: Uint8Array): Promise<string | null> {
  if (!bytes.length || bytes.length > MAX_SKIN_BYTES) return "Choose a skin PNG up to 64 KiB.";
  const error = pngError(bytes, "The skin", 128, false);
  if (error) return error;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16), height = view.getUint32(20);
  if (!((width === 64 && (height === 64 || height === 32)) || (width === 128 && height === 128))) {
    return "Use a 64x64, 64x32 or 128x128 skin.";
  }
  return await validPixels(bytes, view, pngScanlines(bytes, width, height)) ? null : "The skin has invalid PNG image data.";
}

/** Decodes canonical standard base64, rejecting whitespace, bad padding and oversized or invalid skins. */
export async function clientSkin(encoded: string): Promise<Uint8Array | null> {
  if (encoded.length > MAX_WS_SKIN_BASE64) return null;
  let raw: string;
  try { raw = atob(encoded); } catch { return null; }
  if (raw.length > MAX_WS_SKIN_BYTES || btoa(raw) !== encoded) return null;
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  return await skinError(bytes) ? null : bytes;
}

// TypeScript reads a JSON enum as plain strings, so these lists supply the types and a test holds them to the schema.
/** Shown in this order. */
export const BADGES = ["developer", "contributor", "partner", "verified_creator", "early_adopter"] as const;
export const SECTIONS = ["character", "showcase", "badges", "member_since", "players_list"] as const;
export type Badge = typeof BADGES[number];
export type Section = typeof SECTIONS[number];
/** Everything the owner may write; the schema is the only place these choices and limits are listed. */
export interface ProfileEdit {
  published: boolean;
  bio: string;
  banner: string;
  color: string;
  showcase: string[];
  visible: Section[];
}

/** The choices and limits an editor offers, so the website keeps no copy of them. */
export const PROFILE_OPTIONS = {
  banners: $defs.ProfileBanner.enum, colors: $defs.ProfileColor.enum, sections: SECTIONS,
  bio_max: $defs.ProfileBio.maxLength, showcase_max: $defs.ProfileShowcase.maxItems,
};
/** What the editor starts from; nothing is stored, or public, until the owner saves and publishes. */
export const NEW_PROFILE: ProfileEdit = { published: false, bio: "", banner: PROFILE_OPTIONS.banners[0]!, color: PROFILE_OPTIONS.colors[0]!,
  showcase: [], visible: [...SECTIONS] };
/** Accounts created before this moment earn the early adopter badge. */
export const EARLY_ADOPTER_BEFORE = Date.UTC(2027, 0, 1);
export const PROFILE_REPORT_REASONS = ["impersonation", "abusive", "spam", "other"];

const editValidator = validatorFor("ProfileEdit");

/**
 * Characters that never belong in one line of public text: controls and line breaks, invisible or
 * direction-changing formatting that can disguise text (joiners stay, since emoji and scripts need them),
 * and marks stacked high enough to spill over the page.
 */
const UNSAFE_TEXT = /[\p{Cc}\p{Zl}\p{Zp}\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]|\p{M}{5,}/u;
/** A character a reader can see. Hangul fillers are ignorable code points; the blank Braille cell isn't, so it is named. */
const VISIBLE_TEXT = /[^\p{Cc}\p{Cf}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** Accepts one nonblank line of display text, including joined emoji and scripts. */
export function visibleText(text: string): boolean {
  return text.isWellFormed() && !UNSAFE_TEXT.test(text) && VISIBLE_TEXT.test(text);
}

/** Validates a whole edit, trimming the bio, or explains what to change. */
export function parseEdit(input: unknown): ProfileEdit | string {
  const raw = input as Partial<ProfileEdit> | null;
  if (typeof raw?.bio === "string") {
    const bio = trimmed(raw.bio);
    if (bio && !visibleText(bio)) return "Keep your bio to one line of ordinary text.";
    if (clip(bio, PROFILE_OPTIONS.bio_max) !== bio) return `Keep your bio to ${PROFILE_OPTIONS.bio_max} characters.`;
    input = { ...raw, bio };
  }
  return editValidator.validate(input).valid ? input as ProfileEdit : "Check your profile's choices and try again.";
}
