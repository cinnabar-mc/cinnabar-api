import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import schemaJson from "../schema/v1.json";
import { validatorFor } from "../src/protocol";
import { MAX_SETUPS_PER_ACCOUNT, MAX_SETUP_BYTES, SETUP_WRITES_MAX, SETUP_WRITE_WINDOW_MS, Setups, admitSetup, type SetupDocument } from "../src/setups";
import { catalog } from "../src/cosmetics";
import { connect, hub, installFakeIssuer, login, type Client } from "./helpers";

/** Checks an actual public response against its definition and the top-level contract. */
function conforms(def: string, value: unknown): void {
  expect(validatorFor(def).validate(value).valid).toBe(true);
  expect(schemaJson.anyOf).toContainEqual({ $ref: "#/$defs/" + def });
}
const pack = { id: "058728db-7a88-3a63-af82-7174a02a2e35", name: "Faithful", version: "1.2.3" };
const full = {
  schema: 1, name: "Bridging",
  packs: [pack],
  mods: [{ name: "Example HUD", version: "1.0.0", slug: "example-hud" }],
  hud: { schema: 4, values: { gui_scale: 2 }, gui_scale: -1 },
  video: { schema: 4, values: { gfx_fov: 90 }, summary: [{ label: "FOV", value: "90" }] },
  controls: { schema: 4, values: { sensitivity: 60 }, keys: { "key.jump": 44, "gamepad:key.jump": 512 } },
} satisfies SetupDocument;
let account = 2535400000300000;
/** Allocates a distinct signed Xbox identity for each test. */
const nextAccount = () => String(account++);
/** Sends one setup request and waits for its schema-checked reply. */
async function request(client: Client, message: object, id = 1) {
  client.send({ id, ...message });
  return client.next();
}
/** Reads a public setup route without credentials. */
const get = (path: string) => exports.default.fetch(`https://api.test/v1/setups${path}`);

beforeAll(installFakeIssuer);

