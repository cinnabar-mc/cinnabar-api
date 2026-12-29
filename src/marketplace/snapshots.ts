import { publishRevocations, REVOCATIONS_KEY } from "./revocations";
import type { MarketplaceStore } from "./store";

export const CATALOGUE_KEY = "marketplace/catalogue-v1.json";
const PAGE_SIZE = 50;
const BATCH_SIZE = 16;
const JSON_HEADERS = { contentType: "application/json" };
type Projection = ReturnType<MarketplaceStore["projections"]>[number];
export type ListingSnapshot = NonNullable<Projection["snapshot"]>;

/** Both detail and update selection use the same version of a listing. */
export const listingKey = (slug: string) => `marketplace/listings-v1/${slug}.json`;
/** Page one selects one of two slots so staging a revision never overwrites the live pages. */
export const pageKey = (page: number, slot?: string) =>
  page === 1 ? CATALOGUE_KEY : `marketplace/pages-v1/${slot === "b" ? "b/" : ""}${page}.json`;

/** Retry withdrawals outside R2's per-key write interval. Ordinary edits can wait for cron. */
async function writeSnapshot(withdrawal: boolean, operation: () => Promise<unknown>): Promise<void> {
  try { await operation(); }
  catch (error) {
    if (!withdrawal) throw error;
    await scheduler.wait(1000);
    await operation();
  }
}

/** Waits for sibling writes before releasing the publisher to the next generation. */
async function settle(work: Promise<void>[]): Promise<void> {
  for (const result of await Promise.allSettled(work)) if (result.status === "rejected") throw result.reason;
}

/** Serializes publication without blocking other Hub traffic during R2 writes. */
export class MarketplaceSnapshots {
  private writing = Promise.resolve();

  constructor(private readonly market: MarketplaceStore, private readonly sql: SqlStorage,
    private readonly bucket: R2Bucket, private readonly signingKey: string | undefined) {}

  /** Cron renews revocations. A profile rename publishes its own attribution and honors pending withdrawals. */
  publish(reason: "edit" | "refresh" | "pull", attributionAccount?: string): Promise<void> {
    const work = this.writing.then(() => settle([
      this.listings(attributionAccount),
      ...(reason === "edit" ? [] : [this.revocations(reason === "pull")]),
    ]));
    this.writing = work.catch(() => {});
    return work;
  }

  /** A routine renewal failure leaves the last valid signature available until its original expiry. */
  private async revocations(pull: boolean): Promise<void> {
    try {
      const key = this.signingKey;
      if (!key) {
        if (pull) throw new Error("Missing marketplace signer.");
        return;
      }
      await writeSnapshot(pull, () => {
        const now = Date.now();
        return publishRevocations(this.bucket, key, this.market.revocations(now), now);
      });
    } catch (error) {
      if (pull) await writeSnapshot(true, () => this.bucket.delete(REVOCATIONS_KEY));
      throw error;
    }
  }

  /** Drain withdrawals first, then listing detail and finally the catalogue, until the requested work is done. */
  private async listings(attributionAccount?: string): Promise<void> {
    while (!attributionAccount || this.market.hasPendingAttribution(attributionAccount)) {
      const rows = this.sql.exec<{ slug: string; generation: number; withdrawal: number }>(
        `SELECT slug, generation, withdrawal FROM mod_snapshots WHERE generation > 0
          AND (? IS NULL OR withdrawal > 0 OR slug = '' OR slug IN (
            SELECT slug FROM mod_attribution_pending WHERE account_id = ? AND catalogue_pending = 0))
          ORDER BY withdrawal DESC, slug DESC LIMIT ?`, attributionAccount ?? null, attributionAccount ?? null, BATCH_SIZE).toArray();
      const first = rows[0];
      if (!first) {
        if (attributionAccount) throw new Error("Marketplace attribution is pending without queued snapshots.");
        return;
      }
      const withdrawal = !!first.withdrawal;
      try {
        if (!first.slug) {
          await writeSnapshot(withdrawal, () => this.catalogue());
          this.sql.exec(`UPDATE mod_snapshots
            SET catalogue_version = COALESCE(CAST(json_extract(summary, '$.version_id') AS INTEGER), 0)
            WHERE slug != '' AND catalogue_version IS NOT COALESCE(CAST(json_extract(summary, '$.version_id') AS INTEGER), 0)`);
          this.sql.exec("UPDATE mod_snapshots SET generation = 0, withdrawal = 0 WHERE slug = ''");
          continue;
        }
        const batch = rows.filter(row => row.slug && row.withdrawal === first.withdrawal);
        const projections = this.market.projections(batch.map(row => row.slug));
        await settle(projections.map(row => this.writeListing(row, withdrawal)));
        // An edit during the upload owns a newer generation and must stay queued.
        const done = batch.map((row, i) => ({ ...row, summary: projections[i]!.summary }));
        this.sql.exec(`UPDATE mod_snapshots SET generation = 0, withdrawal = 0, summary = json_extract(value, '$.summary')
          FROM json_each(?) WHERE slug = json_extract(value, '$.slug') AND generation = json_extract(value, '$.generation')`,
          JSON.stringify(done));
      } catch (error) {
        if (withdrawal) {
          this.sql.exec("UPDATE mod_snapshots SET generation = 1, withdrawal = 1 WHERE slug = ''");
          await writeSnapshot(true, () => this.bucket.delete(CATALOGUE_KEY));
        }
        throw error;
      }
    }
  }

  /** A failed withdrawal must retire stale details. A failed edit keeps the last published version. */
  private async writeListing({ slug, snapshot }: Projection, withdrawal: boolean): Promise<void> {
    const key = listingKey(slug);
    if (!snapshot) return writeSnapshot(true, () => this.bucket.delete(key));
    try {
      await writeSnapshot(withdrawal, () => this.bucket.put(key, JSON.stringify(snapshot), { httpMetadata: JSON_HEADERS }));
    } catch (error) {
      if (withdrawal) await writeSnapshot(true, () => this.bucket.delete(key));
      throw error;
    }
  }

  /** Publish the first page last so readers cannot follow links into a partially written catalogue. */
  private async catalogue(): Promise<void> {
    const rows = this.sql.exec<{ summary: string }>(`SELECT summary FROM mod_snapshots WHERE summary IS NOT NULL
      ORDER BY json_extract(summary, '$.reach'), json_extract(summary, '$.updated_at') DESC, slug`).toArray();
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const slot = pages > 1 && (await this.bucket.head(CATALOGUE_KEY))?.customMetadata?.slot !== "b" ? "b" : "a";
    const metadata = { generation: crypto.randomUUID(), pages: String(pages), slot };
    for (let page = pages; page > 0; page--) {
      const summaries = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(row => row.summary);
      await this.bucket.put(pageKey(page, slot), `[${summaries.join(",")}]`, { httpMetadata: JSON_HEADERS, customMetadata: metadata });
    }
  }
}
