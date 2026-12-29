import { Popular, rank } from "../src/servers/popular";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { DAY_MS } from "../src/history-snapshot";
import { hub } from "./helpers";

it("deduplicates simultaneous devices, caps three servers per day and destroys yesterday's keys and digests", async () => {
  await runInDurableObject(hub(), async (_, state) => {
    const stats = new Popular(state.storage);
    const sql = state.storage.sql;
    const now = 40 * DAY_MS;
    await Promise.all(["a", "b", "c", "a", "d"].map(server => stats.credit("123456789", server, now)));
    expect(sql.exec("SELECT total FROM server_daily").toArray()).toEqual(Array(3).fill({ total: 1 }));
    const key = sql.exec("SELECT salt FROM server_day").one().salt;
    const digest = sql.exec("SELECT DISTINCT digest FROM server_credits").one().digest;
    expect(digest).not.toBe("123456789");
    stats.rollover(now + DAY_MS);
    expect(sql.exec("SELECT * FROM server_credits").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM server_day WHERE salt = ?", key).toArray()).toEqual([]);
    await stats.credit("123456789", "a", now + DAY_MS);
    expect(sql.exec("SELECT digest FROM server_credits").one().digest).not.toEqual(digest);
    stats.rollover(now + 36 * DAY_MS);
    expect(sql.exec("SELECT DISTINCT day FROM server_daily").toArray()).toEqual([{ day: 41 }]);
  });
});

it("ranks seven closed days with four qualifying days, recency decay and a three-median spike cap", () => {
  const data = {
    sparse: [100, 100, 100, 9, 9, 9, 9], spike: [1000, 10, 10, 10, 10, 10, 10],
    steady: [16, 16, 16, 16, 16, 16, 16], late: [21, 21, 21, 21, 0, 0, 0], early: [0, 0, 0, 21, 21, 21, 21],
  };
  const ranked = rank(new Map(Object.entries(data)));
  expect(ranked.map(entry => entry.server_id)).toEqual(["steady", "late", "spike", "early"]);
  expect(ranked[2]!.score).toBeCloseTo(59.51424, 5);
  expect(ranked[3]!.score).toBeCloseTo(ranked[1]!.score * 0.8 ** 3, 5);
});

it("keeps shadow rankings private until enabled and five enabled servers qualify, returning at most eight", async () => {
  await runInDurableObject(hub(), (_, state) => {
    const stats = new Popular(state.storage);
    const sql = state.storage.sql;
    const now = Date.now() + 15 * DAY_MS, day = Math.floor(now / DAY_MS);
    for (let i = 0; i < 10; i++) {
      sql.exec(`INSERT INTO server_directory (id, name, summary, join_host, join_port, match_hosts, match_suffixes, experience_ids, enabled, created_at, updated_at)
        VALUES (?, 'Name', 'Test', 'play.example.org', 19132, '[]', '[]', '[]', ?, 0, 0)`, "s" + i, Number(i < 4));
      for (let age = 1; age <= 4; age++) sql.exec("INSERT INTO server_daily VALUES (?, ?, ?)", day - age, "s" + i, i + 10);
    }
    stats.rollover(now);
    expect(stats.publicIds(now)).toEqual([]);
    stats.setEnabled(true);
    expect(stats.publicIds(now)).toEqual([]);
    sql.exec("UPDATE server_directory SET enabled = 1");
    expect(stats.publicIds(Date.now())).toEqual([]);
    expect(stats.publicIds(now)).toEqual(["s9", "s8", "s7", "s6", "s5", "s4", "s3", "s2"]);
    stats.setEnabled(false);
    expect(stats.publicIds(now)).toEqual([]);
  });
});
