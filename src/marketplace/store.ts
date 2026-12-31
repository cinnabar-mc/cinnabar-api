import type { Announcement } from "./announcements";
import { equalHash, USERNAME_RULES, validUsername, type ProviderIdentity } from "./auth";
import { compareVersions, type ModLibraryEntry } from "../protocol";
import { updateCandidates } from "./updates";
import { canonicalRelease, type ModRelease } from "../mod-releases";
import { OFFICIAL_CREATOR, OFFICIAL_POLICY, OFFICIAL_SLUG } from "./official";
import {
  ROLES, STAFF_MANAGERS_ONLY, approvalRule, approvalsComplete, atLeast, canApprove, canReview, canSetRole, clip, fieldsOf, grantDiff,
  heldCapabilities, malformedText, managesStaff, reachOf, trimmed, validateListing, type Actor, type Grants, type ListingFields,
  type Reach, type ReviewState, type Role,
} from "./policy";
import { revocationBody, withinRevocationBudget, type RevokedRow } from "./revocations";
import { API_REVISION, CLIENT_REVISION, REVIEW_POLICY } from "./review";
import { parseGamertag, type XboxPlayer } from "../xbox-profiles";

/** How long a changed username stays unchanged, and how long nobody can take the one it replaced. */
export const USERNAME_CHANGE_MS = 30 * 24 * 3_600_000;
export const SESSION_MS = 30 * 24 * 3_600_000;
/** Role changes, approvals, pulls, suspensions and profile hiding need a sign-in this recent. */
const SENSITIVE_SIGN_IN_MS = 10 * 60_000;
/** A failed publication waits as long again as it has already been pending, up to this long. */
const PUBLISH_RETRY_MAX_MS = 15 * 60_000;
/** An announcement Discord hasn't taken by then is old news. */
const ANNOUNCEMENT_MAX_AGE_MS = 24 * 3_600_000;
const MAX_PENDING_SUBMISSIONS = 5;
const MAX_REPORTS_PER_DAY = 10;
const MAX_LIBRARY = 100;
const REPORT_REASONS = ["broken", "advantage", "malicious", "stolen", "other"];
export const MALFORMED_TEXT = "Use valid Unicode text.";
/** What a hidden player reads when staff wrote nothing for them. */
export const HIDDEN_BY_STAFF = "Contact staff if you think this is a mistake.";
const SIGN_IN_FIRST = "Sign in to Cinnabar first.";
const NO_SUCH_IMAGE = "No such image.";
const DASHBOARD_ONLY = "Admins and owners only.";

/** An HTTP-shaped answer, plus accounts whose live clients should receive their library again. */
export interface MarketResult {
  status: number;
  body: unknown;
  notify?: string[];
  /** A game identity whose effective collection may have changed. */
  cosmetics?: string;
  /** A version whose approval completed, for the hub to sign. */
  approved?: number;
}

/** Who is asking: the hash of their session cookie and the CSRF header they sent, if any. */
export interface Caller {
  session?: string;
  csrf?: string;
}

interface Account extends Actor {
  username: string | null;
  email: string;
  email_verified: boolean;
}
/** One person on the admin dashboard: a website account, an Xbox account, or both. */
export type RoleRow = {
  account_id: string | null;
  username: string | null;
  xuid: string | null;
  gamertag: string | null;
  contributor_id: number | null;
  partner_id: number | null;
  role: Role | null;
};
type SessionRow = {
  account_id: string;
  csrf: string;
  created_at: number;
};
type VersionRow = {
  id: number;
  slug: string;
  version: string;
  sha256: string;
  bytes: number;
  grants: string;
  reach: number;
  status: ReviewState["status"];
  note: string;
  submitted_at: number;
  decided_at: number | null;
  pulled: number;
  pull_reason: string;
  signature: string | null;
  statement: string | null;
  api_revision: string | null;
  creator: string;
};
type ListingRow = {
  slug: string;
  creator: string;
  name: string;
  summary: string;
  description: string;
  source: string;
  hidden: number;
};

/** Immutable media descriptor; absent role means a legacy gallery image. */
export interface MediaFile { sha256: string; bytes: number; type: "image/png" | "image/jpeg" | "image/webp"; caption: string; alt?: string; role?: "icon" }
/** A submitted component already stored under its SHA-256, with the grants read from its bytes and its images. */
export interface SubmittedFile { sha256: string; bytes: number; grants: Grants | null; media: MediaFile[]; iconError?: string | null }
/**
 * A version's immutable release snapshot. `automatic` marks releases published by the retired scanner;
 * the columns that scanner used stay in the table but are no longer read.
 */
type PipelineRow = {
  version_id: number; metadata: string; media: string; icon_error: string | null; baseline: number | null;
  job_id: string; completed_at: number | null; publish_mode: "manual" | "automatic" | "official" | null;
  /** When a decided version is next due to publish, or null; triggers set and clear it, see migration 15. */
  next_attempt_at: number | null;
};

/** Refuses a sensitive staff action from an old sign-in, so a borrowed thirty-day session can't perform it. */
export const staleSignIn = (session: { created_at: number }, action: string, now: number): MarketResult | null =>
  session.created_at + SENSITIVE_SIGN_IN_MS <= now ? fail(401, `For safety, sign out and sign in again before ${action}.`) : null;

export const ok = (body: unknown, extra: Partial<MarketResult> = {}): MarketResult => ({ status: 200, body, ...extra });
export const fail = (status: number, error: string, fields?: Record<string, string>): MarketResult =>
  ({ status, body: fields ? { error, fields } : { error } });
/** Parses stored JSON with every string value made well-formed, so legacy rows can't put lone surrogates in signed bodies. */
const parseWellFormed = (json: string): unknown => JSON.parse(json, (_, value) => typeof value === "string" ? value.toWellFormed() : value);

/** A version's listing snapshot; snapshots migrated from before category, license and notes read them as "". */
const snapshotOf = (p: Pick<PipelineRow, "metadata">): ListingFields => ({ category: "", license: "", notes: "", ...JSON.parse(p.metadata) });
/** Public versions are approved and signed, official ones with a recorded official release; revoked official bytes stay withdrawn. */
const PUBLISHED = `v.status = 'approved' AND v.signature IS NOT NULL AND v.statement IS NOT NULL AND v.pulled = 0
  AND EXISTS (SELECT 1 FROM mod_pipeline p WHERE p.version_id = v.id
    AND (COALESCE(p.publish_mode, '') != 'official' OR (v.slug = '${OFFICIAL_SLUG}' AND EXISTS
      (SELECT 1 FROM mod_official_releases o WHERE o.version_id = v.id))))
  AND NOT EXISTS (SELECT 1 FROM mod_versions revoked WHERE revoked.slug = '${OFFICIAL_SLUG}'
    AND revoked.sha256 = v.sha256 AND revoked.pulled = 1)`;

/**
 * The marketplace's durable state in the Hub's SQLite: accounts and roles, web sessions, listings, versions,
 * approvals, reports, players' libraries and the staff audit log. Every rule the website shows is enforced here.
 */
export class MarketplaceStore {
  /** Every contributor's XUID, read on first use after a change so roster lookups cost no storage reads. */
  private contributors?: Set<string>;
  private partners?: Set<string>;
  /** Grows with every changed username, suspension or Xbox link, so caches built from them know to reload. */
  identityChanges = 0;

