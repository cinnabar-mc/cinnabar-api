import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import schemaJson from "../schema/v1.json";
import { CATALOG_KEY, loadCatalog } from "../src/catalog-store";
import { catalog } from "../src/cosmetics";
import type { Hub } from "../src/hub";
import { sha256Base64Url } from "../src/marketplace/auth";
import { OFFICIAL_SLUG } from "../src/marketplace/official";
import { ROUTE_SLUGS } from "../src/marketplace/policy";
import { MarketplaceStore } from "../src/marketplace/store";
import { MAX_FRAME_BYTES, validatorFor } from "../src/protocol";
import { MAX_SETUPS_PER_ACCOUNT, MAX_SETUP_BYTES, admitSetup, type SetupDocument } from "../src/setups/policy";
import { SETUP_WRITES_MAX, SETUP_WRITE_WINDOW_MS, Setups, type SetupSummary } from "../src/setups/store";
import { connect, hub, installFakeIssuer, login, type Client } from "./helpers";

const SITE = "https://site.test";
/** Checks an actual public response against its definition and the top-level contract. */
function conforms(def: string, value: unknown): void {
  expect(validatorFor(def).validate(value).errors).toEqual([]);
  expect(schemaJson.anyOf).toContainEqual({ $ref: "#/$defs/" + def });
}
const pack = { id: "058728db-7a88-3a63-af82-7174a02a2e35", name: "Faithful", version: "1.2.3" };
const full = {
  schema: 1, name: "Bridging",
  packs: [pack],
  mods: [{ name: "Example HUD", version: "1.0.0", slug: "example-hud" }],
  hud: { schema: 4, values: { hide_paperdoll: 1, interface_opacity: 80 }, gui_scale_percent: 75 },
  video: { schema: 4, values: { field_of_view: 90 }, summary: [{ label: "Field of View", value: "90" }] },
  controls: { schema: 4, values: { keyboard_mouse_sensitivity: 60, controller_sensitivity: 45 }, keys: { "key.jump": 44, "gamepad:key.jump": 512 } },
} satisfies SetupDocument;
const small = (name: string): SetupDocument => ({ schema: 1, name });

