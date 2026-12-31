import { validUsername } from "../marketplace/auth";
import { atLeast, clip, fieldsOf, malformedText, trimmed, type Actor } from "../marketplace/policy";
import { HIDDEN_BY_STAFF, MALFORMED_TEXT, staleSignIn, type Caller, type MarketResult, type MarketplaceStore } from "../marketplace/store";
import { BADGES, EARLY_ADOPTER_BEFORE, NEW_PROFILE, PROFILE_OPTIONS, PROFILE_REPORT_REASONS, parseEdit, type Badge, type ProfileEdit, type Section } from "./policy";

const EDIT_WINDOW_MS = 600_000;
const MAX_EDITS = 20;
const DAY_MS = 86_400_000;
const MAX_REPORTS_PER_DAY = 10;
const REPORT_PAGE = 200;
type Slots = Record<string, string | null>;
type Owned = ReadonlySet<string>;
type SkinRow = { sha256: string; slim: number; source_xuid: string | null };
type SkinEdit = "admit" | "delete" | { sha256: string; slim: boolean; token: string };
type SkinSender = { socket: WebSocket; visible: () => boolean };

/** Durable admission for the latest in-flight upload, independently of the selected skin. */
const skinUploadKey = (id: string) => `profile_skin_upload:${id}`;

/** What the Hub knows about an account's cosmetics. A null XUID is an account with no linked Xbox. */
export interface Wardrobe {
  /** The restricted items an account owns, read once and passed to the checks below. */
  owned(xuid: string | null): Owned;
  /** Drops unknown items and restricted items outside `owned`. */
  admit(owned: Owned, slots: Slots): Slots;
  /** Every catalog item an account with `owned` may wear. */
  wearable(owned: Owned): string[];
  /** What the account wears on a visible connection right now, or null. */
  wearing(xuid: string): Slots | null;
}

type ProfileRow = { account_id: string; published: number; bio: string; banner: string; color: string; showcase: string; visible: string; outfit: string;
  outfit_xuid: string | null };
/** An account with everything that decides its page; the profile columns are null until it saves one. */
type Subject = { id: string; username: string | null; suspended: number; created_at: number; xuid: string | null; hidden: number;
  player_reason: string | null; deleted: number } & { [column in keyof ProfileRow]: ProfileRow[column] | null };
type ReportRow = { id: number; account_id: string; reporter: string; reason: string; details: string; handle: string; bio: string; at: number; status: string;
  resolution: string; reporter_name: string; current_handle: string | null; hidden: number };

const ok = (body: unknown): MarketResult => ({ status: 200, body });
const fail = (status: number, error: string): MarketResult => ({ status, body: { error } });
/** One answer for every handle without a public page, so nobody can tell a private or hidden profile from an unused name. */
export const NO_PROFILE = fail(404, "No public profile with that name.");
export const SUSPENDED = fail(403, "Your account is suspended.");
const TOO_MANY_EDITS = fail(429, "Too many changes. Try again in ten minutes.");
/** `renamed` asks the Hub to publish a changed handle that marketplace pages credit; `next` is the cursor of the following page. */
export type ProfileResult = MarketResult & { renamed?: boolean; next?: string };

/**
 * Public profiles of eligible Cinnabar accounts, identified by account ID and reached by username.
 * Visibility follows the owner's saved choice, or the rollout default for an untouched profile.
 */
export class ProfileStore {
  /** Handles linked from in-game player lists by XUID, kept until a profile or identity changes so lookups read no storage. */
  private listed?: { identities: number; handles: Map<string, string> };
  /** A later edit or unlink invalidates a client write while its object is in flight. */
  private readonly syncing = new Map<string, { hash: string; slim: boolean; senders: Map<WebSocket, () => boolean> }>();
  private readonly sql: SqlStorage;

  constructor(private readonly storage: Pick<DurableObjectStorage, "sql" | "kv">, private readonly market: MarketplaceStore, private readonly wardrobe: Wardrobe,
    private readonly publicByDefault: boolean) {
    this.sql = storage.sql;
  }

  private row(accountId: string): ProfileRow | undefined {
    return this.sql.exec<ProfileRow>("SELECT * FROM profiles WHERE account_id = ?", accountId).toArray()[0];
  }

