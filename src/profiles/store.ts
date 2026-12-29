import { validUsername } from "../marketplace/auth";
import { atLeast, clip, fieldsOf, malformedText, trimmed } from "../marketplace/policy";
import { staleSignIn, type Caller, type MarketResult, type MarketplaceStore } from "../marketplace/store";
import { BADGES, EARLY_ADOPTER_BEFORE, NEW_PROFILE, PROFILE_OPTIONS, PROFILE_REPORT_REASONS, parseEdit, type Badge, type ProfileEdit, type Section } from "./policy";

const EDIT_WINDOW_MS = 600_000;
const MAX_EDITS = 20;
const DAY_MS = 86_400_000;
const MAX_REPORTS_PER_DAY = 10;
type Slots = Record<string, string | null>;

/** What the Hub knows about an account's cosmetics. A null XUID is an account with no linked Xbox. */
export interface Wardrobe {
  /** Drops unknown items and items the account may no longer wear. */
  admit(xuid: string | null, slots: Slots): Slots;
  /** Every catalog item the account may wear. */
  wearable(xuid: string | null): string[];
  /** What the account wears on a visible connection right now, or null. */
  wearing(xuid: string): Slots | null;
}

type ProfileRow = { account_id: string; published: number; bio: string; banner: string; color: string; showcase: string; visible: string; outfit: string;
  outfit_xuid: string | null };
type ReportRow = { id: number; account_id: string; reporter: string; reason: string; details: string; handle: string; bio: string; at: number; status: string; resolution: string };

const ok = (body: unknown): MarketResult => ({ status: 200, body });
const fail = (status: number, error: string): MarketResult => ({ status, body: { error } });
/** One answer for every handle without a public page, so nobody can tell a private or hidden profile from an unused name. */
const NO_PROFILE = fail(404, "No public profile with that name.");
const SUSPENDED = fail(403, "Your account is suspended.");
type ProfileResult = MarketResult & { publishAttribution?: string };

/**
 * Public profiles of eligible Cinnabar accounts, identified by account ID and reached by username.
 * Visibility follows the owner's saved choice, or the rollout default for an untouched profile.
 */