  constructor(private readonly sql: SqlStorage, private readonly owners: ReadonlySet<string>) {
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS market_accounts (xuid TEXT PRIMARY KEY, gamertag TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'player', suspended INTEGER NOT NULL DEFAULT 0, seen_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS web_sessions (id_hash TEXT PRIMARY KEY, xuid TEXT NOT NULL, csrf TEXT NOT NULL,
        created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mod_listings (slug TEXT PRIMARY KEY, creator TEXT NOT NULL, name TEXT NOT NULL,
        summary TEXT NOT NULL, description TEXT NOT NULL, source TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mod_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL,
        version TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, grants TEXT NOT NULL, reach INTEGER NOT NULL,
        status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', submitted_at INTEGER NOT NULL, decided_at INTEGER,
        pulled INTEGER NOT NULL DEFAULT 0, pull_reason TEXT NOT NULL DEFAULT '', signature TEXT, statement TEXT, UNIQUE (slug, version))`,
      `CREATE TABLE IF NOT EXISTS mod_approvals (version_id INTEGER NOT NULL, xuid TEXT NOT NULL, admin INTEGER NOT NULL,
        at INTEGER NOT NULL, PRIMARY KEY (version_id, xuid))`,
      `CREATE TABLE IF NOT EXISTS mod_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL,
        version TEXT NOT NULL, reporter TEXT NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', resolution TEXT NOT NULL DEFAULT '', resolved_by TEXT)`,
      `CREATE TABLE IF NOT EXISTS mod_library (xuid TEXT NOT NULL, slug TEXT NOT NULL, version_id INTEGER NOT NULL,
        sent_at INTEGER NOT NULL, PRIMARY KEY (xuid, slug))`,
      `CREATE TABLE IF NOT EXISTS mod_library_clock (xuid TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS staff_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
        actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, note TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mod_pipeline (version_id INTEGER PRIMARY KEY, metadata TEXT NOT NULL,
        media TEXT NOT NULL DEFAULT '[]', baseline INTEGER, job_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER, report TEXT, completed_at INTEGER, publish_mode TEXT,
        promotion_attempt_at INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS market_schema (version INTEGER PRIMARY KEY)`,
      `CREATE TABLE IF NOT EXISTS mod_trust (slug TEXT PRIMARY KEY, creator TEXT NOT NULL, granted_by TEXT NOT NULL,
        expires_at INTEGER NOT NULL, reason TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS mod_pipeline_queue ON mod_pipeline (state, lease_until)`,
      `CREATE TABLE IF NOT EXISTS mod_upload_attempts (creator TEXT NOT NULL, at INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS mod_upload_creator ON mod_upload_attempts (creator, at)`,
      // Public file checks look a digest up directly instead of scanning every release.
      `CREATE INDEX IF NOT EXISTS mod_versions_sha256 ON mod_versions (sha256)`,
      // Setup cleanup asks whether staff ever acted on a publisher.
      `CREATE INDEX IF NOT EXISTS staff_audit_target ON staff_audit (target)`,
      `CREATE TABLE IF NOT EXISTS mod_media (sha256 TEXT NOT NULL, version_id INTEGER NOT NULL, PRIMARY KEY (sha256, version_id))`,
      `CREATE TABLE IF NOT EXISTS username_changes (account_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
      // Names given up recently. The previous owner is deliberately not recorded.
      `CREATE TABLE IF NOT EXISTS username_holds (username TEXT PRIMARY KEY COLLATE NOCASE, until INTEGER NOT NULL)`,
    ]) sql.exec(statement);
    /** Runs `statements` once, recording `version` in market_schema. */
    const migrate = (version: number, ...statements: string[]) => {
      if (sql.exec("SELECT 1 FROM market_schema WHERE version = ?", version).toArray().length) return;
      for (const statement of statements) sql.exec(statement);
      sql.exec("INSERT INTO market_schema (version) VALUES (?)", version);
    };
    // Upgrade a pre-pipeline draft once, holding formerly approved releases for a fresh scan and review.
    migrate(1,
      `INSERT OR IGNORE INTO mod_pipeline (version_id, metadata, job_id)
        SELECT v.id, json_object('slug', l.slug, 'name', l.name, 'summary', l.summary, 'description', l.description,
          'source', l.source, 'version', v.version), 'migration-' || v.id
        FROM mod_versions v JOIN mod_listings l ON l.slug = v.slug`,
      `DELETE FROM mod_approvals WHERE version_id IN (SELECT v.id FROM mod_versions v JOIN mod_pipeline p ON p.version_id = v.id
        WHERE p.job_id = 'migration-' || v.id AND p.state = 'queued' AND v.status = 'approved')`,
      `UPDATE mod_versions SET status = 'submitted', signature = NULL WHERE status = 'approved'
        AND id IN (SELECT version_id FROM mod_pipeline WHERE job_id = 'migration-' || version_id AND state = 'queued')`);
    // Old signatures cannot authenticate a newly reconstructed statement after a contract change.
    if (!sql.exec<{ name: string }>("PRAGMA table_info(mod_versions)").toArray().some(column => column.name === "statement")) {
      sql.exec("ALTER TABLE mod_versions ADD COLUMN statement TEXT");
    }
    migrate(2,
      `DELETE FROM mod_approvals WHERE version_id IN
        (SELECT id FROM mod_versions WHERE signature IS NOT NULL AND statement IS NULL)`,
      `UPDATE mod_pipeline SET state = 'queued', attempts = 0, lease = NULL, lease_until = NULL,
        report = NULL, completed_at = NULL, publish_mode = NULL WHERE version_id IN
        (SELECT id FROM mod_versions WHERE signature IS NOT NULL AND statement IS NULL)`,
      "UPDATE mod_versions SET status = 'submitted', signature = NULL WHERE signature IS NOT NULL AND statement IS NULL");
    // Preserve send identities across removals and restarts, including libraries created before the clock existed.
    migrate(3, "INSERT OR IGNORE INTO mod_library_clock (xuid, sent_at) SELECT xuid, MAX(sent_at) FROM mod_library GROUP BY xuid");
    // Index the media digests of releases submitted before mod_media existed.
    migrate(4, `INSERT OR IGNORE INTO mod_media (sha256, version_id)
      SELECT json_extract(m.value, '$.sha256'), p.version_id FROM mod_pipeline p, json_each(p.media) m
      WHERE json_type(m.value, '$.sha256') = 'text'`);
    // Pending sign-ins now live in sealed browser cookies; drop the table anonymous sign-in starts used to fill.
    migrate(5, "DROP TABLE IF EXISTS oauth_states");
    // Never infer compatibility for existing versions or rewrite their signed statements.
    migrate(6, "ALTER TABLE mod_versions ADD COLUMN api_revision TEXT",
      "CREATE INDEX mod_versions_updates ON mod_versions (slug, api_revision)");
    // Keep the complete original manifest outside the fixed marketplace signed-statement format.
    migrate(7, `CREATE TABLE mod_official_releases (version_id INTEGER PRIMARY KEY, release TEXT NOT NULL, validation TEXT NOT NULL)`);

    // Move every marketplace reference to an opaque account ID. Keep legacy rows for rollback diagnostics;
    // signed statements are immutable and are deliberately never rewritten. No production web accounts existed.
    migrate(8,
      `CREATE TABLE accounts (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, email TEXT NOT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT 'player',
        suspended INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
      `CREATE INDEX accounts_verified_email ON accounts (email, email_verified)`,
      `CREATE TABLE identities (provider TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL,
        email TEXT NOT NULL, email_verified INTEGER NOT NULL, PRIMARY KEY (provider, subject))`,
      `CREATE INDEX identities_account ON identities (account_id)`,
      `CREATE TABLE xbox_links (xuid TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE, gamertag TEXT NOT NULL, linked_at INTEGER NOT NULL)`,
      `CREATE TABLE account_link_codes (code_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL)`,
      `CREATE TABLE account_link_attempts (account_id TEXT NOT NULL, at INTEGER NOT NULL)`,
      `CREATE INDEX account_link_attempts_account ON account_link_attempts (account_id, at)`,
      `CREATE TABLE market_account_migration (xuid TEXT PRIMARY KEY, account_id TEXT NOT NULL)`,
      `INSERT INTO market_account_migration SELECT xuid, CASE WHEN xuid = '${OFFICIAL_CREATOR}' THEN xuid ELSE lower(hex(randomblob(16))) END FROM market_accounts`,
      `INSERT INTO accounts SELECT m.account_id, a.gamertag, '', 0, CASE WHEN a.role = 'owner' THEN 'player' ELSE a.role END,
        a.suspended, a.seen_at FROM market_accounts a JOIN market_account_migration m ON m.xuid = a.xuid`,
      `INSERT INTO xbox_links SELECT a.xuid, m.account_id, a.gamertag, a.seen_at FROM market_accounts a JOIN market_account_migration m ON m.xuid = a.xuid
        WHERE a.xuid != '${OFFICIAL_CREATOR}'`,
      ...["web_sessions", "mod_approvals", "mod_library", "mod_library_clock"].flatMap(table => [
        `ALTER TABLE ${table} RENAME COLUMN xuid TO account_id`,
        `UPDATE ${table} SET account_id = COALESCE((SELECT account_id FROM market_account_migration m WHERE m.xuid = ${table}.account_id), account_id)`,
      ]),
      ...[["mod_listings", "creator"], ["mod_reports", "reporter"], ["mod_reports", "resolved_by"],
        ["mod_trust", "creator"], ["mod_trust", "granted_by"], ["mod_upload_attempts", "creator"], ["staff_audit", "actor"], ["staff_audit", "target"]].map(([table, column]) =>
        `UPDATE ${table} SET ${column} = COALESCE((SELECT account_id FROM market_account_migration m WHERE m.xuid = ${table}.${column}), ${column})`),
      `DROP TABLE market_account_migration`);
    // Discard provider names without touching immutable signed release statements.
    migrate(9,
      "ALTER TABLE accounts DROP COLUMN display_name",
      "ALTER TABLE accounts ADD COLUMN username TEXT",
      "CREATE UNIQUE INDEX accounts_username ON accounts (username COLLATE NOCASE)",
      `UPDATE accounts SET username = 'Cinnabar' WHERE id = '${OFFICIAL_CREATOR}'`,
      "CREATE TABLE username_attempts (account_id TEXT NOT NULL, at INTEGER NOT NULL)",
      "CREATE INDEX username_attempts_account ON username_attempts (account_id, at)");
    // Keep presentation diagnostics private without rewriting existing signed media snapshots.
    migrate(10, "ALTER TABLE mod_pipeline ADD COLUMN icon_error TEXT");
    // Keep scanner AI spending within a daily Neuron budget.
    migrate(11, "CREATE TABLE scan_ai_days (day INTEGER PRIMARY KEY, neurons INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0)",
      "ALTER TABLE mod_pipeline ADD COLUMN ai_reserved INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE mod_pipeline ADD COLUMN ai_claimed_at INTEGER");
    // Staff now review every release by hand. Drop the AI ledger and return releases the retired scanner had queued
    // for automatic publication to the review queue, clearing the decision it recorded on them. mod_trust stays for
    // the record but no longer publishes anything.
    migrate(12, "DROP TABLE IF EXISTS scan_ai_days",
      `UPDATE mod_versions SET note = '', decided_at = NULL WHERE status = 'submitted' AND id IN
        (SELECT version_id FROM mod_pipeline WHERE publish_mode = 'automatic')`,
      `UPDATE mod_pipeline SET publish_mode = NULL WHERE publish_mode = 'automatic'
        AND version_id IN (SELECT id FROM mod_versions WHERE status = 'submitted')`);
    migrate(13, `CREATE TABLE contributors (id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT UNIQUE, pending_xuid TEXT UNIQUE, CHECK ((account_id IS NULL) != (pending_xuid IS NULL)))`,
      "ALTER TABLE staff_audit ADD COLUMN owner_only INTEGER NOT NULL DEFAULT 0");
    // Contributors belong to an Xbox account and never need a website one. Record any membership that had no Xbox to keep.
    migrate(14, `INSERT INTO staff_audit (at, actor, action, target, note, owner_only)
        SELECT unixepoch() * 1000, 'system', 'removed contributor', account_id, 'No Xbox account was linked', 1
        FROM contributors WHERE account_id NOT IN (SELECT account_id FROM xbox_links)`,
      "ALTER TABLE contributors RENAME TO contributors_by_account",
      "CREATE TABLE contributors (id INTEGER PRIMARY KEY AUTOINCREMENT, xuid TEXT NOT NULL UNIQUE, gamertag TEXT)",
      `INSERT OR IGNORE INTO contributors (id, xuid, gamertag) SELECT c.id, COALESCE(c.pending_xuid, x.xuid), x.gamertag
        FROM contributors_by_account c LEFT JOIN xbox_links x ON x.account_id = c.account_id
        WHERE COALESCE(c.pending_xuid, x.xuid) IS NOT NULL`,
      "DROP TABLE contributors_by_account");
    // Index the lookups and expiry sweeps that scanned whole tables, and queue publications by when they are next due.
    // Triggers own the queue, because a rolled-back release keeps deciding and publishing without knowing about it.
    const queue = (version: string) => `UPDATE mod_pipeline SET next_attempt_at = (SELECT 0 FROM mod_versions v
      WHERE v.id = ${version} AND v.status = 'submitted' AND mod_pipeline.publish_mode IS NOT NULL) WHERE version_id = ${version};`;
    migrate(15,
      "CREATE INDEX IF NOT EXISTS web_sessions_expiry ON web_sessions (created_at)",
      "CREATE INDEX IF NOT EXISTS web_sessions_account ON web_sessions (account_id)",
      "CREATE INDEX IF NOT EXISTS mod_upload_attempts_at ON mod_upload_attempts (at)",
      "CREATE INDEX IF NOT EXISTS username_attempts_at ON username_attempts (at)",
      "CREATE INDEX IF NOT EXISTS account_link_attempts_at ON account_link_attempts (at)",
      "CREATE INDEX IF NOT EXISTS mod_library_version ON mod_library (version_id)",
      "CREATE INDEX IF NOT EXISTS mod_listings_creator ON mod_listings (creator)",
      "CREATE INDEX IF NOT EXISTS mod_reports_reporter ON mod_reports (reporter, at)",
      "ALTER TABLE mod_pipeline ADD COLUMN next_attempt_at INTEGER",
      "CREATE INDEX mod_pipeline_due ON mod_pipeline (next_attempt_at) WHERE next_attempt_at IS NOT NULL",
      `UPDATE mod_pipeline SET next_attempt_at = 0 WHERE publish_mode IS NOT NULL
        AND version_id IN (SELECT id FROM mod_versions WHERE status = 'submitted')`,
      `CREATE TRIGGER mod_pipeline_added AFTER INSERT ON mod_pipeline WHEN NEW.publish_mode IS NOT NULL BEGIN ${queue("NEW.version_id")} END`,
      `CREATE TRIGGER mod_pipeline_decided AFTER UPDATE OF publish_mode ON mod_pipeline BEGIN ${queue("NEW.version_id")} END`,
      `CREATE TRIGGER mod_versions_decided AFTER UPDATE OF status ON mod_versions BEGIN ${queue("NEW.id")} END`);
    // Keep snapshot work durable across restarts and older writers. The empty slug represents the catalogue.
    const dirty = `ON CONFLICT(slug) DO UPDATE SET generation = generation + 1,
      withdrawal = MAX(withdrawal, excluded.withdrawal);`;
    migrate(16,
      "CREATE TABLE IF NOT EXISTS mod_snapshots (slug TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 1, withdrawal INTEGER NOT NULL DEFAULT 0, summary TEXT)",
      "CREATE INDEX IF NOT EXISTS mod_snapshots_pending ON mod_snapshots (withdrawal, slug) WHERE generation > 0",
      "CREATE INDEX IF NOT EXISTS mod_versions_pending ON mod_versions (slug) WHERE status = 'submitted'",
      "CREATE INDEX IF NOT EXISTS mod_versions_revoked ON mod_versions (id) WHERE pulled = 1",
      "CREATE INDEX IF NOT EXISTS mod_reviewers ON mod_approvals (account_id, version_id)",
      "INSERT OR IGNORE INTO mod_snapshots (slug) SELECT slug FROM mod_listings UNION ALL SELECT ''",
      ...["INSERT", "UPDATE OF status, statement, signature, pulled, grants"].map((event, index) =>
        `CREATE TRIGGER IF NOT EXISTS mod_snapshot_version_${index} AFTER ${event} ON mod_versions BEGIN
          INSERT INTO mod_snapshots (slug, withdrawal) VALUES (NEW.slug, NEW.pulled) ${dirty} END`),
      `CREATE TRIGGER IF NOT EXISTS mod_snapshot_pipeline AFTER UPDATE OF publish_mode ON mod_pipeline BEGIN
        INSERT INTO mod_snapshots (slug) SELECT slug FROM mod_versions WHERE id = NEW.version_id ${dirty} END`,
      `CREATE TRIGGER IF NOT EXISTS mod_snapshot_digest AFTER UPDATE OF pulled ON mod_versions
        WHEN NEW.slug = '${OFFICIAL_SLUG}' BEGIN
          INSERT INTO mod_snapshots (slug, withdrawal) SELECT DISTINCT slug, NEW.pulled FROM mod_versions WHERE sha256 = NEW.sha256 ${dirty} END`,
      `CREATE TRIGGER IF NOT EXISTS mod_snapshot_visibility AFTER UPDATE OF hidden ON mod_listings BEGIN
        INSERT INTO mod_snapshots (slug, withdrawal) VALUES (NEW.slug, NEW.hidden) ${dirty} END`,
      `CREATE TRIGGER IF NOT EXISTS mod_snapshot_creator AFTER UPDATE OF suspended, username ON accounts BEGIN
        INSERT INTO mod_snapshots (slug, withdrawal) SELECT slug, NEW.suspended FROM mod_listings WHERE creator = NEW.id ${dirty} END`,
      `CREATE TRIGGER IF NOT EXISTS mod_snapshot_reviewer AFTER UPDATE OF username ON accounts BEGIN
        INSERT INTO mod_snapshots (slug) SELECT DISTINCT v.slug FROM mod_approvals a JOIN mod_versions v ON a.version_id = v.id
        WHERE a.account_id = NEW.id ${dirty} END`,
      `CREATE TRIGGER IF NOT EXISTS mod_snapshot_summary AFTER UPDATE OF summary ON mod_snapshots WHEN OLD.summary IS NOT NEW.summary BEGIN
        UPDATE mod_snapshots SET generation = 1, withdrawal = MAX(withdrawal, OLD.withdrawal) WHERE slug = ''; END`);
    const hasCatalogueVersion = sql.exec("SELECT 1 FROM pragma_table_info('mod_snapshots') WHERE name = 'catalogue_version'").toArray().length > 0;
    migrate(17,
      ...(hasCatalogueVersion ? [] : ["ALTER TABLE mod_snapshots ADD COLUMN catalogue_version INTEGER"]),
      `UPDATE mod_snapshots SET catalogue_version = COALESCE(CAST(json_extract(summary, '$.version_id') AS INTEGER), 0)
        WHERE slug != '' AND catalogue_version IS NULL
          AND EXISTS (SELECT 1 FROM mod_snapshots WHERE slug = '' AND generation = 0)`,
      `CREATE TABLE IF NOT EXISTS mod_attribution_pending (account_id TEXT NOT NULL, slug TEXT NOT NULL,
        catalogue_credit INTEGER NOT NULL, catalogue_pending INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, slug))`,
      "CREATE INDEX IF NOT EXISTS mod_attribution_pending_slug ON mod_attribution_pending (slug)",
      // A committed detail satisfies the rename on that slug. A changed summary also needs the catalogue write.
      `CREATE TRIGGER IF NOT EXISTS mod_attribution_detail AFTER UPDATE OF summary ON mod_snapshots WHEN NEW.generation = 0 BEGIN
        UPDATE mod_attribution_pending SET catalogue_pending = 1 WHERE slug = NEW.slug AND catalogue_credit = 1
          AND (OLD.summary IS NOT NEW.summary OR NEW.catalogue_version IS NOT COALESCE(
            CAST(json_extract(NEW.summary, '$.version_id') AS INTEGER), 0));
        DELETE FROM mod_attribution_pending WHERE slug = NEW.slug AND catalogue_pending = 0
          AND (catalogue_credit = 0 OR OLD.summary IS NEW.summary);
      END`,
      `CREATE TRIGGER IF NOT EXISTS mod_attribution_catalogue AFTER UPDATE OF generation ON mod_snapshots WHEN NEW.slug = '' AND NEW.generation = 0 BEGIN
        DELETE FROM mod_attribution_pending WHERE catalogue_pending = 1;
      END`);
    /** Whether `column` still has to be added to `table`, which may not exist yet. */
    const lacks = (table: string, column: string) =>
      !sql.exec("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, column).toArray().length;
    const erased = "handle = '', bio = '', details = '', erase = 0";
    // The snapshot queue alone publishes renames now. The emptied attribution table and its triggers stay, idle, because
    // the previous release needs them after a rollback.
    migrate(18,
      "DELETE FROM mod_attribution_pending",
      "CREATE INDEX IF NOT EXISTS username_holds_until ON username_holds (until)",
      `CREATE TABLE IF NOT EXISTS profiles (account_id TEXT PRIMARY KEY, published INTEGER NOT NULL, bio TEXT NOT NULL,
        banner TEXT NOT NULL, color TEXT NOT NULL, showcase TEXT NOT NULL, visible TEXT NOT NULL, outfit TEXT NOT NULL DEFAULT '{}',
        outfit_xuid TEXT)`,
      "CREATE TABLE IF NOT EXISTS profile_deletions (account_id TEXT PRIMARY KEY)",
      // Outlives the profile, so deleting and starting again can't undo a staff decision.
      "CREATE TABLE IF NOT EXISTS profile_blocks (account_id TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL)",
      `CREATE TABLE IF NOT EXISTS profile_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, reporter TEXT NOT NULL,
        reason TEXT NOT NULL, details TEXT NOT NULL, handle TEXT NOT NULL, bio TEXT NOT NULL, at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', resolution TEXT NOT NULL DEFAULT '')`,
      "CREATE INDEX IF NOT EXISTS profile_reports_reporter ON profile_reports (reporter, at)",
      "CREATE INDEX IF NOT EXISTS profile_reports_account ON profile_reports (account_id)",
      "CREATE INDEX IF NOT EXISTS profile_reports_queue ON profile_reports (status, at DESC, id DESC)",
      "CREATE TABLE IF NOT EXISTS profile_edits (account_id TEXT NOT NULL, at INTEGER NOT NULL)",
      "CREATE INDEX IF NOT EXISTS profile_edits_account ON profile_edits (account_id, at)",
      "CREATE INDEX IF NOT EXISTS profile_edits_at ON profile_edits (at)",
      // Every release shows the hidden player `reason`, so the staff note moves out of it. A row without a `staff_note` was
      // written by the previous release and still holds the note in `reason`.
      ...(lacks("profile_blocks", "staff_note") ? ["ALTER TABLE profile_blocks ADD COLUMN staff_note TEXT",
        `UPDATE profile_blocks SET staff_note = reason, reason = '${HIDDEN_BY_STAFF}'`] : []),
      ...(lacks("profile_reports", "erase") ? ["ALTER TABLE profile_reports ADD COLUMN erase INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE profile_reports ADD COLUMN resolved_at INTEGER NOT NULL DEFAULT 0"] : []),
      // `erase` marks a report whose subject deleted their profile. A trigger, so either release erases it on resolution.
      `CREATE TRIGGER IF NOT EXISTS profile_reports_erase AFTER UPDATE ON profile_reports WHEN NEW.status != 'open' AND NEW.erase = 1 BEGIN
        UPDATE profile_reports SET ${erased} WHERE id = NEW.id; END`,
      `UPDATE profile_reports SET ${erased} WHERE status != 'open' AND erase = 1`);
    migrate(19, "CREATE TABLE IF NOT EXISTS partners (id INTEGER PRIMARY KEY AUTOINCREMENT, xuid TEXT NOT NULL UNIQUE, gamertag TEXT)");
    // Publications and pulls still to be announced on Discord.
    migrate(20, `CREATE TABLE IF NOT EXISTS mod_announcements (id INTEGER PRIMARY KEY AUTOINCREMENT, version_id INTEGER NOT NULL,
      pulled INTEGER NOT NULL, previous TEXT, at INTEGER NOT NULL)`);
  }

  /** The version already committed from exactly this official release, or null. */
  committedOfficial(input: ModRelease): number | null {
    return this.sql.exec<{ id: number }>(`SELECT v.id FROM mod_versions v JOIN mod_official_releases o ON o.version_id = v.id
      WHERE v.slug = ? AND v.version = ? AND o.release = ?`, OFFICIAL_SLUG, input.manifest.version, JSON.stringify(canonicalRelease(input))).toArray()[0]?.id ?? null;
  }

  /** Records CI approval and byte validation; presentation media must already be stored and derived from the component. */
  officialRelease(input: ModRelease, grants: Grants, license: string, now: number,
    presentation: Pick<SubmittedFile, "media" | "iconError"> = { media: [] }): number | null {
    const release = canonicalRelease(input), m = release.manifest;
    const listing = this.listing(OFFICIAL_SLUG);
    if (listing && listing.creator !== OFFICIAL_CREATOR) return null;
    if (this.versions("v.slug = ? AND v.version = ?", OFFICIAL_SLUG, m.version).length) return this.committedOfficial(release);
    const encoded = JSON.stringify(release);
    if (this.officialDigestPulled(m.artifact.sha256)) return null;
    const metadata: ListingFields = { slug: OFFICIAL_SLUG, name: "Cinnabar Official Mod", summary: "The official Cinnabar gameplay and interface mod.",
      description: "The Official Mod, published by Cinnabar's authenticated release pipeline.", source: "", category: "Utilities", license, notes: "", version: m.version };
    this.sql.exec(`INSERT OR IGNORE INTO accounts (id, username, email, email_verified, created_at) VALUES (?, 'Cinnabar', '', 0, ?)`, OFFICIAL_CREATOR, now);
    this.sql.exec(`INSERT OR IGNORE INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      OFFICIAL_SLUG, OFFICIAL_CREATOR, metadata.name, metadata.summary, metadata.description, metadata.source, now);
    const id = this.sql.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at, api_revision)
      VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?) RETURNING id`, OFFICIAL_SLUG, m.version, m.artifact.sha256, m.artifact.size,
      JSON.stringify(grants), reachOf(grants), now, now, m.host.api_revision).one().id;
    this.sql.exec(`INSERT INTO mod_official_releases (version_id, release, validation) VALUES (?, ?, ?)`, id, encoded,
      JSON.stringify({ policy: OFFICIAL_POLICY, at: now, sha256: m.artifact.sha256, bytes: m.artifact.size,
        checks: ["manifest", "publisher", "sha256", "size", "component-framing", "declarations", "grants", "executable-size"], approval: "authenticated-release-hook" }));
    this.sql.exec(`INSERT INTO mod_pipeline (version_id, metadata, media, icon_error, job_id, state, completed_at, publish_mode)
      VALUES (?, ?, ?, ?, ?, 'complete', ?, 'official')`, id, JSON.stringify(metadata), JSON.stringify(presentation.media),
      presentation.iconError ?? null, crypto.randomUUID(), now);
    for (const item of presentation.media) this.sql.exec("INSERT OR IGNORE INTO mod_media (sha256, version_id) VALUES (?, ?)", item.sha256, id);
    this.log(OFFICIAL_CREATOR, "official approval", `${OFFICIAL_SLUG} ${m.version}`, OFFICIAL_POLICY, now);
    return id;
  }

  /** Original manifests of signed, visible official versions; callers still apply compatibility and identity selection. */
  officialReleases(hash?: string): ModRelease[] {
    const listing = this.listing(OFFICIAL_SLUG);
    if (!listing || listing.hidden || this.account(OFFICIAL_CREATOR)?.suspended) return [];
    return this.versions(`v.slug = ? AND ${PUBLISHED}${hash === undefined ? "" : " AND v.sha256 = ?"}`,
      OFFICIAL_SLUG, ...(hash === undefined ? [] : [hash])).flatMap(v => {
      const row = this.sql.exec<{ release: string }>("SELECT release FROM mod_official_releases WHERE version_id = ?", v.id).toArray()[0];
      return row ? [JSON.parse(row.release) as ModRelease] : [];
    });
  }

  /** Committed marketplace releases permanently supersede a legacy version, including while hidden or pulled. */
  officialManaged(version: string): boolean {
    return this.versions("v.slug = ? AND v.version = ? AND v.status = 'approved'", OFFICIAL_SLUG, version).length > 0;
  }

  /** Identical retries acknowledge a committed signature, including pulled versions, without republishing. */
  officialSigned(id: number): boolean {
    const v = this.versionRow(id);
    return !!v?.signature && !!v.statement && v.status === "approved";
  }

  /** A pulled official digest cannot be resurrected by a legacy row or by another official version using identical bytes. */
  officialDigestPulled(hash: string): boolean {
    return this.versions("v.slug = ? AND v.sha256 = ? AND v.pulled = 1", OFFICIAL_SLUG, hash).length > 0;
  }

  // --- Sign-in -------------------------------------------------------------------------------------------

  /**
   * Resolves (provider, subject) first. New identities may join an existing account only when both emails
   * are verified and match after trim/lowercase normalization. Ambiguous verified matches never auto-link.
   * Existing identities stay attached to their account even when provider email claims change.
   */
  signIn(identity: ProviderIdentity, sessionHash: string, csrf: string, now: number): string | undefined {
    const email = identity.email.trim().toLowerCase();
    const existing = this.sql.exec<{ account_id: string }>(
      "SELECT account_id FROM identities WHERE provider = ? AND subject = ?", identity.provider, identity.subject).toArray()[0];
    let accountId = existing?.account_id;
    if (!accountId && identity.email_verified && email) {
      const matches = this.sql.exec<{ id: string }>("SELECT id FROM accounts WHERE email = ? AND email_verified = 1 LIMIT 2", email).toArray();
      if (matches.length === 1) accountId = matches[0]!.id;
    }
    if (!accountId) {
      accountId = crypto.randomUUID();
      this.sql.exec("INSERT INTO accounts (id, email, email_verified, created_at) VALUES (?, ?, ?, ?)",
        accountId, email, identity.email_verified ? 1 : 0, now);
    } else if (existing) {
      // Refresh the account's primary claims only from its existing identity, never from an unverified email match.
      this.sql.exec("UPDATE accounts SET email = ?, email_verified = ? WHERE id = ?",
        email, identity.email_verified ? 1 : 0, accountId);
    }
    this.sql.exec(`INSERT INTO identities (provider, subject, account_id, email, email_verified) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (provider, subject) DO UPDATE SET email = excluded.email, email_verified = excluded.email_verified`,
      identity.provider, identity.subject, accountId, email, identity.email_verified ? 1 : 0);
    this.sql.exec("DELETE FROM web_sessions WHERE created_at <= ?", now - SESSION_MS);
    this.sql.exec("INSERT INTO web_sessions (id_hash, account_id, csrf, created_at) VALUES (?, ?, ?, ?)", sessionHash, accountId, csrf, now);
    return this.xbox(accountId)?.xuid;
  }

  /** End only the authenticated browser's session; suspended accounts can still sign out. */
  signOut(caller: Caller, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session.status === 401 ? ok({}) : session;
    this.sql.exec("DELETE FROM web_sessions WHERE id_hash = ?", caller.session!);
    return ok({});
  }

  account(id: string): Account | null {
    const row = this.sql.exec<{ id: string; username: string | null; email: string; email_verified: number; role: string; suspended: number }>(
      "SELECT id, username, email, email_verified, role, suspended FROM accounts WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    return { ...row, role: this.accountRole(row), email_verified: !!row.email_verified, suspended: !!row.suspended };
  }

  /** Resolves configured owners and ignores stored roles that cannot be assigned. */
  private accountRole(row: { email_verified: number; email: string; role: string }): Role {
    return row.email_verified && this.owners.has(row.email.trim().toLowerCase()) ? "owner"
      : ROLES.includes(row.role as Role) && row.role !== "owner" ? row.role as Role : "player";
  }

  /** Resolves an opaque account ID, with an unambiguous username fallback for staff forms. */
  private accountNamed(input: Record<string, unknown>): Account | MarketResult {
    if (typeof input.account_id === "string") return this.account(input.account_id) ?? fail(404, "No such Cinnabar account.");
    const name = trimmed(input.username);
    const rows = this.sql.exec<{ id: string }>("SELECT id FROM accounts WHERE username = ? COLLATE NOCASE", name).toArray();
    return (rows[0] && this.account(rows[0].id)) ?? fail(404, "No Cinnabar account with that username has signed in yet.");
  }

  /** Resolves a live session; sessions expire thirty days after sign-in. */
  session(caller: Caller, now: number): (SessionRow & { account: Account }) | null {
    if (!caller.session) return null;
    const row = this.sql.exec<SessionRow>("SELECT account_id, csrf, created_at FROM web_sessions WHERE id_hash = ?",
      caller.session).toArray()[0];
    const account = row && this.account(row.account_id);
    if (!row || !account) return null;
    if (row.created_at + SESSION_MS <= now) {
      this.sql.exec("DELETE FROM web_sessions WHERE id_hash = ?", caller.session);
      return null;
    }
    return { ...row, account };
  }

  /** Resolves the caller for a write, checking the CSRF token bound to their session. */
  writer(caller: Caller, now: number): { account: Account; created_at: number } | MarketResult {
    const session = this.session(caller, now);
    if (!session) return fail(401, SIGN_IN_FIRST);
    if (!caller.csrf || caller.csrf !== session.csrf) return fail(403, "Refresh the page and try again.");
    return session;
  }

  staff(caller: Caller, now: number, write: boolean): (Account & { created_at: number }) | MarketResult {
    const session = write ? this.writer(caller, now) : this.session(caller, now);
    if (!session) return fail(401, SIGN_IN_FIRST);
    if ("status" in session) return session;
    if (!atLeast(session.account, "moderator") || session.account.suspended) return fail(403, "Staff only.");
    return { ...session.account, created_at: session.created_at };
  }

  name(id: string): string {
    return this.sql.exec<{ username: string | null }>("SELECT username FROM accounts WHERE id = ?", id)
      .toArray()[0]?.username ?? "Cinnabar player";
  }

  /** Appends to the staff audit log. `restricted` rows, about Xbox memberships and admins, are shown only to admins and owners. */
  log(actor: string, action: string, target: string, note: string, now: number, restricted = false): void {
    this.sql.exec("INSERT INTO staff_audit (at, actor, action, target, note, owner_only) VALUES (?, ?, ?, ?, ?, ?)",
      now, actor, action, target, clip(note, 500), Number(restricted));
  }

  // --- Reads ---------------------------------------------------------------------------------------------

  /** The signed-in account, its CSRF token and the mods it has sent to its game. */
  me(caller: Caller, now: number): MarketResult {
    const session = this.session(caller, now);
    if (!session) return anonymousResult("me")!;
    const { id, username, email, role, suspended } = session.account;
    return ok({ account: { id, username, email, role, suspended, xbox: this.xbox(id) },
      library: this.library(id), csrf: session.csrf, game_online: false });
  }

  /** Sets a handle once, with at most five attempts per account per ten minutes, including invalid or taken names. */
  setUsername(caller: Caller, input: unknown, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    if (session.account.username !== null) return fail(409, "Your username is already set.");
    return this.claimUsername(session.account, input, now) ?? this.me(caller, now);
  }

  /** Replaces a handle at most once per `USERNAME_CHANGE_MS`, holding the old one that long; null on success. */
  changeUsername(account: Account, input: unknown, now: number): MarketResult | null {
    if (account.username !== null && fieldsOf(input).username === account.username) return null;
    const changed = this.usernameChangeAt(account.id, now);
    if (changed !== null) return fail(409, `You can change your username again on ${new Date(changed).toISOString().slice(0, 10)}.`);
    const refused = this.claimUsername(account, input, now);
    if (refused || account.username === null) return refused;
    this.sql.exec("INSERT OR REPLACE INTO username_changes (account_id, at) VALUES (?, ?)", account.id, now);
    // New capitals keep the same name, which must not be held against its own account.
    if (this.name(account.id).toLowerCase() !== account.username.toLowerCase()) {
      this.sql.exec("INSERT OR REPLACE INTO username_holds (username, until) VALUES (?, ?)", account.username, now + USERNAME_CHANGE_MS);
    }
    return null;
  }

  /** When an account may next change its handle, or null if it may now. */
  usernameChangeAt(accountId: string, now: number): number | null {
    const at = this.sql.exec<{ at: number }>("SELECT at FROM username_changes WHERE account_id = ?", accountId).toArray()[0]?.at;
    return at !== undefined && at + USERNAME_CHANGE_MS > now ? at + USERNAME_CHANGE_MS : null;
  }

  /** Spends one attempt and gives the account a free, valid handle, or returns why not. */
  private claimUsername(account: Account, input: unknown, now: number): MarketResult | null {
    this.sql.exec("DELETE FROM username_attempts WHERE at <= ?", now - 600_000);
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM username_attempts WHERE account_id = ?", account.id).one().n;
    if (count >= 5) return fail(429, "Too many username attempts. Try again in ten minutes.");
    this.sql.exec("INSERT INTO username_attempts (account_id, at) VALUES (?, ?)", account.id, now);
    const username = fieldsOf(input).username;
    if (!validUsername(username)) return fail(400, USERNAME_RULES);
    this.sql.exec("DELETE FROM username_holds WHERE until <= ?", now);
    // Changing only the capitals of one's own name conflicts with nobody.
    if (this.sql.exec("SELECT 1 FROM accounts WHERE username = ? COLLATE NOCASE AND id != ?", username, account.id).toArray().length
      || this.sql.exec("SELECT 1 FROM username_holds WHERE username = ?", username).toArray().length) {
      return fail(409, "That username is taken.");
    }
    this.sql.exec("UPDATE accounts SET username = ? WHERE id = ?", username, account.id);
    this.identityChanges++;
    return null;
  }

  /** The current Xbox identity linked to an account, or null; libraries themselves belong to account IDs. */
  xbox(accountId: string): { xuid: string; gamertag: string } | null {
    return this.sql.exec<{ xuid: string; gamertag: string }>("SELECT xuid, gamertag FROM xbox_links WHERE account_id = ?", accountId).toArray()[0] ?? null;
  }

  /** Resolves the verified game XUID at the delivery boundary, never treating it as a marketplace account ID. */
  accountForXbox(xuid: string): string | null {
    return this.sql.exec<{ account_id: string }>("SELECT account_id FROM xbox_links WHERE xuid = ?", xuid).toArray()[0]?.account_id ?? null;
  }

  /** A linked game socket's account library; an unlinked XUID receives an empty library. */
  libraryForXbox(xuid: string): ModLibraryEntry[] {
    const id = this.accountForXbox(xuid);
    return id ? this.library(id) : [];
  }

  /** Removes a game selection only from the account currently linked to that connection's verified XUID. */
  removeXboxLibrary(xuid: string, slug: string, sha256: string, sentAt: string): boolean {
    const id = this.accountForXbox(xuid);
    return !!id && this.removeLibrary(id, slug, sha256, sentAt);
  }

  /** The library entries an account holds, including pulled versions with staff's reason. */
  library(accountId: string): ModLibraryEntry[] {
    return this.sql.exec<VersionRow & { sent_at: number }>(`SELECT v.*, l.sent_at FROM mod_library l
      JOIN mod_versions v ON v.id = l.version_id WHERE l.account_id = ? ORDER BY l.sent_at`, accountId).toArray()
      .map((v) => ({ slug: v.slug, version: v.version, sha256: v.sha256, bytes: v.bytes, grants: parseWellFormed(v.grants) as Grants,
        sent_at: new Date(v.sent_at).toISOString(), pulled: !!v.pulled, ...(v.pulled ? { pull_reason: v.pull_reason.toWellFormed() } : {}) }));
  }

  /** Issues at most five codes/account per ten minutes. Replacement invalidates the previous code atomically. */
  issueLinkCode(caller: Caller, codeHash: string, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    if (this.xbox(session.account.id)) return fail(409, "Unlink your Xbox account first.");
    this.sql.exec("DELETE FROM account_link_attempts WHERE at <= ?", now - 600_000);
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM account_link_attempts WHERE account_id = ?", session.account.id).one().n;
    if (count >= 5) return fail(429, "Too many link codes. Try again in ten minutes.");
    this.sql.exec("INSERT INTO account_link_attempts (account_id, at) VALUES (?, ?)", session.account.id, now);
    this.sql.exec("DELETE FROM account_link_codes WHERE account_id = ?", session.account.id);
    this.sql.exec("INSERT INTO account_link_codes (code_hash, account_id, expires_at) VALUES (?, ?, ?)", codeHash, session.account.id, now + 600_000);
    return ok({});
  }

  /**
   * Clears the binding and any pending code; existing selections stay on the Cinnabar account. A suspended account keeps
   * its binding, because the suspension also covers what the linked Xbox account publishes.
   */
  unlinkXbox(caller: Caller, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    const previous = this.xbox(session.account.id);
    this.sql.exec("DELETE FROM xbox_links WHERE account_id = ?", session.account.id);
    if (previous) this.identityChanges++;
    this.sql.exec("DELETE FROM account_link_codes WHERE account_id = ?", session.account.id);
    return { status: 204, body: null, cosmetics: previous?.xuid, notify: previous ? [previous.xuid] : [] };
  }

  /**
   * Consumes a hashed, unexpired code synchronously with binding the verified game identity. The indexed hash
   * lookup is followed by a fixed-length constant-time digest comparison, including the missing-code path.
   * Refused bindings preserve the code; successful bindings delete it, so replay cannot relink an account.
   */
  linkXbox(codeHash: string, xuid: string, gamertag: string, now: number):
    { ok: true; account: { username: string | null } } | { ok: false; error: "invalid" | "expired" | "already_linked" | "rate_limited" } {
    const row = this.sql.exec<{ code_hash: string; account_id: string; expires_at: number }>(
      "SELECT code_hash, account_id, expires_at FROM account_link_codes WHERE code_hash = ?", codeHash).toArray()[0];
    const matches = equalHash(codeHash, row?.code_hash ?? "!".repeat(43));
    if (!matches || !row) return { ok: false, error: "invalid" };
    if (row.expires_at <= now) return { ok: false, error: "expired" };
    const account = this.account(row.account_id);
    if (!account || account.suspended) return { ok: false, error: "invalid" };
    if (this.accountForXbox(xuid) || this.xbox(account.id)) return { ok: false, error: "already_linked" };
    this.sql.exec("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES (?, ?, ?, ?)", xuid, account.id, gamertag, now);
    this.identityChanges++;
    this.sql.exec("DELETE FROM account_link_codes WHERE account_id = ?", account.id);
    return { ok: true, account: { username: account.username } };
  }

  private versions(where: string, ...args: SqlStorageValue[]): VersionRow[] {
    return this.sql.exec<VersionRow>(`SELECT v.*, l.creator FROM mod_versions v JOIN mod_listings l ON l.slug = v.slug
      WHERE ${where}`, ...args).toArray();
  }

  private versionRow(id: number): VersionRow | undefined {
    return this.versions("v.id = ?", id)[0];
  }

  private approvals(versionId: number): { id: string; admin: boolean; at: number; username: string }[] {
    return this.sql.exec<{ account_id: string; admin: number; at: number }>(
      "SELECT account_id, admin, at FROM mod_approvals WHERE version_id = ? ORDER BY at", versionId).toArray()
      .map((a) => ({ id: a.account_id, admin: !!a.admin, at: a.at, username: this.name(a.account_id) }));
  }

  /** The highest published version; approving or replaying an older one later never replaces the catalogue head. */
  private liveVersion(slug: string): VersionRow | undefined {
    const [head] = this.sql.exec<{ id: number; version: string }>(`SELECT v.id, v.version FROM mod_versions v WHERE v.slug = ? AND ${PUBLISHED}`, slug)
      .toArray().sort((a, b) => compareVersions(b.version, a.version) || b.id - a.id);
    return head && this.versionRow(head.id);
  }

  /** The live version of a listing that is visible with an active creator. */
  private publicVersion(listing: ListingRow | undefined): VersionRow | undefined {
    return listing && !listing.hidden && !this.account(listing.creator)?.suspended ? this.liveVersion(listing.slug) : undefined;
  }

  private listing(slug: string): ListingRow | undefined {
    return this.sql.exec<ListingRow>("SELECT * FROM mod_listings WHERE slug = ?", slug).toArray()[0];
  }

  /** Projects a batch in one query. A visible slug without a release still answers update polls with 204. */
  projections(slugs: string[]) {
    type Row = Pick<VersionRow, "id" | "slug" | "creator" | "version" | "sha256" | "bytes" | "grants" | "reach"
      | "decided_at" | "pulled" | "signature" | "statement" | "api_revision"> & Pick<PipelineRow, "metadata" | "media" | "publish_mode"> & {
      creator_name: string; reviewers: string; pending: number; published: number;
    };
    const groups = new Map<string, Row[]>();
    const rows = this.sql.exec<Row>(`SELECT l.slug, l.creator, COALESCE(c.username, 'Cinnabar player') AS creator_name,
      v.id, v.version, v.sha256, v.bytes, v.grants, v.reach, v.decided_at, v.pulled, v.signature, v.statement, v.api_revision,
      p.metadata, p.media, p.publish_mode, (${PUBLISHED}) AS published,
      EXISTS(SELECT 1 FROM mod_versions pending WHERE pending.slug = l.slug AND pending.status = 'submitted') AS pending,
      (SELECT json_group_array(COALESCE(r.username, 'Cinnabar player') ORDER BY a.at, a.rowid)
        FROM mod_approvals a LEFT JOIN accounts r ON r.id = a.account_id WHERE a.version_id = v.id) AS reviewers
      FROM mod_listings l LEFT JOIN accounts c ON c.id = l.creator
      LEFT JOIN mod_versions v ON v.slug = l.slug AND v.status = 'approved'
      LEFT JOIN mod_pipeline p ON p.version_id = v.id
      WHERE l.slug IN (SELECT value FROM json_each(?)) AND l.hidden = 0 AND COALESCE(c.suspended, 0) = 0
      ORDER BY v.decided_at DESC, v.id DESC`, JSON.stringify(slugs));
    for (const row of rows) {
      const versions = groups.get(row.slug) ?? [];
      if (row.id !== null && row.metadata !== null) versions.push(row);
      groups.set(row.slug, versions);
    }
    return slugs.map(slug => {
      const history = groups.get(slug);
      if (!history) return { slug, summary: null, snapshot: null };
      const releases = history.filter(v => v.published).sort((a, b) => compareVersions(b.version, a.version) || b.id - a.id);
      const live = releases[0];
      if (!live) return { slug, summary: null, snapshot: { detail: null, updates: [] } };
      const metadata = snapshotOf(live), grants = JSON.parse(live.grants) as Grants, media = JSON.parse(live.media) as MediaFile[];
      const icon = media.find(item => item.role === "icon");
      const summary = {
        slug, name: metadata.name, summary: metadata.summary, icon: icon ? `/v1/mods/media/${icon.sha256}` : null,
        creator: live.creator, creator_name: live.creator_name, category: metadata.category, version: live.version,
        version_id: String(live.id), reach: live.reach, status: "approved", capabilities: heldCapabilities(grants),
        sha256: live.sha256, bytes: live.bytes, updated_at: live.decided_at, reviewed_by: (JSON.parse(live.reviewers) as string[]).join(", "),
        publication: live.publish_mode, update_pending: !!live.pending,
      };
      const detail = { ...summary, description: metadata.description, source: metadata.source, license: metadata.license,
        gallery: media.filter(item => item.role !== "icon"), grants,
        history: history.map(v => ({ version: v.version, at: v.decided_at, pulled: !!v.pulled, reach: v.reach,
          reviewers: JSON.parse(v.reviewers) as string[], publication: v.publish_mode, notes: snapshotOf(v).notes })),
        release: { statement: live.statement, signature: live.signature } };
      return { slug, summary, snapshot: { detail, updates: updateCandidates(releases) } };
    });
  }

  /** Stored files require an actually signed, visible release before public downloads are allowed. */
  assetAllowed(sha256: string): boolean {
    if (this.officialDigestPulled(sha256)) return false;
    return this.versions(`v.sha256 = ? AND ${PUBLISHED} AND l.hidden = 0`, sha256).some(v => !this.account(v.creator)?.suspended);
  }

  /** The canonical statement signed for an approved version. */
  statement(versionId: number): string {
    const v = this.versionRow(versionId)!;
    if (v.statement !== null) return v.statement;
    const p = this.pipeline(v.id)!;
    const approvers = p.publish_mode === "official" ? [OFFICIAL_CREATOR] : this.approvals(v.id).map((a) => a.id);
    return JSON.stringify({ approved_at: v.decided_at, approvers, bytes: v.bytes, grants: parseWellFormed(v.grants), sha256: v.sha256,
      slug: v.slug, version: v.version, metadata: parseWellFormed(p.metadata), media: parseWellFormed(p.media),
      policy: p.publish_mode === "official" ? OFFICIAL_POLICY : REVIEW_POLICY,
      client_revision: p.publish_mode === "official" ? this.officialManifest(versionId)!.manifest.host.revision : CLIENT_REVISION,
      // Clients accept only "manual" and "automatic"; `policy` and `approvers` identify the official pipeline.
      publication: p.publish_mode === "official" ? "automatic" : p.publish_mode,
      ...(v.api_revision === null ? {} : { api_revision: v.api_revision }) });
  }

  /** Returns exact signed metadata for a still-public digest, including an older library selection. */
  release(slug: string, version: string, sha256: string): MarketResult {
    const listing = this.listing(slug);
    const v = this.versions(`v.slug = ? AND v.version = ? AND v.sha256 = ? AND ${PUBLISHED}`, slug, version, sha256)[0];
    if (!listing || listing.hidden || this.account(listing.creator)?.suspended || !v) return fail(404, "No such release.");
    return ok({ release: { statement: v.statement, signature: v.signature } });
  }

  /** Atomically exposes a signed release after rechecking every gate following external I/O. */
  publish(versionId: number, statement: string, signature: string, now: number): boolean {
    if (this.publicationReady(versionId)?.statement !== statement) return false;
    this.sql.exec("UPDATE mod_versions SET status = 'approved', statement = ?, signature = ? WHERE id = ?", statement, signature, versionId);
    const v = this.versionRow(versionId)!;
    this.sql.exec(`INSERT INTO mod_announcements (version_id, pulled, previous, at) VALUES (?1, 0, (SELECT version FROM mod_versions
      WHERE slug = ?2 AND status = 'approved' AND id != ?1 ORDER BY decided_at DESC, id DESC LIMIT 1), ?3)`, v.id, v.slug, now);
    this.log("system", "published", `${v.slug} ${v.version}`, this.pipeline(versionId)!.publish_mode!, now);
    return true;
  }

  /** The oldest announcement still to send. Drops stale ones, those of mods no longer public, and publications since pulled. */
  nextAnnouncement(now: number): Announcement | null {
    this.sql.exec(`DELETE FROM mod_announcements WHERE at < ? OR version_id IN (SELECT v.id FROM mod_versions v
      JOIN mod_listings l ON l.slug = v.slug LEFT JOIN accounts a ON a.id = l.creator
      WHERE l.hidden = 1 OR a.suspended = 1 OR (v.pulled = 1 AND mod_announcements.pulled = 0))`, now - ANNOUNCEMENT_MAX_AGE_MS);
    const row = this.sql.exec<{ id: number; version_id: number; pulled: number; previous: string | null; at: number }>(
      "SELECT * FROM mod_announcements ORDER BY id LIMIT 1").toArray()[0];
    if (!row) return null;
    const v = this.versionRow(row.version_id)!, p = this.pipeline(v.id)!;
    const { name, summary, category, notes } = snapshotOf(p);
    const icon = (JSON.parse(p.media) as MediaFile[]).find(item => item.role === "icon")?.sha256;
    return { id: row.id, at: row.at, slug: v.slug, name, summary, category, creator: this.name(v.creator), version: v.version, notes,
      previous: row.previous, pulled: row.pulled ? v.pull_reason : null, icon: icon && this.mediaAllowed(icon) ? icon : null,
      listed: !!this.liveVersion(v.slug) };
  }

  announced(id: number): void {
    this.sql.exec("DELETE FROM mod_announcements WHERE id = ?", id);
  }

  /** Pulled versions with the reason staff gave, as the canonical body of the signed revocation list; reasons are always well-formed. */
  revocations(now: number): string {
    return revocationBody(now, this.revoked());
  }

  private revoked(): RevokedRow[] {
    return this.sql.exec<RevokedRow>("SELECT id, slug, version, sha256, pull_reason FROM mod_versions WHERE pulled = 1 ORDER BY id").toArray();
  }

  // --- Player writes -------------------------------------------------------------------------------------

  /** Adds a public mod's current version to the player's library. */
  send(caller: Caller, slug: string, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    if (!this.xbox(session.account.id)) return fail(409, "Link your Xbox account in Cinnabar first.");
    const live = this.publicVersion(this.listing(slug));
    if (!live) return fail(404, "No public mod with that name.");
    const account_id = session.account.id;
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mod_library WHERE account_id = ? AND slug != ?", account_id, slug).one().n;
    if (count >= MAX_LIBRARY) return fail(409, "Your library is full. Remove a mod from your library first.");
    const sentAt = this.sql.exec<{ sent_at: number }>(`INSERT INTO mod_library_clock (account_id, sent_at) VALUES (?, ?)
      ON CONFLICT (account_id) DO UPDATE SET sent_at = MAX(excluded.sent_at, mod_library_clock.sent_at + 1)
      RETURNING sent_at`, account_id, now).one().sent_at;
    this.sql.exec(`INSERT INTO mod_library (account_id, slug, version_id, sent_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (account_id, slug) DO UPDATE SET version_id = excluded.version_id, sent_at = excluded.sent_at`, account_id, slug, live.id, sentAt);
    return ok({ queued: true, version: live.version }, { notify: [this.xbox(account_id)!.xuid] });
  }

  /** Authorizes a browser removal and broadcasts only a successfully removed exact selection. */
  removeSelection(caller: Caller, slug: string, input: unknown, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    const body = fieldsOf(input);
    const at = typeof body.sent_at === "string" && body.sent_at.length <= 32 ? Date.parse(body.sent_at) : NaN;
    if (typeof body.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(body.sha256) || !Number.isSafeInteger(at)
      || new Date(at).toISOString() !== body.sent_at) return fail(422, "Choose a library selection with its hash and send timestamp.");
    const account_id = session.account.id;
    if (!this.removeLibrary(account_id, slug, body.sha256, String(body.sent_at))) {
      return fail(409, "Your library changed. Review the current selection and try again.");
    }
    const xbox = this.xbox(account_id);
    return ok({ removed: true }, { notify: xbox ? [xbox.xuid] : [] });
  }

  /** Removes only the authenticated account's exact send request; stale removals cannot erase a later send. */
  removeLibrary(account_id: string, slug: string, sha256: string, sentAt: string): boolean {
    const at = Date.parse(sentAt);
    if (!Number.isSafeInteger(at)) return false;
    return this.sql.exec(`DELETE FROM mod_library WHERE account_id = ? AND slug = ? AND sent_at = ?
      AND version_id IN (SELECT id FROM mod_versions WHERE slug = ? AND sha256 = ?)`, account_id, slug, at, slug, sha256).rowsWritten > 0;
  }

  /** Whether an account has a reviewed mod of its own in the public catalogue. */
  hasPublicMod(accountId: string): boolean {
    return this.sql.exec(`SELECT 1 FROM mod_listings l JOIN accounts a ON a.id = l.creator JOIN mod_versions v ON v.slug = l.slug
      WHERE l.creator = ? AND l.hidden = 0 AND a.suspended = 0 AND ${PUBLISHED} LIMIT 1`, accountId).toArray().length > 0;
  }

  /** Whether marketplace pages may name this account, as a creator or a reviewer. */
  credited(accountId: string): boolean {
    return this.sql.exec(`SELECT 1 FROM mod_listings WHERE creator = ?1 UNION ALL SELECT 1 FROM mod_approvals WHERE account_id = ?1 LIMIT 1`,
      accountId).toArray().length > 0;
  }

  /** Files a report against a visible listing's live version; suspended accounts can't report. */
  report(caller: Caller, slug: string, input: unknown, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    const listing = this.listing(slug);
    const live = listing && !listing.hidden ? this.liveVersion(slug) : undefined;
    if (!live) return fail(404, "No public mod with that name.");
    const body = fieldsOf(input);
    if (typeof body.reason !== "string" || !REPORT_REASONS.includes(body.reason)) return fail(400, "Choose a reason.");
    if (malformedText(body.details)) return fail(422, MALFORMED_TEXT);
    const details = trimmed(body.details);
    if (details.length < 10) return fail(400, "Describe what happened in a sentence or two.");
    const account_id = session.account.id;
    const recent = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mod_reports WHERE reporter = ? AND at > ?",
      account_id, now - 86_400_000).one().n;
    if (recent >= MAX_REPORTS_PER_DAY) return fail(429, "You've sent a lot of reports today. Try again tomorrow.");
    this.sql.exec("INSERT INTO mod_reports (slug, version, reporter, reason, details, at) VALUES (?, ?, ?, ?, ?, ?)",
      slug, live.version, account_id, body.reason, clip(details, 1000), now);
    return ok({ received: true });
  }

  mine(caller: Caller, now: number): MarketResult {
    const session = this.session(caller, now);
    if (!session) return fail(401, SIGN_IN_FIRST);
    return ok(this.versions("l.creator = ? ORDER BY v.submitted_at DESC", session.account.id).map((v) => this.versionView(v)));
  }

  /** Checks a submission before its file is stored, so a refused listing costs no upload. */
  precheck(caller: Caller, listingInput: unknown, now: number): MarketResult {
    const admitted = this.admit(caller, listingInput, now);
    return "status" in admitted ? admitted : ok({});
  }

  /** The submitting account, or the refusal for a suspended, over-budget or conflicting submission. */
  private admit(caller: Caller, listingInput: unknown, now: number): { account: Account } | MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    const pending = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM mod_versions v JOIN mod_listings l ON l.slug = v.slug
      WHERE l.creator = ? AND v.status = 'submitted'`, session.account.id).one().n;
    if (pending >= MAX_PENDING_SUBMISSIONS) return fail(429, "You have five versions waiting for review. Wait for a decision first.");
    const { fields, errors } = validateListing(listingInput);
    if (Object.keys(errors).length) return fail(422, "Check the highlighted fields.", errors);
    const existing = this.listing(fields.slug);
    if (existing && existing.creator !== session.account.id) {
      return fail(409, "That name is taken.", { slug: "Another creator owns this name." });
    }
    if (this.sql.exec("SELECT 1 FROM mod_versions WHERE slug = ? AND version = ?", fields.slug, fields.version).toArray().length) {
      return fail(409, "That version exists.", { version: "Bump the version to submit again." });
    }
    return session;
  }

  /** Records a submitted version whose file is already stored under its SHA-256. */
  submit(caller: Caller, listingInput: unknown, file: SubmittedFile, now: number): MarketResult {
    const session = this.admit(caller, listingInput, now);
    if ("status" in session) return session;
    const grants = file.grants ?? {};
    const reach = reachOf(grants);
    const { fields, errors } = validateListing(listingInput);
    if (Object.keys(errors).length) return fail(422, "Check the highlighted fields.", errors);
    // Durable Object storage commits the synchronous writes of one turn atomically.
    this.sql.exec(`INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (slug) DO NOTHING`,
      fields.slug, session.account.id, fields.name, fields.summary, fields.description, fields.source, now);
    const id = this.sql.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at, api_revision)
        VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?) RETURNING id`,
      fields.slug, fields.version, file.sha256, file.bytes, JSON.stringify(grants), reach, now, API_REVISION).one().id;
    const baseline = this.liveVersion(fields.slug)?.id ?? null;
    this.sql.exec(`INSERT INTO mod_pipeline (version_id, metadata, media, icon_error, baseline, job_id) VALUES (?, ?, ?, ?, ?, ?)`,
      id, JSON.stringify(fields), JSON.stringify(file.media), file.iconError ?? null, baseline, crypto.randomUUID());
    for (const item of file.media) this.sql.exec("INSERT OR IGNORE INTO mod_media (sha256, version_id) VALUES (?, ?)", item.sha256, id);
    return ok(this.versionView(this.versionRow(id)!));
  }

  /** Authenticate before consuming any upload bytes. */
  uploadAllowed(caller: Caller, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    this.sql.exec("DELETE FROM mod_upload_attempts WHERE at <= ?", now - 3_600_000);
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mod_upload_attempts WHERE creator = ?", session.account.id).one().n >= 20) {
      return fail(429, "Upload limit reached. Try again in an hour.");
    }
    this.sql.exec("INSERT INTO mod_upload_attempts (creator, at) VALUES (?, ?)", session.account.id, now);
    return ok({});
  }

