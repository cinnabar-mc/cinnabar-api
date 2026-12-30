import contract from "../../.generated/contract.json";
import { OFFICIAL_SLUG } from "./official";

/** Reach levels, from least to most of a player's game a mod can touch: looks, reads, watches, acts and network. */
export type Reach = 0 | 1 | 2 | 3 | 4;

export type Role = "player" | "moderator" | "admin" | "owner";
const ROLE_RANK: Record<Role, number> = { player: 0, moderator: 1, admin: 2, owner: 3 };
export const ROLES = Object.keys(ROLE_RANK) as Role[];

/**
 * The client's `ModGrants` capabilities (crates/mod-host/src/grants.rs) and the rung each is filed under.
 * Every capability the client marks sensitive sits on Acts or Network.
 */
const groups = [
  ["environment", "hud", "settings", "render", "world_draw", "render_material", "render_post", "render_depth", "fullbright", "audio"],
  ["terrain", "local_terrain", "player_state", "entities", "items", "recipes", "screen", "clock"],
  ["players", "entity_observe", "entity_highlight", "block_highlights", "render_through_walls"],
  ["camera", "controls", "keys", "item_use", "movement", "interaction", "inventory", "commands", "chat", "local_terrain_load"],
];
// Presentation groups only; unknown/new client permissions default to the highest review gate.
const CAPABILITY_RUNG: Readonly<Record<string, Reach>> = Object.fromEntries(contract.capabilities.map(cap => {
  const group = groups.findIndex(names => names.includes(cap.name));
  return [cap.name, (group < 0 || (cap.sensitive && group < 3) ? 4 : group) as Reach];
}));

/** Capabilities the client grants as a list of names, such as commands, rather than as a switch. */
const LIST_CAPABILITIES: ReadonlySet<string> = new Set(contract.capabilities.filter(cap => cap.type !== "bool").map(cap => cap.name));

export type Grants = Record<string, boolean | string[]>;

/** An account as the marketplace sees it. */
export interface Actor {
  id: string;
  role: Role;
  suspended: boolean;
}

/** The parts of a version review decisions depend on. */
export interface ReviewState {
  creator: string;
  status: "submitted" | "approved" | "changes" | "rejected";
  reach: Reach;
  approvals: { id: string; admin: boolean }[];
}

export type Verdict = { ok: true } | { ok: false; reason: string };