export class ProfileStore {
  constructor(private readonly sql: SqlStorage, private readonly market: MarketplaceStore, private readonly wardrobe: Wardrobe,
    private readonly publicByDefault: boolean) {
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS profiles (account_id TEXT PRIMARY KEY, published INTEGER NOT NULL, bio TEXT NOT NULL,
        banner TEXT NOT NULL, color TEXT NOT NULL, showcase TEXT NOT NULL, visible TEXT NOT NULL, outfit TEXT NOT NULL DEFAULT '{}',
        outfit_xuid TEXT)`,
      `CREATE TABLE IF NOT EXISTS profile_deletions (account_id TEXT PRIMARY KEY)`,
      // Outlives the profile, so deleting and starting again can't undo a staff decision.
      `CREATE TABLE IF NOT EXISTS profile_blocks (account_id TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS profile_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, reporter TEXT NOT NULL,
        reason TEXT NOT NULL, details TEXT NOT NULL, handle TEXT NOT NULL, bio TEXT NOT NULL, at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', resolution TEXT NOT NULL DEFAULT '')`,
      `CREATE INDEX IF NOT EXISTS profile_reports_reporter ON profile_reports (reporter, at)`,
      `CREATE INDEX IF NOT EXISTS profile_reports_account ON profile_reports (account_id)`,
      `CREATE TABLE IF NOT EXISTS profile_edits (account_id TEXT NOT NULL, at INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS profile_edits_account ON profile_edits (account_id, at)`,
    ]) sql.exec(statement);
  }

  private row(accountId: string): ProfileRow | undefined {
    return this.sql.exec<ProfileRow>("SELECT * FROM profiles WHERE account_id = ?", accountId).toArray()[0];
  }

  private block(accountId: string): { reason: string } | undefined {
    return this.sql.exec<{ reason: string }>("SELECT reason FROM profile_blocks WHERE account_id = ?", accountId).toArray()[0];
  }

  /**
   * The handle and profile an account shows everyone, or null. Other features that credit a player by account ID
   * must resolve the name through this, and show no owner when it is null.
   */
  published(accountId: string): { handle: string; profile: ProfileRow } | null {
    const stored = this.row(accountId);
    if (!(stored?.published ?? this.publicByDefault) || this.block(accountId)) return null;
    const account = this.market.account(accountId);
    // Names chosen before a word was reserved stay on the account but can't name a public page.
    if (!account || account.suspended || !validUsername(account.username)) return null;
    if (!stored && this.sql.exec("SELECT 1 FROM profile_deletions WHERE account_id = ?", accountId).toArray().length) return null;
    return { handle: account.username, profile: stored ?? {
      account_id: accountId, published: 1, bio: NEW_PROFILE.bio, banner: NEW_PROFILE.banner, color: NEW_PROFILE.color,
      showcase: "[]", visible: "[]", outfit: "{}", outfit_xuid: null,
    } };
  }

  private publishedBy(handle: string) {
    const id = this.sql.exec<{ id: string }>("SELECT id FROM accounts WHERE username = ? COLLATE NOCASE", handle).toArray()[0]?.id;
    return id ? this.published(id) : null;
  }

  /** The handle to link from in-game player lists, for a player whose visible presence was already checked. */
  listedHandle(xuid: string): string | null {
    const id = this.market.accountForXbox(xuid);
    const shown = id && this.published(id);
    return shown && sections(shown.profile).has("players_list") ? shown.handle : null;
  }

  /** Badges come only from roles and records the server keeps. */
  private badges(accountId: string): Badge[] {
    const account = this.market.account(accountId)!;
    const xuid = this.market.xbox(accountId)?.xuid;
    const earned: Record<Badge, boolean> = {
      developer: atLeast(account, "admin"),
      contributor: !!xuid && this.market.collections(xuid).includes("contributor"),
      verified_creator: this.market.hasPublicMod(accountId),
      early_adopter: this.createdAt(accountId) < EARLY_ADOPTER_BEFORE,
    };
    return BADGES.filter(badge => earned[badge]);
  }

  private createdAt(accountId: string): number {
    return this.sql.exec<{ created_at: number }>("SELECT created_at FROM accounts WHERE id = ?", accountId).one().created_at;
  }

  /** The public body, leaving out every section its owner hides and every cosmetic they may no longer wear. */
  private view(handle: string, profile: ProfileRow) {
    const id = profile.account_id, shown = sections(profile);
    const xuid = (shown.has("character") || shown.has("showcase")) ? this.market.xbox(id)?.xuid ?? null : null;
    const wearable = shown.has("showcase") ? new Set(this.wardrobe.wearable(xuid)) : null;
    return {
      id, handle, bio: profile.bio, banner: profile.banner, color: profile.color,
      ...(shown.has("member_since") ? { member_since: new Date(this.createdAt(id)).toISOString().slice(0, 10) } : {}),
      ...(shown.has("badges") ? { badges: this.badges(id) } : {}),
      ...(shown.has("character") ? {
        character: xuid && xuid === profile.outfit_xuid ? this.wardrobe.admit(xuid, JSON.parse(profile.outfit) as Slots) : {},
      } : {}),
      ...(wearable ? { showcase: (JSON.parse(profile.showcase) as string[]).filter(item => wearable.has(item)) } : {}),
    };
  }

  /** Remembers a visible outfit for an opted-in character section. A fresh Xbox link replaces any previous outfit. */
  recordOutfit(xuid: string, freshLink = false): void {
    const id = this.market.accountForXbox(xuid);
    const profile = id && this.row(id);
    const outfit = profile && sections(profile).has("character") ? this.wardrobe.wearing(xuid) : null;
    if (!profile || (!outfit && !freshLink)) return;
    const encoded = JSON.stringify(outfit ?? {}), source = outfit ? xuid : null;
    if (encoded !== profile.outfit || source !== profile.outfit_xuid) {
      this.sql.exec("UPDATE profiles SET outfit = ?, outfit_xuid = ? WHERE account_id = ?", encoded, source, id);
    }
  }

  /** Erases the character snapshot when the Xbox account that supplied it is unlinked. */
  clearOutfit(accountId: string): void {
    this.sql.exec("UPDATE profiles SET outfit = '{}', outfit_xuid = NULL WHERE account_id = ?", accountId);
  }

  /** The public page of a handle. */
  read(handle: string): MarketResult {
    const found = this.publishedBy(handle);
    return found ? ok(this.view(found.handle, found.profile)) : NO_PROFILE;
  }

  /** Everything the editor needs, including the exact public view while there is one. */
  mine(caller: Caller, now: number): MarketResult {
    const session = this.market.session(caller, now);
    if (!session) return fail(401, "Sign in to Cinnabar first.");
    const { id, username } = session.account;
    const stored = this.row(id), shown = this.published(id), block = this.block(id);
    const xuid = this.market.xbox(id)?.xuid ?? null;
    const profile: ProfileEdit = stored ? { published: !!stored.published, bio: stored.bio, banner: stored.banner, color: stored.color,
      showcase: JSON.parse(stored.showcase) as string[], visible: [...sections(stored)] }
      : shown ? { ...NEW_PROFILE, published: true, visible: [] } : NEW_PROFILE;
    const changeAt = this.market.usernameChangeAt(id, now);
    return ok({ handle: username, handle_allowed: validUsername(username), handle_change_at: changeAt === null ? null : new Date(changeAt).toISOString(),
      saved: !!stored, profile, public: shown ? this.view(shown.handle, shown.profile) : null, hidden_reason: block?.reason ?? null,
      xbox_linked: !!xuid, badges: this.badges(id), wearable: this.wardrobe.wearable(xuid), options: PROFILE_OPTIONS });
  }

  /** Spends one of the account's edits, shared by every profile write. */
  private admitEdit(accountId: string, now: number): boolean {
    this.sql.exec("DELETE FROM profile_edits WHERE at <= ?", now - EDIT_WINDOW_MS);
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM profile_edits WHERE account_id = ?", accountId).one().n >= MAX_EDITS) return false;
    this.sql.exec("INSERT INTO profile_edits (account_id, at) VALUES (?, ?)", accountId, now);
    return true;
  }

  /** Replaces the whole profile. A suspended player can still take theirs down, but not put one up. */
  save(caller: Caller, input: unknown, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    const { id, username, suspended } = session.account;
    if (suspended && fieldsOf(input).published !== false) return SUSPENDED;
    if (!this.admitEdit(id, now)) return fail(429, "Too many changes. Try again in ten minutes.");
    const edit = parseEdit(input);
    if (typeof edit === "string") return fail(400, edit);
    if (edit.published && !validUsername(username)) return fail(409, "Choose a username before publishing.");
    const xuid = this.market.xbox(id)?.xuid ?? null;
    const wearable = new Set(this.wardrobe.wearable(xuid));
    const kept = new Set(JSON.parse(this.row(id)?.showcase ?? "[]") as string[]);
    // An item that was shown before may have been withdrawn since; it stays saved but is never displayed.
    if (edit.showcase.some(item => !wearable.has(item) && !kept.has(item))) return fail(400, "You can only show cosmetics you can wear.");
    this.sql.exec(`INSERT INTO profiles (account_id, published, bio, banner, color, showcase, visible) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account_id) DO UPDATE SET published = excluded.published, bio = excluded.bio, banner = excluded.banner, color = excluded.color,
        showcase = excluded.showcase, visible = excluded.visible`,
      id, Number(edit.published), edit.bio, edit.banner, edit.color, JSON.stringify(edit.showcase), JSON.stringify(edit.visible));
    this.sql.exec("DELETE FROM profile_deletions WHERE account_id = ?", id);
    if (!edit.visible.includes("character")) this.clearOutfit(id);
    else if (xuid) this.recordOutfit(xuid);
    return this.mine(caller, now);
  }

  /** Claims or changes a username, requesting snapshot publication when the account is publicly credited. */
  rename(caller: Caller, input: unknown, now: number): ProfileResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return SUSPENDED;
    const refused = this.market.changeUsername(session.account, input, now);
    if (refused) return refused;
    const { id, username } = session.account;
    if (fieldsOf(input).username !== username) this.market.queueAttribution(id);
    return { ...this.mine(caller, now), publishAttribution: this.market.hasPendingAttribution(id) ? id : undefined };
  }

  /** Erases profile content and report text while preserving open cases and staff blocks. */
  remove(caller: Caller, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    const { id } = session.account;
    this.sql.exec("DELETE FROM profiles WHERE account_id = ?", id);
    this.sql.exec("DELETE FROM profile_reports WHERE account_id = ? AND status = 'resolved'", id);
    this.sql.exec("UPDATE profile_reports SET handle = '', bio = '', details = '' WHERE account_id = ? AND status = 'open'", id);
    this.sql.exec("INSERT OR IGNORE INTO profile_deletions (account_id) VALUES (?)", id);
    return this.mine(caller, now);
  }

  /** Keeps the reported profile text and deduplicates open reports that still contain evidence. */
  report(caller: Caller, handle: string, input: unknown, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return SUSPENDED;
    const found = this.publishedBy(handle);
    if (!found) return NO_PROFILE;
    const reporter = session.account.id, target = found.profile.account_id;
    if (reporter === target) return fail(409, "This is your own profile.");
    const body = fieldsOf(input);
    if (typeof body.reason !== "string" || !PROFILE_REPORT_REASONS.includes(body.reason)) return fail(400, "Choose a reason.");
    if (malformedText(body.details)) return fail(400, "Use valid Unicode text.");
    if (this.sql.exec("SELECT 1 FROM profile_reports WHERE reporter = ? AND account_id = ? AND status = 'open' AND handle != ''", reporter, target).toArray().length) {
      return ok({ received: true });
    }
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM profile_reports WHERE reporter = ? AND at > ?", reporter, now - DAY_MS).one().n
      >= MAX_REPORTS_PER_DAY) return fail(429, "You've sent a lot of reports today. Try again tomorrow.");
    this.sql.exec("INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      target, reporter, body.reason, clip(trimmed(body.details), 1000), found.handle, found.profile.bio, now);
    return ok({ received: true });
  }

  /** Reports for staff, open ones first, with whether each profile is hidden now. */
  reports(caller: Caller, now: number): MarketResult {
    const staff = this.market.staff(caller, now, false);
    if ("status" in staff) return staff;
    return ok(this.sql.exec<ReportRow>("SELECT * FROM profile_reports ORDER BY status = 'open' DESC, at DESC LIMIT 200").toArray()
      .map(report => ({ ...report, reporter_name: this.market.name(report.reporter), current_handle: this.market.account(report.account_id)?.username ?? null,
        hidden: !!this.block(report.account_id) })));
  }

  /** Closes a report about somebody else, with a note for the audit log. */
  resolve(caller: Caller, id: number, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const report = this.sql.exec<ReportRow>("SELECT * FROM profile_reports WHERE id = ?", id).toArray()[0];
    if (!report) return fail(404, "No such report.");
    if (report.account_id === staff.id) return fail(403, "You can't resolve reports about yourself.");
    const note = staffNote(fieldsOf(input).note);
    if (!note) return fail(400, "Write what you found.");
    this.sql.exec("UPDATE profile_reports SET status = 'resolved', resolution = ? WHERE id = ?", note, id);
    this.market.log(staff.id, "resolved profile report", report.account_id, note, now);
    return ok({ id, status: "resolved" });
  }

  /** Hides a player's profile, present or future, or lets it show again; lifting a block needs an admin. */
  hide(caller: Caller, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const stale = staleSignIn(staff, "hiding or restoring profiles", now);
    if (stale) return stale;
    const body = fieldsOf(input);
    const target = typeof body.id === "string" ? this.market.account(body.id) : null;
    if (!target) return fail(404, "No such player.");
    if (target.id === staff.id) return fail(403, "You can't hide or restore your own profile.");
    const reason = staffNote(body.reason);
    if (!reason) return fail(400, "Note why, for the audit log.");
    if (typeof body.hidden !== "boolean") return fail(422, "Supply hidden as true or false.");
    if (!body.hidden && !atLeast(staff, "admin")) return fail(403, "Only admins can restore a hidden profile.");
    if (atLeast(target, "admin") && !atLeast(staff, "admin")) return fail(403, "Only admins can hide this profile.");
    if (body.hidden) this.sql.exec("INSERT OR REPLACE INTO profile_blocks (account_id, reason, at) VALUES (?, ?, ?)", target.id, reason, now);
    else this.sql.exec("DELETE FROM profile_blocks WHERE account_id = ?", target.id);
    this.market.log(staff.id, body.hidden ? "hid profile" : "restored profile", target.id, reason, now);
    return ok({ hidden: body.hidden });
  }
}