  /** Accounts matching `where`, over accounts `a`, their Xbox link `x` and saved profile `p`. */
  private subjects(where: string, ...args: SqlStorageValue[]) {
    return this.sql.exec<Subject>(`SELECT a.id, a.username, a.suspended, a.created_at, x.xuid, b.account_id IS NOT NULL AS hidden,
      IIF(b.staff_note IS NULL, NULL, b.reason) AS player_reason,
      EXISTS (SELECT 1 FROM profile_deletions d WHERE d.account_id = a.id) AS deleted, p.*
      FROM accounts a LEFT JOIN xbox_links x ON x.account_id = a.id LEFT JOIN profile_blocks b ON b.account_id = a.id
      LEFT JOIN profiles p ON p.account_id = a.id WHERE ${where}`, ...args);
  }

  private subject(accountId: string): Subject | undefined {
    return this.subjects("a.id = ?", accountId).toArray()[0];
  }

  private named(handle: string): Subject | undefined {
    return this.subjects("a.username = ? COLLATE NOCASE", handle).toArray()[0];
  }

  /** The profile an account saved, or the minimal page the rollout default gives one that never chose; null when it has neither. */
  private preference(subject: Subject): ProfileRow | null {
    if (subject.account_id !== null) return subject as ProfileRow;
    return this.publicByDefault && !subject.deleted && validUsername(subject.username) ? {
      account_id: subject.id, published: 1, bio: NEW_PROFILE.bio, banner: NEW_PROFILE.banner, color: NEW_PROFILE.color,
      showcase: "[]", visible: "[]", outfit: "{}", outfit_xuid: null,
    } : null;
  }

  /** The handle and profile everyone can see now, or null. Suspension and staff hides override the owner's preference. */
  private shown(subject: Subject): { handle: string; profile: ProfileRow } | null {
    const profile = this.preference(subject);
    // Names chosen before a word was reserved stay on the account but can't name a public page.
    return profile?.published && !subject.suspended && !subject.hidden && validUsername(subject.username)
      ? { handle: subject.username, profile } : null;
  }

  /**
   * The handle and profile an account shows everyone, or null. Other features that credit a player by account ID
   * must resolve the name through this, and show no owner when it is null.
   */
  published(accountId: string): { handle: string; profile: ProfileRow } | null {
    const subject = this.subject(accountId);
    return subject ? this.shown(subject) : null;
  }

  /** The handle to link from in-game player lists, for a player whose visible presence was already checked. */
  listedHandle(xuid: string): string | null {
    const identities = this.market.identityChanges;
    if (this.listed?.identities !== identities) {
      const handles = new Map<string, string>();
      // The rollout default never lists anyone, so only saved profiles matter.
      for (const subject of this.subjects("p.published = 1 AND x.xuid IS NOT NULL")) {
        const shown = this.shown(subject);
        if (shown && sections(shown.profile).has("players_list")) handles.set(subject.xuid!, shown.handle);
      }
      this.listed = { identities, handles };
    }
    return this.listed.handles.get(xuid) ?? null;
  }

  /** Badges come only from roles and records the server keeps. */
  private badges(subject: Subject, account: Actor | null = this.market.account(subject.id)): Badge[] {
    const earned: Record<Badge, boolean> = {
      developer: atLeast(account, "admin"),
      contributor: !!subject.xuid && this.market.isContributor(subject.xuid),
      partner: !!subject.xuid && this.market.isPartner(subject.xuid),
      verified_creator: this.market.hasPublicMod(subject.id),
      early_adopter: subject.created_at < EARLY_ADOPTER_BEFORE,
    };
    return BADGES.filter(badge => earned[badge]);
  }

