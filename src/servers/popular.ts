import schema from "../../schema/v1.json";
import { DAY_MS, MINUTE_MS } from "../history-snapshot";
import { sha256Base64Url } from "../marketplace/auth";

const MAX_PUBLIC = schema.$defs.ServersResponse.properties.popular.maxItems;
const DWELL_MS = 10 * MINUTE_MS;
const WINDOW = 7;
type Score = { server_id: string; score: number };
export type Dwell = { id: string; since: number; creditedDay?: number };

/** Scores the last seven complete UTC days, newest first, including zeros for missing days. */
export function rank(totals: Map<string, number[]>): Score[] {
  const scores: Score[] = [];
  for (const [server_id, days] of totals) {
    const median = days.toSorted((a, b) => a - b)[Math.floor(WINDOW / 2)]!;
    if (median < 10) continue;
    const score = days.reduce((sum, count, age) => sum + Math.min(count, 3 * median) * 0.8 ** age, 0);
    scores.push({ server_id, score });
  }
  return scores.sort((a, b) => b.score - a.score || a.server_id.localeCompare(b.server_id));
}

/** Keeps one short-lived account key per UTC day and only aggregate counts across days. */
export class Popular {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    const sql = this.sql = storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS server_settings (id INTEGER PRIMARY KEY CHECK (id = 1),
      popular_public_enabled INTEGER NOT NULL DEFAULT 0, shadow_until INTEGER NOT NULL)`);
    sql.exec("INSERT OR IGNORE INTO server_settings(id, shadow_until) VALUES (1, ?)", Date.now() + 14 * DAY_MS);
    sql.exec("CREATE TABLE IF NOT EXISTS server_day (day INTEGER PRIMARY KEY, salt TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS server_credits (digest TEXT NOT NULL, server_id TEXT NOT NULL, PRIMARY KEY (digest, server_id))");
    sql.exec(`CREATE TABLE IF NOT EXISTS server_daily (day INTEGER NOT NULL, server_id TEXT NOT NULL, total INTEGER NOT NULL,
      PRIMARY KEY (day, server_id))`);
    sql.exec("CREATE TABLE IF NOT EXISTS server_ranking (server_id TEXT PRIMARY KEY, score REAL NOT NULL)");
  }

  /** A day change discards the previous salt and deduplication rows before any new claim. */
  rollover(now: number): void {
    const day = Math.floor(now / DAY_MS);
    const sql = this.sql;
    const current = sql.exec<{ day: number }>("SELECT day FROM server_day").toArray()[0];
    if (current && current.day >= day) return;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM server_credits");
      sql.exec("DELETE FROM server_day");
      sql.exec("INSERT INTO server_day VALUES (?, ?)", day, crypto.randomUUID());
      sql.exec("DELETE FROM server_daily WHERE day < ?", day - 35);
      const days = new Map<string, number[]>();
      for (const row of sql.exec<{ day: number; server_id: string; total: number }>(
        "SELECT * FROM server_daily WHERE day >= ? AND day < ?", day - WINDOW, day)) {
        const counts = days.get(row.server_id) ?? Array<number>(WINDOW).fill(0);
        counts[day - row.day - 1] = row.total;
        days.set(row.server_id, counts);
      }
      sql.exec("DELETE FROM server_ranking");
      for (const row of rank(days)) sql.exec("INSERT INTO server_ranking VALUES (?, ?)", row.server_id, row.score);
    });
  }

  /** Resets the dwell threshold at midnight even for a socket that stays connected overnight. */
  due(play: Dwell, now: number): boolean {
    const day = Math.floor(now / DAY_MS);
    return play.creditedDay !== day && now - Math.max(play.since, day * DAY_MS) >= DWELL_MS;
  }

  /** Deduplicates across sockets atomically. A digest still in flight at rollover cannot enter the new day. */
  async credit(xuid: string, id: string, now: number): Promise<void> {
    this.rollover(now);
    const sql = this.sql, day = Math.floor(now / DAY_MS);
    const key = sql.exec<{ salt: string }>("SELECT salt FROM server_day WHERE day = ?", day).toArray()[0];
    if (!key) return;
    const digest = await sha256Base64Url(`${key.salt}:${xuid}`);
    this.storage.transactionSync(() => {
      const added = sql.exec(`INSERT OR IGNORE INTO server_credits
        SELECT ?, ? WHERE EXISTS (SELECT 1 FROM server_day WHERE day = ? AND salt = ?)
          AND (SELECT count(*) FROM server_credits WHERE digest = ?) < 3`, digest, id, day, key.salt, digest);
      if (added.rowsWritten) sql.exec(`INSERT INTO server_daily VALUES (?, ?, 1)
        ON CONFLICT(day, server_id) DO UPDATE SET total = total + 1`, day, id);
    });
  }

  /** Only an explicit owner decision enables publication after the observation period. */
  setEnabled(enabled: boolean): void {
    this.sql.exec("UPDATE server_settings SET popular_public_enabled = ? WHERE id = 1", Number(enabled));
  }

  /** Exposes the shadow deadline to the owner, independently of the publication switch. */
  settings() {
    const row = this.sql.exec<{ popular_public_enabled: number; shadow_until: number }>("SELECT * FROM server_settings").one();
    return { popular_public_enabled: !!row.popular_public_enabled, shadow_until: row.shadow_until };
  }

  /** Only reviewed, enabled entries contribute to the five-server publication floor. */
  preview(): string[] {
    return this.sql.exec<{ server_id: string }>(`SELECT server_id FROM server_ranking
      JOIN server_directory ON id = server_id WHERE enabled ORDER BY score DESC, server_id LIMIT ?`, MAX_PUBLIC)
      .toArray().map(row => row.server_id);
  }

  /** Public rankings contain no scores, account counts or disabled destinations. */
  publicIds(now: number): string[] {
    const settings = this.settings();
    if (!settings.popular_public_enabled || now < settings.shadow_until) return [];
    const ids = this.preview();
    return ids.length < 5 ? [] : ids;
  }
}