const sections = (profile: ProfileRow): Set<Section> => new Set(JSON.parse(profile.visible) as Section[]);
const staffNote = (value: unknown): string => malformedText(value) ? "" : clip(trimmed(value), 500);

/** One profile request from the Worker, carrying the caller's session hash and CSRF header. */
export type ProfileCall = Caller & (
  | { op: "read"; handle: string } | { op: "mine" } | { op: "save"; body: unknown } | { op: "rename"; body: unknown } | { op: "remove" }
  | { op: "report"; handle: string; body: unknown } | { op: "reports" } | { op: "resolve"; id: number; body: unknown } | { op: "hide"; body: unknown }
);

/** Routes one call to the store and signals when a handle write must refresh public marketplace attribution. */
export function handleProfile(store: ProfileStore, call: ProfileCall, now: number): ProfileResult {
  switch (call.op) {
    case "read": return store.read(call.handle);
    case "mine": return store.mine(call, now);
    case "save": return store.save(call, call.body, now);
    case "rename": return store.rename(call, call.body, now);
    case "remove": return store.remove(call, now);
    case "report": return store.report(call, call.handle, call.body, now);
    case "reports": return store.reports(call, now);
    case "resolve": return store.resolve(call, call.id, call.body, now);
    case "hide": return store.hide(call, call.body, now);
  }
}