  /**
   * The public body, leaving out every section its owner hides and every cosmetic they may no longer wear, or null
   * without a public page. `known` carries what the caller has already read.
   */
  private view(subject: Subject, known?: { owned: Owned; badges: Badge[]; skin: SkinRow | undefined }) {
    const page = this.shown(subject);
    if (!page) return null;
    const { handle, profile } = page, shown = sections(profile), { xuid } = subject;
    const owned = known?.owned ?? (shown.has("character") || shown.has("showcase") ? this.wardrobe.owned(xuid) : new Set<string>());
    const wearable = shown.has("showcase") ? new Set(this.wardrobe.wearable(owned)) : null;
    const skin = shown.has("character") && (known ? known.skin : this.skin(subject.id));
    return {
      id: subject.id, handle, bio: profile.bio, banner: profile.banner, color: profile.color,
      ...(shown.has("member_since") ? { member_since: new Date(subject.created_at).toISOString().slice(0, 10) } : {}),
      ...(shown.has("badges") ? { badges: known?.badges ?? this.badges(subject) } : {}),
      ...(shown.has("character") ? {
        character: xuid && xuid === profile.outfit_xuid ? this.wardrobe.admit(owned, JSON.parse(profile.outfit) as Slots) : {},
      } : {}),
      ...(skin ? { skin: { url: `/v1/profiles/skins/${skin.sha256}`, slim: !!skin.slim } } : {}),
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
    this.syncing.delete(accountId);
    this.sql.exec("DELETE FROM profile_skins WHERE account_id = ? AND source_xuid IS NOT NULL", accountId);
  }

  /** The editor's current skin, independent of publication. */
  private skin(id: string): SkinRow | undefined {
    return this.sql.exec<SkinRow>("SELECT sha256, slim, source_xuid FROM profile_skins WHERE account_id = ?", id).toArray()[0];
  }

  /** A shared digest is public while at least one eligible page displays it. */
  skinPublic(hash: string): boolean {
    const rows = this.sql.exec<{ username: string | null; visible: string }>(`SELECT a.username, p.visible
      FROM profile_skins s JOIN accounts a ON a.id = s.account_id JOIN profiles p ON p.account_id = s.account_id
      LEFT JOIN profile_blocks b ON b.account_id = s.account_id
      WHERE s.sha256 = ? AND p.published = 1 AND a.suspended = 0 AND b.account_id IS NULL`, hash);
    for (const row of rows) {
      if (validUsername(row.username) && sections(row).has("character")) return true;
    }
    return false;
  }

  /** Private URLs authorize only the signed-in owner's current digest. */
  ownsSkin(caller: Caller, hash: string, now: number): boolean {
    const session = this.market.session(caller, now);
    return !!session && this.skin(session.account.id)?.sha256 === hash;
  }

  /** Points the profile at a successfully stored object, retaining the source for unlink and manual priority. */
  private recordSkin(id: string, hash: string, slim: boolean, xuid: string | null, now: number): void {
    this.syncing.delete(id);
    this.sql.exec("INSERT OR REPLACE INTO profile_skins (account_id, sha256, slim, source_xuid, updated_at) VALUES (?, ?, ?, ?, ?)",
      id, hash, Number(slim), xuid, now);
  }

  /** Forgets the account's reference without deleting bytes another profile may use. */
  private deleteSkin(id: string): void {
    this.syncing.delete(id);
    this.storage.kv.delete(skinUploadKey(id));
    this.sql.exec("DELETE FROM profile_skins WHERE account_id = ?", id);
  }

  /** Charge before storage, then recheck the writer and in-flight token after upload. A suspended owner can still remove the skin. */
  editSkin(caller: Caller, edit: SkinEdit, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    const { id, suspended } = session.account;
    if (suspended && edit !== "delete") return SUSPENDED;
    if (typeof edit === "string" && !this.admitEdit(id, now)) return TOO_MANY_EDITS;
    if (edit === "admit") {
      const token = crypto.randomUUID();
      this.syncing.delete(id);
      this.storage.kv.put(skinUploadKey(id), token);
      return ok({ token });
    }
    if (edit === "delete") this.deleteSkin(id);
    else {
      const key = skinUploadKey(id);
      if (this.storage.kv.get(key) !== edit.token) return { status: 409, body: { error: "Skin upload did not finish. Try again." } };
      this.recordSkin(id, edit.sha256, edit.slim, null, now);
      this.storage.kv.delete(key);
    }
    return this.mine(caller, now);
  }

  /** Only linked, active players with a saved character section and no website override accept game skins. */
  skinTarget(xuid: string) {
    const row = this.sql.exec<{ id: string; visible: string; sha256: string | null; slim: number | null }>(
      `SELECT a.id, p.visible, s.sha256, s.slim FROM xbox_links x JOIN accounts a ON a.id = x.account_id
       JOIN profiles p ON p.account_id = a.id LEFT JOIN profile_skins s ON s.account_id = a.id
       WHERE x.xuid = ? AND a.suspended = 0 AND (s.account_id IS NULL OR s.source_xuid IS NOT NULL)`, xuid).toArray()[0];
    return row && sections(row).has("character") ? row : null;
  }

  /** Share one storage write per pending skin and require a submitting socket to still be visible when it completes. */
  async syncSkin(id: string, xuid: string, hash: string, slim: boolean, now: number, sender: SkinSender,
    put: () => Promise<boolean>): Promise<void> {
    const target = this.skinTarget(xuid), pending = this.syncing.get(id);
    if (target?.id !== id || !sender.visible()) return;
    if (pending?.hash === hash && pending.slim === slim) {
      pending.senders.set(sender.socket, sender.visible);
      return;
    }
    if (target.sha256 === hash && !!target.slim === slim) {
      this.syncing.delete(id);
      return;
    }
    if (!this.admitEdit(id, now, Math.floor(MAX_EDITS / 2))) return;
    const update = { hash, slim, senders: new Map([[sender.socket, sender.visible]]) };
    this.syncing.set(id, update);
    try {
      if (await put() && this.syncing.get(id) === update && this.skinTarget(xuid)?.id === id
        && [...update.senders.values()].some(visible => visible())) {
        this.recordSkin(id, hash, slim, xuid, now);
      }
    } finally {
      if (this.syncing.get(id) === update) this.syncing.delete(id);
    }
  }

  /** The public page of a handle. */
  read(handle: string): MarketResult {
    const subject = this.named(handle), page = subject && this.view(subject);
    return page ? ok(page) : NO_PROFILE;
  }

  /** Everything the editor needs: the owner's choice in `profile`, and in `public` the exact page others see now, if any. */
  mine(caller: Caller, now: number): MarketResult {
    const session = this.market.session(caller, now);
    if (!session) return fail(401, "Sign in to Cinnabar first.");
    const { id, username } = session.account;
    const subject = this.subject(id)!, preference = this.preference(subject);
    const profile: ProfileEdit = preference ? { published: !!preference.published, bio: preference.bio, banner: preference.banner, color: preference.color,
      showcase: JSON.parse(preference.showcase) as string[], visible: [...sections(preference)] } : NEW_PROFILE;
    const owned = this.wardrobe.owned(subject.xuid), badges = this.badges(subject, session.account);
    const changeAt = this.market.usernameChangeAt(id, now);
    const skin = this.skin(id);
    return ok({ handle: username, handle_allowed: validUsername(username), handle_change_at: changeAt === null ? null : new Date(changeAt).toISOString(),
      saved: subject.account_id !== null, profile, public: this.view(subject, { owned, badges, skin }),
      skin: skin ? { url: `/v1/me/profile/skin/${skin.sha256}`, slim: !!skin.slim, source: skin.source_xuid ? "client" : "upload" } : null,
      hidden_reason: subject.hidden ? subject.player_reason ?? HIDDEN_BY_STAFF : null,
      xbox_linked: !!subject.xuid, badges, wearable: this.wardrobe.wearable(owned), options: PROFILE_OPTIONS });
  }

  /** Spends one of the account's edits, shared by saving and deleting. */
  private admitEdit(accountId: string, now: number, limit = MAX_EDITS): boolean {
    this.sql.exec("DELETE FROM profile_edits WHERE at <= ?", now - EDIT_WINDOW_MS);
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM profile_edits WHERE account_id = ?", accountId).one().n >= limit) return false;
    this.sql.exec("INSERT INTO profile_edits (account_id, at) VALUES (?, ?)", accountId, now);
    return true;
  }

  /** Replaces the whole profile. A suspended player can still take theirs down, but not put one up. */
  save(caller: Caller, input: unknown, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    const { id, username, suspended } = session.account;
    if (suspended && fieldsOf(input).published !== false) return SUSPENDED;
    if (!this.admitEdit(id, now)) return TOO_MANY_EDITS;
    const edit = parseEdit(input);
    if (typeof edit === "string") return fail(400, edit);
    if (edit.published && !validUsername(username)) return fail(409, "Choose a username before publishing.");
    const xuid = this.market.xbox(id)?.xuid ?? null;
    const wearable = new Set(this.wardrobe.wearable(this.wardrobe.owned(xuid)));
    const kept = new Set(JSON.parse(this.row(id)?.showcase ?? "[]") as string[]);
    // An item that was shown before may have been withdrawn since; it stays saved but is never displayed.
    if (edit.showcase.some(item => !wearable.has(item) && !kept.has(item))) return fail(400, "You can only show cosmetics you can wear.");
    this.sql.exec(`INSERT INTO profiles (account_id, published, bio, banner, color, showcase, visible) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account_id) DO UPDATE SET published = excluded.published, bio = excluded.bio, banner = excluded.banner, color = excluded.color,
        showcase = excluded.showcase, visible = excluded.visible`,
      id, Number(edit.published), edit.bio, edit.banner, edit.color, JSON.stringify(edit.showcase), JSON.stringify(edit.visible));
    this.sql.exec("DELETE FROM profile_deletions WHERE account_id = ?", id);
    this.listed = undefined;
    if (!edit.visible.includes("character")) this.clearOutfit(id);
    else if (xuid) this.recordOutfit(xuid);
    return this.mine(caller, now);
  }

  /** Claims or changes a username. */
  rename(caller: Caller, input: unknown, now: number): ProfileResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return SUSPENDED;
    const { id, username } = session.account, refused = this.market.changeUsername(session.account, input, now);
    return refused ?? { ...this.mine(caller, now), renamed: fieldsOf(input).username !== username && this.market.credited(id) };
  }