describe("published setups", () => {
  it("publishes, serves, updates and deletes over the authenticated connection", async () => {
    const xuid = nextAccount();
    const { client } = await login({ xuid, xname: "Creator" });
    const document = { ...full, owner: "fake", creator: "Other", xuid, description: "private", tags: ["private"] };
    expect(validatorFor("ClientMessage").validate({ type: "setup_save", id: 7, document }).valid).toBe(true);
    const saved = await request(client, { type: "setup_save", document }, 7);
    expect(saved).toMatchObject({ type: "setup_result", id: 7, ok: true, setups: [{ name: "Bridging", parts: ["packs", "mods", "hud", "video", "controls"] }] });
    const response = await get(`/${saved.saved}`);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=30");
    const body = await response.json() as { owner: string };
    conforms("SetupResponse", body);
    expect(body).toMatchObject({ id: saved.saved, creator: "Creator", document: full });
    expect(body).toHaveProperty("document", full);
    expect(JSON.stringify(body)).not.toContain(xuid);
    const authenticated = await exports.default.fetch(`https://api.test/v1/setups/${saved.saved}?ignored=1`, {
      headers: { Origin: "https://site.test", Authorization: "Bearer unused", Cookie: "__Host-cinnabar_session=unused" },
    });
    expect(authenticated.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(authenticated.headers.has("Access-Control-Allow-Credentials")).toBe(false);
    expect(await authenticated.json()).toEqual(body);
    const listing = await get(`?owner=${body.owner}`);
    expect(listing.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(listing.headers.get("Cache-Control")).toBe("public, max-age=30");
    const list = await listing.json();
    conforms("SetupListResponse", list);
    expect(list).toEqual({ setups: saved.setups });

    const updated = await request(client, { type: "setup_save", setup_id: saved.saved, document: { schema: 1, name: "Renamed" } });
    expect(updated).toMatchObject({ ok: true, saved: saved.saved, setups: [{ name: "Renamed", parts: [] }] });
    expect(updated.setups).toHaveLength(1);
    expect(await request(client, { type: "setup_delete", setup_id: saved.saved })).toMatchObject({ ok: true, setups: [] });
    expect(await request(client, { type: "setup_delete", setup_id: saved.saved })).toMatchObject({ ok: false, error: "not_found" });
    expect(await request(client, { type: "setup_list" })).toMatchObject({ ok: true, setups: [] });
    expect(await hub().setup(saved.saved as string)).toBeNull();
    client.close();
  });

  it("requires game authentication and offers no cookie-authenticated HTTP writes", async () => {
    const client = await connect();
    expect(await request(client, { type: "setup_save", document: full })).toEqual({ type: "error", code: "unauthorized" });
    expect((await client.closed).code).toBe(4401);
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await exports.default.fetch("https://api.test/v1/setups/AAAAAAAAAAAA", {
        method, headers: { Origin: "https://site.test", Cookie: "__Host-cinnabar_session=unused", "X-Cinnabar-CSRF": "unused" },
      });
      expect(response.status).toBe(404);
    }
  });

  it("hides suspended publishers on both reads and still lets them take down a setup", async () => {
    const xuid = nextAccount();
    const { client } = await login({ xuid });
    const { saved } = await request(client, { type: "setup_save", document: full });
    const { owner } = (await hub().setup(saved as string))!;
    await runInDurableObject(hub(), (_, { storage: { sql } }) => {
      sql.exec("INSERT INTO accounts (id, email, created_at, suspended) VALUES ('linked', 'private@example.test', 0, 1)");
      sql.exec("INSERT INTO xbox_links VALUES (?, 'linked', 'Private', 0)", xuid);
    });
    expect(await hub().setup(saved as string)).toBeNull();
    expect(await hub().ownerSetups(owner)).toEqual([]);
    for (const setup_id of [undefined, saved]) {
      expect(await request(client, { type: "setup_save", setup_id, document: full })).toMatchObject({ ok: false, error: "invalid" });
    }
    expect(await request(client, { type: "setup_list" })).toMatchObject({ setups: [{ id: saved }] });
    expect(await request(client, { type: "setup_delete", setup_id: saved })).toMatchObject({ ok: true, setups: [] });
    client.close();
  });

  it("never lets one account change or delete another's setup", async () => {
    const owner = (await login({ xuid: nextAccount() })).client, other = (await login({ xuid: nextAccount() })).client;
    const id = (await request(owner, { type: "setup_save", document: full })).saved;
    expect(await request(other, { type: "setup_save", setup_id: id, document: { schema: 1, name: "Taken" } })).toMatchObject({ ok: false, error: "not_found" });
    expect(await request(other, { type: "setup_delete", setup_id: id })).toMatchObject({ ok: false, error: "not_found" });
    expect(await request(owner, { type: "setup_list" })).toMatchObject({ setups: [{ id, name: "Bridging" }] });
    owner.close(); other.close();
  });

  it("answers an unusable document without closing the connection", async () => {
    const { client } = await login({ xuid: nextAccount() });
    for (const document of [{ schema: 2, name: "Future" }, null, [], "bad"]) {
      const message = { type: "setup_save", id: 1, document };
      expect(validatorFor("SetupSave").validate(message).valid).toBe(false);
      expect(await request(client, message)).toMatchObject({ ok: false, error: "invalid" });
    }
    expect(await request(client, { type: "setup_list" })).toMatchObject({ ok: true, setups: [] });
    client.close();
  });

  it("lists only cosmetics the publisher may wear and names them for visitors", async () => {
    const free = catalog.items.find((item) => item.free)!, locked = catalog.items.find((item) => !item.free);
    const { client } = await login({ xuid: nextAccount() });
    const saved = await request(client, { type: "setup_save", document: { schema: 1, name: "Look", cosmetics: { [free.slot]: free.id } } });
    expect(await (await get(`/${saved.saved}`)).json()).toMatchObject({ document: { cosmetics: { [free.slot]: free.id } }, cosmetic_names: { [free.id]: free.display_name } });
    if (locked) {
      expect(await request(client, { type: "setup_save", document: { schema: 1, name: "Look", cosmetics: { [locked.slot]: locked.id } } })).toMatchObject({ ok: false, error: "invalid" });
    }
    client.close();
  });

  it("follows a publisher's gamertag", async () => {
    const xuid = nextAccount();
    const { client } = await login({ xuid, xname: "Before" });
    const { saved } = await request(client, { type: "setup_save", document: full });
    (await login({ xuid, xname: "After" })).client.close();
    await request(client, { type: "setup_save", document: full, setup_id: saved });
    client.close();
    expect(await hub().setup(saved as string)).toMatchObject({ creator: "After" });
  });

  it("answers unknown setups and owners", async () => {
    for (const path of ["/AAAAAAAAAAAA", "/nope", "/../x"]) expect((await get(path)).status).toBe(404);
    for (const path of ["", "?owner=", "?owner=1"]) expect((await get(path)).status).toBe(400);
    const invalid = await get("?owner=bad");
    expect(invalid.headers.get("Cache-Control")).toBe("no-store");
    conforms("SetupReadError", await invalid.json());
    const missing = await get("/AAAAAAAAAAAA");
    expect(missing.headers.get("Cache-Control")).toBe("public, max-age=10");
    conforms("SetupReadError", await missing.json());
    expect(await (await get("?owner=AAAAAAAAAAAAAAAA")).json()).toEqual({ setups: [] });
  });
});

describe("setup limits", () => {
  it("keeps migrations independent and expires a deleted publisher without resetting their budget", async () => {
    await runInDurableObject(hub(), (_, { storage }) => {
      const sql = storage.sql, xuid = nextAccount(), now = 1_000_000;
      const versions = sql.exec("SELECT * FROM market_schema").toArray();
      const store = new Setups(sql);
      const document = admitSetup(full)!;
      expect(store.save(xuid, "Player", document, now, "AAAAAAAAAAAA")).toEqual({ error: "not_found" });
      expect(sql.exec("SELECT * FROM setup_owners WHERE xuid = ?", xuid).toArray()).toEqual([]);
      for (let i = 0; i < SETUP_WRITES_MAX; i++) {
        const result = store.save(xuid, "Player", document, now);
        if ("error" in result) throw new Error(result.error);
        const reopened = new Setups(sql);
        expect(reopened.find(result.saved)?.creator).toBe("Player");
        expect(reopened.remove(xuid, result.saved)).toBeNull();
      }
      store.rename(xuid, "Changed");
      expect(sql.exec("SELECT creator FROM setup_owners WHERE xuid = ?", xuid).one()).toEqual({ creator: "" });
      expect(store.save(xuid, "Player", document, now)).toEqual({ error: "rate_limited" });
      expect(store.expire(now)).toBe(now + SETUP_WRITE_WINDOW_MS);
      store.expire(now + SETUP_WRITE_WINDOW_MS);
      expect(sql.exec("SELECT * FROM setup_owners WHERE xuid = ?", xuid).toArray()).toEqual([]);
      expect(sql.exec("SELECT * FROM market_schema").toArray()).toEqual(versions);
    });
  });

  it("retries random owner and setup id collisions without replacing another publisher", async () => {
    await runInDurableObject(hub(), (_, { storage }) => {
      const store = new Setups(storage.sql), document = admitSetup(full)!;
      const random = vi.spyOn(crypto, "getRandomValues");
      try {
        for (const byte of [1, 1, 1, 2, 1, 2]) random.mockImplementationOnce(buffer => (buffer as Uint8Array).fill(byte) as typeof buffer);
        const first = store.save(nextAccount(), "First", document, 1);
        const second = store.save(nextAccount(), "Second", document, 1);
        if ("error" in first || "error" in second) throw new Error("Expected two setups");
        expect(store.find(first.saved)?.creator).toBe("First");
        expect(store.find(second.saved)?.creator).toBe("Second");
        expect(store.find(first.saved)?.owner).not.toBe(store.find(second.saved)?.owner);
      } finally { random.mockRestore(); }
    });
  });

  it("rolls back the publisher and its counter if the setup insert fails", async () => {
    await runInDurableObject(hub(), (_, { storage }) => {
      const store = new Setups(storage.sql), xuid = nextAccount();
      storage.sql.exec("CREATE TRIGGER fail_setup BEFORE INSERT ON setups BEGIN SELECT RAISE(ABORT, 'write failed'); END");
      try {
        expect(() => storage.transactionSync(() => store.save(xuid, "Player", full, 1))).toThrow("write failed");
        expect(storage.sql.exec("SELECT * FROM setup_owners WHERE xuid = ?", xuid).toArray()).toEqual([]);
      } finally { storage.sql.exec("DROP TRIGGER fail_setup"); }
    });
  });

  it("bounds each account's setups and writes, and recovers when the window passes", async () => {
    await runInDurableObject(hub(), (_, state) => {
      const setups = new Setups(state.storage.sql), xuid = nextAccount(), document = full;
      const now = 1_000_000;
      const ids: string[] = [];
      for (let i = 0; i < MAX_SETUPS_PER_ACCOUNT; i++) {
        const result = setups.save(xuid, "A", document, now + (i < SETUP_WRITES_MAX ? 0 : SETUP_WRITE_WINDOW_MS));
        expect(result).toHaveProperty("saved");
        ids.push((result as { saved: string }).saved);
      }
      const later = now + 3 * SETUP_WRITE_WINDOW_MS;
      expect(setups.save(xuid, "A", document, later)).toEqual({ error: "limit" });
      for (let i = 1; i < SETUP_WRITES_MAX; i++) expect(setups.save(xuid, "A", document, later, ids[0])).toEqual({ saved: ids[0] });
      expect(setups.save(xuid, "A", document, later + 1, ids[0])).toEqual({ error: "rate_limited" });
      expect(setups.save(xuid, "A", document, later + SETUP_WRITE_WINDOW_MS, ids[0])).toEqual({ saved: ids[0] });
      expect(setups.byXuid(xuid)).toHaveLength(MAX_SETUPS_PER_ACCOUNT);
    });
  });
});

describe("untrusted documents", () => {
  it("stores only declared fields at every level", () => {
    const leaky = {
      ...full, xuid: "2535400000000001", packs: [{ ...pack, path: "C:/Users/someone/pack" }],
      mods: [{ ...full.mods[0], file: "x.wasm" }],
      video: { ...full.video, server: "play.example.test", summary: [{ ...full.video.summary[0], extra: 1 }] },
    };
    expect(admitSetup(leaky)).toEqual(full);
  });

  it.each([
    [null], [[]], ["x"], [{}], [{ schema: 1 }], [{ schema: 1, name: "" }], [{ schema: 1, name: "  " }], [{ schema: 1, name: "a\nb" }],
    [{ schema: 1, name: "x".repeat(49) }], [{ schema: 1, name: "\ud800" }], [{ schema: "1", name: "x" }],
    [{ schema: 1, name: "x", packs: Array(33).fill(pack) }], [{ schema: 1, name: "x", packs: [{ ...pack, id: "../x" }] }],
    [{ schema: 1, name: "x", mods: [{ name: "x", slug: "../../x" }] }],
    [{ schema: 1, name: "x", video: { schema: 4, values: { gamma: "bright" } } }], [{ schema: 1, name: "x", video: { schema: 4, values: { "a b": 1 } } }],
    [{ schema: 1, name: "x", controls: { schema: 4, values: {}, keys: { a: 70000 } } }],
  ])("refuses %j", (value) => expect(admitSetup(value)).toBeNull());

  it.each(["\u2800", "\u200d", "a\u202eb", "a\u0085b", "\u0300".repeat(5), "\u2028"])("checks visible public text throughout the document (%j)", text => {
    for (const fields of [{ name: text }, { packs: [{ ...pack, subpack: text }] }, { mods: [{ name: text }] },
      { video: { ...full.video, summary: [{ label: "FOV", value: text }] } }]) {
      expect(admitSetup({ ...full, ...fields })).toBeNull();
    }
  });

  it("checks controller binding names separately from option names and accepts touch codes", () => {
    const controls = { ...full.controls, touch_layout: "040G0-ZW003-EG" };
    expect(admitSetup({ ...full, controls })?.controls).toEqual(controls);
    for (const fields of [{ keys: { "gamepad:": 1 } }, { keys: { "other:key.jump": 1 } }, { values: { "gamepad:key.jump": 1 } },
      { values: { constructor: 1 } }, { keys: { "key.jump": -1 } }, { values: { sensitivity: 2 ** 31 } }]) {
      expect(admitSetup({ ...full, controls: { ...controls, ...fields } })).toBeNull();
    }
    for (const touch_layout of ["https://example.test", "04000-TX", "04000-TR0", "0400R-KR", "040G0-ZG", "08001-NG"]) {
      expect(admitSetup({ ...full, controls: { ...controls, touch_layout } })).toBeNull();
    }
  });

  it("accepts exactly 12 KiB and refuses one more stored byte", () => {
    const mods = Array.from({ length: 48 }, () => ({ name: "\u00e9".repeat(80), version: "a".repeat(64) }));
    const doc = { schema: 1, name: "x", mods };
    const remaining = MAX_SETUP_BYTES - new TextEncoder().encode(JSON.stringify(doc)).byteLength;
    for (let i = 0; i < remaining; i++) {
      const mod = mods[Math.floor(i / 64)]!;
      mod.version = mod.version.replace("a", "\u00e9");
    }
    expect(new TextEncoder().encode(JSON.stringify(doc)).byteLength).toBe(MAX_SETUP_BYTES);
    expect(admitSetup(doc)).toEqual(doc);
    expect(admitSetup({ ...doc, name: "xx" })).toBeNull();
  });

});
