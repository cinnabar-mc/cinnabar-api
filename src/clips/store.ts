import { clip, fieldsOf, malformedText, trimmed } from "../marketplace/policy";
import type { Caller, MarketplaceStore, MarketResult } from "../marketplace/store";
import { MAX_CLIP_SECONDS, type ClipVideo } from "./mp4";

export const MAX_CLIP_BYTES = 50 * 1024 * 1024;
const MAX_TITLE = 80;
const MAX_CLIPS_PER_ACCOUNT = 20;
/** Counts every attempt, so failed and deleted uploads can't be repeated without end. */
const MAX_UPLOADS_PER_DAY = 10;
/** Everything stored together, which bounds what the bucket can cost. */
export const MAX_TOTAL_BYTES = 20 * 1024 ** 3;
const MAX_REPORTS_PER_DAY = 10;
const REPORT_REASONS = ["private", "harassment", "sexual", "violent", "stolen", "other"];
const DAY_MS = 86_400_000;
/** An upload still unfinished after this is abandoned. */
const UPLOAD_MS = 3_600_000;
const PURGE_BATCH = 100;

export const CLIP_ID = /^[A-Za-z0-9]{12}$/;

/** A random public clip ID of 71 bits. */
export function clipId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  while (id.length < 12) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      // 248 is the largest multiple of 62 in a byte, so every character is equally likely.
      if (byte < 248 && id.length < 12) id += alphabet[byte % 62];
    }
  }
  return id;
}

type ClipRow = {
  id: string; account_id: string; state: "uploading" | "public" | "removed"; title: string; show_owner: number;
  bytes: number; seconds: number; width: number; height: number; created_at: number;
};

const ok = (body: unknown): MarketResult => ({ status: 200, body });
const fail = (status: number, error: string): MarketResult => ({ status, body: { error } });
const NO_CLIP = "This clip doesn't exist or was deleted.";

export type ClipCall = Caller & (
  | { op: "reserve"; id: string; bytes: number; title: string; showOwner: boolean }
  | { op: "publish"; id: string; video: ClipVideo } | { op: "abandon"; id: string }
  | { op: "get"; id: string } | { op: "by-owner"; username: string } | { op: "mine" }
  | { op: "delete"; id: string } | { op: "report"; id: string; body: unknown }
  | { op: "reports" } | { op: "remove"; id: string; body: unknown }
);