const clients: Client[] = [];
let serial = 0;
/** Allocates a distinct signed Xbox identity for each test. */
const nextXuid = () => String(2535400000300000 + serial++);
/** Signs a player into the game connection, closed again after the test. */
async function player(xuid = nextXuid(), xname = "Creator") {
  const { client } = await login({ xuid, xname });
  clients.push(client);
  /** Sends one setup request and waits for its schema-checked reply. */
  const request = async (message: object, id = 1) => (client.send({ id, ...message }), await client.next());
  const save = (document: unknown, setup_id?: unknown) => request({ type: "setup_save", document, setup_id });
  const list = async () => (await request({ type: "setup_list" })).setups as SetupSummary[];
  /** Publishes a document that must be accepted and returns its public ids. */
  const publish = async (document: unknown = full) => {
    const { saved } = await save(document);
    return { id: saved as string, owner: (await hub().setup(saved as string))!.owner };
  };
  return { xuid, client, request, save, list, publish, remove: (setup_id: unknown) => request({ type: "setup_delete", setup_id }) };
}
/** Signs a website account in and drives the real HTTP routes with its cookie and CSRF token. */
async function account(o: { role?: string; xuid?: string; username?: string } = {}) {
  const token = `setup-session-${++serial}`, csrf = `setup-csrf-${serial}`, session = await sha256Base64Url(token);
  const email = o.role === "owner" ? "2535400000009001@test.invalid" : `setup-${serial}@test.invalid`;
  await hub().marketplace({ op: "signin", identity: { provider: "google", subject: `setup-${serial}`, email, email_verified: true },
    newSession: session, newCsrf: csrf });
  const headers = { Cookie: `__Host-cinnabar_session=${token}`, Origin: SITE, "X-Cinnabar-CSRF": csrf, "Content-Type": "application/json" };
  const get = (path: string) => exports.default.fetch(`https://api.test/v1${path}`, { headers });
  const post = (path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
    exports.default.fetch(`https://api.test/v1${path}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const { account: { id } } = await (await get("/me")).json() as { account: { id: string } };
  if (o.role && o.role !== "owner") await sql("UPDATE accounts SET role = ? WHERE id = ?", o.role, id);
  if (o.username) await sql("UPDATE accounts SET username = ? WHERE id = ?", o.username, id);
  if (o.xuid) await sql("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES (?, ?, 'Private', 0)", o.xuid, id);
  const hide = async (body: object) => (await post("/staff/setups/hide", { hidden: true, reason: "Rude name", ...body })).status;
  const reports = async (owner: string) => (await (await get("/staff/setups/reports")).json() as Report[]).filter(row => row.owner === owner);
  const resolve = async (report: number, note?: string) => (await post(`/staff/setups/reports/${report}/resolve`, { note })).status;
  /** The audit notes this staff member can read about one publisher. */
  const notes = async (owner: string) => (await (await get("/staff/audit")).json() as { target: string; note: string }[])
    .filter(entry => entry.target === owner).map(entry => entry.note);
  const unlink = async () => (await post("/me/xbox/unlink")).status;
  const suspend = (suspended: boolean) => sql("UPDATE accounts SET suspended = ? WHERE id = ?", Number(suspended), id);
  return { id, get, post, hide, reports, resolve, notes, unlink, suspend };
}
interface Report { id: number; owner: string; setup_id: string; reporter: string | null; reporter_name: string | null; reason: string; details: string;
  creator: string; document: SetupDocument; hidden: boolean; blocked: boolean }

const sql = <T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) =>
  runInDurableObject(hub(), (_, state) => state.storage.sql.exec<T>(query, ...args).toArray());
/** Opens another store on the Hub's database, as a restart would. */
const open = (storage: SqlStorage) => new Setups(storage, new MarketplaceStore(storage, new Set()));
/** Reads a public setup route without credentials. */
const read = (path: string) => exports.default.fetch(`https://api.test/v1/setups${path}`);
const listed = async (owner: string) => (await (await read(`?owner=${owner}`)).json() as { setups: SetupSummary[] }).setups.map(setup => setup.id);
/** Ends every write window and runs the Hub's cleanup alarm. */
const cleanup = () => runInDurableObject(hub(), async (instance: Hub, state) => {
  state.storage.sql.exec("UPDATE setup_owners SET window_started = window_started - ?", SETUP_WRITE_WINDOW_MS);
  await instance.alarm();
});

beforeAll(installFakeIssuer);
afterEach(() => Promise.all(clients.splice(0).map(client => (client.close(), client.closed))));

describe("published setups", () => {
  it("publishes, serves, updates and deletes over the authenticated connection", async () => {
    const { xuid, request, save, remove, list } = await player();
    const document = { ...full, owner: "fake", creator: "Other", xuid, description: "private", tags: ["private"] };
    expect(validatorFor("ClientMessage").validate({ type: "setup_save", id: 7, document }).valid).toBe(true);
    const saved = await request({ type: "setup_save", document }, 7);
    expect(saved).toMatchObject({ type: "setup_result", id: 7, ok: true, setups: [{ name: "Bridging", parts: ["packs", "mods", "hud", "video", "controls"] }] });
    const response = await read(`/${saved.saved}`);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json() as { owner: string };
    conforms("SetupResponse", body);
    expect(body).toMatchObject({ id: saved.saved, creator: "Creator" });
    expect(body).toHaveProperty("document", full);
    expect(JSON.stringify(body)).not.toContain(xuid);
    const authenticated = await exports.default.fetch(`https://api.test/v1/setups/${saved.saved}?ignored=1`, {
      headers: { Origin: SITE, Authorization: "Bearer unused", Cookie: "__Host-cinnabar_session=unused" },
    });
    expect(authenticated.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(authenticated.headers.has("Access-Control-Allow-Credentials")).toBe(false);
    expect(await authenticated.json()).toEqual(body);
    const listing = await read(`?owner=${body.owner}`);
    expect(listing.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(listing.headers.get("Cache-Control")).toBe("no-store");
    const summaries = await listing.json();
    conforms("SetupListResponse", summaries);
    expect(summaries).toEqual({ setups: saved.setups });

    const updated = await save(small("Renamed"), saved.saved);
    expect(updated).toMatchObject({ ok: true, saved: saved.saved, setups: [{ name: "Renamed", parts: [] }] });
    expect(updated.setups).toHaveLength(1);
    // Every public read follows an edit or deletion at once.
    expect(await (await read(`/${saved.saved}`)).json()).toMatchObject({ document: small("Renamed") });
    expect(await (await read(`?owner=${body.owner}`)).json()).toEqual({ setups: updated.setups });
    expect(await remove(saved.saved)).toMatchObject({ ok: true, setups: [] });
    expect((await read(`/${saved.saved}`)).status).toBe(404);
    expect(await remove(saved.saved)).toMatchObject({ ok: false, error: "not_found" });
    expect(await list()).toEqual([]);
  });

  it("requires game authentication and offers no cookie-authenticated HTTP writes", async () => {
    const client = await connect();
    client.send({ type: "setup_save", id: 1, document: full });
    expect(await client.next()).toEqual({ type: "error", code: "unauthorized" });
    expect((await client.closed).code).toBe(4401);
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await exports.default.fetch("https://api.test/v1/setups/AAAAAAAAAAAA", {
        method, headers: { Origin: SITE, Cookie: "__Host-cinnabar_session=unused", "X-Cinnabar-CSRF": "unused" },
      });
      expect(response.status).toBe(404);
    }
  });

  it("never lets one publisher change or delete another's setup", async () => {
    const victim = await player(), attacker = await player();
    const target = await victim.publish(), own = await attacker.publish(small("Mine"));
    expect(await attacker.save(small("Taken"), target.id)).toMatchObject({ ok: false, error: "not_found" });
    expect(await attacker.remove(target.id)).toMatchObject({ ok: false, error: "not_found" });
    expect(await victim.list()).toMatchObject([{ id: target.id, name: "Bridging" }]);
    expect(await attacker.list()).toMatchObject([{ id: own.id, name: "Mine" }]);
    expect((await hub().setup(target.id))!.document).toEqual(full);
  });

  it("answers an unusable document without closing the connection", async () => {
    const { save, list } = await player();
    for (const document of [{ schema: 2, name: "Future" }, null, [], "bad"]) {
      expect(validatorFor("SetupSave").validate({ type: "setup_save", id: 1, document }).valid).toBe(false);
      expect(await save(document)).toMatchObject({ ok: false, error: "invalid" });
    }
    expect(await list()).toEqual([]);
  });

  it("names the newest signed gamertag even when an older connection publishes again", async () => {
    const xuid = nextXuid();
    const old = await player(xuid, "Before");
    const first = await old.publish();
    await player(xuid, "After");
    expect(await hub().setup(first.id)).toMatchObject({ creator: "After" });
    // Deleting the last setup forgets the stored name, so the next save takes it from the connection.
    await old.remove(first.id);
    expect(await sql("SELECT creator FROM setup_owners WHERE xuid = ?", xuid)).toEqual([{ creator: "" }]);
    const again = await old.publish();
    expect(await hub().setup(again.id)).toMatchObject({ creator: "After" });
  });

  it("answers unknown and malformed setups and owners without caching them", async () => {
    for (const path of ["/AAAAAAAAAAAA", "/nope", "/../x"]) {
      const missing = await read(path);
      expect(missing.status).toBe(404);
      if (path === "/../x") continue;
      expect(missing.headers.get("Cache-Control")).toBe("no-store");
      conforms("SetupReadError", await missing.json());
    }
    for (const path of ["", "?owner=", "?owner=1"]) {
      const invalid = await read(path);
      expect(invalid.status).toBe(400);
      expect(invalid.headers.get("Cache-Control")).toBe("no-store");
      conforms("SetupReadError", await invalid.json());
    }
    expect(await (await read("?owner=AAAAAAAAAAAAAAAA")).json()).toEqual({ setups: [] });
  });
});

describe("cosmetics", () => {
  const free = catalog.items.find(item => item.free && item.slot === "head")!;
  const paid = { ...free, id: "fixture:paid-setup", display_name: "Paid Hat", free: false };

  it("publishes only cosmetics the player may wear, in their own slots, and names them for visitors", async () => {
    await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify({ ...catalog, version: catalog.version + 1, items: [...catalog.items, paid] }));
    await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
    try {
      const { xuid, save } = await player();
      const wearing = (cosmetics: object) => ({ ...small("Look"), cosmetics });
      expect(await save(wearing({ head: paid.id }))).toMatchObject({ ok: false, error: "unowned" });
      for (const cosmetics of [{ back: free.id }, { back: paid.id }]) expect(await save(wearing(cosmetics))).toMatchObject({ ok: false, error: "invalid" });
      expect(await hub().setCosmeticEntitlements(xuid, [paid.id], true)).toEqual([paid.id]);
      expect(await clients.at(-1)!.next()).toMatchObject({ type: "cosmetic_ownership" });

      const owned = await save(wearing({ head: paid.id, back: "fixture:retired", hat: free.id }));
      expect(owned).toMatchObject({ ok: true, setups: [{ parts: ["cosmetics"] }] });
      const body = await (await read(`/${owned.saved}`)).json() as { document: SetupDocument; cosmetic_names: object };
      conforms("SetupResponse", body);
      expect(body.document.cosmetics).toEqual({ head: paid.id });
      expect(body.cosmetic_names).toEqual({ [paid.id]: "Paid Hat" });

      // With nothing left to wear, the part isn't shared at all.
      for (const cosmetics of [{}, { back: "fixture:retired" }, { hat: free.id }]) {
        const bare = await save(wearing(cosmetics), owned.saved);
        expect(bare).toMatchObject({ ok: true, setups: [{ parts: [] }] });
        const shown = await (await read(`/${owned.saved}`)).json() as { document: SetupDocument };
        expect(shown.document).toEqual(small("Look"));
        expect(shown).not.toHaveProperty("cosmetic_names");
      }
    } finally {
      await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
    }
  });
});

describe("suspension and staff moderation", () => {
  it("hides a suspended account's setups, stops new ones and can't be shed by unlinking Xbox", async () => {
    const creator = await player();
    const { id, owner } = await creator.publish();
    const site = await account({ xuid: creator.xuid });
    await site.suspend(true);
    const hidden = async () => {
      expect((await read(`/${id}`)).status).toBe(404);
      expect(await listed(owner)).toEqual([]);
      for (const target of [undefined, id]) expect(await creator.save(full, target)).toMatchObject({ ok: false, error: "suspended" });
    };
    await hidden();
    const refused = await site.post("/me/xbox/unlink");
    expect([refused.status, await refused.json()]).toEqual([403, { error: "Your account is suspended." }]);
    await hidden();
    expect(await creator.list()).toMatchObject([{ id }]);

    await site.suspend(false);
    expect(await listed(owner)).toEqual([id]);
    expect((await site.post("/me/xbox/unlink")).status).toBe(204);
    expect(await listed(owner)).toEqual([id]);
  });

  it("lets a suspended player take a setup down", async () => {
    const creator = await player();
    const { id } = await creator.publish();
    await (await account({ xuid: creator.xuid })).suspend(true);
    expect(await creator.remove(id)).toMatchObject({ ok: true, setups: [] });
  });

  it("hides one setup at once, through edits, until an admin restores it", async () => {
    const creator = await player(), moderator = await account({ role: "moderator" }), admin = await account({ role: "admin" });
    const { id, owner } = await creator.publish(), other = await creator.publish(small("Harmless"));
    expect(await moderator.hide({ id })).toBe(200);
    expect((await read(`/${id}`)).status).toBe(404);
    expect(await listed(owner)).toEqual([other.id]);
    const mine = await creator.list();
    expect(mine.map(setup => [setup.id, setup.hidden])).toEqual(expect.arrayContaining([[id, true], [other.id, undefined]]));
    expect(await creator.save(small("Still rude"), id)).toMatchObject({ ok: true });
    expect((await read(`/${id}`)).status).toBe(404);

    expect(await moderator.hide({ id, hidden: false })).toBe(403);
    expect(await admin.hide({ id, hidden: false, reason: "Fixed" })).toBe(200);
    expect(await (await read(`/${id}`)).json()).toMatchObject({ document: { name: "Still rude" } });
    const audit = await (await admin.get("/staff/audit")).json() as { action: string; target: string; note: string }[];
    expect(audit.filter(entry => entry.target === owner).map(entry => [entry.action, entry.note])).toEqual(
      [[`restored setup ${id}`, "Fixed"], [`hid setup ${id}`, "Rude name"]]);
  });

  it("keeps a publisher blocked through relinking, deleting everything and cleanup", async () => {
    const creator = await player(), moderator = await account({ role: "moderator" }), admin = await account({ role: "admin" });
    const site = await account({ xuid: creator.xuid });
    const { id, owner } = await creator.publish();
    expect(await site.unlink()).toBe(204);
    await creator.client.next();
    expect(await moderator.hide({ owner })).toBe(200);
    const blocked = async () => {
      expect(await listed(owner)).toEqual([]);
      expect(await creator.save(full)).toMatchObject({ ok: false, error: "suspended" });
    };
    expect((await read(`/${id}`)).status).toBe(404);
    // A block hides setups that were never hidden themselves, and the publisher can tell.
    expect(await creator.list()).toMatchObject([{ id, hidden: true }]);
    await blocked();
    await account({ xuid: creator.xuid });
    await blocked();
    expect(await creator.remove(id)).toMatchObject({ ok: true, setups: [] });
    await cleanup();
    await blocked();
    expect(await moderator.hide({ owner, hidden: false })).toBe(403);
    expect(await admin.hide({ owner, hidden: false })).toBe(200);
    // The same owner id publishes again, so staff never lose track of who was blocked.
    expect((await creator.publish()).owner).toBe(owner);
  });

  it("lets a reported, hidden or blocked player unlink Xbox without lifting any of it", async () => {
    const creator = await player(), site = await account({ xuid: creator.xuid }), reporter = await account(), admin = await account({ role: "admin" });
    const { id, owner } = await creator.publish(), other = await creator.publish(small("Harmless"));
    const relink = () => sql("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES (?, ?, 'Private', 0)", creator.xuid, site.id);
    expect((await reporter.post(`/setups/${id}/reports`, { reason: "spam" })).status).toBe(200);
    expect(await site.unlink()).toBe(204);
    expect(await admin.reports(owner)).toMatchObject([{ setup_id: id }]);
    await relink();
    expect(await admin.hide({ id })).toBe(200);
    expect(await site.unlink()).toBe(204);
    expect(await listed(owner)).toEqual([other.id]);
    await relink();
    expect(await admin.hide({ owner })).toBe(200);
    expect(await site.unlink()).toBe(204);
    expect(await listed(owner)).toEqual([]);
    // A suspension still holds the link, whatever staff decided about the setups.
    await relink();
    await site.suspend(true);
    expect(await site.unlink()).toBe(403);
  });

  it.each([["moderator", "unlinked"], ["moderator", "moved"], ["admin", "unlinked"], ["admin", "moved"]])(
    "never lets a %s act on their own setups once Xbox is %s", async (role, link) => {
      const creator = await player(), staff = await account({ role, xuid: creator.xuid }), owner = await account({ role: "owner" });
      const peer = await account({ role: "admin" }), reporter = await account({ username: `Witness${serial}` });
      const setup = await creator.publish();
      expect(await staff.unlink()).toBe(204);
      if (link === "moved") await account({ xuid: creator.xuid });
      expect((await reporter.post(`/setups/${setup.id}/reports`, { reason: "abusive", details: "Rude" })).status).toBe(200);
      const [report] = await staff.reports(setup.owner);
      expect(report).toMatchObject({ reporter: null, reporter_name: null, details: "Rude" });
      expect(await owner.reports(setup.owner)).toMatchObject([{ reporter: reporter.id }]);
      expect((await staff.post(`/setups/${setup.id}/reports`, { reason: "spam" })).status).toBe(409);

      const note = `${reporter.id} is right`;
      expect(await owner.hide({ id: setup.id, reason: note })).toBe(200);
      for (const target of [{ id: setup.id }, { owner: setup.owner }]) for (const hidden of [true, false]) {
        expect(await staff.hide({ ...target, hidden })).toBe(403);
        // An admin's setups stay out of a peer's reach too.
        if (role === "admin") expect(await peer.hide({ ...target, hidden })).toBe(403);
      }
      expect(await staff.resolve(report!.id, "Nothing here")).toBe(403);
      expect(await owner.resolve(report!.id, note)).toBe(200);
      expect(await staff.notes(setup.owner)).toEqual(["", ""]);
      expect(await owner.notes(setup.owner)).toEqual([note, note]);
    });

  it.each([["linked", false], ["unlinked", true]])("keeps notes redacted for a %s staff member after their setups are deleted and forgotten", async (_, leaves) => {
    const creator = await player(), moderator = await account({ role: "moderator", xuid: creator.xuid }), other = await account({ role: "admin" });
    const reporter = await account(), { id, owner } = await creator.publish(), note = `${reporter.id} is right`;
    expect((await reporter.post(`/setups/${id}/reports`, { reason: "spam" })).status).toBe(200);
    expect(await other.resolve((await other.reports(owner))[0]!.id, note)).toBe(200);
    await creator.remove(id);
    if (leaves) expect(await moderator.unlink()).toBe(204);
    await cleanup();
    expect(await sql("SELECT * FROM setup_owners WHERE owner = ?", owner)).toEqual([]);
    expect(await sql("SELECT * FROM setup_accounts WHERE owner = ?", owner)).toEqual([{ owner, account_id: moderator.id }]);
    expect(await moderator.notes(owner)).toEqual([""]);
    expect(await other.notes(owner)).toEqual([note]);
  });

  it("forgets which accounts were linked once a publisher staff never acted on is cleaned up", async () => {
    const creator = await player(), first = await account({ xuid: creator.xuid }), { id, owner } = await creator.publish();
    expect(await first.unlink()).toBe(204);
    await creator.client.next();
    const second = await account({ xuid: creator.xuid });
    const linked = await sql<{ account_id: string }>("SELECT account_id FROM setup_accounts WHERE owner = ?", owner);
    expect(linked.map(row => row.account_id).sort()).toEqual([first.id, second.id].sort());
    await creator.remove(id);
    await cleanup();
    expect(await sql("SELECT * FROM setup_accounts WHERE owner = ?", owner)).toEqual([]);
  });

  it("needs a recent staff sign-in, a reason and authority over the publisher", async () => {
    const creator = await player(), boss = await player(), moderator = await account({ role: "moderator", xuid: nextXuid() });
    const admin = await account({ role: "admin" }), owner = await account({ role: "owner" }), visitor = await account();
    await account({ role: "admin", xuid: boss.xuid });
    const target = await creator.publish(), protectedSetup = await boss.publish();
    const [link] = await sql<{ xuid: string }>("SELECT xuid FROM xbox_links WHERE account_id = ?", moderator.id);
    const own = await (await player(link!.xuid)).publish();

    expect((await exports.default.fetch("https://api.test/v1/staff/setups/hide", { method: "POST", body: "{}" })).status).toBe(401);
    expect(await visitor.hide({ id: target.id })).toBe(403);
    expect((await visitor.get("/staff/setups/reports")).status).toBe(403);
    for (const [body, status] of [
      [{}, 422], [{ id: target.id, owner: target.owner }, 422], [{ id: 123 }, 422], [{ owner: [] }, 422],
      ...[{}, [], false, 123, null].flatMap(wrong => [[{ id: wrong, owner: target.owner }, 422], [{ id: target.id, owner: wrong }, 422]] as const),
      [{ id: "AAAAAAAAAAAA" }, 404], [{ owner: "AAAAAAAAAAAAAAAA" }, 404],
      [{ id: target.id, reason: " " }, 400], [{ id: target.id, reason: "\ud800" }, 422], [{ id: target.id, hidden: "yes" }, 422],
      [{ id: own.id }, 403], [{ owner: own.owner }, 403],
    ] as const) expect(await moderator.hide(body), JSON.stringify(body)).toBe(status);
    for (const body of [{ id: protectedSetup.id }, { owner: protectedSetup.owner }]) {
      expect(await admin.hide(body)).toBe(403);
      for (const hidden of [true, false]) expect(await owner.hide({ ...body, hidden })).toBe(200);
    }
    await sql("UPDATE web_sessions SET created_at = created_at - ? WHERE account_id = ?", 10 * 60_000, moderator.id);
    expect(await moderator.hide({ id: target.id })).toBe(401);
    for (const { id } of [target, protectedSetup, own]) expect((await read(`/${id}`)).status).toBe(200);
  });

  it("accepts reports and moderation only from the website's own pages", async () => {
    const { id } = await (await player()).publish(), reporter = await account(), moderator = await account({ role: "moderator" });
    const path = `/setups/${id}/reports`;
    const preflight = await exports.default.fetch(`https://api.test/v1${path}`, { method: "OPTIONS", headers: { Origin: SITE } });
    expect([preflight.status, preflight.headers.get("Access-Control-Allow-Credentials")]).toEqual([204, "true"]);
    // Both callers may do this from the website, so only the origin or token can be why they are refused.
    for (const send of [(headers: Record<string, string>) => reporter.post(path, { reason: "spam" }, headers),
      (headers: Record<string, string>) => moderator.post("/staff/setups/hide", { id, hidden: true, reason: "Rude name" }, headers)]) {
      for (const [headers, error] of [[{ Origin: "https://evil.test" }, "Unknown origin."], [{ "X-Cinnabar-CSRF": "wrong" }, "Refresh the page and try again."]] as const) {
        const refused = await send(headers);
        expect([refused.status, await refused.json()]).toEqual([403, { error }]);
      }
    }
    expect((await read(`/${id}`)).status).toBe(200);
    const accepted = await reporter.post(path, { reason: "spam" });
    expect([accepted.status, accepted.headers.get("Access-Control-Allow-Origin")]).toEqual([200, SITE]);
    expect(await moderator.hide({ id })).toBe(200);
  });

  it("keeps what was reported through edits and deletion until staff resolve it", async () => {
    const creator = await player(), reporter = await account({ username: "SetupWatcher" }), moderator = await account({ role: "moderator" });
    const { id, owner } = await creator.publish(), path = `/setups/${id}/reports`;
    const report = async (body: object = {}, target = path) => (await reporter.post(target, { reason: "abusive", details: "Rude", ...body })).status;
    expect((await exports.default.fetch(`https://api.test/v1${path}`, { method: "POST", body: "{}" })).status).toBe(401);
    expect(await report({ reason: "because" })).toBe(400);
    expect(await report({ details: "\ud800" })).toBe(400);
    for (const missing of ["AAAAAAAAAAAA", "nope"]) expect(await report({}, `/setups/${missing}/reports`)).toBe(404);
    for (let i = 0; i < 2; i++) expect(await report({ details: " Rude " })).toBe(200);
    await creator.save(small("Polite"), id);
    expect(await report()).toBe(200);
    await creator.remove(id);
    expect(await report()).toBe(404);
    // An open report keeps the publisher's record, so staff can still block whoever deleted the evidence.
    await cleanup();
    const open = await moderator.reports(owner);
    expect(open).toMatchObject([{ setup_id: id, document: small("Polite"), hidden: false, blocked: false },
      { setup_id: id, reason: "abusive", details: "Rude", creator: "Creator", document: full, reporter: reporter.id, reporter_name: "SetupWatcher" }]);
    expect(JSON.stringify(open)).not.toContain(creator.xuid);
    expect(await moderator.hide({ owner })).toBe(200);
    expect((await moderator.reports(owner)).every(row => row.blocked)).toBe(true);

    expect(await moderator.resolve(open[0]!.id)).toBe(400);
    for (const { id: number } of open) expect([await moderator.resolve(number, "Blocked"), await moderator.resolve(number, "Again")]).toEqual([200, 404]);
    expect((await moderator.post("/staff/setups/reports/x/resolve", { note: "Bad id" })).status).toBe(404);
    expect(await sql("SELECT * FROM setup_reports WHERE owner = ?", owner)).toEqual([]);
    expect(await (await account({ role: "admin" })).hide({ owner, hidden: false })).toBe(200);
    await cleanup();
    expect(await sql("SELECT * FROM setup_owners WHERE owner = ?", owner)).toEqual([]);
  });

  it("limits reports and refuses the publisher's and suspended accounts' own", async () => {
    const creator = await player(), reporter = await account(), site = await account({ xuid: creator.xuid });
    const { id, owner } = await creator.publish(), path = `/setups/${id}/reports`;
    expect((await site.post(path, { reason: "spam" })).status).toBe(409);
    for (let i = 0; i < 10; i++) expect((await reporter.post(path, { reason: "spam", details: `Report ${i}` })).status).toBe(200);
    expect((await reporter.post(path, { reason: "spam", details: "One more" })).status).toBe(429);
    await reporter.suspend(true);
    expect((await reporter.post(path, { reason: "spam" })).status).toBe(403);
    await sql("DELETE FROM setup_reports WHERE owner = ?", owner);
  });

  it("hides who reported a moderator, and what staff noted, from that moderator only", async () => {
    const creator = await player(), moderator = await account({ role: "moderator", xuid: creator.xuid }), other = await account({ role: "admin" });
    const reporter = await account({ username: "BraveVisitor" }), { id, owner } = await creator.publish();
    expect((await reporter.post(`/setups/${id}/reports`, { reason: "other", details: "Power trip" })).status).toBe(200);
    const [seen] = await moderator.reports(owner);
    expect(seen).toMatchObject({ reporter: null, reporter_name: null, details: "Power trip" });
    expect(await other.reports(owner)).toMatchObject([{ reporter: reporter.id, reporter_name: "BraveVisitor" }]);
    expect(await moderator.resolve(seen!.id, "BraveVisitor is right")).toBe(403);
    expect(await other.resolve(seen!.id, "BraveVisitor is right")).toBe(200);
    expect(await moderator.notes(owner)).toEqual([""]);
    expect(await other.notes(owner)).toEqual(["BraveVisitor is right"]);
  });
});

describe("storage", () => {
  it("upgrades setups the first release stored", async () => {
    await runInDurableObject(hub(), (_, { storage }) => {
      const { sql } = storage;
      for (const statement of ["DROP TABLE setups", "DROP TABLE setup_owners",
        `CREATE TABLE setup_owners (xuid TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE, creator TEXT NOT NULL,
          window_started INTEGER NOT NULL, writes INTEGER NOT NULL)`,
        `CREATE TABLE setups (id TEXT PRIMARY KEY, owner TEXT NOT NULL, document TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
        "CREATE INDEX setups_owner ON setups (owner, updated_at DESC)",
        "CREATE INDEX setup_expiry ON setup_owners (window_started) WHERE creator = ''"]) sql.exec(statement);
      const versions = sql.exec("SELECT * FROM market_schema").toArray();
      sql.exec("INSERT INTO setup_owners VALUES ('1', 'legacy-owner', 'Player', 0, 1), ('2', 'damaged-owner', 'Player', 0, 1)");
      sql.exec("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES ('1', 'legacy-account', 'Player', 0)");
      for (const [id, document] of [["broken", "{"], ["nameless", '{"schema":1,"packs":[]}'], ["null", "null"], ["list", '["packs"]']] as const) {
        sql.exec("INSERT INTO setups VALUES (?, 'damaged-owner', ?, 5, 5)", id, document);
      }
      const { gui_scale_percent, ...hud } = full.hud;
      for (const [id, document] of [["shared", { ...full, hud: { ...hud, gui_scale: -1 } }], ["undressed", { ...small("Old look"), cosmetics: {} }],
        ["dressed", { ...small("Dressed"), cosmetics: { head: "fixture:hat" } }]] as const) {
        sql.exec("INSERT INTO setups VALUES (?, 'legacy-owner', ?, 5, 5)", id, JSON.stringify(document));
      }
      for (let restart = 0; restart < 2; restart++) {
        const store = storage.transactionSync(() => open(sql));
        expect(store.byOwner("legacy-owner").map(({ id, name, parts }) => [id, name, parts])).toEqual([
          ["dressed", "Dressed", ["cosmetics"]], ["shared", "Bridging", ["packs", "mods", "hud", "video", "controls"]], ["undressed", "Old look", []]]);
        expect(store.find("shared")!.document).toEqual({ ...full, hud });
        expect(store.find("undressed")!.document).toEqual(small("Old look"));
        expect(store.byOwner("damaged-owner").map(({ id, name, parts }) => [id, name, parts])).toEqual(
          [["broken", "", []], ["list", "", []], ["nameless", "", ["packs"]], ["null", "", []]]);
        expect(sql.exec("SELECT * FROM setup_accounts WHERE owner = 'legacy-owner'").toArray()).toEqual([{ owner: "legacy-owner", account_id: "legacy-account" }]);
      }
      expect(sql.exec("SELECT * FROM market_schema").toArray()).toEqual(versions);
      for (const statement of ["DELETE FROM setups", "DELETE FROM setup_owners", "DELETE FROM xbox_links WHERE xuid = '1'"]) sql.exec(statement);
    });
  });

  it("lists newest first, then by id, without reading a document", async () => {
    await runInDurableObject(hub(), (_, { storage }) => {
      const queries: [string, SqlStorageValue[]][] = [];
      const recording = { exec: (query: string, ...bindings: SqlStorageValue[]) => (queries.push([query, bindings]), storage.sql.exec(query, ...bindings)) } as unknown as SqlStorage;
      const store = open(recording), xuid = nextXuid();
      const saved = [30, 10, 20, 20, 20].map(at => ({ at, ...store.save(xuid, "Player", full, at) as { saved: string } }));
      const expected = saved.sort((a, b) => b.at - a.at || (a.saved < b.saved ? -1 : 1)).map(setup => setup.saved);
      const { owner } = store.find(expected[0]!)!;
      storage.sql.exec("UPDATE setups SET document = 'unreadable' WHERE owner = ?", owner);
      queries.length = 0;
      for (const summaries of [store.byOwner(owner), store.byXuid(xuid)]) {
        expect(summaries.map(setup => setup.id)).toEqual(expected);
        expect(summaries[0]).toMatchObject({ name: "Bridging", parts: ["packs", "mods", "hud", "video", "controls"] });
      }
      expect(queries).toHaveLength(2);
      for (const [query, bindings] of queries) {
        const plan = storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray().map(row => row.detail);
        for (const detail of plan) expect(detail, query).not.toMatch(/^SCAN|TEMP B-TREE/);
        expect(plan.some(detail => detail.includes("COVERING INDEX setups_listing"))).toBe(true);
      }
      storage.sql.exec("DELETE FROM setups WHERE owner = ?", owner);
    });
  });

  it("expires a deleted publisher without resetting their budget", async () => {
    await runInDurableObject(hub(), (_, { storage: { sql } }) => {
      const xuid = nextXuid(), now = 1_000_000, store = open(sql);
      expect(store.save(xuid, "Player", full, now, "AAAAAAAAAAAA")).toEqual({ error: "not_found" });
      expect(sql.exec("SELECT * FROM setup_owners WHERE xuid = ?", xuid).toArray()).toEqual([]);
      for (let i = 0; i < SETUP_WRITES_MAX; i++) {
        const result = store.save(xuid, "Player", full, now);
        if ("error" in result) throw new Error(result.error);
        const reopened = open(sql);
        expect(reopened.find(result.saved)?.creator).toBe("Player");
        expect(reopened.remove(xuid, result.saved)).toBeNull();
      }
      store.rename(xuid, "Changed");
      expect(sql.exec("SELECT creator FROM setup_owners WHERE xuid = ?", xuid).one()).toEqual({ creator: "" });
      expect(store.save(xuid, "Player", full, now)).toEqual({ error: "rate_limited" });
      expect(store.expire(now)).toBe(now + SETUP_WRITE_WINDOW_MS);
      store.expire(now + SETUP_WRITE_WINDOW_MS);
      expect(sql.exec("SELECT * FROM setup_owners WHERE xuid = ?", xuid).toArray()).toEqual([]);
    });
  });

  it("schedules the cleanup of a publisher who deletes their last setup", async () => {
    const creator = await player(), { id } = await creator.publish();
    await runInDurableObject(hub(), async (instance: Hub, state) => {
      await state.storage.deleteAlarm();
      (instance as unknown as { alarmDeadline: number }).alarmDeadline = Infinity;
    });
    const before = Date.now();
    await creator.remove(id);
    const alarm = await runInDurableObject(hub(), (_, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(before + SETUP_WRITE_WINDOW_MS);
    expect(alarm).toBeLessThanOrEqual(Date.now() + SETUP_WRITE_WINDOW_MS);
    await cleanup();
    expect(await sql("SELECT * FROM setup_owners WHERE xuid = ?", creator.xuid)).toEqual([]);
  });

  it("undoes the whole save when storage fails partway", async () => {
    const creator = await player();
    await sql("CREATE TRIGGER fail_setup BEFORE INSERT ON setups BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    try {
      creator.client.send({ type: "setup_save", id: 1, document: full });
      expect((await creator.client.closed).code).toBe(1011);
      expect(await sql("SELECT * FROM setup_owners WHERE xuid = ?", creator.xuid)).toEqual([]);
    } finally { await sql("DROP TRIGGER fail_setup"); }
  });

  it("retries random owner and setup id collisions without replacing another publisher", async () => {
    await runInDurableObject(hub(), (_, { storage }) => {
      const store = open(storage.sql);
      const random = vi.spyOn(crypto, "getRandomValues");
      try {
        for (const byte of [1, 1, 1, 2, 1, 2]) random.mockImplementationOnce(buffer => (buffer as Uint8Array).fill(byte) as typeof buffer);
        const first = store.save(nextXuid(), "First", full, 1);
        const second = store.save(nextXuid(), "Second", full, 1);
        if ("error" in first || "error" in second) throw new Error("Expected two setups");
        expect(store.find(first.saved)?.creator).toBe("First");
        expect(store.find(second.saved)?.creator).toBe("Second");
        expect(store.find(first.saved)?.owner).not.toBe(store.find(second.saved)?.owner);
      } finally { random.mockRestore(); }
    });
  });

  it("bounds each account's setups and writes, charging only saves it makes", async () => {
    await runInDurableObject(hub(), (_, { storage }) => {
      const setups = open(storage.sql), xuid = nextXuid(), now = 1_000_000;
      const ids: string[] = [];
      for (let i = 0; i < MAX_SETUPS_PER_ACCOUNT; i++) {
        const result = setups.save(xuid, "A", full, now + (i < SETUP_WRITES_MAX ? 0 : SETUP_WRITE_WINDOW_MS));
        expect(result).toHaveProperty("saved");
        ids.push((result as { saved: string }).saved);
      }
      const later = now + 3 * SETUP_WRITE_WINDOW_MS;
      for (let i = 0; i < SETUP_WRITES_MAX; i++) {
        expect(setups.save(xuid, "A", full, later)).toEqual({ error: "limit" });
        expect(setups.save(xuid, "A", full, later, "AAAAAAAAAAAA")).toEqual({ error: "not_found" });
      }
      for (let i = 0; i < SETUP_WRITES_MAX; i++) expect(setups.save(xuid, "A", full, later, ids[0])).toEqual({ saved: ids[0] });
      expect(setups.save(xuid, "A", full, later + 1, ids[0])).toEqual({ error: "rate_limited" });
      expect(setups.save(xuid, "A", full, later + SETUP_WRITE_WINDOW_MS, ids[0])).toEqual({ saved: ids[0] });
      expect(setups.byXuid(xuid)).toHaveLength(MAX_SETUPS_PER_ACCOUNT);
    });
  });
});

describe("untrusted documents", () => {
  const controls = (fields: object) => ({ ...full, controls: { ...full.controls, ...fields } });

  it("stores only declared fields at every level", () => {
    const leaky = {
      ...full, xuid: "2535400000000001", packs: [{ ...pack, path: "C:/Users/someone/pack" }],
      mods: [{ ...full.mods[0], file: "x.wasm" }], hud: { ...full.hud, gui_scale: -1 },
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
      { video: { ...full.video, summary: [{ label: "Field of View", value: text }] } }]) {
      expect(admitSetup({ ...full, ...fields })).toBeNull();
    }
  });

  // The old pattern took about 75 ms here, on the thread every player shares.
  it.each([
    ["name", (text: string) => ({ schema: 1, name: text })],
    ["pack", (text: string) => ({ ...small("x"), packs: [{ ...pack, name: text }] })],
    ["subpack", (text: string) => ({ ...small("x"), packs: [{ ...pack, subpack: text }] })],
    ["mod", (text: string) => ({ ...small("x"), mods: [{ name: text }] })],
    ["mod version", (text: string) => ({ ...small("x"), mods: [{ name: "x", version: text }] })],
    ["summary label", (text: string) => ({ ...small("x"), video: { schema: 4, values: {}, summary: [{ label: text, value: "x" }] } })],
    ["summary value", (text: string) => ({ ...small("x"), video: { schema: 4, values: {}, summary: [{ label: "x", value: text }] } })],
  ])("refuses a full frame of hostile text in the %s within milliseconds", (_, hostile) => {
    for (const fill of ["a", " "]) {
      const room = MAX_FRAME_BYTES - JSON.stringify({ type: "setup_save", id: 1, document: hostile("\u0000") }).length;
      const document = hostile(fill.repeat(room) + "\u0000");
      const elapsed = Array.from({ length: 5 }, () => {
        const start = performance.now();
        expect(admitSetup(document)).toBeNull();
        return performance.now() - start;
      });
      // The fastest run, so an unrelated pause can't fail the test.
      expect(Math.min(...elapsed)).toBeLessThan(10);
    }
  });

  it("accepts the client's whole GUI scale range and refuses a setup with any other", async () => {
    const scaled = (gui_scale_percent: unknown) => ({ ...full, hud: { ...full.hud, gui_scale_percent } });
    for (const value of [1, 100, 200]) expect(admitSetup(scaled(value))?.hud?.gui_scale_percent).toBe(value);
    for (const value of [0, -1, 201, 99.5, "100", null]) expect(admitSetup(scaled(value)), String(value)).toBeNull();
    const { save, list } = await player();
    for (const value of [0, 201]) expect(await save(scaled(value))).toMatchObject({ ok: false, error: "invalid" });
    expect(await list()).toEqual([]);
  });

  it("trims displayed text and keeps each pack's first entry", () => {
    const other = { ...pack, id: "158728db-7a88-3a63-af82-7174a02a2e35" };
    const admitted = admitSetup({ ...full, name: "  Bridging\u00a0", packs: [{ ...pack, subpack: "high" }, other, pack],
      video: { ...full.video, summary: [{ label: " Field of View ", value: " 90" }] } });
    expect(admitted).toEqual({ ...full, packs: [{ ...pack, subpack: "high" }, other] });
  });

  it("accepts any subpack folder the client can select", () => {
    const folder = (length: number) => admitSetup({ ...full, packs: [{ ...pack, subpack: "x".repeat(length) }] });
    expect(folder(512)).not.toBeNull();
    expect(folder(513)).toBeNull();
  });

  it("refuses mod slugs that name a marketplace route but not the official listing", () => {
    for (const slug of ROUTE_SLUGS) expect(admitSetup({ ...full, mods: [{ name: "x", slug }] }), slug).toBeNull();
    expect(admitSetup({ ...full, mods: [{ name: "x", slug: OFFICIAL_SLUG }] })).not.toBeNull();
  });

  it("refuses option names every object inherits", () => {
    for (const name of Object.getOwnPropertyNames(Object.prototype)) {
      expect(admitSetup(controls({ values: Object.fromEntries([[name, 1]]) })), name).toBeNull();
    }
  });

  it("checks controller binding names separately from option names", () => {
    for (const fields of [{ keys: { "gamepad:": 1 } }, { keys: { "other:key.jump": 1 } }, { values: { "gamepad:key.jump": 1 } },
      { keys: { "key.jump": -1 } }, { values: { controller_sensitivity: 2 ** 31 } }]) {
      expect(admitSetup(controls(fields))).toBeNull();
    }
  });

  it("checks only the characters of a touch code, so a newer client's codes still publish", () => {
    // The first is a current code; the others have a newer version, a broken checksum and other lengths.
    for (const touch_layout of ["040G0-ZW003-EG", "08001-NG", "04000-TX", "0400", Array(20).fill("ABCDE").join("-")]) {
      expect(admitSetup(controls({ touch_layout }))?.controls?.touch_layout).toBe(touch_layout);
    }
    for (const touch_layout of ["", "https://example.test", "040G0-ZW00I", "040g0-zw003", "040G0 ZW003", "-04000", "04000-", "04000--TX", "0".repeat(129)]) {
      expect(admitSetup(controls({ touch_layout })), touch_layout).toBeNull();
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
