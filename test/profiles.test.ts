import { Validator, type Schema } from "@cfworker/json-schema";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import schema from "../schema/v1.json";
import catalog from "../src/catalog.json";
import { identityUuid } from "../src/identity";
import { sha256Base64Url } from "../src/marketplace/auth";
import { CATALOGUE_KEY, listingKey, MarketplaceSnapshots } from "../src/marketplace/snapshots";
import { MarketplaceStore } from "../src/marketplace/store";
import { ProfileStore } from "../src/profiles/store";
import { hub, installFakeIssuer, login, type Client } from "./helpers";

const SITE = "https://site.test";
const OWNER_EMAIL = "2535400000009001@test.invalid";
const bunny = catalog.items.find(item => item.id === "cinnabar:bunny_ears")!;
const wings = catalog.items.find(item => item.slot === "back")!;
const publicProfile = new Validator({ $ref: `${schema.$id}#/$defs/PublicProfile` }, "2020-12");
publicProfile.addSchema(schema as unknown as Schema);
const sockets: Client[] = [];
let serial = 0;

beforeAll(() => {
  installFakeIssuer();
  vi.spyOn(caches, "open").mockRejectedValue(new Error("Edge cache disabled for account state tests"));
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(sockets.splice(0).map(client => (client.close(), client.closed)));
});

const sql = <T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) =>
  runInDurableObject(hub(), (_, state) => state.storage.sql.exec<T>(query, ...args).toArray());
const publicRead = (handle: string) => exports.default.fetch(`https://api.test/v1/profiles/${handle}`);

const EDIT = { published: true, bio: "Bridging since 2016", banner: "stars", color: "tide", showcase: [bunny.id],
  visible: ["character", "showcase", "badges", "member_since", "players_list"] };
interface Mine { handle: string | null; saved: boolean; profile: typeof EDIT; public: Record<string, unknown> | null; hidden_reason: string | null; badges: string[]; handle_change_at: string | null }

/** Signs a new account in at the store and drives the real HTTP routes with its cookie and CSRF token. */
async function account(o: { email?: string; handle?: string; xuid?: string; role?: string } = {}) {
  const token = `session-${++serial}`, csrf = `csrf-${serial}`;
  const session = await sha256Base64Url(token);
  await hub().marketplace({ op: "signin", identity: { provider: "google", subject: `profile-${serial}`, email: o.email ?? `profile-${serial}@test.invalid`,
    email_verified: true }, newSession: session, newCsrf: csrf });
  const headers = { Cookie: `__Host-cinnabar_session=${token}`, Origin: SITE, "X-Cinnabar-CSRF": csrf, "Content-Type": "application/json" };
  const get = (path: string) => exports.default.fetch(`https://api.test/v1${path}`, { headers });
  const post = (path: string, body?: unknown, extra: Record<string, string | null> = {}) => {
    const requestHeaders = new Headers(headers);
    for (const [name, value] of Object.entries(extra)) {
      if (value === null) requestHeaders.delete(name);
      else requestHeaders.set(name, value);
    }
    return exports.default.fetch(`https://api.test/v1${path}`, { method: "POST", headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body) });
  };
  const { account: { id } } = await (await get("/me")).json() as { account: { id: string } };
  if (o.xuid) await sql("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES (?, ?, ?, 0)", o.xuid, id, `Private Tag ${serial}`);
  if (o.role) await sql("UPDATE accounts SET role = ? WHERE id = ?", o.role, id);
  if (o.handle) expect((await post("/me/profile/username", { username: o.handle })).status).toBe(200);
  const mine = async () => await (await get("/me/profile")).json() as Mine;
  return { id, get, post, mine, caller: { session, csrf },
    save: (edit: object = {}) => post("/me/profile", { ...EDIT, ...edit }) };
}
async function game(xuid: string, visible = true, xname = "Secret Gamertag") {
  const { client } = await login({ xuid, xname, visible });
  sockets.push(client);
  return client;
}
/** A round trip on the same socket, so everything sent before it has been handled. */
const settled = (client: Client) => client.lookup([], 99);

