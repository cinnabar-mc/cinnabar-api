import { Validator, type Schema } from "@cfworker/json-schema";
import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import schemaJson from "../schema/v1.json";
import { MAX_SETUPS_PER_ACCOUNT, MAX_SETUP_BYTES, SETUP_WRITES_MAX, SETUP_WRITE_WINDOW_MS, Setups, admitSetup, type SetupDocument } from "../src/setups";
import { catalog } from "../src/cosmetics";
import { hub, installFakeIssuer, login, type Client } from "./helpers";

const schema = schemaJson as unknown as Schema & { $id: string };
function conforms(def: string, value: unknown): void {
  const validator = new Validator({ $ref: `${schema.$id}#/$defs/${def}` }, "2020-12");
  validator.addSchema(schema);
  expect(validator.validate(value).valid, JSON.stringify(value)).toBe(true);
}
const pack = { id: "058728db-7a88-3a63-af82-7174a02a2e35", name: "Faithful", version: "1.2.3" };
const full = {
  schema: 1, name: "Bridging",
  packs: [pack],
  mods: [{ name: "Example HUD", version: "1.0.0", slug: "example-hud" }],
  hud: { schema: 4, values: { gui_scale: 2 }, gui_scale: -1 },
  video: { schema: 4, values: { gfx_fov: 90 }, summary: [{ label: "FOV", value: "90" }] },
  controls: { schema: 4, values: { sensitivity: 60 }, keys: { "key.jump": 44, "gamepad:key.jump": 512 } },
};
let account = 2535400000300000;
const nextAccount = () => String(account++);
async function request(client: Client, message: object, id = 1) {
  client.send({ id, ...message });
  return client.next();
}
const get = (path: string) => exports.default.fetch(`https://api.test/v1/setups${path}`);

beforeAll(installFakeIssuer);

describe("published setups", () => {
  it("publishes, serves, updates and deletes over the authenticated connection", async () => {
    const xuid = nextAccount();
    const { client } = await login({ xuid, xname: "Creator" });
    const saved = await request(client, { type: "setup_save", document: full }, 7);
    expect(saved).toMatchObject({ type: "setup_result", id: 7, ok: true, setups: [{ name: "Bridging", parts: ["packs", "mods", "hud", "video", "controls"] }] });
    const response = await get(`/${saved.saved}`);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = await response.json() as { owner: string };
    conforms("SetupResponse", body);
    expect(body).toMatchObject({ id: saved.saved, creator: "Creator", document: full });
    expect(JSON.stringify(body)).not.toContain(xuid);
    const list = await (await get(`?owner=${body.owner}`)).json();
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
    expect(await request(client, { type: "setup_save", document: { schema: 2, name: "Future" } })).toMatchObject({ ok: false, error: "invalid" });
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
    client.close();
    (await login({ xuid, xname: "After" })).client.close();
    expect(await hub().setup(saved as string)).toMatchObject({ creator: "After" });
  });

  it("answers unknown setups and owners", async () => {
    for (const path of ["/AAAAAAAAAAAA", "/nope", "/../x"]) expect((await get(path)).status).toBe(404);
    for (const path of ["", "?owner=", "?owner=1"]) expect((await get(path)).status).toBe(400);
    expect(await (await get("?owner=AAAAAAAAAAAAAAAA")).json()).toEqual({ setups: [] });
  });
});

describe("setup limits", () => {
  it("bounds each account's setups and writes, and recovers when the window passes", async () => {
    await runInDurableObject(hub(), (_, state) => {
      const setups = new Setups(state.storage.sql), xuid = nextAccount(), document = full as unknown as SetupDocument;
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
    const leaky = structuredClone(full) as Record<string, any>;
    leaky.xuid = "2535400000000001";
    leaky.packs[0].path = "C:/Users/someone/pack";
    leaky.mods[0].file = "x.wasm";
    leaky.video.server = "play.example.test";
    leaky.video.summary[0].extra = 1;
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

  it("bounds the stored size", () => {
    const big = { schema: 1, name: "x", mods: Array(64).fill({ name: "é".repeat(80), version: "é".repeat(64) }) };
    expect(new TextEncoder().encode(JSON.stringify(big)).byteLength).toBeGreaterThan(MAX_SETUP_BYTES);
    expect(admitSetup(big)).toBeNull();
  });
});
