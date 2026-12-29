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
/** The first page also identifies the current generation of all subsequent pages. */
export const pageKey = (page: number) => page === 1 ? CATALOGUE_KEY : `marketplace/pages-v1/${page}.json`;

/** Waits for sibling writes before releasing the publisher to the next generation. */
async function settle(work: Promise<void>[]): Promise<void> {
  for (const result of await Promise.allSettled(work)) if (result.status === "rejected") throw result.reason;
}

/** Serializes publication without blocking other Hub traffic during R2 writes. */
export class MarketplaceSnapshots {
  private writing = Promise.resolve();

  constructor(private readonly market: MarketplaceStore, private readonly sql: SqlStorage,
    private readonly bucket: R2Bucket, private readonly signingKey: string | undefined) {}

  /** Cron refreshes the signature even if no listing changed. Pull failures must retire stale evidence. */
  publish(reason: "edit" | "refresh" | "pull"): Promise<void> {
    const work = this.writing.then(() => settle([
      this.listings(),
      ...(reason === "edit" ? [] : [this.revocations(reason === "pull")]),
    ]));
    this.writing = work.catch(() => {});
    return work;
  }

  /** A routine renewal failure leaves the last valid signature available until its original expiry. */
  private async revocations(pull: boolean): Promise<void> {
    const now = Date.now();
    try {
      if (!this.signingKey) {
        if (pull) throw new Error("Missing marketplace signer.");
        return;
      }
      await publishRevocations(this.bucket, this.signingKey, this.market.revocations(now), now);
    } catch (error) {
      if (pull) await this.bucket.delete(REVOCATIONS_KEY);
      throw error;
    }
  }

  /** Only acknowledge unchanged rows. Concurrent edits keep their place in the durable queue. */
  private async listings(): Promise<void> {
    try {
      for (;;) {
        const batch = this.sql.exec<{ slug: string; generation: number }>(
          "SELECT slug, generation FROM mod_snapshots WHERE generation > 0 AND slug != '' ORDER BY slug LIMIT ?", BATCH_SIZE).toArray();
        if (!batch.length) break;
        const projections = this.market.projections(batch.map(row => row.slug));
        await settle(projections.map(({ slug, snapshot }) => this.writeListing(slug, snapshot)));
        const done = batch.map((row, i) => ({ ...row, summary: projections[i]!.summary }));
        this.sql.exec(`UPDATE mod_snapshots SET generation = 0, summary = json_extract(value, '$.summary')
          FROM json_each(?) WHERE slug = json_extract(value, '$.slug') AND generation = json_extract(value, '$.generation')`,
          JSON.stringify(done));
      }
      if (!this.sql.exec("SELECT 1 FROM mod_snapshots WHERE slug = '' AND generation > 0").toArray().length) return;
      await this.catalogue();
      this.sql.exec("UPDATE mod_snapshots SET generation = 0 WHERE slug = ''");
    } catch (error) {
      this.sql.exec("UPDATE mod_snapshots SET generation = 1 WHERE slug = ''");
      await this.bucket.delete(CATALOGUE_KEY);
      throw error;
    }
  }

  /** Hidden and suspended listings have no snapshot. Never leave a failed replacement public. */
  private async writeListing(slug: string, snapshot: Projection["snapshot"]): Promise<void> {
    const key = listingKey(slug);
    if (!snapshot) return this.bucket.delete(key);
    try {
      await this.bucket.put(key, JSON.stringify(snapshot), { httpMetadata: JSON_HEADERS });
    } catch (error) {
      await this.bucket.delete(key);
      throw error;
    }
  }

  /** Publish the first page last so readers cannot follow links into a partially written catalogue. */
  private async catalogue(): Promise<void> {
    const rows = this.sql.exec<{ summary: string }>(`SELECT summary FROM mod_snapshots WHERE summary IS NOT NULL
      ORDER BY json_extract(summary, '$.reach'), json_extract(summary, '$.updated_at') DESC, slug`).toArray();
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const metadata = { generation: crypto.randomUUID(), pages: String(pages) };
    for (let page = pages; page > 0; page--) {
      const summaries = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(row => row.summary);
      await this.bucket.put(pageKey(page), `[${summaries.join(",")}]`, { httpMetadata: JSON_HEADERS, customMetadata: metadata });
    }
  }
}