  /** Load the immutable release snapshot. */
  private pipeline(id: number): PipelineRow | undefined {
    return this.sql.exec<PipelineRow>("SELECT * FROM mod_pipeline WHERE version_id = ?", id).toArray()[0];
  }

  /** Media descriptors belong to the immutable version, not mutable listing metadata. */
  media(id: number): MediaFile[] { return JSON.parse(this.pipeline(id)?.media ?? "[]") as MediaFile[]; }

  /** Legacy media without a role remains in the gallery; component icons never become screenshots. */
  private gallery(id: number): MediaFile[] { return this.media(id).filter(item => item.role !== "icon"); }

  /** Uses the selected version's immutable digest, with authenticated preview access for private views. */
  private iconUrl(id: number): string | null {
    const icon = this.media(id).find(item => item.role === "icon");
    return icon ? `/v1/me/mods/${id}/media/${icon.sha256}` : null;
  }

  /** Pending screenshots and icons are visible only to their creator or active staff, under an authenticated no-store route. */
  privateMedia(caller: Caller, id: number, sha256: string, now: number): MarketResult {
    const session = this.session(caller, now);
    if (!session || session.account.suspended) return fail(404, NO_SUCH_IMAGE);
    const v = this.versionRow(id);
    const media = this.media(id).find(item => item.sha256 === sha256);
    if (!v || !media || (v.creator !== session.account.id && !atLeast(session.account, "moderator"))) return fail(404, NO_SUCH_IMAGE);
    return ok({ key: `media/${media.sha256}`, type: media.type });
  }

