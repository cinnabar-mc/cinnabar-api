import schema from "../../schema/v1.json";
import { clip, ordinaryText, trimmed } from "../marketplace/policy";
import { validatorFor } from "../protocol";

const { $defs } = schema;
// TypeScript reads a JSON enum as plain strings, so these lists supply the types and a test holds them to the schema.
/** Shown in this order. */
export const BADGES = ["developer", "contributor", "verified_creator", "early_adopter"] as const;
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

/** Validates a whole edit, trimming the bio, or explains what to change. */
export function parseEdit(input: unknown): ProfileEdit | string {
  const raw = input as Partial<ProfileEdit> | null;
  if (typeof raw?.bio === "string") {
    const bio = trimmed(raw.bio);
    if (!ordinaryText(bio)) return "Keep your bio to one line of ordinary text.";
    if (clip(bio, PROFILE_OPTIONS.bio_max) !== bio) return `Keep your bio to ${PROFILE_OPTIONS.bio_max} characters.`;
    input = { ...raw, bio };
  }
  return editValidator.validate(input).valid ? input as ProfileEdit : "Check your profile's choices and try again.";
}
