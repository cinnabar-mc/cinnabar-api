import { atLeast, clip, fieldsOf, trimmed } from "../marketplace/policy";
import { visibleText } from "../profiles/policy";
import { HIDDEN_BY_STAFF, SIGNED_OUT, staleSignIn, type Caller, type MarketplaceStore, type MarketResult } from "../marketplace/store";
import { MAX_CLIP_SECONDS, type ClipVideo } from "./mp4";

export const MAX_CLIP_BYTES = 50 * 1024 * 1024;
const MAX_TITLE = 80;
const MAX_CLIPS_PER_ACCOUNT = 20;
/** Counts every attempt, so failed and deleted uploads can't be repeated without end. */
const MAX_UPLOADS_PER_DAY = 10;
/** Everything stored together, which bounds what the bucket can cost. */
export const MAX_TOTAL_BYTES = 20 * 1024 ** 3;
const REPORT_PAGE = 200;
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

type NamedClip = ClipRow & { username: string | null };

/** Projects public fields without exposing the account ID or an unlisted name. */
function view(row: NamedClip) {
  return { id: row.id, title: row.title, owner: row.show_owner ? row.username : null, seconds: row.seconds,
    width: row.width, height: row.height, bytes: row.bytes, created_at: new Date(row.created_at).toISOString() };
}

/** A JSON success response from the Hub. */
const ok = (body: unknown): MarketResult => ({ status: 200, body });
/** A refusal safe to return to the caller. */
const fail = (status: number, error: string): MarketResult => ({ status, body: { error } });
export const NO_CLIP = fail(404, "This clip doesn't exist or was deleted.");
/** Identifies the particular delete request that an R2 acknowledgement can complete. */
export type ClipPurge = { id: string; token: string };
export type ClipResult = MarketResult & { next?: string };

export type ClipCall = Caller & (
  | { op: "reserve"; id: string; bytes: number; title: string; showOwner: boolean }
  | { op: "publish"; id: string; video: ClipVideo } | { op: "abandon"; id: string }
  | { op: "get"; id: string } | { op: "by-owner"; username: string } | { op: "mine" }
  | { op: "delete"; id: string } | { op: "report"; id: string; body: unknown }
  | { op: "reports"; after?: string } | { op: "remove"; id: string; body: unknown }
);

/** Uploaded clips, their reports and the files waiting to be deleted, in the Hub's SQLite. */
export class ClipStore {
  constructor(private readonly sql: SqlStorage, private readonly market: MarketplaceStore) {}

  /** Answers one request from the clip routes. */
  handle(call: ClipCall, now: number): ClipResult {
    switch (call.op) {
      case "reserve": return this.reserve(call, now);
      case "publish": return this.publish(call, now);
      case "abandon": return this.abandon(call.id, now);
      case "get": return this.get(call.id);
      case "by-owner": return this.byOwner(call.username);
      case "mine": return this.mine(call, now);
      case "delete": return this.delete(call, call.id, now);
      case "report": return this.report(call, call.id, call.body, now);
      case "reports": return this.reports(call, now);
      case "remove": return this.remove(call, call.id, call.body, now);
    }
  }

  /** The stored clip, including pending and withdrawn uploads. */
  private row(id: string): ClipRow | undefined {
    return this.sql.exec<ClipRow>("SELECT * FROM clips WHERE id = ?", id).toArray()[0];
  }