  /**
   * Whether `sha256` is a screenshot of a published release on a visible listing whose creator isn't suspended.
   * The digest index only finds candidates; each release's own immutable media list stays authoritative.
   */
  mediaAllowed(sha256: string): boolean {
    return this.sql.exec(`SELECT 1 FROM mod_media m JOIN mod_versions v ON v.id = m.version_id
      JOIN mod_listings l ON l.slug = v.slug JOIN mod_pipeline pm ON pm.version_id = v.id
      LEFT JOIN accounts a ON a.id = l.creator
      WHERE m.sha256 = ? AND ${PUBLISHED} AND l.hidden = 0 AND COALESCE(a.suspended, 0) = 0
      AND EXISTS (SELECT 1 FROM json_each(pm.media) j WHERE json_extract(j.value, '$.sha256') = m.sha256) LIMIT 1`, sha256)
      .toArray().length > 0;
  }

  /** Return publication material only while account, listing and decision gates still hold. */
  publicationReady(id: number): { sha256: string; bytes: number; media: MediaFile[]; statement: string } | null {
    const v = this.versionRow(id);
    const p = this.pipeline(id);
    if (!v || !p || v.status !== "submitted" || v.pulled || this.account(v.creator)?.suspended || this.listing(v.slug)?.hidden
      || (p.publish_mode === "official" && (v.slug !== OFFICIAL_SLUG || v.creator !== OFFICIAL_CREATOR
        || this.officialDigestPulled(v.sha256) || !this.officialValidationReady(v, p)))) return null;
    // Manual approvals count only from staff who are still active and aren't the creator, unless that creator is an owner,
    // whose own approval publishes their mod by itself.
    const decided = p.publish_mode === "official" || (p.publish_mode === "manual"
      && approvalsComplete(v.reach as Reach, this.approvals(id).flatMap(a => {
        const actor = this.account(a.id);
        return actor && !actor.suspended && atLeast(actor, "moderator") && (actor.id !== v.creator || actor.role === "owner")
          ? [{ admin: atLeast(actor, "admin"), ownerSelf: actor.id === v.creator && actor.role === "owner" }] : [];
      })));
    return decided ? { sha256: v.sha256, bytes: v.bytes, media: this.media(id), statement: this.statement(id) } : null;
  }

