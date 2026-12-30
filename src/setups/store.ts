import { randomToken } from "../marketplace/auth";
import { atLeast, clip, fieldsOf, malformedText, trimmed } from "../marketplace/policy";
import { MALFORMED_TEXT, fail, ok, staleSignIn, type Caller, type MarketResult, type MarketplaceStore } from "../marketplace/store";
import { PROFILE_REPORT_REASONS, visibleText } from "../profiles/policy";
import { SUSPENDED, staffNote } from "../profiles/store";
import { MAX_SETUPS_PER_ACCOUNT, SETUP_PARTS, type SetupDocument, type SetupPart } from "./policy";

export const SETUP_WRITES_MAX = 20;
export const SETUP_WRITE_WINDOW_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const MAX_REPORTS_PER_DAY = 10;
const REPORT_PAGE = 50;

export interface SetupSummary { id: string; name: string; updated_at: string; parts: SetupPart[]; hidden?: true }
export interface PublicSetup {
  id: string; owner: string; creator: string; created_at: string; updated_at: string; document: SetupDocument;
  cosmetic_names?: Record<string, string>;
}
export type SetupError = "invalid" | "unowned" | "suspended" | "not_found" | "limit" | "rate_limited";

type Row = { id: string; owner: string; creator: string; created_at: number; updated_at: number; document: string };
type ReportRow = { id: number; owner: string; setup_id: string; reporter: string; reason: string; details: string; creator: string; document: string;
  at: number; reporter_name: string; hidden: number; blocked: number; own: number };

/** SQL for whether the account linked to `xuid` is suspended. A suspended account can't unlink, so it can't shed this. */
const suspended = (xuid: string) => `EXISTS (SELECT 1 FROM xbox_links x JOIN accounts a ON a.id = x.account_id WHERE a.suspended = 1 AND x.xuid = ${xuid})`;
/** Setups `s` of publishers `o` that anyone may open. */
const PUBLIC = `s.hidden = 0 AND o.blocked = 0 AND NOT ${suspended("o.xuid")}`;
/** Publishers with nothing left to keep. A block or an open report needs the record, so deleting every setup sheds neither. */
const UNUSED = "creator = '' AND blocked = 0 AND NOT EXISTS (SELECT 1 FROM setup_reports r WHERE r.owner = setup_owners.owner)";
/** One answer for every setup nobody else can open, so a hidden one looks like an unused id. */
export const NO_SETUP = fail(404, "Setup not found.");

/** Assigns a fresh public token without overwriting a row on a uniqueness conflict. */
function allocate(bytes: number, insert: (token: string) => boolean): string {
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = randomToken(bytes);
    if (insert(token)) return token;
  }
  throw new Error("Could not allocate a unique setup token.");
}

/**
 * Stores published setups, reports about them and staff decisions. The publisher's XUID stays in this table's database;
 * only the opaque owner id is served, to staff too.
 */
