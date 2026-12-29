import { MINUTE_MS } from "./history-snapshot";
import { sha256Base64Url } from "./marketplace/auth";
import { managesStaff, type Actor } from "./marketplace/policy";
import type { Caller, MarketplaceStore, MarketResult } from "./marketplace/store";
import { imageType, sha256 } from "./marketplace/uploads";
import { isStory, News } from "./news/store";
import { validatorFor } from "./protocol";
import { Directory, isPlacement, isServer } from "./servers/directory";

export type Feed = "news" | "servers";
type Section = Feed | "placements" | "popular";
export type EditorialCall = Caller & (
  | { action: "list"; section: Section }
  | { action: "save"; section: Section; body: unknown }
  | { action: "delete"; section: "news" | "placements"; id: string }
  | { action: "upload-auth"; section: "servers" }
  | { action: "upload"; section: "servers"; bytes: Uint8Array }
);
const EDITORIAL_SIGN_IN_MS = 10 * MINUTE_MS;
const placementActions = { save: "save placements", delete: "delete placements" };
const settings = validatorFor("PopularSettings");
const idSchema = validatorFor("EditorialId");

/** Public feed keys never address private Hub state. */
export const snapshotKey = (feed: Feed) => `editorial/${feed}.json`;
/** All artwork shares the digest namespace across listings. */
export const imageKey = (hash: string) => `editorial/images/${hash}`;

/** Returns an HTTP-shaped staff response without any marketplace side effects. */
function error(status: number, message: string): MarketResult {
  return { status, body: { error: message } };
}

/** Commits edits, their audit record and a durable publication request together. */
export class Editorial {
  readonly directory: Directory;
  private readonly news: News;
  private readonly sql: SqlStorage;
  private readonly publishing: Record<Feed, Promise<void>> = { news: Promise.resolve(), servers: Promise.resolve() };

  constructor(private readonly storage: DurableObjectStorage, private readonly bucket: R2Bucket,
    private readonly market: MarketplaceStore, private readonly notify: (revision: number) => void) {
    const sql = this.sql = storage.sql;
    this.directory = new Directory(storage);
    this.news = new News(sql);
    sql.exec("CREATE TABLE IF NOT EXISTS server_images (sha256 TEXT PRIMARY KEY)");
    sql.exec(`CREATE TABLE IF NOT EXISTS editorial_publication (
      feed TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER DEFAULT 0, fingerprint TEXT
    )`);
    sql.exec("INSERT OR IGNORE INTO editorial_publication(feed) VALUES ('servers'), ('news')");
  }

  /** Uses the marketplace's resolved role, suspension, expiry and session-bound CSRF token. */
  private authorize(call: EditorialCall, now: number): Actor | MarketResult {
    const { account, csrf } = this.market.me(call, now).body as { account: Actor | null; csrf?: string };
    if (!account) return error(401, "Sign in first.");
    if (!managesStaff(account) || ((call.section === "placements" || call.section === "popular") && account.role !== "owner"))
      return error(403, "Insufficient role.");
    if (call.action !== "list") {
      if (!call.csrf || call.csrf !== csrf) return error(403, "Refresh the page and try again.");
      if (!call.session || !this.sql.exec("SELECT 1 FROM web_sessions WHERE id_hash = ? AND created_at > ?",
        call.session, now - EDITORIAL_SIGN_IN_MS).toArray().length) return error(401, "Sign in again before editing.");
    }
    return account;
  }

  /** The general staff log includes admin-visible entries, but placement activity is owner-only. */
  visibleAudit(caller: Caller, body: unknown, now: number) {
    const entries = body as { action: string }[];
    const visible = entries.filter(row => row.action !== placementActions.save && row.action !== placementActions.delete);
    if (visible.length === entries.length) return entries;
    const actor = this.authorize({ ...caller, action: "list", section: "placements" }, now);
    return "status" in actor ? visible : entries;
  }

  /** Staff lists include scheduled records before they appear in public snapshots. */
  private list(section: Section): MarketResult {
    const popular = this.directory.popular;
    switch (section) {
      case "news": return { status: 200, body: this.news.list() };
      case "servers": return { status: 200, body: { servers: this.directory.list() } };
      case "placements": return { status: 200, body: { placements: this.directory.schedules() } };
      case "popular": return { status: 200, body: { ...popular.settings(), preview: popular.preview() } };
    }
  }

  /** Marks editorial audit records as restricted to admins and owners. */
  private audit(actor: Actor, action: string, target: string, now: number): void {
    this.sql.exec("INSERT INTO staff_audit (at, actor, action, target, note, owner_only) VALUES (?, ?, ?, ?, '', 1)",
      now, actor.id, action, target);
  }