describe("publishing", () => {
  it("can default to a minimal profile while preserving explicit privacy and deletion", async () => {
    const xuid = "2535400000071002";
    const player = await account({ handle: "DefaultPlayer", xuid });
    await runInDurableObject(hub(), (_, state) => {
      const storage = state.storage.sql;
      const market = new MarketplaceStore(storage, new Set());
      const wardrobe = { admit: vi.fn(() => ({})), wearable: vi.fn(() => []), wearing: vi.fn(() => ({})) };
      const profiles = new ProfileStore(storage, market, wardrobe, true);
      const now = Date.now();
      const before = profiles.read("DefaultPlayer");
      expect(before).toEqual({ status: 200, body: { id: player.id, handle: "DefaultPlayer", bio: "",
        banner: expect.any(String), color: expect.any(String) } });
      expect(profiles.mine(player.caller, now).body).toMatchObject({ saved: false, public: before.body,
        profile: { published: true, visible: [] } });
      expect(profiles.listedHandle(xuid)).toBeNull();
      expect(wardrobe.admit).not.toHaveBeenCalled();
      expect(wardrobe.wearing).not.toHaveBeenCalled();

      expect(profiles.save(player.caller, { ...EDIT, showcase: [], published: false }, now).status).toBe(200);
      expect(profiles.read("DefaultPlayer").status).toBe(404);
      expect(profiles.save(player.caller, { ...EDIT, showcase: [] }, now).status).toBe(200);
      expect(profiles.listedHandle(xuid)).toBe("DefaultPlayer");

      expect(profiles.remove(player.caller, now).body).toMatchObject({ saved: false, public: null, profile: { published: false } });
      expect(profiles.read("DefaultPlayer").status).toBe(404);
      expect(profiles.listedHandle(xuid)).toBeNull();
      expect(storage.exec("SELECT * FROM profiles WHERE account_id = ?", player.id).toArray()).toEqual([]);
    });
  });

  it("stays private until published, shows only public facts, and leaves public reads at once", async () => {
    const xuid = "2535400000071001";
    const player = await account({ handle: "Bridger", xuid });
    const missing = await publicRead("NobodyAtAll");
    const before = await publicRead("Bridger");
    expect([before.status, await before.text()]).toEqual([missing.status, await missing.text()]);
    expect((await player.mine())).toMatchObject({ saved: false, public: null, profile: { published: false } });

    expect((await player.save({ published: false })).status).toBe(200);
    expect((await publicRead("Bridger")).status).toBe(404);
    expect((await player.save()).status).toBe(200);
    const shown = await publicRead("bRIDGER");
    expect(shown.headers.get("Cache-Control")).toBe("no-store");
    expect(shown.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = await shown.json() as Record<string, unknown>;
    expect(publicProfile.validate(body).errors).toEqual([]);
    expect(body).toEqual({ id: player.id, handle: "Bridger", bio: EDIT.bio, banner: "stars", color: "tide",
      member_since: new Date().toISOString().slice(0, 10), badges: expect.any(Array), character: {}, showcase: [bunny.id] });
    for (const secret of [xuid, "Private Tag", "test.invalid", "Secret Gamertag"]) expect(JSON.stringify(body)).not.toContain(secret);
    expect((await player.mine()).public).toEqual(body);

    expect((await player.save({ published: false })).status).toBe(200);
    expect((await publicRead("Bridger")).status).toBe(404);
  });

  it("omits every hidden section", async () => {
    const player = await account({ handle: "Minimal" });
    await player.save({ visible: [] });
    expect(await (await publicRead("Minimal")).json()).toEqual({ id: player.id, handle: "Minimal", bio: EDIT.bio, banner: "stars", color: "tide" });
  });

  it("erases the saved profile on deletion, keeping the username", async () => {
    const player = await account({ handle: "Vanisher" });
    await player.save();
    expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect((await publicRead("Vanisher")).status).toBe(404);
    expect(await sql("SELECT * FROM profiles WHERE account_id = ?", player.id)).toEqual([]);
    expect(await player.mine()).toMatchObject({ handle: "Vanisher", saved: false });
  });

  it("erases deleted profile content while keeping a redacted open case in the moderation queue", async () => {
    const player = await account({ handle: "ReportedDelete" }), reporter = await account(), moderator = await account({ role: "moderator" });
    expect((await player.save({ bio: "Reported bio" })).status).toBe(200);
    expect((await reporter.post("/profiles/ReportedDelete/reports", { reason: "spam", details: "Already reviewed" })).status).toBe(200);
    const [resolved] = await sql<{ id: number }>("SELECT id FROM profile_reports WHERE account_id = ?", player.id);
    expect((await moderator.post(`/staff/profiles/reports/${resolved!.id}/resolve`, { note: "Reviewed" })).status).toBe(200);
    expect((await reporter.post("/profiles/ReportedDelete/reports", { reason: "spam", details: "Reporter text" })).status).toBe(200);
    expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect((await player.save({ bio: "Reported bio" })).status).toBe(200);
    expect((await publicRead("ReportedDelete")).status).toBe(200);
    expect((await reporter.get("/staff/profiles/reports")).status).toBe(403);
    const reports = await (await moderator.get("/staff/profiles/reports")).json() as { account_id: string }[];
    expect(reports.filter(row => row.account_id === player.id)).toEqual([
      expect.objectContaining({ status: "open", reason: "spam", handle: "", bio: "", details: "", current_handle: "ReportedDelete" }),
    ]);
    expect((await player.save({ bio: "New profile text" })).status).toBe(200);
    for (const details of ["New evidence", "Duplicate evidence"]) {
      expect((await reporter.post("/profiles/ReportedDelete/reports", { reason: "spam", details })).status).toBe(200);
    }
    const fresh = await (await moderator.get("/staff/profiles/reports")).json() as { account_id: string }[];
    expect(fresh.filter(row => row.account_id === player.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "open", handle: "", bio: "", details: "" }),
      expect.objectContaining({ status: "open", handle: "ReportedDelete", bio: "New profile text", details: "New evidence" }),
    ]));
    expect(fresh.filter(row => row.account_id === player.id)).toHaveLength(2);
  });

  it("requires a session, CSRF, the site's origin and a username", async () => {
    const player = await account();
    expect((await exports.default.fetch("https://api.test/v1/me/profile")).status).toBe(401);
    expect((await exports.default.fetch("https://api.test/v1/me/profile", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await player.post("/me/profile", EDIT, { "X-Cinnabar-CSRF": "wrong" })).status).toBe(403);
    expect((await player.post("/me/profile", EDIT, { Origin: "https://evil.test" })).status).toBe(403);
    expect((await player.save()).status).toBe(409);
  });

  it("requires the website Origin on every authenticated profile write", async () => {
    const player = await account({ handle: "OriginPlayer" }), moderator = await account({ role: "admin" });
    expect((await player.save()).status).toBe(200);
    expect((await moderator.post("/profiles/OriginPlayer/reports", { reason: "spam" })).status).toBe(200);
    const [report] = await sql<{ id: number }>("SELECT id FROM profile_reports WHERE account_id = ?", player.id);
    for (const [actor, path, body] of [
      [player, "/me/profile", EDIT],
      [player, "/me/profile/username", { username: "OtherOriginName" }],
      [player, "/me/profile/delete", undefined],
      [moderator, "/me/username", { username: "OriginStaff" }],
      [moderator, "/me/xbox/link-code", undefined],
      [moderator, "/profiles/OriginPlayer/reports", { reason: "spam" }],
      [moderator, `/staff/profiles/reports/${report!.id}/resolve`, { note: "Checked" }],
      [moderator, "/staff/profiles/hide", { id: player.id, hidden: true, reason: "Checked" }],
      [moderator, "/staff/people/suspend", { account_id: player.id, suspended: true, reason: "Checked" }],
    ] as const) {
      expect((await actor.post(path, body, { Origin: null })).status, path).toBe(403);
    }
    expect((await publicRead("OriginPlayer")).status).toBe(200);
  });

  it("refuses unbounded, disguised or invented content", async () => {
    const player = await account({ handle: "Careful" });
    for (const edit of [{ bio: "x".repeat(161) }, { bio: "two\nlines" }, { bio: "abc\u202Edcb" }, { bio: "zero\u200Bwidth" }, { bio: "\ud800" }, { bio: "e" + "\u0301".repeat(6) },
      { bio: 7 }, { color: "#ff0000" }, { banner: "https://evil.test/a.png" }, { showcase: ["cinnabar:not_an_item"] }, { showcase: Array(2).fill(bunny.id) },
      { showcase: catalog.items.slice(0, 7).map(item => item.id) }, { visible: ["email"] }, { badges: ["developer"] }]) {
      expect((await player.save(edit)).status, JSON.stringify(edit)).toBe(400);
    }
    expect((await player.mine()).saved).toBe(false);
    // Markup is text, and emoji sequences count as what they are.
    expect((await player.save({ bio: "<b>hi</b> 👩‍🚀" })).status).toBe(200);
  });

  it("limits edits per account and forgets them after the window", async () => {
    const player = await account({ handle: "Busy" });
    for (let i = 0; i < 20; i++) expect((await player.save()).status).toBe(200);
    expect((await player.save()).status).toBe(429);
    await sql("UPDATE profile_edits SET at = at - 600000 WHERE account_id = ?", player.id);
    expect((await player.save()).status).toBe(200);
  });

  it("hides a suspended player's profile but still lets them take it down", async () => {
    const player = await account({ handle: "Benched" });
    await player.save();
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", player.id);
    expect((await publicRead("Benched")).status).toBe(404);
    expect((await player.save()).status).toBe(403);
    expect((await player.save({ published: false })).status).toBe(200);
  });
});