  /** Reads the retained official manifest for signing and legacy adapters; no signed statement fields are added. */
  private officialManifest(id: number): ModRelease | null {
    const row = this.sql.exec<{ release: string }>("SELECT release FROM mod_official_releases WHERE version_id = ?", id).toArray()[0];
    return row ? JSON.parse(row.release) as ModRelease : null;
  }

  /** A recoverable official decision must bind the same bytes, API and host identities under the current hook policy. */
  private officialValidationReady(v: VersionRow, p: PipelineRow): boolean {
    const row = this.sql.exec<{ release: string; validation: string }>(
      "SELECT release, validation FROM mod_official_releases WHERE version_id = ?", v.id).toArray()[0];
    if (!row) return false;
    const m = (JSON.parse(row.release) as ModRelease).manifest;
    const validation = JSON.parse(row.validation) as { policy: string; sha256: string; bytes: number; at: number };
    return validation.policy === OFFICIAL_POLICY && validation.sha256 === v.sha256 && validation.bytes === v.bytes && validation.at === p.completed_at
      && m.artifact.sha256 === v.sha256 && m.artifact.size === v.bytes && m.version === v.version && m.host.api_revision === v.api_revision;
  }

  /** Official versions use their retained MOD_ASSETS object for signing and public download checks. */
  isOfficialVersion(id: number): boolean { return this.officialManifest(id) !== null; }