export class Setups {
  constructor(private readonly sql: SqlStorage, private readonly market: MarketplaceStore) {
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS setup_owners (
        xuid TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE, creator TEXT NOT NULL,
        window_started INTEGER NOT NULL, writes INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS setups (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, document TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS setup_expiry ON setup_owners (window_started) WHERE creator = ''",
      `CREATE TABLE IF NOT EXISTS setup_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, setup_id TEXT NOT NULL,
        reporter TEXT NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, creator TEXT NOT NULL, document TEXT NOT NULL, at INTEGER NOT NULL)`,
      "CREATE INDEX IF NOT EXISTS setup_reports_reporter ON setup_reports (reporter, at)",
      "CREATE INDEX IF NOT EXISTS setup_reports_owner ON setup_reports (owner)",
      // Every account linked to a publisher while they had a record, so unlinking or moving an Xbox account never makes
      // its setups look like somebody else's to a staff member. The first save adds the current link, the trigger later ones.
      "CREATE TABLE IF NOT EXISTS setup_accounts (owner TEXT NOT NULL, account_id TEXT NOT NULL, PRIMARY KEY (owner, account_id))",
      "CREATE INDEX IF NOT EXISTS setup_accounts_account ON setup_accounts (account_id)",
      `CREATE TRIGGER IF NOT EXISTS setup_accounts_linked AFTER INSERT ON xbox_links BEGIN
        INSERT OR IGNORE INTO setup_accounts SELECT owner, NEW.account_id FROM setup_owners WHERE xuid = NEW.xuid; END`,
    ]) sql.exec(statement);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('setups') WHERE name = 'parts'").toArray().length) {
      for (const statement of [
        "ALTER TABLE setup_owners ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE setups ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE setups ADD COLUMN name TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE setups ADD COLUMN parts TEXT NOT NULL DEFAULT '[]'",
        // The first release also stored a GUI scale offset the client no longer uses, and cosmetics left empty.
        // A damaged document keeps the defaults, because an error here would stop the whole Hub from starting.
        "UPDATE setups SET document = json_remove(document, '$.hud.gui_scale') WHERE json_valid(document)",
        "UPDATE setups SET document = json_remove(document, '$.cosmetics') WHERE json_valid(document) AND document -> '$.cosmetics' = '{}'",
        `UPDATE setups SET name = COALESCE(document ->> '$.name', ''),
          parts = (SELECT json_group_array(key) FROM json_each(document) WHERE key NOT IN ('schema', 'name')) WHERE json_valid(document)`,
        "INSERT OR IGNORE INTO setup_accounts SELECT o.owner, x.account_id FROM setup_owners o JOIN xbox_links x ON x.xuid = o.xuid",
        "DROP INDEX IF EXISTS setups_owner",
        // Covers whole listings, so one never reads the pages that hold its documents.
        "CREATE INDEX setups_listing ON setups (owner, updated_at DESC, id, name, parts, hidden)",
      ]) sql.exec(statement);
    }
  }

  /** Publishes `document`, or replaces the caller's setup `id`. A refused save spends none of the budget. Call inside a transaction. */
  save(xuid: string, creator: string, document: SetupDocument, now: number, id?: string): { saved: string } | { error: SetupError } {
    if (!visibleText(creator)) return { error: "invalid" };
    const publisher = this.sql.exec<{ owner: string; blocked: number; window_started: number; writes: number }>(
      "SELECT owner, blocked, window_started, writes FROM setup_owners WHERE xuid = ?", xuid).toArray()[0];
    if (publisher?.blocked || this.sql.exec(`SELECT 1 WHERE ${suspended("?")}`, xuid).toArray().length) return { error: "suspended" };
    if (id !== undefined) {
      if (!publisher || !this.sql.exec("SELECT 1 FROM setups WHERE id = ? AND owner = ?", id, publisher.owner).toArray().length) return { error: "not_found" };
    } else if (publisher && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM setups WHERE owner = ?", publisher.owner).one().n
      >= MAX_SETUPS_PER_ACCOUNT) return { error: "limit" };
    const text = JSON.stringify(document), parts = JSON.stringify(SETUP_PARTS.filter(part => document[part] !== undefined));
    let owner: string;
    if (publisher) {
      const fresh = now - publisher.window_started >= SETUP_WRITE_WINDOW_MS;
      if (!fresh && publisher.writes >= SETUP_WRITES_MAX) return { error: "rate_limited" };
      owner = publisher.owner;
      this.sql.exec("UPDATE setup_owners SET creator = ?, window_started = ?, writes = ? WHERE xuid = ?",
        creator, fresh ? now : publisher.window_started, fresh ? 1 : publisher.writes + 1, xuid);
    } else {
      owner = allocate(12, token => this.sql.exec(`INSERT INTO setup_owners (xuid, owner, creator, window_started, writes)
        VALUES (?, ?, ?, ?, 1) ON CONFLICT(owner) DO NOTHING`, xuid, token, creator, now).rowsWritten > 0);
      this.sql.exec("INSERT OR IGNORE INTO setup_accounts SELECT ?, account_id FROM xbox_links WHERE xuid = ?", owner, xuid);
    }
    if (id !== undefined) {
      this.sql.exec("UPDATE setups SET name = ?, parts = ?, document = ?, updated_at = ? WHERE id = ?", document.name, parts, text, now, id);
      return { saved: id };
    }
    return { saved: allocate(9, token => this.sql.exec(`INSERT INTO setups (id, owner, name, parts, document, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`, token, owner, document.name, parts, text, now, now).rowsWritten > 0) };
  }

  /** Deletes only the caller's setup and clears the last publication's gamertag in the same transaction. */
  remove(xuid: string, id: string): SetupError | null {
    const deleted = this.sql.exec("DELETE FROM setups WHERE id = ? AND owner = (SELECT owner FROM setup_owners WHERE xuid = ?)", id, xuid);
    if (!deleted.rowsWritten) return "not_found";
    this.sql.exec(`UPDATE setup_owners SET creator = '' WHERE xuid = ?
      AND NOT EXISTS (SELECT 1 FROM setups WHERE owner = setup_owners.owner)`, xuid);
    return null;
  }

  /** Drops unused publisher records once their write window ends and returns the next cleanup deadline. */
  expire(now: number): number | null {
    for (const { owner } of this.sql.exec<{ owner: string }>(`DELETE FROM setup_owners WHERE ${UNUSED} AND window_started <= ? RETURNING owner`,
      now - SETUP_WRITE_WINDOW_MS).toArray()) {
      // The audit log keeps naming a publisher staff acted on, so it still has to know whose notes those are.
      this.sql.exec("DELETE FROM setup_accounts WHERE owner = ?1 AND NOT EXISTS (SELECT 1 FROM staff_audit WHERE target = ?1)", owner);
    }
    const { oldest } = this.sql.exec<{ oldest: number | null }>(
      `SELECT MIN(window_started) AS oldest FROM setup_owners WHERE ${UNUSED}`).one();
    return oldest === null ? null : oldest + SETUP_WRITE_WINDOW_MS;
  }

  /** Follows a publisher's gamertag change; accounts without setups are not recorded. */
  rename(xuid: string, creator: string): void {
    if (visibleText(creator)) this.sql.exec("UPDATE setup_owners SET creator = ? WHERE xuid = ? AND creator NOT IN ('', ?)", creator, xuid, creator);
  }

  /** The stored row of a setup anyone may open. */
  private shown(id: string): Row | undefined {
    return this.sql.exec<Row>(`SELECT s.id, s.owner, o.creator, s.created_at, s.updated_at, s.document
      FROM setups s JOIN setup_owners o ON o.owner = s.owner WHERE s.id = ? AND ${PUBLIC}`, id).toArray()[0];
  }

  /** One setup as the public sees it. */
  find(id: string): PublicSetup | null {
    const row = this.shown(id);
    return row ? { id: row.id, owner: row.owner, creator: row.creator, created_at: timestamp(row.created_at), updated_at: timestamp(row.updated_at),
      document: JSON.parse(row.document) as SetupDocument } : null;
  }

  /** Public summaries leave out everything staff hid and every publisher linked to a suspended account. */
  byOwner(owner: string): SetupSummary[] {
    return this.summaries(`o.owner = ? AND ${PUBLIC}`, owner);
  }

  /** A signed-in player can still find and remove their own hidden setups. */
  byXuid(xuid: string): SetupSummary[] {
    return this.summaries("o.xuid = ?", xuid);
  }

  /** Returns one publisher's summaries in stable newest-first order, without reading their documents. */
  private summaries(condition: string, key: string): SetupSummary[] {
    return this.sql.exec<{ id: string; name: string; parts: string; hidden: number; updated_at: number }>(`SELECT s.id, s.name, s.parts,
        (s.hidden OR o.blocked) AS hidden, s.updated_at
      FROM setup_owners o JOIN setups s ON s.owner = o.owner WHERE ${condition}
      ORDER BY s.updated_at DESC, s.id LIMIT ?`, key, MAX_SETUPS_PER_ACCOUNT).toArray().map(row => ({
      id: row.id, name: row.name, updated_at: timestamp(row.updated_at), parts: JSON.parse(row.parts) as SetupPart[], ...(row.hidden ? { hidden: true } : {}),
    }));
  }

  /** The accounts linked to a publisher now or at any earlier time in the life of their record. */
  private accounts(owner: string): string[] {
    return this.sql.exec<{ account_id: string }>("SELECT account_id FROM setup_accounts WHERE owner = ?", owner).toArray().map(row => row.account_id);
  }

  /** Refuses to unlink an Xbox account whose setups are reported or hidden, or null when nothing holds the link. */
  heldLink(caller: Caller, now: number): MarketResult | null {
    const session = this.market.writer(caller, now);
    if ("status" in session) return null;
    const xuid = this.market.xbox(session.account.id)?.xuid;
    return xuid && this.sql.exec(`SELECT 1 FROM setup_owners o WHERE o.xuid = ? AND (o.blocked = 1
      OR EXISTS (SELECT 1 FROM setups s WHERE s.owner = o.owner AND s.hidden = 1)
      OR EXISTS (SELECT 1 FROM setup_reports r WHERE r.owner = o.owner))`, xuid).toArray().length
      ? fail(409, "You can't unlink Xbox while staff are reviewing or hiding your setups.") : null;
  }

  /** Keeps what the setup said when it was reported. Only a repeat of an open report with the same evidence is dropped. */
  report(caller: Caller, id: string, input: unknown, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return SUSPENDED;
    const setup = this.shown(id), reporter = session.account.id;
    if (!setup) return NO_SETUP;
    if (this.accounts(setup.owner).includes(reporter)) return fail(409, "This is your own setup.");
    const body = fieldsOf(input);
    if (typeof body.reason !== "string" || !PROFILE_REPORT_REASONS.includes(body.reason)) return fail(400, "Choose a reason.");
    if (malformedText(body.details)) return fail(400, MALFORMED_TEXT);
    const evidence = [setup.owner, id, body.reason, clip(trimmed(body.details), 1000), setup.creator, setup.document];
    if (this.sql.exec(`SELECT 1 FROM setup_reports WHERE reporter = ? AND owner = ? AND setup_id = ? AND reason = ? AND details = ?
      AND creator = ? AND document = ?`, reporter, ...evidence).toArray().length) return ok({ received: true });
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM setup_reports WHERE reporter = ? AND at > ?", reporter, now - DAY_MS).one().n
      >= MAX_REPORTS_PER_DAY) return fail(429, "You've sent a lot of reports today. Try again tomorrow.");
    this.sql.exec(`INSERT INTO setup_reports (reporter, owner, setup_id, reason, details, creator, document, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, reporter, ...evidence, now);
    return ok({ received: true });
  }

  /** The newest open reports for staff. A moderator never learns who reported their own setup. */
  reports(caller: Caller, now: number): MarketResult {
    const staff = this.market.staff(caller, now, false);
    if ("status" in staff) return staff;
    return ok(this.sql.exec<ReportRow>(`SELECT r.*, COALESCE(author.username, 'Cinnabar player') AS reporter_name,
        COALESCE(s.hidden, 0) AS hidden, o.blocked,
        EXISTS (SELECT 1 FROM setup_accounts a WHERE a.owner = r.owner AND a.account_id = ?) AS own
      FROM setup_reports r JOIN setup_owners o ON o.owner = r.owner LEFT JOIN setups s ON s.id = r.setup_id
      LEFT JOIN accounts author ON author.id = r.reporter ORDER BY r.id DESC LIMIT ?`, staff.id, REPORT_PAGE).toArray()
      .map(({ own, ...report }) => ({ ...report, document: JSON.parse(report.document) as SetupDocument, hidden: !!report.hidden, blocked: !!report.blocked,
        ...(own ? { reporter: null, reporter_name: null } : {}) })));
  }

  /** Erases an open report about somebody else, leaving a note in the audit log. */
  resolve(caller: Caller, id: number, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const report = this.sql.exec<{ owner: string }>("SELECT owner FROM setup_reports WHERE id = ?", id).toArray()[0];
    if (!report) return fail(404, "No such report.");
    if (this.accounts(report.owner).includes(staff.id)) return fail(403, "You can't resolve reports about yourself.");
    const note = staffNote(fieldsOf(input).note, "Write what you found.");
    if (typeof note !== "string") return note;
    this.sql.exec("DELETE FROM setup_reports WHERE id = ?", id);
    this.market.log(staff.id, "resolved setup report", report.owner, note, now);
    return ok({ id, status: "resolved" });
  }

  /**
   * Hides or restores one setup by `id`, or by `owner` everything a player publishes, now or later. Restoring needs an
   * admin, and only owners touch admins.
   */
  hide(caller: Caller, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const stale = staleSignIn(staff, "hiding or restoring setups", now);
    if (stale) return stale;
    const { id, owner, hidden, reason: note } = fieldsOf(input);
    const single = owner === undefined, key = single ? id : owner;
    if (typeof key !== "string" || (!single && id !== undefined)) return fail(422, "Supply either a setup id or an owner.");
    const target = this.sql.exec<{ owner: string }>(`SELECT owner FROM ${single ? "setups WHERE id" : "setup_owners WHERE owner"} = ?`, key).toArray()[0];
    if (!target) return fail(404, "No such setup or owner.");
    const publishers = this.accounts(target.owner);
    if (publishers.includes(staff.id)) return fail(403, "You can't hide or restore your own setups.");
    if (!atLeast(staff, "owner") && publishers.some(account => atLeast(this.market.account(account), "admin"))) return fail(403, "Only owners can hide or restore these setups.");
    const reason = staffNote(note, "Note why, for the audit log.");
    if (typeof reason !== "string") return reason;
    if (typeof hidden !== "boolean") return fail(422, "Supply hidden as true or false.");
    if (!hidden && !atLeast(staff, "admin")) return fail(403, "Only admins can restore hidden setups.");
    this.sql.exec(single ? "UPDATE setups SET hidden = ? WHERE id = ?" : "UPDATE setup_owners SET blocked = ? WHERE owner = ?", Number(hidden), key);
    this.market.log(staff.id, `${hidden ? "hid" : "restored"} ${single ? `setup ${key}` : "all setups"}`, target.owner, reason, now);
    return ok({ hidden });
  }

  /** Blanks the notes about a reader's own setups in the audit log, since a note can name who reported them. */
  visibleAudit(caller: Caller, body: unknown, now: number): unknown {
    const reader = this.market.session(caller, now)?.account.id;
    if (!reader) return body;
    const own = new Set(this.sql.exec<{ owner: string }>("SELECT owner FROM setup_accounts WHERE account_id = ?", reader).toArray().map(row => row.owner));
    return (body as { target: string }[]).map(entry => own.has(entry.target) ? { ...entry, note: "" } : entry);
  }
}

/** Formats a stored millisecond timestamp for the public contract. */
function timestamp(ms: number): string {
  return new Date(ms).toISOString();
}

/** One setup report or staff request from the Worker, carrying the caller's session hash and CSRF header. */
export type SetupCall = Caller & (
  { op: "report"; id: string; body: unknown } | { op: "reports" } | { op: "resolve"; id: number; body: unknown } | { op: "hide"; body: unknown }
);

/** Routes one call to the store. */
export function handleSetup(store: Setups, call: SetupCall, now: number): MarketResult {
  switch (call.op) {
    case "report": return store.report(call, call.id, call.body, now);
    case "reports": return store.reports(call, now);
    case "resolve": return store.resolve(call, call.id, call.body, now);
    case "hide": return store.hide(call, call.body, now);
  }
}
