import { Validator, type Schema } from "@cfworker/json-schema";
import schema from "../../schema/v1.json";
import { clip, malformedText, trimmed } from "../marketplace/policy";

const { $defs } = schema;
export type Badge = "developer" | "contributor" | "verified_creator" | "early_adopter";
export type Section = "character" | "showcase" | "badges" | "member_since" | "players_list";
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
  banners: $defs.ProfileBanner.enum, colors: $defs.ProfileColor.enum, sections: $defs.ProfileSection.enum as Section[],
  bio_max: $defs.ProfileBio.maxLength, showcase_max: $defs.ProfileShowcase.maxItems,
};
/** Shown in this order. */
export const BADGES = $defs.ProfileBadge.enum as Badge[];
/** What the editor starts from; nothing is stored, or public, until the owner saves and publishes. */
export const NEW_PROFILE: ProfileEdit = { published: false, bio: "", banner: PROFILE_OPTIONS.banners[0]!, color: PROFILE_OPTIONS.colors[0]!,
  showcase: [], visible: [...PROFILE_OPTIONS.sections] };
/** Accounts created before this moment earn the early adopter badge. */
export const EARLY_ADOPTER_BEFORE = Date.UTC(2027, 0, 1);
export const PROFILE_REPORT_REASONS = ["impersonation", "abusive", "spam", "other"];

const editValidator = new Validator({ $ref: `${schema.$id}#/$defs/ProfileEdit` }, "2020-12");
editValidator.addSchema(schema as unknown as Schema);

/**
 * Characters that never belong in one line of profile text: controls and line breaks, invisible or
 * direction-changing formatting that can disguise text (joiners stay, since emoji and scripts need them),
 * and marks stacked high enough to spill over the page.
 */
const UNSAFE_TEXT = /[\p{Cc}\p{Zl}\p{Zp}\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]|\p{M}{5,}/u;

/** Validates a whole edit, trimming the bio, or explains what to change. */
export function parseEdit(input: unknown): ProfileEdit | string {
  const raw = input as Partial<ProfileEdit> | null;
  if (typeof raw?.bio === "string") {
    const bio = trimmed(raw.bio);
    if (malformedText(bio) || UNSAFE_TEXT.test(bio)) return "Keep your bio to one line of ordinary text.";
    if (clip(bio, PROFILE_OPTIONS.bio_max) !== bio) return `Keep your bio to ${PROFILE_OPTIONS.bio_max} characters.`;
    input = { ...raw, bio };
  }
  return editValidator.validate(input).valid ? input as ProfileEdit : "Check your profile's choices and try again.";
}