  /**
   * Erases the profile and resolved reports about it. Open reports keep their evidence until staff resolve them, and
   * a suspended account can't touch any report.
   */
  remove(caller: Caller, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    const { id, suspended } = session.account;
    if (!this.admitEdit(id, now)) return TOO_MANY_EDITS;
    this.sql.exec("DELETE FROM profiles WHERE account_id = ?", id);
    this.deleteSkin(id);
    this.sql.exec("INSERT OR IGNORE INTO profile_deletions (account_id) VALUES (?)", id);
    this.listed = undefined;
    if (!suspended) {
      this.sql.exec("DELETE FROM profile_reports WHERE account_id = ? AND status = 'resolved'", id);
      this.sql.exec("UPDATE profile_reports SET erase = 1 WHERE account_id = ? AND status = 'open'", id);
    }
    return this.mine(caller, now);
  }

  /** Keeps what the page said when it was reported. Only a repeat of an open report with the same evidence is dropped. */
  report(caller: Caller, name: string, input: unknown, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return SUSPENDED;
    const subject = this.named(name), found = subject && this.shown(subject);
    if (!found) return NO_PROFILE;
    const reporter = session.account.id, target = subject.id;
    if (reporter === target) return fail(409, "This is your own profile.");
    const body = fieldsOf(input);
    if (typeof body.reason !== "string" || !PROFILE_REPORT_REASONS.includes(body.reason)) return fail(400, "Choose a reason.");
    if (malformedText(body.details)) return fail(400, MALFORMED_TEXT);
    const evidence = [body.reason, clip(trimmed(body.details), 1000), found.handle, found.profile.bio];
    if (this.sql.exec(`SELECT 1 FROM profile_reports WHERE reporter = ? AND account_id = ? AND status = 'open' AND erase = 0
      AND reason = ? AND details = ? AND handle = ? AND bio = ?`, reporter, target, ...evidence).toArray().length) return ok({ received: true });
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM profile_reports WHERE reporter = ? AND at > ?", reporter, now - DAY_MS).one().n
      >= MAX_REPORTS_PER_DAY) return fail(429, "You've sent a lot of reports today. Try again tomorrow.");
    this.sql.exec("INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      target, reporter, ...evidence, now);
    return ok({ received: true });
  }