/** Uploaded clips, their reports and the files waiting to be deleted, in the Hub's SQLite. */
export class ClipStore {
  constructor(private readonly sql: SqlStorage, private readonly market: MarketplaceStore) {
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS clips (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL,
        show_owner INTEGER NOT NULL, bytes INTEGER NOT NULL, seconds REAL NOT NULL DEFAULT 0, width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, purged INTEGER NOT NULL DEFAULT 0)`,
      "CREATE INDEX IF NOT EXISTS clips_account ON clips (account_id, created_at)",
      "CREATE INDEX IF NOT EXISTS clips_unpurged ON clips (state, created_at) WHERE purged = 0",
      "CREATE INDEX IF NOT EXISTS clips_purged ON clips (created_at) WHERE purged = 1",
      `CREATE TABLE IF NOT EXISTS clip_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, clip_id TEXT NOT NULL, reporter TEXT NOT NULL,
        reason TEXT NOT NULL, details TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE (clip_id, reporter))`,
      "CREATE INDEX IF NOT EXISTS clip_reports_reporter ON clip_reports (reporter, at)",
    ]) sql.exec(statement);
  }

  /** Answers one request from the clip routes. */
  handle(call: ClipCall, now: number): MarketResult {
    switch (call.op) {
      case "reserve": return this.reserve(call, now);
      case "publish": return this.publish(call.id, call.video);
      case "abandon": this.discard(call.id, "uploading"); return ok({});
      case "get": return this.get(call.id);
      case "by-owner": return this.byOwner(call.username);
      case "mine": return this.mine(call, now);
      case "delete": return this.delete(call, call.id, now);
      case "report": return this.report(call, call.id, call.body, now);
      case "reports": return this.reports(call, now);
      case "remove": return this.remove(call, call.id, call.body, now);
    }
  }

  private row(id: string): ClipRow | undefined {
    return this.sql.exec<ClipRow>("SELECT * FROM clips WHERE id = ?", id).toArray()[0];
  }

  private count(where: string, ...args: SqlStorageValue[]): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM clips WHERE ${where}`, ...args).one().n;
  }

  /** Admits an upload and holds its space before any byte is stored. */
  private reserve(call: ClipCall & { op: "reserve" }, now: number): MarketResult {
    const session = this.market.writer(call, now);
    if ("status" in session) return session;
    const account = session.account;
    if (account.suspended) return fail(403, "Your account is suspended.");
    if (malformedText(call.title) || call.title.trim().length > MAX_TITLE) return fail(422, `Use a title of at most ${MAX_TITLE} characters.`);
    if (call.showOwner && account.username === null) return fail(409, "Choose a username before showing it on a clip.");
    if (this.count("account_id = ? AND created_at > ?", account.id, now - DAY_MS) >= MAX_UPLOADS_PER_DAY) {
      return fail(429, "You've uploaded a lot of clips today. Try again tomorrow.");
    }
    if (this.count("account_id = ? AND state != 'removed'", account.id) >= MAX_CLIPS_PER_ACCOUNT) {
      return fail(409, `You can keep ${MAX_CLIPS_PER_ACCOUNT} clips. Delete one first.`);
    }
    const stored = this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM clips WHERE purged = 0").one().n;
    if (stored + call.bytes > MAX_TOTAL_BYTES) return fail(503, "Clip storage is full right now. Try again later.");
    this.sql.exec("INSERT INTO clips (id, account_id, state, title, show_owner, bytes, created_at) VALUES (?, ?, 'uploading', ?, ?, ?, ?)",
      call.id, account.id, call.title.trim(), Number(call.showOwner), call.bytes, now);
    return ok({ id: call.id });
  }

  /** Makes a completely stored upload public, unless it was abandoned meanwhile. */
  private publish(id: string, video: ClipVideo): MarketResult {
    const changed = this.sql.exec("UPDATE clips SET state = 'public', seconds = ?, width = ?, height = ? WHERE id = ? AND state = 'uploading'",
      video.seconds, video.width, video.height, id).rowsWritten > 0;
    return changed ? ok(this.view(this.row(id)!)) : fail(409, "The upload took too long. Try again.");
  }

  /** Withdraws a clip at once; its file is deleted afterwards and retried until that works. */
  private discard(id: string, from: ClipRow["state"]): void {
    this.sql.exec("UPDATE clips SET state = 'removed', title = '' WHERE id = ? AND state = ?", id, from);
  }

  private view(row: ClipRow) {
    return { id: row.id, title: row.title, owner: row.show_owner ? this.market.name(row.account_id) : null, seconds: row.seconds,
      width: row.width, height: row.height, bytes: row.bytes, created_at: new Date(row.created_at).toISOString() };
  }

  /** A public clip; the uploader's name appears only if they chose to show it. */
  private get(id: string): MarketResult {
    const row = this.row(id);
    return row?.state === "public" && !this.market.account(row.account_id)?.suspended ? ok(this.view(row)) : fail(404, NO_CLIP);
  }

  /** The clips a player chose to publish under their username, newest first. */
  private byOwner(username: string): MarketResult {
    const rows = this.sql.exec<ClipRow>(`SELECT c.* FROM clips c JOIN accounts a ON a.id = c.account_id
      WHERE a.username = ? COLLATE NOCASE AND a.suspended = 0 AND c.state = 'public' AND c.show_owner = 1
      ORDER BY c.created_at DESC`, username).toArray();
    return ok({ clips: rows.map(row => this.view(row)) });
  }

  private mine(caller: Caller, now: number): MarketResult {
    const session = this.market.session(caller, now);
    if (!session) return fail(401, "Sign in to Cinnabar first.");
    const rows = this.sql.exec<ClipRow>("SELECT * FROM clips WHERE account_id = ? AND state = 'public' ORDER BY created_at DESC",
      session.account.id).toArray();
    return ok({ clips: rows.map(row => this.view(row)), limit: MAX_CLIPS_PER_ACCOUNT, max_bytes: MAX_CLIP_BYTES,
      max_seconds: MAX_CLIP_SECONDS });
  }

  /** Deletes the caller's own clip; suspended accounts can still withdraw theirs. */
  private delete(caller: Caller, id: string, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    const row = this.row(id);
    if (row?.state !== "public" || row.account_id !== session.account.id) return fail(404, NO_CLIP);
    this.discard(id, "public");
    return ok({ deleted: true });
  }

  /** Files one report per account and clip; a second one replaces the first. */
  private report(caller: Caller, id: string, input: unknown, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    if (this.row(id)?.state !== "public") return fail(404, NO_CLIP);
    const body = fieldsOf(input);
    if (typeof body.reason !== "string" || !REPORT_REASONS.includes(body.reason)) return fail(400, "Choose a reason.");
    if (malformedText(body.details)) return fail(422, "Use valid Unicode text.");
    const recent = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM clip_reports WHERE reporter = ? AND at > ? AND clip_id != ?",
      session.account.id, now - DAY_MS, id).one().n;
    if (recent >= MAX_REPORTS_PER_DAY) return fail(429, "You've sent a lot of reports today. Try again tomorrow.");
    this.sql.exec(`INSERT INTO clip_reports (clip_id, reporter, reason, details, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (clip_id, reporter) DO UPDATE SET reason = excluded.reason, details = excluded.details, at = excluded.at`,
      id, session.account.id, body.reason, clip(trimmed(body.details), 1000), now);
    return ok({ received: true });
  }

  /** Reports about clips that are still public, for staff. */
  private reports(caller: Caller, now: number): MarketResult {
    const staff = this.market.staff(caller, now, false);
    if ("status" in staff) return staff;
    const rows = this.sql.exec<{ clip_id: string; title: string; account_id: string; reason: string; details: string; at: number }>(
      `SELECT r.clip_id, c.title, c.account_id, r.reason, r.details, r.at FROM clip_reports r JOIN clips c ON c.id = r.clip_id
       WHERE c.state = 'public' ORDER BY r.at DESC LIMIT 200`).toArray();
    return ok({ reports: rows.map(({ account_id, at, ...row }) =>
      ({ ...row, uploader: this.market.name(account_id), at: new Date(at).toISOString() })) });
  }

  /** Takes a clip down for good and records who did it and why. */
  private remove(caller: Caller, id: string, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const reason = trimmed(fieldsOf(input).reason);
    if (reason.length < 5 || malformedText(reason)) return fail(400, "Give a reason.");
    if (this.row(id)?.state !== "public") return fail(404, NO_CLIP);
    this.discard(id, "public");
    this.market.log(staff.id, "removed clip", id, reason, now);
    return ok({ removed: true });
  }

  /** Withdraws abandoned uploads and names clips whose files must be deleted. */
  garbage(now: number): string[] {
    this.sql.exec("UPDATE clips SET state = 'removed', title = '' WHERE purged = 0 AND state = 'uploading' AND created_at <= ?", now - UPLOAD_MS);
    // Old rows only counted toward the daily limit.
    this.sql.exec("DELETE FROM clip_reports WHERE clip_id IN (SELECT id FROM clips WHERE purged = 1 AND created_at <= ?)", now - DAY_MS);
    this.sql.exec("DELETE FROM clips WHERE purged = 1 AND created_at <= ?", now - DAY_MS);
    return this.sql.exec<{ id: string }>("SELECT id FROM clips WHERE purged = 0 AND state = 'removed' LIMIT ?", PURGE_BATCH)
      .toArray().map(row => row.id);
  }

  /** Records that the files of `ids` are gone. */
  purged(ids: string[]): void {
    for (const id of ids) this.sql.exec("UPDATE clips SET purged = 1 WHERE id = ? AND state = 'removed'", id);
  }
}