  // --- Staff ---------------------------------------------------------------------------------------------

  private versionView(v: VersionRow) {
    const listing = this.listing(v.slug)!;
    const p = this.pipeline(v.id)!;
    const metadata = snapshotOf(p);
    const previous = p.baseline === null ? undefined : this.versionRow(p.baseline);
    const grants = JSON.parse(v.grants) as Grants;
    return {
      id: String(v.id), slug: v.slug, version: v.version, grants, reach: v.reach, status: v.status, note: v.note,
      creator: v.creator, creator_name: this.name(v.creator), sha256: v.sha256, bytes: v.bytes,
      submitted_at: v.submitted_at, decided_at: v.decided_at, pulled: !!v.pulled, pull_reason: v.pull_reason,
      name: metadata.name, summary: metadata.summary, description: metadata.description, source: metadata.source, hidden: !!listing.hidden,
      category: metadata.category, license: metadata.license, notes: metadata.notes,
      gallery: this.gallery(v.id), icon: this.iconUrl(v.id), icon_error: p.icon_error, publication: p.publish_mode,
      capabilities: heldCapabilities(grants), rule: approvalRule(v.reach as Reach), approvals: this.approvals(v.id),
      ...(this.isOfficialVersion(v.id) ? { official_validation: JSON.parse(this.sql.exec<{ validation: string }>(
        "SELECT validation FROM mod_official_releases WHERE version_id = ?", v.id).one().validation),
        file_withdrawn: this.officialDigestPulled(v.sha256) } : {}),
      previous: previous ? { version: previous.version, sha256: previous.sha256, grants: JSON.parse(previous.grants) as Grants,
        diff: grantDiff(JSON.parse(previous.grants), grants) } : null,
    };
  }

  queue(caller: Caller, now: number): MarketResult {
    const staff = this.staff(caller, now, false);
    if ("status" in staff) return staff;
    return ok(this.versions("v.status = 'submitted' ORDER BY v.reach DESC, v.submitted_at ASC").map((v) => this.versionView(v)));
  }

  version(caller: Caller, id: number, now: number): MarketResult {
    const staff = this.staff(caller, now, false);
    if ("status" in staff) return staff;
    const v = this.versionRow(id);
    return v ? ok(this.versionView(v)) : fail(404, "No such version.");
  }