describe("handles", () => {
  it.each(["C1nnabar", "cinnabar_team", "Adm1n", "_staff_", "Support", "m0jang", "setup", "Clips", "dashboard", "Dev"])("reserves %s", async username => {
    const player = await account();
    expect((await player.post("/me/profile/username", { username })).status).toBe(400);
    expect((await player.post("/me/username", { username })).status).toBe(400);
  });

  it("rejects a null first username and lets the player claim a handle and publish", async () => {
    const player = await account();
    expect((await player.post("/me/profile/username", { username: null })).status).toBe(400);
    expect((await player.mine()).handle).toBeNull();
    expect((await player.post("/me/profile/username", { username: "FirstHandle" })).status).toBe(200);
    expect((await player.save()).status).toBe(200);
    expect((await publicRead("FirstHandle")).status).toBe(200);
  });

  it("claims and renames a profile-only handle during unrelated marketplace publication failures", async () => {
    const player = await account({ handle: "SoloProfile" }), claimant = await account(), legacy = await account();
    expect((await player.save()).status).toBe(200);
    await sql("INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES ('private-draft', ?, '', '', '', '', 0)", player.id);
    const publish = vi.spyOn(MarketplaceSnapshots.prototype, "publish").mockRejectedValue(new Error("Catalogue unavailable"));
    try {
      // The marketplace route still reports its publication failure.
      expect((await legacy.post("/me/username", { username: "LegacyPlayer" })).status).toBe(503);
      expect(publish).toHaveBeenCalledOnce();
      publish.mockClear();

      const renamed = await player.post("/me/profile/username", { username: "NewSoloProfile" });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ handle: "NewSoloProfile", handle_change_at: expect.any(String) });
      expect((await publicRead("SoloProfile")).status).toBe(404);
      expect((await publicRead("NewSoloProfile")).status).toBe(200);
      expect((await player.post("/me/profile/username", { username: "NextSoloProfile" })).status).toBe(409);
      expect((await claimant.post("/me/profile/username", { username: "FirstSoloProfile" })).status).toBe(200);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it("refreshes public marketplace attribution before returning a successful rename", async () => {
    const player = await account({ handle: "OldCreator" });
    await sql("INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES ('rename-mod', ?, '', '', '', '', 0)", player.id);
    await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at, signature, statement)
      VALUES (77002, 'rename-mod', '1.0.0', ?, 1, '{}', 0, 'approved', 0, 0, 's', '{}')`, "c".repeat(64));
    await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (77002, '{}', 'rename', 'manual')");
    await sql("INSERT INTO mod_approvals (version_id, account_id, admin, at) VALUES (77002, ?, 1, 0)", player.id);
    await hub().recoverModPublications();
    const attribution = async (handle: string) => {
      const detail = await exports.default.fetch("https://api.test/v1/mods/rename-mod");
      const catalogue = await exports.default.fetch("https://api.test/v1/mods");
      expect(detail.status).toBe(200);
      expect(catalogue.status).toBe(200);
      const summary = { slug: "rename-mod", creator: player.id, creator_name: handle, reviewed_by: handle };
      expect(await detail.json()).toMatchObject({ ...summary, history: [{ reviewers: [handle] }] });
      expect(await catalogue.json()).toContainEqual(expect.objectContaining(summary));
    };
    await attribution("OldCreator");
    expect((await player.post("/me/profile/username", { username: "NewCreator" })).status).toBe(200);
    await attribution("NewCreator");

    const outage = vi.spyOn(MarketplaceSnapshots.prototype, "publish").mockRejectedValue(new Error("Catalogue unavailable"));
    try {
      const unchanged = await player.post("/me/profile/username", { username: "NewCreator" });
      expect(unchanged.status).toBe(200);
      expect(await unchanged.json()).toMatchObject({ handle: "NewCreator" });
      expect(outage).not.toHaveBeenCalled();
    } finally {
      outage.mockRestore();
    }

    const reviewer = await account({ handle: "OldReviewer", role: "moderator" });
    await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at, signature, statement, pulled)
      VALUES (77000, 'rename-mod', '0.9.0', ?, 1, '{}', 0, 'approved', 0, 0, 's', '{}', 1)`, "b".repeat(64));
    await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (77000, '{}', 'old-rename', 'manual')");
    await sql("INSERT INTO mod_approvals (version_id, account_id, admin, at) VALUES (77000, ?, 0, 0)", reviewer.id);
    await hub().recoverModPublications();
    const history = async () => {
      const detail = await exports.default.fetch("https://api.test/v1/mods/rename-mod");
      expect(detail.status).toBe(200);
      return (await detail.json() as { history: unknown[] }).history;
    };
    expect(await history()).toContainEqual(expect.objectContaining({ version: "0.9.0", pulled: true, reviewers: ["OldReviewer"] }));
    const publish = vi.spyOn(MarketplaceSnapshots.prototype, "publish").mockRejectedValueOnce(new Error("Catalogue unavailable"));
    try {
      expect((await reviewer.post("/me/profile/username", { username: "NewReviewer" })).status).toBe(503);
      expect((await reviewer.mine()).handle).toBe("NewReviewer");
      expect(await history()).toContainEqual(expect.objectContaining({ version: "0.9.0", pulled: true, reviewers: ["OldReviewer"] }));
      expect((await reviewer.post("/me/profile/username", { username: "NewReviewer" })).status).toBe(200);
      expect(await history()).toContainEqual(expect.objectContaining({ version: "0.9.0", pulled: true, reviewers: ["NewReviewer"] }));
    } finally {
      publish.mockRestore();
    }
  });

  it("acknowledges a completed rename when another listing fails during publication", async () => {
    const creator = await account({ handle: "PriorCredit" }), other = await account({ handle: "OtherCredit" }), legacy = await account();
    for (const [id, slug, owner] of [[77011, "credited", creator.id], [77012, "unrelated", other.id]] as const) {
      await sql("INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES (?, ?, '', '', '', '', 0)", slug, owner);
      await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at, signature, statement)
        VALUES (?, ?, '1.0.0', ?, 1, '{}', 0, 'approved', 0, 0, 's', '{}')`, id, slug, id.toString(16).padStart(64, "0"));
      await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (?, '{}', ?, 'manual')", id, slug);
    }
    await hub().recoverModPublications();

    const write = env.API_CACHE.put.bind(env.API_CACHE);
    let queued = false, failCatalogue = true;
    const put = vi.spyOn(env.API_CACHE, "put").mockImplementation(async (key, value, options) => {
      if (key === listingKey("unrelated")) throw new Error("Unrelated listing unavailable");
      if (key === CATALOGUE_KEY && failCatalogue) {
        failCatalogue = false;
        throw new Error("Catalogue unavailable during rename");
      }
      const result = await write(key, value, options);
      if (key === CATALOGUE_KEY && !queued) {
        queued = true;
        await sql("UPDATE mod_versions SET grants = grants WHERE id = 77012");
      }
      return result;
    });
    try {
      expect((await creator.post("/me/profile/username", { username: "CurrentCredit" })).status).toBe(503);
      const stale = await exports.default.fetch("https://api.test/v1/mods");
      expect(await stale.json()).toContainEqual(expect.objectContaining({ slug: "credited", creator_name: "PriorCredit" }));
      const retry = await creator.post("/me/profile/username", { username: "CurrentCredit" });
      expect(queued).toBe(true);
      const detail = await exports.default.fetch("https://api.test/v1/mods/credited");
      const catalogue = await exports.default.fetch("https://api.test/v1/mods");
      expect(await detail.json()).toMatchObject({ creator_name: "CurrentCredit" });
      expect(await catalogue.json()).toContainEqual(expect.objectContaining({ slug: "credited", creator_name: "CurrentCredit" }));
      expect((await creator.post("/me/profile/username", { username: "CurrentCredit" })).status).toBe(200);
      expect(retry.status).toBe(200);
      expect((await legacy.post("/me/username", { username: "LegacyCredit" })).status).toBe(503);
    } finally {
      put.mockRestore();
      await hub().recoverModPublications();
    }
  });

  it.each([false, true])("handles a historical reviewer rename when an older catalogue still credits them: %s", async oldCredit => {
    const creator = await account({ handle: oldCredit ? "StaleCreator" : "HistoryCreator" });
    const oldName = oldCredit ? "StaleReviewer" : "HistoryReviewer";
    const newName = oldCredit ? "NewStaleReviewer" : "CurrentReviewer";
    const reviewer = await account({ handle: oldName });
    const slug = oldCredit ? "stale-reviewer" : "history-reviewer";
    const firstVersion = oldCredit ? 77121 : 77021;
    await sql("INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES (?, ?, '', '', '', '', 0)", slug, creator.id);
    for (const [id, version] of [[firstVersion, "1.0.0"], [firstVersion + 1, "2.0.0"]] as const) {
      if (version === "2.0.0" && oldCredit) await hub().recoverModPublications();
      await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at, signature, statement)
        VALUES (?, ?, ?, ?, 1, '{}', 0, 'approved', 0, 0, 's', '{}')`, id, slug, version, id.toString(16).padStart(64, "0"));
      await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (?, '{}', ?, 'manual')", id, `${slug}-${version}`);
      if (version === "1.0.0") await sql("INSERT INTO mod_approvals (version_id, account_id, admin, at) VALUES (?, ?, 0, 0)", id, reviewer.id);
    }
    if (!oldCredit) await hub().recoverModPublications();
    // A publication attempt will include the update_pending transition for this same slug.
    await sql(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at)
      VALUES (?, '3.0.0', ?, 1, '{}', 0, 'submitted', 1)`, slug, "e".repeat(64));
    const write = env.API_CACHE.put.bind(env.API_CACHE);
    const put = vi.spyOn(env.API_CACHE, "put").mockImplementation(async (key, value, options) => {
      if (key === CATALOGUE_KEY) throw new Error("Catalogue unavailable");
      return write(key, value, options);
    });
    try {
      if (oldCredit) {
        const legacy = await account();
        expect((await legacy.post("/me/username", { username: "MarketFallback" })).status).toBe(503);
        const detail = await (await exports.default.fetch(`https://api.test/v1/mods/${slug}`)).json();
        expect(detail).toMatchObject({ version: "2.0.0" });
      }
      const renamed = await reviewer.post("/me/profile/username", { username: newName });
      const detail = await (await exports.default.fetch(`https://api.test/v1/mods/${slug}`)).json<{ history: unknown[] }>();
      expect(detail.history).toContainEqual(expect.objectContaining({ version: "1.0.0", reviewers: [newName] }));
      const catalogue = await (await exports.default.fetch("https://api.test/v1/mods")).json();
      expect(catalogue).toContainEqual(expect.objectContaining({ slug, reviewed_by: oldCredit ? oldName : "", update_pending: false }));
      const expected = oldCredit ? 503 : 200;
      expect((await reviewer.post("/me/profile/username", { username: newName })).status).toBe(expected);
      expect(renamed.status).toBe(expected);
    } finally {
      put.mockRestore();
    }
    expect((await reviewer.post("/me/profile/username", { username: newName })).status).toBe(200);
    const catalogue = await (await exports.default.fetch("https://api.test/v1/mods")).json();
    expect(catalogue).toContainEqual(expect.objectContaining({ slug, version: "2.0.0", reviewed_by: "" }));
  });

  it("finishes a queued withdrawal before acknowledging a rename of its still-public creator", async () => {
    const creator = await account({ handle: "PriorWithdrawn" });
    const slug = "withdrawing-credit";
    await sql("INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES (?, ?, '', '', '', '', 0)", slug, creator.id);
    await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, signature, statement)
      VALUES (77015, ?, '1.0.0', ?, 1, '{}', 0, 'approved', 0, 's', '{}')`, slug, "d".repeat(64));
    await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (77015, '{}', ?, 'manual')", slug);
    await hub().recoverModPublications();
    const read = () => exports.default.fetch(`https://api.test/v1/mods/${slug}`);
    expect(await (await read()).json()).toMatchObject({ creator_name: "PriorWithdrawn" });
    await sql("UPDATE mod_listings SET hidden = 1 WHERE slug = ?", slug);
    expect((await read()).status).toBe(200);
    expect((await creator.post("/me/profile/username", { username: "AfterWithdrawal" })).status).toBe(200);
    expect((await read()).status).toBe(404);
    expect(await (await exports.default.fetch("https://api.test/v1/mods")).json()).not.toContainEqual(expect.objectContaining({ slug }));
  });

  it("renames once a month and holds the old name for everyone", async () => {
    const player = await account({ handle: "OldName" }), other = await account();
    await player.save();
    expect((await player.post("/me/profile/username", { username: "NewName" })).status).toBe(200);
    expect((await publicRead("OldName")).status).toBe(404);
    expect((await publicRead("NewName")).status).toBe(200);
    expect((await player.post("/me/profile/username", { username: "ThirdName" })).status).toBe(409);
    expect((await player.mine()).handle_change_at).toMatch(/^\d{4}-/);
    for (const path of ["/me/username", "/me/profile/username"]) expect((await other.post(path, { username: "oldname" })).status).toBe(409);
    await sql("UPDATE username_holds SET until = 0");
    await sql("UPDATE username_changes SET at = 0");
    expect((await other.post("/me/username", { username: "oldname" })).status).toBe(200);
    expect((await player.post("/me/profile/username", { username: "ThirdName" })).status).toBe(200);
  });

  it("doesn't publish a name that was reserved after it was chosen", async () => {
    const player = await account();
    await sql("UPDATE accounts SET username = 'Profiles' WHERE id = ?", player.id);
    expect((await player.save()).status).toBe(409);
    await sql("UPDATE accounts SET username = 'Legit' WHERE id = ?", player.id);
    expect((await player.save()).status).toBe(200);
    await sql("UPDATE accounts SET username = 'Profiles' WHERE id = ?", player.id);
    expect((await publicRead("Profiles")).status).toBe(404);
  });
});

