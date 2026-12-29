export const LOGIN_REWARD_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
export type LoginReward = { item_id: string; starts_at: number; ends_at: number };

/** Persists one login window per item until an explicit administrative stop and one claim per authenticated account. */
export class LoginRewards {
  private readonly rewards: Map<string, LoginReward>;

  constructor(private readonly storage: DurableObjectStorage) {
    const sql = storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS cosmetic_login_rewards (
      item_id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS cosmetic_login_reward_claims (
      xuid TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (xuid, item_id)
    )`);
    storage.transactionSync(() => {
      if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cosmetic_entitlement_sources'").toArray().length) {
        sql.exec(`CREATE TABLE cosmetic_entitlement_sources (
          xuid TEXT NOT NULL, item_id TEXT NOT NULL, source_kind TEXT NOT NULL, source_ref TEXT NOT NULL,
          granted_at INTEGER, PRIMARY KEY (xuid, item_id, source_kind, source_ref)
        )`);
        sql.exec("CREATE INDEX cosmetic_campaign ON cosmetic_entitlement_sources(item_id, source_kind, source_ref)");
        // Historical claims cannot distinguish reward-only ownership from a pre-existing grant.
        sql.exec(`INSERT INTO cosmetic_entitlement_sources SELECT xuid, item_id, 'legacy', '', NULL FROM cosmetic_entitlements`);
        sql.exec(`CREATE TRIGGER grant_entitlement AFTER INSERT ON cosmetic_entitlement_sources
          BEGIN INSERT OR IGNORE INTO cosmetic_entitlements VALUES (NEW.xuid, NEW.item_id); END`);
        sql.exec(`CREATE TRIGGER revoke_entitlement AFTER DELETE ON cosmetic_entitlement_sources
          WHEN NOT EXISTS (SELECT 1 FROM cosmetic_entitlement_sources WHERE xuid = OLD.xuid AND item_id = OLD.item_id)
          BEGIN DELETE FROM cosmetic_entitlements WHERE xuid = OLD.xuid AND item_id = OLD.item_id; END`);
      }
      // Older Workers write ownership directly during rollback. Mirror only grants without a source.
      sql.exec(`CREATE TRIGGER IF NOT EXISTS legacy_entitlement_grant AFTER INSERT ON cosmetic_entitlements
        WHEN NOT EXISTS (SELECT 1 FROM cosmetic_entitlement_sources WHERE xuid = NEW.xuid AND item_id = NEW.item_id)
        BEGIN INSERT INTO cosmetic_entitlement_sources VALUES (NEW.xuid, NEW.item_id, 'legacy', '', NULL); END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS legacy_entitlement_revoke AFTER DELETE ON cosmetic_entitlements
        BEGIN DELETE FROM cosmetic_entitlement_sources WHERE xuid = OLD.xuid AND item_id = OLD.item_id; END`);
    });
    this.rewards = new Map(sql.exec<LoginReward>("SELECT item_id, starts_at, ends_at FROM cosmetic_login_rewards")
      .toArray().map((reward) => [reward.item_id, reward]));
  }

  /** Starts a seven-day window once; retries, redeploys and expired windows retain their original dates. */
  start(itemId: string, now: number): LoginReward {
    let reward = this.rewards.get(itemId);
    if (!reward) {
      reward = this.storage.sql.exec<LoginReward>(`INSERT INTO cosmetic_login_rewards (item_id, starts_at, ends_at)
        VALUES (?, ?, ?) RETURNING item_id, starts_at, ends_at`, itemId, now, now + LOGIN_REWARD_DURATION_MS).one();
      this.rewards.set(itemId, reward);
    }
    return { ...reward };
  }

  /** Only the last source ending removes ownership. A later start opens a fresh window. */
  stop(itemId: string): string[] {
    const sql = this.storage.sql;
    const revoked = this.storage.transactionSync(() => {
      const reward = sql.exec<{ starts_at: number }>(
        "DELETE FROM cosmetic_login_rewards WHERE item_id = ? RETURNING starts_at", itemId).toArray()[0];
      if (!reward) return [];
      const ref = String(reward.starts_at);
      const lost = sql.exec<{ xuid: string }>(`SELECT xuid FROM cosmetic_entitlement_sources AS grant_row
        WHERE item_id = ? AND source_kind = 'login_reward' AND source_ref = ?
        AND NOT EXISTS (SELECT 1 FROM cosmetic_entitlement_sources AS other
          WHERE other.xuid = grant_row.xuid AND other.item_id = grant_row.item_id
            AND (other.source_kind != 'login_reward' OR other.source_ref != ?))`, itemId, ref, ref).toArray();
      sql.exec("DELETE FROM cosmetic_entitlement_sources WHERE item_id = ? AND source_kind = 'login_reward' AND source_ref = ?", itemId, ref);
      sql.exec("DELETE FROM cosmetic_login_reward_claims WHERE item_id = ?", itemId);
      return lost.map(row => row.xuid);
    });
    this.rewards.delete(itemId);
    return revoked;
  }

  /** Claims eligible items within the caller's transaction; claimed items never bypass a later manual revocation. */
  claim(xuid: string, now: number): boolean {
    let changed = false;
    for (const reward of this.rewards.values()) {
      if (now < reward.starts_at || now >= reward.ends_at) continue;
      const claimed = this.storage.sql.exec<{ item_id: string }>(`INSERT OR IGNORE INTO cosmetic_login_reward_claims (xuid, item_id)
        VALUES (?, ?) RETURNING item_id`, xuid, reward.item_id).toArray();
      if (!claimed.length) continue;
      this.storage.sql.exec("INSERT INTO cosmetic_entitlement_sources VALUES (?, ?, 'login_reward', ?, ?)",
        xuid, reward.item_id, String(reward.starts_at), now);
      changed = true;
    }
    return changed;
  }
}