  /**
   * A page of reports for staff, open ones first and newest first, with whether each profile is hidden now. `after` is
   * the previous page's `next`. A moderator never learns who reported their own profile, or what staff noted about it.
   */
  reports(caller: Caller, after: string | undefined, now: number): ProfileResult {
    const staff = this.market.staff(caller, now, false);
    if ("status" in staff) return staff;
    // Every status sorts after "", so the first page starts at the newest open report. The last part is when paging began:
    // a report resolved since then may already have been listed as open, so it isn't listed again.
    const cursor = after === undefined ? ["", "", "0", "0"] : /^(open|resolved)\.(\d{1,15})\.(\d{1,12})\.(\d{1,15})$/.exec(after);
    if (!cursor) return fail(400, "Start again from the first page.");
    const since = Number(cursor[4] ?? now);
    const rows = this.sql.exec<ReportRow>(`SELECT r.id, r.account_id, r.reporter, r.reason, r.details, r.handle, r.bio, r.at, r.status, r.resolution,
        COALESCE(author.username, 'Cinnabar player') AS reporter_name, target.username AS current_handle, b.account_id IS NOT NULL AS hidden
      FROM profile_reports r LEFT JOIN accounts author ON author.id = r.reporter LEFT JOIN accounts target ON target.id = r.account_id
      LEFT JOIN profile_blocks b ON b.account_id = r.account_id
      WHERE r.status >= ?1 AND (r.status > ?1 OR (r.at, r.id) < (?2, ?3))
        AND (r.status = 'open' OR ?1 = '' OR r.resolved_at < ?4)
      ORDER BY r.status, r.at DESC, r.id DESC LIMIT ?5`, cursor[1]!, Number(cursor[2]), Number(cursor[3]), since, REPORT_PAGE + 1).toArray();
    const page = rows.slice(0, REPORT_PAGE), last = page.at(-1);
    return { ...ok(page.map(report => ({ ...report, hidden: !!report.hidden,
      ...(report.account_id === staff.id ? { reporter: null, reporter_name: null, resolution: "" } : {}) }))),
      ...(rows.length > page.length ? { next: `${last!.status}.${last!.at}.${last!.id}.${since}` } : {}) };
  }