  /** Counts reservations matching a quota and its time window. */
  private count(where: string, ...args: SqlStorageValue[]): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM clips WHERE ${where}`, ...args).one().n;
  }

  /** Admits an upload and holds its space before any byte is stored. */
  private reserve(call: ClipCall & { op: "reserve" }, now: number): MarketResult {
    const session = this.market.writer(call, now);
    if ("status" in session) return session;
    const account = session.account;
    if (account.suspended) return fail(403, "Your account is suspended.");
    const title = call.title.trim();
    if (title && !visibleText(title)) return fail(422, "Keep your title to one line of ordinary text.");
    if (clip(title, MAX_TITLE) !== title) return fail(422, `Use a title of at most ${MAX_TITLE} characters.`);
    if (call.showOwner && account.username === null) return fail(409, "Choose a username before showing it on a clip.");
    if (this.count("account_id = ? AND created_at > ?", account.id, now - DAY_MS) >= MAX_UPLOADS_PER_DAY) {
      return fail(429, "You've reached the daily upload limit. Try again later.");
    }
    if (this.count("account_id = ? AND state != 'removed'", account.id) >= MAX_CLIPS_PER_ACCOUNT) {
      return fail(409, `You can keep ${MAX_CLIPS_PER_ACCOUNT} clips. Delete one first.`);
    }
    const stored = this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM clips WHERE purged = 0").one().n;
    if (stored + call.bytes > MAX_TOTAL_BYTES) return fail(503, "Clip storage is full right now. Try again later.");
    this.sql.exec("INSERT INTO clips (id, account_id, state, title, show_owner, bytes, created_at) VALUES (?, ?, 'uploading', ?, ?, ?, ?)",
      call.id, account.id, title, Number(call.showOwner), call.bytes, now);
    return ok({ id: call.id });
  }

  /** Makes a completely stored upload public, unless it was abandoned meanwhile. */
  private publish(call: ClipCall & { op: "publish" }, now: number): MarketResult {
    const { id, video } = call;
    const row = this.row(id);
    if (row?.state !== "uploading" || row.created_at <= now - UPLOAD_MS) return fail(409, "The upload expired. Try again.");
    const session = this.market.writer(call, now);
    if ("status" in session) return session;
    const account = session.account;
    if (account.id !== row.account_id || account.suspended) return fail(403, "This account cannot publish clips.");
    this.sql.exec("UPDATE clips SET state = 'public', seconds = ?, width = ?, height = ? WHERE id = ?",
      video.seconds, video.width, video.height, id);
    return ok(view({ ...row, ...video, username: account.username }));
  }

  /** Queue even a late R2 write after expiration, but preserve a publication whose RPC reply was lost. */
  private abandon(id: string, now: number): MarketResult {
    const token = crypto.randomUUID();
    const queued = this.sql.exec(`INSERT INTO clips (id, account_id, state, title, show_owner, bytes, created_at, purge_token)
      VALUES (?, '', 'removed', '', 0, 0, ?, ?) ON CONFLICT(id) DO UPDATE SET
        state = 'removed', title = '', purged = 0, purge_token = excluded.purge_token WHERE state != 'public'`, id, now, token);
    return ok({ purge: queued.rowsWritten ? { id, token } : null });
  }

  /** Withdraws a clip at once; its file is deleted afterwards and retried until that works. */
  private discard(id: string): void {
    this.sql.exec("UPDATE clips SET state = 'removed', title = '' WHERE id = ? AND state = 'public'", id);
  }

  /** A public clip and its current author, only while the account is active. */
  private visible(id: string) {
    return this.sql.exec<NamedClip>(`SELECT c.*, a.username FROM clips c JOIN accounts a ON a.id = c.account_id
      WHERE c.id = ? AND c.state = 'public' AND a.suspended = 0`, id).toArray()[0];
  }

  /** Resolves public metadata and playback against the same visibility decision. */
  private get(id: string): MarketResult {
    const row = this.visible(id);
    return row ? ok(view(row)) : NO_CLIP;
  }

  /** Lists only uploads explicitly attributed to the current handle. */
  private byOwner(username: string): MarketResult {
    const rows = this.sql.exec<NamedClip>(`SELECT c.*, a.username FROM clips c JOIN accounts a ON a.id = c.account_id
      WHERE a.username = ? COLLATE NOCASE AND a.suspended = 0 AND c.state = 'public' AND c.show_owner = 1
      ORDER BY c.created_at DESC, c.id DESC LIMIT ?`, username, MAX_CLIPS_PER_ACCOUNT).toArray();
    return ok({ clips: rows.map(view) });
  }

  /** Includes recent removal reasons for the uploader, without private staff notes. */
  private mine(caller: Caller, now: number): MarketResult {
    const session = this.market.session(caller, now);
    if (!session) return SIGNED_OUT;
    const rows = this.sql.exec<NamedClip>(`SELECT *, ? AS username FROM clips WHERE account_id = ? AND state = 'public'
      ORDER BY created_at DESC, id DESC LIMIT ?`, session.account.username, session.account.id, MAX_CLIPS_PER_ACCOUNT).toArray();
    const removals = this.sql.exec(`SELECT clip_id, reason, at FROM clip_removals WHERE account_id = ?
      ORDER BY at DESC, clip_id DESC LIMIT ?`, session.account.id, MAX_CLIPS_PER_ACCOUNT).toArray();
    return ok({ clips: rows.map(view), limit: MAX_CLIPS_PER_ACCOUNT, max_bytes: MAX_CLIP_BYTES,
      max_seconds: MAX_CLIP_SECONDS, ...(removals.length ? { removals } : {}) });
  }

  /** Deletes the caller's own clip; suspended accounts can still withdraw theirs. */
  private delete(caller: Caller, id: string, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    const row = this.row(id);
    if (row?.state !== "public" || row.account_id !== session.account.id) return NO_CLIP;
    this.discard(id);
    return ok({ deleted: true });
  }

  /** Files one report per account and clip; a second one replaces the first. */
  private report(caller: Caller, id: string, input: unknown, now: number): MarketResult {
    const session = this.market.writer(caller, now);
    if ("status" in session) return session;
    if (session.account.suspended) return fail(403, "Your account is suspended.");
    const target = this.visible(id);
    if (!target) return NO_CLIP;
    if (target.account_id === session.account.id) return fail(409, "This is your own clip.");
    const body = fieldsOf(input);
    if (typeof body.reason !== "string" || !REPORT_REASONS.includes(body.reason)) return fail(400, "Choose a reason.");
    const details = clip(trimmed(body.details), 1000);
    if (details && !visibleText(details)) return fail(422, "Use ordinary text for the report.");
    const reporter = session.account.id;
    const previous = this.sql.exec<{ reason: string; details: string }>(
      "SELECT reason, details FROM clip_reports WHERE clip_id = ? AND reporter = ?", id, reporter).toArray()[0];
    if (previous?.reason === body.reason && previous.details === details) return ok({ received: true });
    const recent = this.sql.exec<{ n: number }>(`SELECT
      (SELECT COUNT(*) FROM clip_reports WHERE reporter = ?1 AND at > ?2) +
      (SELECT COUNT(*) FROM clip_report_edits WHERE reporter = ?1 AND at > ?2) AS n`, reporter, now - DAY_MS).one().n;
    if (recent >= MAX_REPORTS_PER_DAY) return fail(429, "You've reached today's report limit. Try again tomorrow.");
    if (previous) this.sql.exec(`INSERT INTO clip_report_edits (reporter, at)
      SELECT reporter, at FROM clip_reports WHERE clip_id = ? AND reporter = ?`, id, reporter);
    this.sql.exec(`INSERT INTO clip_reports (clip_id, reporter, reason, details, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (clip_id, reporter) DO UPDATE SET reason = excluded.reason, details = excluded.details, at = excluded.at`,
      id, reporter, body.reason, details, now);
    return ok({ received: true });
  }

  /** A stable newest-first page, excluding complaints about the reader's own clips. */
  private reports(caller: Caller & { after?: string }, now: number): ClipResult {
    const staff = this.market.staff(caller, now, false);
    if ("status" in staff) return staff;
    const cursor = caller.after === undefined ? null : /^(\d{1,15})\.(\d{1,15})$/.exec(caller.after);
    if (caller.after !== undefined && !cursor) return fail(400, "Start again from the first page.");
    const rows = this.sql.exec<{ id: number; clip_id: string; title: string; uploader: string; reason: string; details: string; at: number }>(
      `SELECT r.id, r.clip_id, c.title, COALESCE(a.username, 'Cinnabar player') AS uploader, r.reason, r.details, r.at
       FROM clip_reports r JOIN clips c ON c.id = r.clip_id JOIN accounts a ON a.id = c.account_id
       WHERE c.state = 'public' AND c.account_id != ? AND (r.at, r.id) < (?, ?)
       ORDER BY r.at DESC, r.id DESC LIMIT ?`, staff.id, Number(cursor?.[1] ?? Number.MAX_SAFE_INTEGER),
      Number(cursor?.[2] ?? 0), REPORT_PAGE + 1).toArray();
    const last = rows[REPORT_PAGE - 1];
    const reports = rows.slice(0, REPORT_PAGE).map(({ id, at, ...row }) => ({ ...row, at: new Date(at).toISOString() }));
    return { ...ok({ reports }), ...(last && rows.length > REPORT_PAGE ? { next: `${last.at}.${last.id}` } : {}) };
  }

  /** Takes a clip down for good and records who did it and why. */
  private remove(caller: Caller, id: string, input: unknown, now: number): MarketResult {
    const staff = this.market.staff(caller, now, true);
    if ("status" in staff) return staff;
    const stale = staleSignIn(staff, "removing clips", now);
    if (stale) return stale;
    const row = this.row(id);
    if (row?.state !== "public") return NO_CLIP;
    const target = this.market.account(row.account_id);
    if (!target) return NO_CLIP;
    if (staff.id === target.id) return fail(403, "Use Delete for your own clip.");
    if (atLeast(target, "admin") && !atLeast(staff, "owner")) return fail(403, "Only owners can remove this clip.");
    const body = fieldsOf(input);
    const note = clip(trimmed(body.reason), 500);
    const reason = clip(trimmed(body.player_reason), 500) || HIDDEN_BY_STAFF;
    if ([...note].length < 5 || !visibleText(note)) return fail(400, "Give a staff reason of at least five characters.");
    if (!visibleText(reason)) return fail(422, "Use ordinary text for the player reason.");
    this.discard(id);
    // Older Workers return audit notes verbatim. Only the player-facing reason belongs there.
    this.sql.exec("INSERT INTO clip_removals (clip_id, account_id, at, reason, staff_note) VALUES (?, ?, ?, ?, ?)",
      id, target.id, now, reason, note);
    this.market.log(staff.id, "removed clip", id, reason, now);
    return ok({ removed: true });
  }

  /** Drain a bounded batch of expired complaints, retaining recent reports for the daily limit. */
  private expireReports(cutoff: number): void {
    const due = this.sql.exec<{ clip_id: string }>(`DELETE FROM clip_report_cleanup WHERE clip_id IN
      (SELECT clip_id FROM clip_report_cleanup WHERE at <= ? ORDER BY at LIMIT ?) RETURNING clip_id`, cutoff, PURGE_BATCH).toArray();
    if (!due.length) return;
    const ids = JSON.stringify(due.map(row => row.clip_id));
    // Start with the small queue even if SQLite estimates that a scan of the reports would be cheaper.
    this.sql.exec(`DELETE FROM clip_reports WHERE id IN (SELECT r.id FROM json_each(?) q CROSS JOIN clip_reports r
      WHERE r.clip_id = q.value AND r.at <= ? LIMIT ?)`, ids, cutoff, PURGE_BATCH);
    this.sql.exec(`INSERT INTO clip_report_cleanup SELECT r.clip_id, r.at FROM json_each(?) q CROSS JOIN clip_reports r
      WHERE r.id = (SELECT id FROM clip_reports WHERE clip_id = q.value ORDER BY at LIMIT 1)`, ids);
  }

  /** Withdraws abandoned uploads and names clips whose files must be deleted. */
  garbage(now: number): ClipPurge[] {
    this.sql.exec(`UPDATE clips SET state = 'removed', title = '' WHERE id IN (
      SELECT id FROM clips WHERE purged = 0 AND state = 'uploading' AND created_at <= ? LIMIT ?)`, now - UPLOAD_MS, PURGE_BATCH);
    this.sql.exec(`DELETE FROM clip_report_edits WHERE rowid IN
      (SELECT rowid FROM clip_report_edits WHERE at <= ? LIMIT ?)`, now - DAY_MS, PURGE_BATCH);
    this.expireReports(now - DAY_MS);
    this.sql.exec(`DELETE FROM clips WHERE id IN (SELECT id FROM clips WHERE purged = 1 AND created_at <= ? LIMIT ?)`,
      now - DAY_MS, PURGE_BATCH);
    return this.sql.exec<ClipPurge>(`SELECT id, purge_token AS token FROM clips
      WHERE purged = 0 AND state = 'removed' ORDER BY created_at LIMIT ?`, PURGE_BATCH).toArray();
  }

  /** Ignore a stale acknowledgement if a late write has since queued another delete. */
  purged(batch: ClipPurge[]): void {
    this.sql.exec(`UPDATE clips SET purged = 1 WHERE state = 'removed' AND (id, purge_token) IN
      (SELECT json_extract(value, '$.id'), json_extract(value, '$.token') FROM json_each(?))`, JSON.stringify(batch));
  }
}
