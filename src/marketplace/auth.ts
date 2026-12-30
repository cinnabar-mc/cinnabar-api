import schema from "../../schema/v1.json";
import { encodeBase64Url } from "../identity";

/** Random base64url text of `bytes` random bytes. */
export function randomToken(bytes = 32): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Unpadded base64url SHA-256 of UTF-8 text: a PKCE S256 challenge, and the stored form of a session cookie. */
export async function sha256Base64Url(text: string): Promise<string> {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** A provider-verified identity. Only trusted server-side provider adapters may supply these claims. */
export interface ProviderIdentity {
  provider: string;
  subject: string;
  email: string;
  email_verified: boolean;
}

/** A 40-bit, eight-character human code. The 32-character alphabet omits ambiguous I, O, 0 and 1. */
export function linkCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const chars = [...crypto.getRandomValues(new Uint8Array(8))].map(n => alphabet[n & 31]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Canonical human input: case and an optional hyphen/space do not change a code's hash. */
export function normalizeLinkCode(code: string): string {
  return code.toUpperCase().replace(/[-\s]/g, "");
}

/** Compares SHA-256 base64url digests with the Worker's native constant-time primitive. */
export function equalHash(a: string, b: string): boolean {
  if (a.length !== 43 || b.length !== 43) return false;
  return crypto.subtle.timingSafeEqual(new TextEncoder().encode(a), new TextEncoder().encode(b));
}

/** The shape of every handle; reserved names pass it, so it only rules out paths that can't name anyone. */
export const HANDLE = new RegExp(schema.$defs.ProfileHandle.pattern);
export const USERNAME_RULES = "Use 3–16 ASCII letters, digits or underscores. Staff and project names are reserved.";
/** Staff titles, other brands, and names the website uses or may use as routes. The project's own name is refused anywhere in a handle. */
const RESERVED_USERNAMES = new Set(["admin", "administrator", "moderator", "mod", "staff", "official", "support", "system", "root", "owner",
  "developer", "dev", "contributor", "partner", "partners", "founder", "team", "help", "security", "null", "undefined", "anonymous",
  "mojang", "minecraft", "microsoft", "xbox",
  "about", "account", "api", "app", "clip", "clips", "dashboard", "docs", "download", "downloads", "legal", "login", "logout", "marketplace",
  "me", "mods", "news", "privacy", "profile", "profiles", "report", "reports", "search", "servers", "settings", "setup", "setups", "shop",
  "signin", "signout", "signup", "status", "store", "terms", "www"].map(skeleton));

/** Folds the spellings that read alike in a handle: case, underscores and digits standing in for letters. */
function skeleton(name: string): string {
  const lookalikes: Record<string, string> = { "0": "o", "1": "i", l: "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" };
  return name.toLowerCase().replaceAll("_", "").replace(/[01l34578]/g, character => lookalikes[character]!);
}

/** Validates a case-preserving ASCII handle, rejecting reserved names and spellings that read like them. */
export function validUsername(value: unknown): value is string {
  if (typeof value !== "string" || !HANDLE.test(value)) return false;
  const read = skeleton(value);
  return !RESERVED_USERNAMES.has(read) && !read.includes(skeleton("cinnabar"));
}