  /** Records an approval, rejection or change request; approvals publish once the reach's rule is met. */
  decide(caller: Caller, id: number, input: unknown, now: number): MarketResult {
    const staff = this.staff(caller, now, true);
    if ("status" in staff) return staff;
    const v = this.versionRow(id);
    if (!v) return fail(404, "No such version.");
    const body = fieldsOf(input);
    if (malformedText(body.note)) return fail(422, MALFORMED_TEXT);
    const note = clip(trimmed(body.note), 1000);
    const state: ReviewState = { creator: v.creator, status: v.status, reach: v.reach as Reach,
      approvals: this.approvals(v.id).map((a) => ({ id: a.id, admin: a.admin })) };
    const target = `${v.slug} ${v.version}`;
    if (body.decision === "approve") {
      const allowed = canApprove(staff, state);
      if (!allowed.ok) return fail(403, allowed.reason);
      const stale = staleSignIn(staff, "approving mods", now);
      if (stale) return stale;
      if (this.account(v.creator)?.suspended || this.listing(v.slug)?.hidden) return fail(409, "Restore the creator and listing before approving.");
      const admin = atLeast(staff, "admin");
      this.sql.exec("INSERT INTO mod_approvals (version_id, account_id, admin, at) VALUES (?, ?, ?, ?)", v.id, staff.id, admin ? 1 : 0, now);
      const approvals = [...state.approvals, { id: staff.id, admin, ownerSelf: staff.id === v.creator && staff.role === "owner" }];
      const done = approvalsComplete(state.reach, approvals);
      if (done) {
        this.sql.exec("UPDATE mod_versions SET decided_at = ?, note = ? WHERE id = ?", now, note, v.id);
        this.sql.exec("UPDATE mod_pipeline SET publish_mode = 'manual' WHERE version_id = ?", v.id);
      }
      this.log(staff.id, done ? "approved" : `approved (${approvals.length} of ${approvalRule(state.reach).count})`, target, note, now);
      return ok(this.versionView(this.versionRow(v.id)!), done ? { approved: v.id } : {});
    }
    if (body.decision !== "reject" && body.decision !== "changes") return fail(400, "Unknown decision.");
    const allowed = canReview(staff, state);
    if (!allowed.ok) return fail(403, allowed.reason);
    if (!note) return fail(400, "Tell the creator why.");
    const status = body.decision === "reject" ? "rejected" : "changes";
    this.sql.exec("UPDATE mod_versions SET status = ?, decided_at = ?, note = ? WHERE id = ?", status, now, note, v.id);
    this.log(staff.id, status === "rejected" ? "rejected" : "requested changes", target, note, now);
    return ok(this.versionView(this.versionRow(v.id)!));
  }

  /** Withdraws a published version; every player holding it is told the reason. */
  pull(caller: Caller, id: number, input: unknown, now: number): MarketResult {
    const staff = this.staff(caller, now, true);
    if ("status" in staff) return staff;
    if (!atLeast(staff, "admin")) return fail(403, "Only admins can pull a published version.");
    const v = this.versionRow(id);
    if (!v || v.status !== "approved" || v.pulled) return fail(404, "Only published versions can be pulled.");
    const stale = staleSignIn(staff, "pulling mods", now);
    if (stale) return stale;
    const rawReason = fieldsOf(input).reason;
    if (malformedText(rawReason)) return fail(422, MALFORMED_TEXT);
    const reason = clip(trimmed(rawReason), 500);
    if (!reason) return fail(400, "Say why it's being pulled.");
    const rows = [...this.revoked(), { id: v.id, slug: v.slug, version: v.version, sha256: v.sha256, pull_reason: reason }]
      .sort((a, b) => a.id - b.id);
    if (!withinRevocationBudget(revocationBody(now, rows))) {
      return fail(409, "The signed revocation list is at its size limit, so clients couldn't download it. Hide the listing and ask an operator to compact revocations.");
    }
    this.sql.exec("UPDATE mod_versions SET pulled = 1, pull_reason = ? WHERE id = ?", reason, v.id);
    this.sql.exec("INSERT INTO mod_announcements (version_id, pulled, at) VALUES (?, 1, ?)", v.id, now);
    this.log(staff.id, "pulled", `${v.slug} ${v.version}`, reason, now);
    const holders = this.sql.exec<{ account_id: string }>("SELECT account_id FROM mod_library WHERE version_id = ?", v.id).toArray().flatMap((r) => this.xbox(r.account_id)?.xuid ?? []);
    return ok(this.versionView(this.versionRow(v.id)!), { notify: holders });
  }

  /** Hides or restores another creator's listing; restoring, or touching the Official Mod, needs an admin. */
  hide(caller: Caller, slug: string, input: unknown, now: number): MarketResult {
    const staff = this.staff(caller, now, true);
    if ("status" in staff) return staff;
    const listing = this.listing(slug);
    if (!listing) return fail(404, "No such mod.");
    if (listing.creator === staff.id) return fail(403, "You can't hide or restore your own mod.");
    if (slug === OFFICIAL_SLUG && !atLeast(staff, "admin")) return fail(403, "Only admins can hide the Official Mod.");
    const body = fieldsOf(input);
    if (malformedText(body.reason)) return fail(422, MALFORMED_TEXT);
    const reason = trimmed(body.reason);
    if (!reason) return fail(400, "Note why, for the audit log.");
    if (typeof body.hidden !== "boolean") return fail(422, "Supply hidden as true or false.");
    const hidden = body.hidden;
    if (!hidden && !atLeast(staff, "admin")) return fail(403, "Only admins can restore a hidden listing.");
    this.sql.exec("UPDATE mod_listings SET hidden = ? WHERE slug = ?", hidden ? 1 : 0, slug);
    this.log(staff.id, hidden ? "hid listing" : "restored listing", slug, reason, now);
    return ok({ hidden });
  }

  reports(caller: Caller, now: number): MarketResult {
    const staff = this.staff(caller, now, false);
    if ("status" in staff) return staff;
    const rows = this.sql.exec<{ id: number; slug: string; version: string; reporter: string; reason: string; details: string;
      at: number; status: string; resolution: string; resolved_by: string | null }>(
      "SELECT * FROM mod_reports ORDER BY status = 'open' DESC, at DESC LIMIT 200").toArray();
    return ok(rows.map((r) => {
      const v = this.versions("v.slug = ? AND v.version = ?", r.slug, r.version)[0];
      return { ...r, id: String(r.id), reporter_name: this.name(r.reporter), name: this.listing(r.slug)?.name ?? r.slug,
        resolved_by_name: r.resolved_by ? this.name(r.resolved_by) : "", version_id: v ? String(v.id) : null, pulled: !!v?.pulled };
    }));
  }

  /** Resolves a report about another creator's mod. */
  resolve(caller: Caller, id: number, input: unknown, now: number): MarketResult {
    const staff = this.staff(caller, now, true);
    if ("status" in staff) return staff;
    const report = this.sql.exec<{ slug: string; version: string }>("SELECT slug, version FROM mod_reports WHERE id = ?", id).toArray()[0];
    if (!report) return fail(404, "No such report.");
    if (this.listing(report.slug)?.creator === staff.id) return fail(403, "You can't resolve reports about your own mod.");
    const rawNote = fieldsOf(input).note;
    if (malformedText(rawNote)) return fail(422, MALFORMED_TEXT);
    const note = clip(trimmed(rawNote), 1000);
    if (!note) return fail(400, "Write what you found.");
    this.sql.exec("UPDATE mod_reports SET status = 'resolved', resolution = ?, resolved_by = ? WHERE id = ?", note, staff.id, id);
    this.log(staff.id, "resolved report", `${report.slug} ${report.version}`, note, now);
    return ok({ id: String(id), status: "resolved" });
  }

  /**
   * The restricted cosmetic collections an Xbox account may wear. Xbox memberships need no website account; Founder
   * follows the staff role of the linked one.
   */
  collections(xuid: string): string[] {
    const id = this.accountForXbox(xuid);
    const account = id && this.account(id);
    const tags: string[] = [];
    if (account && atLeast(account, "admin")) tags.push("founder");
    if (this.isContributor(xuid)) tags.push("contributor");
    if (this.isPartner(xuid)) tags.push("partner");
    return tags;
  }

  /** Whether an Xbox account is a contributor; answered from memory between changes. */
  isContributor(xuid: string): boolean {
    this.contributors ??= new Set(this.sql.exec<{ xuid: string }>("SELECT xuid FROM contributors").toArray().map(row => row.xuid));
    return this.contributors.has(xuid);
  }

  /** Whether an Xbox account is a partner; answered from memory between changes. */
  isPartner(xuid: string): boolean {
    this.partners ??= new Set(this.sql.exec<{ xuid: string }>("SELECT xuid FROM partners").toArray().map(row => row.xuid));
    return this.partners.has(xuid);
  }

  /** Convert a verified existing collection grant without conferring any staff privilege; true when a website account is linked. */
  importContributor(xuid: string, now: number): boolean {
    const id = this.accountForXbox(xuid);
    const inserted = this.sql.exec("INSERT OR IGNORE INTO contributors (xuid, gamertag) VALUES (?, ?) RETURNING id",
      xuid, id ? this.xbox(id)!.gamertag : null);
    if (inserted.toArray().length) this.contributors = undefined;
    this.log("system", "imported contributor", xuid, "Converted direct collection grants", now, true);
    return !!id;
  }

  /**
   * Keeps Xbox membership names current; does nothing for anyone else, so no other player's name is stored.
   * A public lookup is only a `guess`: it fills an empty name and never replaces a signed one.
   */
  nameContributor(xuid: string, gamertag: string, guess = false): void {
    const tables = [...(this.isContributor(xuid) ? ["contributors"] : []), ...(this.isPartner(xuid) ? ["partners"] : [])];
    for (const table of tables) {
      this.sql.exec(`UPDATE ${table} SET gamertag = ? WHERE xuid = ? AND ${guess ? "gamertag IS NULL" : "gamertag IS NOT ?"}`,
        gamertag, xuid, ...(guess ? [] : [gamertag]));
    }
  }

  /** The name to show for an audit target: an account's username, or the gamertag recorded for an Xbox account. */
  private targetName(target: string): string | null {
    const named = /^(.+) \(\d+\)$/.exec(target);
    if (named) return named[1]!;
    if (!/^\d+$/.test(target)) return this.account(target)?.username ?? null;
    const row = this.sql.exec<{ gamertag: string | null }>(`SELECT gamertag FROM contributors WHERE xuid = ?1 AND gamertag IS NOT NULL
      UNION ALL SELECT gamertag FROM partners WHERE xuid = ?1 AND gamertag IS NOT NULL LIMIT 1`, target).toArray()[0]
      ?? this.sql.exec<{ gamertag: string }>(`SELECT substr(target, 1, length(target) - length(?1) - 3) AS gamertag FROM staff_audit
        WHERE target LIKE '% (' || ?1 || ')' ORDER BY id DESC LIMIT 1`, target).toArray()[0];
    return row?.gamertag ?? null;
  }

  /** The combined roster of contributors, partners, admins and owners, for admins and owners. Omits emails and session data. */
  roles(caller: Caller, now: number): MarketResult {
    const staff = this.staff(caller, now, false);
    if ("status" in staff) return staff;
    if (!managesStaff(staff)) return fail(403, DASHBOARD_ONLY);
    const emails = [...this.owners];
    const rows = this.sql.exec<Omit<RoleRow, "role"> & { role: string; email: string; email_verified: number }>(`
      SELECT a.id AS account_id, a.username, a.role, a.email, a.email_verified, x.xuid,
        COALESCE(c.gamertag, p.gamertag, x.gamertag) AS gamertag, c.id AS contributor_id, p.id AS partner_id
      FROM accounts a LEFT JOIN xbox_links x ON x.account_id = a.id
      LEFT JOIN contributors c ON c.xuid = x.xuid
      LEFT JOIN partners p ON p.xuid = x.xuid
      WHERE c.id IS NOT NULL OR p.id IS NOT NULL OR a.role = 'admin'
      ${emails.length ? `OR (a.email_verified = 1 AND a.email IN (${emails.map(() => "?").join(",")}))` : ""}
      UNION ALL
      SELECT NULL, NULL, '', '', 0, m.xuid, m.gamertag, m.contributor_id, m.partner_id
      FROM (
        SELECT xuid, COALESCE(c.gamertag, p.gamertag) AS gamertag, c.id AS contributor_id, p.id AS partner_id
        FROM contributors c FULL JOIN partners p USING (xuid)
      ) m
      WHERE NOT EXISTS (SELECT 1 FROM xbox_links x WHERE x.xuid = m.xuid)`,
      ...emails).toArray();
    return ok(rows.map(({ email, email_verified, role, ...row }): RoleRow => ({
      ...row, role: row.account_id ? this.accountRole({ email, email_verified, role }) : null,
    })));
  }