describe("badges", () => {
  it("follows server records and ignores what players send", async () => {
    const xuid = "2535400000071101";
    const player = await account({ handle: "Badged", xuid });
    await sql("UPDATE accounts SET created_at = ? WHERE id = ?", Date.UTC(2027, 0, 1), player.id);
    await player.save();
    const badges = async () => (await (await publicRead("Badged")).json() as { badges: string[] }).badges;
    expect(await badges()).toEqual([]);
    await sql("UPDATE accounts SET created_at = ? WHERE id = ?", Date.UTC(2027, 0, 1) - 1, player.id);
    const staff = await account({ role: "admin" });
    await game(xuid);
    expect((await staff.post("/staff/roles", { action: "grant", gamertag: "Secret Gamertag", reason: "Badge test" })).status).toBe(200);
    await sql("UPDATE accounts SET role = 'admin' WHERE id = ?", player.id);
    // An unpublished listing earns nothing.
    await sql("INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES ('badge-mod', ?, '', '', '', '', 0)", player.id);
    expect(await badges()).toEqual(["developer", "contributor", "early_adopter"]);
    await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, signature, statement)
      VALUES (77001, 'badge-mod', '1.0.0', 'x', 1, '{}', 0, 'approved', 0, 's', 's')`);
    await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (77001, '{}', 'badge', 'manual')");
    expect(await badges()).toEqual(["developer", "contributor", "verified_creator", "early_adopter"]);
    await sql("UPDATE mod_versions SET pulled = 1 WHERE id = 77001");
    const [membership] = await sql<{ id: number }>("SELECT id FROM contributors WHERE xuid = ?", xuid);
    expect((await staff.post("/staff/roles", { action: "revoke", id: membership!.id, reason: "Badge test" })).status).toBe(200);
    await sql("UPDATE accounts SET role = 'player' WHERE id = ?", player.id);
    expect(await badges()).toEqual(["early_adopter"]);
  });
});

describe("outfits", () => {
  it("captures an already-visible outfit when linking Xbox and clears it on unlink", async () => {
    const player = await account({ handle: "LinkDresser" });
    const character = async () => (await (await publicRead("LinkDresser")).json() as { character?: object }).character;
    const visible = await game("2535400000071204"), hidden = await game("2535400000071205", false);
    visible.send({ type: "loadout", revision: 1, slots: { head: bunny.id } });
    hidden.send({ type: "loadout", revision: 1, slots: { back: wings.id } });
    await settled(visible);
    await settled(hidden);
    expect((await player.save()).status).toBe(200);
    expect(await character()).toEqual({});

    const link = async (client: Client) => {
      const issued = await player.post("/me/xbox/link-code");
      expect(issued.status).toBe(200);
      const { code } = await issued.json() as { code: string };
      client.send({ type: "account_link", code });
      expect(await client.next()).toMatchObject({ type: "account_link_result", ok: true });
    };
    await link(visible);
    expect(await character()).toEqual({ head: bunny.id });
    expect((await player.post("/me/xbox/unlink", undefined, { Origin: null })).status).toBe(403);
    expect(await character()).toEqual({ head: bunny.id });
    expect((await player.post("/me/xbox/unlink")).status).toBe(204);
    expect(await character()).toEqual({});
    expect(await sql("SELECT outfit FROM profiles WHERE account_id = ?", player.id)).toEqual([{ outfit: "{}" }]);
    await link(hidden);
    expect(await character()).toEqual({});
  });

  it("remembers the last visible outfit, never a hidden one, and only for players with a profile", async () => {
    const xuid = "2535400000071201";
    const player = await account({ handle: "Dresser", xuid });
    const character = async () => (await (await publicRead("Dresser")).json() as { character?: object }).character;
    const client = await game(xuid);
    client.send({ type: "loadout", revision: 1, slots: { head: bunny.id } });
    await settled(client);
    await player.save();
    expect(await character()).toEqual({ head: bunny.id });
    client.send({ type: "loadout", revision: 2, slots: { back: wings.id } });
    await settled(client);
    expect(await character()).toEqual({ back: wings.id });
    client.send({ type: "visibility", visible: false });
    client.send({ type: "loadout", revision: 3, slots: { head: bunny.id } });
    await settled(client);
    expect(await character()).toEqual({ back: wings.id });
    await player.save({ visible: ["badges"] });
    expect(await sql("SELECT outfit FROM profiles WHERE account_id = ?", player.id)).toEqual([{ outfit: "{}" }]);
  });

  it("keeps a hidden socket's outfit off the profile even with visible sibling sockets", async () => {
    const xuid = "2535400000071203";
    const player = await account({ handle: "SplitWardrobe", xuid });
    const character = async () => (await (await publicRead("SplitWardrobe")).json() as { character?: object }).character;
    const visible = await game(xuid), hidden = await game(xuid, false);
    visible.send({ type: "loadout", revision: 1, slots: { head: bunny.id } });
    await settled(visible);
    expect((await player.save()).status).toBe(200);
    expect(await character()).toEqual({ head: bunny.id });

    hidden.send({ type: "loadout", revision: 2, slots: { back: wings.id } });
    await settled(hidden);
    expect(await character()).toEqual({ head: bunny.id });
    visible.close();
    await visible.closed;
    const joined = await game(xuid);
    expect((await player.save()).status).toBe(200);
    expect(await character()).toEqual({ head: bunny.id });

    // The originating socket can share its outfit by making itself visible.
    hidden.send({ type: "visibility", visible: true });
    await settled(hidden);
    expect(await character()).toEqual({ back: wings.id });
    hidden.send({ type: "visibility", visible: false });
    hidden.send({ type: "loadout", revision: 3, slots: {} });
    await settled(hidden);
    for (const client of [hidden, joined]) { client.close(); await client.closed; }
    expect(await character()).toEqual({ back: wings.id });
  });

  it("drops showcased and worn items the player no longer owns", async () => {
    const xuid = "2535400000071202", item = "cinnabar:gone";
    const player = await account({ handle: "Lapsed", xuid });
    const client = await game(xuid);
    client.send({ type: "loadout", revision: 1, slots: { back: wings.id } });
    await settled(client);
    await player.save();
    await sql("UPDATE profiles SET showcase = ?, outfit = ? WHERE account_id = ?", JSON.stringify([item, bunny.id]), JSON.stringify({ head: item, back: wings.id }), player.id);
    expect(await (await publicRead("Lapsed")).json()).toMatchObject({ showcase: [bunny.id], character: { back: wings.id } });
    expect(Object.keys((await (await publicRead("Lapsed")).json() as { character: object }).character)).toEqual(["back"]);
    // Saving again with the withdrawn item still listed must not lock the editor.
    expect((await player.save({ showcase: [item, bunny.id] })).status).toBe(200);
  });

  it("never exposes an older outfit without provenance from the currently linked Xbox account", async () => {
    const xuid = "2535400000071206";
    const player = await account({ handle: "OldWardrobe", xuid });
    await player.save();
    // Pre-upgrade rows carry only the outfit, even when its items are free and the player has another Xbox linked.
    await sql("UPDATE profiles SET outfit = ? WHERE account_id = ?", JSON.stringify({ head: bunny.id }), player.id);
    const character = async () => (await (await publicRead("OldWardrobe")).json() as { character: object }).character;
    expect(await character()).toEqual({});
    const client = await game(xuid);
    client.send({ type: "loadout", revision: 1, slots: { head: bunny.id } });
    await settled(client);
    expect(await character()).toEqual({ head: bunny.id });
    await sql("UPDATE xbox_links SET xuid = ? WHERE account_id = ?", "2535400000071207", player.id);
    expect(await character()).toEqual({});
  });
});

describe("player list lookups", () => {
  it("names a published profile only for a visible player who allows it", async () => {
    const xuid = "2535400000071301", quiet = "2535400000071302";
    const player = await account({ handle: "Findable", xuid });
    await account({ handle: "Unfindable", xuid: quiet });
    const watcher = await game("2535400000071303");
    const uuid = await identityUuid(xuid);
    const lookup = async () => { watcher.send({ type: "lookup", id: 1, xuids: [xuid, quiet], uuids: [uuid] }); return await watcher.next(); };
    await player.save();
    // Published but not playing: the answer must not differ from a stranger's.
    expect(await lookup()).toEqual({ type: "lookup_result", id: 1, cinnabar: [], cinnabar_uuids: [] });
    const client = await game(xuid, true, "Findable Signed");
    const staff = await account({ role: "admin" });
    expect((await staff.post("/staff/roles", { action: "grant", gamertag: "Findable Signed", reason: "Lookup test" })).status).toBe(200);
    await game(quiet);
    const found = { type: "lookup_result", id: 1, cinnabar: [xuid, quiet], cinnabar_uuids: [uuid], contributors: [xuid, uuid] };
    expect(await lookup()).toEqual({ ...found, profiles: [{ id: xuid, handle: "Findable" }, { id: uuid, handle: "Findable" }] });
    await player.save({ visible: ["badges"] });
    expect(await lookup()).toEqual(found);
    await player.save({ published: false });
    expect(await lookup()).toEqual(found);
    await player.save();
    client.send({ type: "visibility", visible: false });
    await settled(client);
    expect(await lookup()).toEqual({ type: "lookup_result", id: 1, cinnabar: [quiet], cinnabar_uuids: [] });
  });

  it("keeps contributor marks and profile links together for retained presence until profile deletion", async () => {
    const xuid = "2535400000071304";
    const player = await account({ handle: "Departed", xuid });
    const client = await game(xuid, true, "Departed Signed");
    const watcher = await game("2535400000071305");
    const staff = await account({ role: "admin" });
    expect((await staff.post("/staff/roles", { action: "grant", gamertag: "Departed Signed", reason: "Retained lookup test" })).status).toBe(200);
    expect((await player.save()).status).toBe(200);
    const uuid = await identityUuid(xuid);
    const lookup = async () => {
      watcher.send({ type: "lookup", id: 1, xuids: [xuid], uuids: [uuid] });
      return watcher.next();
    };
    client.close();
    await client.closed;
    const found = { type: "lookup_result", id: 1, cinnabar: [xuid], cinnabar_uuids: [uuid], contributors: [xuid, uuid] };
    const linked = { ...found, profiles: [{ id: xuid, handle: "Departed" }, { id: uuid, handle: "Departed" }] };
    expect(await lookup()).toEqual(linked);
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", player.id);
    expect(await lookup()).toEqual(found);
    expect((await publicRead("Departed")).status).toBe(404);
    await sql("UPDATE accounts SET suspended = 0 WHERE id = ?", player.id);
    expect(await lookup()).toEqual(linked);
    expect((await staff.post("/staff/profiles/hide", { id: player.id, hidden: true, reason: "Retained profile test" })).status).toBe(200);
    expect(await lookup()).toEqual(found);
    expect((await publicRead("Departed")).status).toBe(404);
    expect((await staff.post("/staff/profiles/hide", { id: player.id, hidden: false, reason: "Retained profile test" })).status).toBe(200);
    expect(await lookup()).toEqual(linked);
    expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect(await lookup()).toEqual(found);
    expect((await publicRead("Departed")).status).toBe(404);
  });
});

describe("reports and moderation", () => {
  it("keeps what was reported, bounds reports, and lets staff hide a profile for good", async () => {
    const player = await account({ handle: "Reported" }), reporter = await account({ handle: "Watchful" });
    const moderator = await account({ role: "moderator" }), admin = await account({ role: "admin" });
    await player.save({ bio: "Something rude" });
    const report = { reason: "abusive", details: "Rude bio" };
    expect((await player.post("/profiles/Reported/reports", report)).status).toBe(409);
    expect((await reporter.post("/profiles/Reported/reports", { reason: "because" })).status).toBe(400);
    expect((await reporter.post("/profiles/NobodyAtAll/reports", report)).status).toBe(404);
    for (let i = 0; i < 2; i++) expect((await reporter.post("/profiles/Reported/reports", report)).status).toBe(200);
    await player.save({ bio: "Perfectly polite" });
    expect((await reporter.get("/staff/profiles/reports")).status).toBe(403);
    const list = async () => (await (await moderator.get("/staff/profiles/reports")).json() as { id: number; account_id: string }[]).filter(row => row.account_id === player.id);
    const open = await list();
    expect(open).toEqual([expect.objectContaining({ bio: "Something rude", reason: "abusive", status: "open", hidden: false, reporter_name: "Watchful" })]);

    expect((await reporter.post("/staff/profiles/hide", { id: player.id, hidden: true, reason: "no" })).status).toBe(403);
    expect((await moderator.post("/staff/profiles/hide", { id: player.id, hidden: true, reason: "" })).status).toBe(400);
    await sql("UPDATE web_sessions SET created_at = created_at - ? WHERE account_id = ?", 10 * 60_000, moderator.id);
    expect((await moderator.post("/staff/profiles/hide", { id: player.id, hidden: true, reason: "Rude bio" })).status).toBe(401);
    await sql("UPDATE web_sessions SET created_at = created_at + ? WHERE account_id = ?", 10 * 60_000, moderator.id);
    expect((await moderator.post("/staff/profiles/hide", { id: player.id, hidden: true, reason: "Rude bio" })).status).toBe(200);
    expect((await moderator.post(`/staff/profiles/reports/${open[0]!.id}/resolve`, { note: "Hidden" })).status).toBe(200);
    expect((await publicRead("Reported")).status).toBe(404);
    expect(await player.mine()).toMatchObject({ public: null, hidden_reason: "Rude bio" });
    expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect((await player.save()).status).toBe(200);
    expect((await publicRead("Reported")).status).toBe(404);
    expect((await moderator.post("/staff/profiles/hide", { id: player.id, hidden: false, reason: "ok" })).status).toBe(403);
    expect((await admin.post("/staff/profiles/hide", { id: player.id, hidden: false, reason: "Fixed" })).status).toBe(200);
    expect((await publicRead("Reported")).status).toBe(200);
    const audit = await (await admin.get("/staff/audit")).json() as { action: string; target: string }[];
    expect(audit.filter(entry => entry.target === player.id).map(entry => entry.action)).toEqual(["restored profile", "resolved profile report", "hid profile"]);
  });

  it("limits reports per day and protects staff from junior staff", async () => {
    const reporter = await account(), owner = await account({ email: OWNER_EMAIL, handle: "TheBoss" }), moderator = await account({ role: "moderator" });
    await owner.save();
    for (let i = 0; i < 10; i++) await sql("INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at) VALUES (?, ?, 'spam', '', '', '', ?)",
      `target-${i}`, reporter.id, Date.now());
    expect((await reporter.post("/profiles/TheBoss/reports", { reason: "spam" })).status).toBe(429);
    expect((await moderator.post("/staff/profiles/hide", { id: owner.id, hidden: true, reason: "coup" })).status).toBe(403);
  });
});