/** A JSON request body as a field map; anything other than an object reads as having no fields. */
export function fieldsOf(input: unknown): Record<string, unknown> {
  return (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
}

/** A string field trimmed, or "" when the value isn't a string. */
export function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Whether any of `values` is a string that isn't well-formed Unicode (it holds a lone surrogate half).
 * JSON bodies can carry escaped lone surrogates; strict UTF-8 decoders, such as the client's, reject them.
 */
export function malformedText(...values: unknown[]): boolean {
  return values.some((value) => typeof value === "string" && !value.isWellFormed());
}

/**
 * Characters that never belong in a single line of text: controls and line breaks, invisible or
 * direction-changing formatting that can disguise text (joiners stay, since emoji and scripts need them),
 * and marks stacked high enough to spill over the page.
 */
const UNSAFE_TEXT = /[\p{Cc}\p{Zl}\p{Zp}\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]|\p{M}{5,}/u;
/** A character a reader can see. Hangul fillers are ignorable code points; the blank Braille cell isn't, so it is named. */
const VISIBLE_TEXT = /[^\p{Cc}\p{Cf}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** Accepts an empty field or a single line containing visible, well-formed text. */
export function ordinaryText(text: string): boolean {
  return !malformedText(text) && !UNSAFE_TEXT.test(text) && (!text || VISIBLE_TEXT.test(text));
}

/** The first `max` code points of `text`, so truncation never splits a surrogate pair. */
export function clip(text: string, max: number): string {
  let units = 0;
  for (let points = 0; points < max && units < text.length; points++) units += text.codePointAt(units)! > 0xffff ? 2 : 1;
  return text.slice(0, units);
}

/** The capabilities a stored release holds, including any the client has since retired; `null` holds none. */
export function heldCapabilities(grants: Grants | null): string[] {
  return Object.entries(grants ?? {}).filter(([, value]) => Array.isArray(value) ? value.length > 0 : value).map(([name]) => name);
}

/** Lists the capability names a new upload requests, throwing on unknown names or malformed values. */
export function requestedCapabilities(grants: unknown): string[] {
  if (grants === null || grants === undefined) return [];
  if (typeof grants !== "object" || Array.isArray(grants)) throw new Error("Grants must be an object");
  for (const [name, value] of Object.entries(grants)) {
    if (!Object.hasOwn(CAPABILITY_RUNG, name)) throw new Error(`Unknown capability: ${name}`);
    if (LIST_CAPABILITIES.has(name)) {
      if (!Array.isArray(value) || value.length > 64 || value.some((c) => typeof c !== "string" || !c || c.length > 64)) {
        throw new Error(`${name} must be a list of names`);
      }
      if (malformedText(...value)) throw new Error(`${name} must hold valid Unicode text`);
    } else if (typeof value !== "boolean") throw new Error(`${name} must be true or false`);
  }
  return heldCapabilities(grants as Grants);
}

/** The highest rung any requested capability reaches; a mod asking for nothing sits on Looks. */
export function reachOf(grants: unknown): Reach {
  return requestedCapabilities(grants).reduce<Reach>((top, name) => Math.max(top, CAPABILITY_RUNG[name]!) as Reach, 0);
}

/** How many distinct staff approvals a reach needs, and whether one must come from an admin. */
export function approvalRule(reach: Reach): { count: number; admin: boolean } {
  if (reach >= 4) return { count: 2, admin: true };
  if (reach === 3) return { count: 1, admin: true };
  return { count: 1, admin: false };
}

/** Whether an actor's role is at least `role`. */
export function atLeast(actor: Actor | null, role: Role): boolean {
  return !!actor && ROLE_RANK[actor.role] >= ROLE_RANK[role];
}

const deny = (reason: string): Verdict => ({ ok: false, reason });

/** Whether `actor` may review (approve, reject or ask for changes on) `version`. */
export function canReview(actor: Actor | null, version: ReviewState): Verdict {
  if (!actor) return deny("Sign in to Cinnabar first.");
  if (actor.suspended) return deny("Your account is suspended.");
  if (!atLeast(actor, "moderator")) return deny("Only staff review mods.");
  // Owners may approve their own mods; every other staff member reviews only other people's.
  if (version.creator === actor.id && actor.role !== "owner") return deny("You can't review your own mod.");
  if (version.status !== "submitted") return deny("This version isn't waiting for review.");
  if (version.approvals.some((a) => a.id === actor.id)) return deny("You've already approved this version.");
  return { ok: true };
}

/** Whether `actor`'s approval is allowed now; the last required approval of an admin-gated reach must be an admin's. */
export function canApprove(actor: Actor | null, version: ReviewState): Verdict {
  const review = canReview(actor, version);
  if (!review.ok) return review;
  const rule = approvalRule(version.reach);
  const hasAdmin = version.approvals.some((a) => a.admin);
  const last = version.approvals.length + 1 >= rule.count;
  if (rule.admin && last && !hasAdmin && !atLeast(actor, "admin")) {
    const label = version.reach >= 4 ? "Network" : "Acts";
    return deny(`${label} mods need an admin's approval.`);
  }
  return { ok: true };
}

/** Whether the approvals recorded so far satisfy the reach's rule; an owner approving their own mod publishes it alone. */
export function approvalsComplete(reach: Reach, approvals: { admin: boolean; ownerSelf?: boolean }[]): boolean {
  if (approvals.some((a) => a.ownerSelf)) return true;
  const rule = approvalRule(reach);
  return approvals.length >= rule.count && (!rule.admin || approvals.some((a) => a.admin));
}

/** Why a caller who can't manage staff roles is refused. */
export const STAFF_MANAGERS_ONLY = "Only admins manage staff.";

/** Whether `actor` may change anyone's role at all: an active admin or owner. Checked before any target lookup. */
export function managesStaff(actor: Actor): boolean {
  return atLeast(actor, "admin") && !actor.suspended;
}

/** Who may assign `role` to `target`: admins manage moderators, only owners manage admins, owners come from config. */
export function canSetRole(actor: Actor | null, target: Actor, role: Role): Verdict {
  if (!actor) return deny("Sign in to Cinnabar first.");
  if (!managesStaff(actor)) return deny(STAFF_MANAGERS_ONLY);
  if (target.id === actor.id) return deny("You can't change your own role.");
  if (role === "owner" || target.role === "owner") return deny("Owners are set in the API's configuration.");
  const needed: Role = role === "admin" || target.role === "admin" ? "owner" : "admin";
  return atLeast(actor, needed) ? { ok: true } : deny("Only the owner manages admins.");
}

/**
 * Fixed route segments under `/v1/mods/` and the system-owned official listing. Creator validation refuses both;
 * a test also checks the fixed names against the registered routes so no creator page can be shadowed.
 */
export const RESERVED_SLUGS: readonly string[] = ["revocations", "assets", "media", OFFICIAL_SLUG];

export interface ListingFields {
  slug: string;
  name: string;
  summary: string;
  description: string;
  version: string;
  source: string;
  category: string;
  license: string;
  notes: string;
}

/** Turns free text into a listing address: lowercase ASCII letters and digits joined by single dashes, at most 40 characters. */
export function slugFrom(text: string): string {
  return text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
}

export const LISTING_SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

/** A typed address that was already valid stays exactly as typed, so existing listings keep theirs; anything else is converted. */
function listingAddress(typed: string, name: string): string {
  return LISTING_SLUG.test(typed) ? typed : slugFrom(typed || name);
}

/**
 * Normalises and validates listing fields, returning per-field messages for anything wrong.
 * The address is optional: any case or spacing is converted, and a blank one comes from the name.
 */
export function validateListing(input: unknown): { fields: ListingFields; errors: Record<string, string> } {
  const raw = fieldsOf(input);
  const text = (key: string) => trimmed(raw[key]);
  const fields: ListingFields = {
    slug: listingAddress(text("slug"), text("name")), name: text("name"), summary: text("summary"), description: text("description"),
    version: text("version"), source: text("source").replace(/\/$/, ""),
    category: text("category"), license: text("license"), notes: text("notes"),
  };
  const errors: Record<string, string> = {};
  for (const key of Object.keys(fields)) if (malformedText(raw[key])) errors[key] = "Use valid Unicode text.";
  if (fields.slug.length < 3) errors.slug = "Use at least 3 letters or numbers in the project address.";
  else if (RESERVED_SLUGS.includes(fields.slug)) errors.slug = "That name is reserved. Choose another.";
  if (!fields.name || fields.name.length > 64) errors.name = "Name it in 64 characters or fewer.";
  if (fields.summary.length < 10 || fields.summary.length > 140) errors.summary = "Summarise it in 10–140 characters.";
  if (fields.description.length > 40000) errors.description = "Keep the description under 40,000 characters.";
  if (fields.category && !["Interface", "Visuals", "Camera", "Utilities", "Gameplay", "Network"].includes(fields.category)) errors.category = "Choose a category.";
  if (fields.license.length > 128) errors.license = "Keep the license under 128 characters.";
  if (fields.notes.length > 4000) errors.notes = "Keep release notes under 4,000 characters.";
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(fields.version) || fields.version.length > 32) {
    errors.version = "Use a SemVer version such as 1.0.0.";
  }
  if (fields.source && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(fields.source)) {
    errors.source = "Link the GitHub repository, like https://github.com/you/mod.";
  }
  return { fields, errors };
}

/**
 * Compares two stored grant requests and names what a new version adds and drops. `values` holds the names added to
 * and removed from each list capability; `commands` repeats its entry for the website.
 */
export function grantDiff(previous: Grants | null, next: Grants | null) {
  const before = new Set(heldCapabilities(previous));
  const after = heldCapabilities(next);
  const names = (grants: Grants | null, capability: string) => {
    const value = grants?.[capability];
    return new Set(Array.isArray(value) ? value : []);
  };
  const values = Object.fromEntries([...LIST_CAPABILITIES].map(capability => {
    const old = names(previous, capability), current = names(next, capability);
    return [capability, { added: [...current].filter(name => !old.has(name)).sort(), removed: [...old].filter(name => !current.has(name)).sort() }];
  }));
  const added = after.filter(name => !before.has(name));
  return {
    added,
    removed: [...before].filter((name) => !after.includes(name)),
    kept: after.filter((name) => before.has(name)),
    changed: after.filter(name => before.has(name) && values[name] && (values[name].added.length || values[name].removed.length)),
    values, commands: values.commands,
    expanded: !!added.length || Object.values(values).some(list => list.added.length),
  };
}