  /** Closes an open report about somebody else, with a note for the audit log. */
  resolve(caller: Caller, id: number, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const report = this.sql.exec<{ account_id: string; status: string }>("SELECT account_id, status FROM profile_reports WHERE id = ?", id).toArray()[0];
    if (!report) return fail(404, "No such report.");
    if (report.account_id === staff.id) return fail(403, "You can't resolve reports about yourself.");
    if (report.status !== "open") return fail(409, "This report is already resolved.");
    const note = staffNote(fieldsOf(input).note, "Write what you found.");
    if (typeof note !== "string") return note;
    this.sql.exec("UPDATE profile_reports SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?", note, now, id);
    this.market.log(staff.id, "resolved profile report", report.account_id, note, now);
    return ok({ id, status: "resolved" });
  }

  /** Hides a player's profile, present or future, or lets it show again; lifting a block needs an admin, and only owners touch admins. */
  hide(caller: Caller, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const stale = staleSignIn(staff, "hiding or restoring profiles", now);
    if (stale) return stale;
    const body = fieldsOf(input);
    const target = typeof body.id === "string" ? this.market.account(body.id) : null;
    if (!target) return fail(404, "No such player.");
    if (target.id === staff.id) return fail(403, "You can't hide or restore your own profile.");
    if (atLeast(target, "admin") && !atLeast(staff, "owner")) return fail(403, "Only owners can hide or restore this profile.");
    const reason = staffNote(body.reason, "Note why, for the audit log.");
    if (typeof reason !== "string") return reason;
    if (malformedText(body.player_reason)) return fail(422, MALFORMED_TEXT);
    if (typeof body.hidden !== "boolean") return fail(422, "Supply hidden as true or false.");
    if (!body.hidden && !atLeast(staff, "admin")) return fail(403, "Only admins can restore a hidden profile.");
    if (body.hidden) this.sql.exec("INSERT OR REPLACE INTO profile_blocks (account_id, reason, staff_note, at) VALUES (?, ?, ?, ?)",
      target.id, clip(trimmed(body.player_reason), 500) || HIDDEN_BY_STAFF, reason, now);
    else this.sql.exec("DELETE FROM profile_blocks WHERE account_id = ?", target.id);
    this.listed = undefined;
    this.market.log(staff.id, body.hidden ? "hid profile" : "restored profile", target.id, reason, now);
    return ok({ hidden: body.hidden });
  }
}

const sections = (profile: Pick<ProfileRow, "visible">): Set<Section> => new Set(JSON.parse(profile.visible) as Section[]);

/** A bounded staff note, or the refusal for one that is malformed or `missing`. */
export const staffNote = (value: unknown, missing: string): string | MarketResult =>
  malformedText(value) ? fail(422, MALFORMED_TEXT) : clip(trimmed(value), 500) || fail(400, missing);

/** One profile request from the Worker, carrying the caller's session hash and CSRF header. */
export type ProfileCall = Caller & (
  | { op: "skin"; edit: SkinEdit }
  | { op: "read"; handle: string } | { op: "mine" } | { op: "save"; body: unknown } | { op: "rename"; body: unknown } | { op: "remove" }
  | { op: "report"; handle: string; body: unknown } | { op: "reports"; after?: string } | { op: "resolve"; id: number; body: unknown }
  | { op: "hide"; body: unknown }
);

/** Routes one call to the store. */
export function handleProfile(store: ProfileStore, call: ProfileCall, now: number): ProfileResult {
  switch (call.op) {
    case "read": return store.read(call.handle);
    case "mine": return store.mine(call, now);
    case "skin": return store.editSkin(call, call.edit, now);
    case "save": return store.save(call, call.body, now);
    case "rename": return store.rename(call, call.body, now);
    case "remove": return store.remove(call, now);
    case "report": return store.report(call, call.handle, call.body, now);
    case "reports": return store.reports(call, call.after, now);
    case "resolve": return store.resolve(call, call.id, call.body, now);
    case "hide": return store.hide(call, call.body, now);
  }
}
