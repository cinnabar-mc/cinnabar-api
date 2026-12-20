/**
 * Records which items each paid order delivered, so a refund or chargeback revokes exactly those items, and only where no
 * other delivered order still covers them. Runs inside the caller's storage transaction.
 */
export class ShopOrders {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS shop_orders (
      order_id TEXT PRIMARY KEY, xuid TEXT NOT NULL, item_ids TEXT NOT NULL, delivered INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS shop_orders_xuid ON shop_orders (xuid)");
  }

  /** Delivers a completed order's items, including again after a reversed chargeback; returns whether ownership changed. */
  deliver(orderId: string, xuid: string, items: string[], now: number): boolean {
    const previous = this.sql.exec<{ delivered: number }>("SELECT delivered FROM shop_orders WHERE order_id = ?", orderId).toArray()[0];
    if (previous?.delivered) return false;
    this.sql.exec(`INSERT INTO shop_orders (order_id, xuid, item_ids, delivered, updated_at) VALUES (?, ?, ?, 1, ?)
      ON CONFLICT (order_id) DO UPDATE SET xuid = excluded.xuid, item_ids = excluded.item_ids, delivered = 1, updated_at = excluded.updated_at`,
      orderId, xuid, JSON.stringify(items), now);
    for (const id of items) this.sql.exec("INSERT OR IGNORE INTO cosmetic_entitlements (xuid, item_id) VALUES (?, ?)", xuid, id);
    return true;
  }

  /** Withdraws a refunded or charged-back order; returns the account whose ownership changed, or null. */
  withdraw(orderId: string, now: number): string | null {
    const order = this.sql.exec<{ xuid: string; item_ids: string; delivered: number }>(
      "SELECT xuid, item_ids, delivered FROM shop_orders WHERE order_id = ?", orderId).toArray()[0];
    if (!order?.delivered) return null;
    this.sql.exec("UPDATE shop_orders SET delivered = 0, updated_at = ? WHERE order_id = ?", now, orderId);
    const kept = new Set(this.sql.exec<{ item_ids: string }>(
      "SELECT item_ids FROM shop_orders WHERE xuid = ? AND delivered = 1", order.xuid).toArray()
      .flatMap(row => JSON.parse(row.item_ids) as string[]));
    for (const id of JSON.parse(order.item_ids) as string[]) {
      if (!kept.has(id)) this.sql.exec("DELETE FROM cosmetic_entitlements WHERE xuid = ? AND item_id = ?", order.xuid, id);
    }
    return order.xuid;
  }
}