  /** Only staff-uploaded, successfully stored digests can be referenced by a listing. */
  private async upload(actor: Actor, bytes: Uint8Array): Promise<MarketResult> {
    let contentType: string;
    try { contentType = imageType(bytes); } catch { return error(400, "Expected PNG, JPEG or WebP up to 1 MiB."); }
    const hash = await sha256(bytes);
    await this.bucket.put(imageKey(hash), bytes, { httpMetadata: { contentType } });
    this.storage.transactionSync(() => {
      this.sql.exec("INSERT OR IGNORE INTO server_images VALUES (?)", hash);
      this.audit(actor, "uploaded server artwork", hash, Date.now());
    });
    return { status: 200, body: { sha256: hash } };
  }

  /** Returns the audited target ID, or null if validation failed before any change. */
  private save(section: Section, body: unknown, now: number): string | null {
    switch (section) {
      case "news":
        if (!isStory(body)) return null;
        this.news.save(body);
        return body.id;
      case "servers":
        if (!isServer(body)) return null;
        for (const hash of [body.icon, body.banner]) {
          if (hash && !this.sql.exec("SELECT 1 FROM server_images WHERE sha256 = ?", hash).toArray().length) return null;
        }
        this.directory.save(body, now);
        return body.id;
      case "placements":
        return isPlacement(body) && this.directory.place(body) ? body.server_id : null;
      case "popular": {
        if (!settings.validate(body).valid) return null;
        const enabled = (body as { popular_public_enabled: boolean }).popular_public_enabled;
        this.directory.popular.setEnabled(enabled);
        return enabled ? "enabled" : "disabled";
      }
    }
  }

  /** A failed upload of a committed feed stays due for the next cron invocation. */
  async handle(call: EditorialCall): Promise<MarketResult> {
    const now = Date.now(), actor = this.authorize(call, now);
    if ("status" in actor) return actor;
    if (call.action === "list") return this.list(call.section);
    if (call.action === "upload-auth") return { status: 200, body: {} };
    if (call.action === "upload") return this.upload(actor, call.bytes);
    const feed = call.section === "news" ? "news" : "servers";
    const result = this.storage.transactionSync(() => {
      let target: string;
      if (call.action === "delete") {
        if (!idSchema.validate(call.id).valid) return error(400, "Invalid identifier.");
        if (!(call.section === "news" ? this.news.remove(call.id) : this.directory.unplace(call.id))) return error(404, "Not found.");
        target = call.id;
      } else {
        const id = this.save(call.section, call.body, now);
        if (!id) return error(400, "Invalid editorial record.");
        target = id;
      }
      const action = call.section === "placements" ? placementActions[call.action] : `${call.action} ${call.section}`;
      this.audit(actor, action, target, now);
      this.sql.exec("UPDATE editorial_publication SET generation = generation + 1, next_at = 0 WHERE feed = ?", feed);
      return { status: 200, body: { id: target } };
    });
    if (result.status === 200) {
      try { await this.publish(feed); }
      catch { return error(503, "Saved. Publication is pending and will retry automatically."); }
    }
    return result;
  }

  /** Orders R2 writes per feed while letting sockets and the other feed progress independently. */
  publish(feed: Feed): Promise<void> {
    const work = this.publishing[feed].then(() => this.update(feed, Date.now()));
    this.publishing[feed] = work.catch(() => {});
    return work;
  }

  /** An edit received during a write leaves the newer generation due, even if it reverts the edit. */
  private async update(feed: Feed, now: number): Promise<void> {
    const row = this.sql.exec<{ generation: number; fingerprint: string | null }>(
      "SELECT generation, fingerprint FROM editorial_publication WHERE feed = ? AND next_at <= ?", feed, now).toArray()[0];
    if (!row) return;
    const servers = feed === "servers";
    const { data, next } = servers
      ? { data: this.directory.snapshot(now), next: this.directory.nextChange(now) }
      : this.news.snapshot(now);
    const fingerprint = await sha256Base64Url(JSON.stringify(data));
    let revision: number | undefined;
    if (fingerprint !== row.fingerprint) {
      // Reserve the revision before R2. Until success, neither the old fingerprint nor its revision is safe to reuse.
      revision = this.sql.exec<{ revision: number }>(`UPDATE editorial_publication
        SET revision = revision + 1, fingerprint = NULL, next_at = 0
        WHERE feed = ? AND generation = ? RETURNING revision`, feed, row.generation).toArray()[0]?.revision;
      if (revision === undefined) return;
      const body = JSON.stringify(servers ? { revision, ...data } : data);
      await this.bucket.put(snapshotKey(feed), body, { httpMetadata: { contentType: "application/json" } });
    }
    this.sql.exec(`UPDATE editorial_publication SET next_at = ?, fingerprint = ?
      WHERE feed = ? AND generation = ?`, next, fingerprint, feed, row.generation);
    if (servers && revision !== undefined) this.notify(revision);
  }
}