  /** Checks a membership change up to its target, so nobody else can make the API look up gamertags. Refuses a body naming another `kind`. */
  private membershipChange(caller: Caller, kind: Membership, input: unknown, now: number):
    { actor: string; body: Record<string, unknown>; reason: string } | MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    if (!managesStaff(session.account)) return fail(403, DASHBOARD_ONLY);
    const stale = staleSignIn(session, "changing roles", now);
    if (stale) return stale;
    const body = fieldsOf(input);
    if (malformedText(body.reason)) return fail(422, MALFORMED_TEXT);
    const reason = trimmed(body.reason);
    const { kind: named = "contributor" } = body;
    if (named !== kind) return fail(400, "Choose a contributor or partner.");
    return reason ? { actor: session.account.id, body, reason } : fail(400, "Note why, for the audit log.");
  }

  /** The gamertag an authorized grant names, for the Hub to resolve before `membership`; null when there's nothing to look up. */
  gamertagToFind(caller: Caller, kind: Membership, input: unknown, now: number): string | null {
    const change = this.membershipChange(caller, kind, input, now);
    return "status" in change || change.body.action !== "grant" ? null : parseGamertag(change.body.gamertag);
  }

  /** Adds the Xbox account `player` that the Hub resolved, or removes the exact membership the admin reviewed. */
  membership(caller: Caller, kind: Membership, input: unknown, now: number, player?: XboxPlayer | null): MarketResult {
    const change = this.membershipChange(caller, kind, input, now);
    if ("status" in change) return change;
    const { actor, body, reason } = change;
    const table = kind === "partner" ? "partners" : "contributors";
    if (body.action === "grant") {
      if (!parseGamertag(body.gamertag)) return fail(400, "Enter an Xbox gamertag.");
      if (!player) return fail(404, "Couldn't find that gamertag. Check the spelling, or try again while they're playing Cinnabar.");
      const inserted = this.sql.exec(`INSERT OR IGNORE INTO ${table} (xuid, gamertag) VALUES (?, ?) RETURNING id`, player.xuid, player.gamertag);
      if (!inserted.toArray().length) return fail(409, `${player.gamertag} is already a ${kind}.`);
      this[table] = undefined;
      this.log(actor, `added ${kind}`, `${player.gamertag} (${player.xuid})`, reason, now, true);
      return ok({ gamertag: player.gamertag }, { cosmetics: player.xuid });
    }
    if (body.action !== "revoke" || typeof body.id !== "number" || !Number.isSafeInteger(body.id)) return fail(400, `Choose a ${kind}.`);
    const row = this.sql.exec<{ xuid: string; gamertag: string | null }>(
      `DELETE FROM ${table} WHERE id = ? RETURNING xuid, gamertag`, body.id).toArray()[0];
    if (!row) return fail(404, kind === "partner" ? "Partner no longer assigned." : "Contributor no longer assigned.");
    this[table] = undefined;
    this.log(actor, `removed ${kind}`, row.gamertag ? `${row.gamertag} (${row.xuid})` : row.xuid, reason, now, true);
    return ok({}, { cosmetics: row.xuid });
  }

  /** Staff, owners and suspended accounts, highest role first; only admins and owners see their emails. */
  people(caller: Caller, now: number): MarketResult {
    const staff = this.staff(caller, now, false);
    if ("status" in staff) return staff;
    const emails = [...this.owners];
    const rows = this.sql.exec<{ id: string }>(`SELECT id FROM accounts WHERE role != 'player' OR suspended = 1
      ${emails.length ? `OR (email_verified = 1 AND email IN (${emails.map(() => "?").join(",")}))` : ""}`, ...emails).toArray();
    return ok(rows
      .map(r => this.account(r.id)!).filter(a => a.role !== "player" || a.suspended)
      .sort((a, b) => ROLES.indexOf(b.role) - ROLES.indexOf(a.role) || (a.username ?? "Cinnabar player").localeCompare(b.username ?? "Cinnabar player"))
      .map(({ email, email_verified, ...person }) => managesStaff(staff) ? { ...person, email, email_verified } : person));
  }

  /** Changes a signed-in player's role; needs a fresh sign-in and a reason. */
  setRole(caller: Caller, input: unknown, now: number): MarketResult {
    const session = this.writer(caller, now);
    if ("status" in session) return session;
    // Authority comes before the username lookup, so players can't probe which usernames have signed in.
    if (!managesStaff(session.account)) return fail(403, STAFF_MANAGERS_ONLY);
    const body = fieldsOf(input);
    const target = this.accountNamed(body);
    if ("status" in target) return target;
    const role = body.role as Role;
    if (!ROLES.includes(role)) return fail(400, "Choose a role.");
    const allowed = canSetRole(session.account, target, role);
    if (!allowed.ok) return fail(403, allowed.reason);
    const stale = staleSignIn(session, "changing roles", now);
    if (stale) return stale;
    if (malformedText(body.reason)) return fail(422, MALFORMED_TEXT);
    const reason = trimmed(body.reason);
    if (!reason) return fail(400, "Note why, for the audit log.");
    this.sql.exec("UPDATE accounts SET role = ? WHERE id = ?", role, target.id);
    if (role === "player") this.sql.exec("DELETE FROM web_sessions WHERE account_id = ?", target.id);
    this.log(session.account.id, `changed role to ${role}`, target.id, reason, now, target.role === "admin" || role === "admin");
    return ok(this.account(target.id), { cosmetics: this.xbox(target.id)?.xuid });
  }

  /** Suspends or restores a player: they can't submit, send or review while suspended. */
  suspend(caller: Caller, input: unknown, now: number): MarketResult {
    const staff = this.staff(caller, now, true);
    if ("status" in staff) return staff;
    if (!atLeast(staff, "admin")) return fail(403, "Only admins can suspend accounts.");
    const body = fieldsOf(input);
    const target = this.accountNamed(body);
    if ("status" in target) return target;
    if (target.id === staff.id || atLeast(target, "admin") && !atLeast(staff, "owner")) return fail(403, "You can't suspend this account.");
    const stale = staleSignIn(staff, "suspending accounts", now);
    if (stale) return stale;
    if (malformedText(body.reason)) return fail(422, MALFORMED_TEXT);
    const reason = trimmed(body.reason);
    if (!reason) return fail(400, "Note why, for the audit log.");
    if (typeof body.suspended !== "boolean") return fail(422, "Supply suspended as true or false.");
    const suspended = body.suspended;
    this.sql.exec("UPDATE accounts SET suspended = ? WHERE id = ?", suspended ? 1 : 0, target.id);
    this.identityChanges++;
    this.log(staff.id, suspended ? "suspended" : "restored", target.id, reason, now);
    return ok(this.account(target.id));
  }

  /** The newest staff actions; `rolesOnly` keeps to role and membership changes, for the admin dashboard. */
  audit(caller: Caller, now: number, rolesOnly = false): MarketResult {
    const staff = this.staff(caller, now, false);
    if ("status" in staff) return staff;
    const admin = managesStaff(staff);
    if (rolesOnly && !admin) return fail(403, DASHBOARD_ONLY);
    return ok(this.sql.exec<{ at: number; actor: string; action: string; target: string; note: string }>(
      `SELECT at, actor, action, target, note FROM staff_audit WHERE (owner_only = 0 OR ?)
        ${rolesOnly ? "AND (action LIKE 'changed role%' OR action LIKE '% contributor' OR action LIKE '% partner')" : ""} ORDER BY id DESC LIMIT 200`, Number(admin)).toArray()
      .map((e) => ({ ...e, actor_name: e.actor === "system" ? "Cinnabar" : this.name(e.actor), target_name: this.targetName(e.target),
        // A note about the reader's own profile can name who reported it.
        note: e.target === staff.id && e.action.includes("profile") ? "" : e.note })));
  }

  /** Decided versions due to publish at `now`, longest overdue first, for the same gate immediate publication uses. */
  pendingPublications(now: number): number[] {
    return this.sql.exec<{ id: number }>(`SELECT version_id AS id FROM mod_pipeline WHERE next_attempt_at <= ?
      ORDER BY next_attempt_at LIMIT 10`, now).toArray().map(v => v.id);
  }

  /** Schedules the retry an attempt needs unless it publishes: the first on the next cron run, then ever further apart. */
  publicationAttempt(id: number, now: number): void {
    const decided = this.versionRow(id)?.decided_at ?? now;
    this.sql.exec("UPDATE mod_pipeline SET next_attempt_at = ? WHERE version_id = ? AND next_attempt_at IS NOT NULL",
      now + Math.min(PUBLISH_RETRY_MAX_MS, Math.max(0, now - decided)), id);
  }
}

/** An Xbox membership and the operation that changes it. Separate operations make a Hub without partners refuse their writes. */
type Membership = "contributor" | "partner";

/** One marketplace request from the Worker, carrying the caller's session hash and CSRF header. */
export type MarketCall = Caller & (
  | { op: "release"; slug: string; version: string; sha256: string }
  | { op: "me" } | { op: "mine" } | { op: "queue" } | { op: "reports" }
  | { op: "roles" } | { op: "role-audit" } | { op: Membership; body: unknown; player?: XboxPlayer | null }
  | { op: "people" } | { op: "audit" } | { op: "signout" }
  | { op: "send"; slug: string } | { op: "remove"; slug: string; body: unknown } | { op: "report"; slug: string; body: unknown }
  | { op: "upload-auth" } | { op: "precheck"; body: unknown } | { op: "submit"; body: unknown; file: SubmittedFile }
  | { op: "version"; id: number } | { op: "decide"; id: number; body: unknown } | { op: "pull"; id: number; body: unknown }
  | { op: "hide"; slug: string; body: unknown } | { op: "resolve"; id: number; body: unknown }
  | { op: "role"; body: unknown } | { op: "suspend"; body: unknown } | { op: "asset"; sha256: string }
  | { op: "media"; sha256: string } | { op: "private-media"; id: number; sha256: string }
  | { op: "signin"; identity: ProviderIdentity; newSession: string; newCsrf: string }
  | { op: "link-code"; codeHash: string } | { op: "unlink" } | { op: "username"; body: unknown }
);

/**
 * Operations that read the caller's session before anything else, so a caller without a session cookie always gets
 * the same answer from them. A test checks every one against the Hub's actual anonymous answer.
 */
export const SESSION_OPS = ["me", "mine", "signout", "username", "link-code", "unlink", "send", "remove", "report", "upload-auth", "precheck", "submit", "version",
  "decide", "pull", "hide", "resolve", "role", "suspend", "queue", "reports", "people", "roles", "role-audit", "contributor", "partner", "audit", "private-media",
] as const satisfies readonly MarketCall["op"][];

/** What a request that needs a session answers without one. */
export const SIGNED_OUT = fail(401, SIGN_IN_FIRST);

/**
 * The fixed answer a session-only operation gives a caller without a session, including the Hub's `game_online` for
 * `me`, or null for any other operation. The Worker uses it to answer anonymous requests without calling the Hub.
 */
export function anonymousResult(op: MarketCall["op"]): MarketResult | null {
  if (!(SESSION_OPS as readonly string[]).includes(op)) return null;
  if (op === "me") return ok({ account: null, library: [], csrf: null, game_online: false });
  if (op === "signout") return ok({});
  if (op === "private-media") return fail(404, NO_SUCH_IMAGE);
  return SIGNED_OUT;
}

/** Routes one call to the store. */
export function handle(store: MarketplaceStore, call: MarketCall, now: number): MarketResult {
  switch (call.op) {
    case "me": return store.me(call, now);
    case "username": return store.setUsername(call, call.body, now);
    case "link-code": return store.issueLinkCode(call, call.codeHash, now);
    case "unlink": return store.unlinkXbox(call, now);
    case "release": return store.release(call.slug, call.version, call.sha256);
    case "mine": return store.mine(call, now);
    case "queue": return store.queue(call, now);
    case "reports": return store.reports(call, now);
    case "roles": return store.roles(call, now);
    case "role-audit": return store.audit(call, now, true);
    case "contributor": case "partner": return store.membership(call, call.op, call.body, now, call.player);
    case "people": return store.people(call, now);
    case "audit": return store.audit(call, now);
    case "send": return store.send(call, call.slug, now);
    case "remove": return store.removeSelection(call, call.slug, call.body, now);
    case "report": return store.report(call, call.slug, call.body, now);
    case "precheck": return store.precheck(call, call.body, now);
    case "upload-auth": return store.uploadAllowed(call, now);
    case "submit": return store.submit(call, call.body, call.file, now);
    case "version": return store.version(call, call.id, now);
    case "decide": return store.decide(call, call.id, call.body, now);
    case "pull": return store.pull(call, call.id, call.body, now);
    case "hide": return store.hide(call, call.slug, call.body, now);
    case "resolve": return store.resolve(call, call.id, call.body, now);
    case "role": return store.setRole(call, call.body, now);
    case "suspend": return store.suspend(call, call.body, now);
    case "asset": return ok({ allowed: store.assetAllowed(call.sha256) });
    case "media": return ok({ allowed: store.mediaAllowed(call.sha256) });
    case "private-media": return store.privateMedia(call, call.id, call.sha256, now);
    case "signin": {
      const linked = store.signIn(call.identity, call.newSession, call.newCsrf, now);
      return ok({}, { cosmetics: linked });
    }
    case "signout":
      return store.signOut(call, now);
  }
}
