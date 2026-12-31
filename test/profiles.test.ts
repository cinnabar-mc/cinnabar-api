import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { deflateSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import schema from "../schema/v1.json";
import catalog from "../src/catalog.json";
import { identityUuid } from "../src/identity";
import { Hub } from "../src/hub";
import { sha256Base64Url } from "../src/marketplace/auth";
import { CATALOGUE_KEY, listingKey, MarketplaceSnapshots } from "../src/marketplace/snapshots";
import { MarketplaceStore } from "../src/marketplace/store";
import { sha256 } from "../src/marketplace/uploads";
import { BADGES, MAX_SKIN_BYTES, MAX_WS_SKIN_BASE64, MAX_WS_SKIN_BYTES, SECTIONS } from "../src/profiles/policy";
import { ProfileStore, type ProfileResult } from "../src/profiles/store";
import { MAX_FRAME_BYTES, validatorFor } from "../src/protocol";
import { pngChunk, pngIcon } from "./component-fixtures";
import { hub, installFakeIssuer, login, type Client } from "./helpers";

const SITE = "https://site.test";
const OWNER_EMAIL = "2535400000009001@test.invalid";
const bunny = catalog.items.find(item => item.id === "cinnabar:bunny_ears")!;
const wings = catalog.items.find(item => item.slot === "back")!;
const publicProfile = validatorFor("PublicProfile");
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
interface Mine { handle: string | null; saved: boolean; profile: typeof EDIT; public: Record<string, unknown> | null; hidden_reason: string | null; badges: string[]; handle_change_at: string | null;
  skin: { url: string; slim: boolean; source: "upload" | "client" } | null }

interface Report { id: number; account_id: string; reporter: string | null; reporter_name: string | null; status: string; reason: string; handle: string; bio: string; details: string }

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
      body: body instanceof Uint8Array ? body : body === undefined ? undefined : JSON.stringify(body) });
  };
  const { account: { id } } = await (await get("/me")).json() as { account: { id: string } };
  if (o.xuid) await sql("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES (?, ?, ?, 0)", o.xuid, id, `Private Tag ${serial}`);
  if (o.role) await sql("UPDATE accounts SET role = ? WHERE id = ?", o.role, id);
  if (o.handle) expect((await post("/me/profile/username", { username: o.handle })).status).toBe(200);
  const mine = async () => await (await get("/me/profile")).json() as Mine;
  return { id, get, post, mine, caller: { session, csrf },
    upload: (bytes: Uint8Array, query = "", extra: Record<string, string | null> = {}) =>
      post("/me/profile/skin" + query, bytes, { "Content-Type": "image/png", ...extra }),
    save: (edit: object = {}) => post("/me/profile", { ...EDIT, ...edit }) };
}
async function game(xuid: string, visible = true, xname = "Secret Gamertag") {
  const { client } = await login({ xuid, xname, visible });
  sockets.push(client);
  return client;
}
/** Stores a signed, approved version of `slug`, creating its listing; nothing is projected until the next publication. */
async function liveVersion(id: number, slug: string, version: string, creator: string, reviewer: string) {
  await sql(`INSERT OR IGNORE INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES (?, ?, '', '', '', '', 0)`, slug, creator);
  await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at, signature, statement)
    VALUES (?, ?, ?, ?, 1, '{}', 0, 'approved', 0, 0, 's', '{}')`, id, slug, version, id.toString(16).padStart(64, "0"));
  await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (?, '{}', ?, 'manual')", id, `${slug}-${version}`);
  await sql("INSERT INTO mod_approvals (version_id, account_id, admin, at) VALUES (?, ?, 1, 0)", id, reviewer);
}
const publicMod = async (slug: string) => {
  const catalogue = await (await exports.default.fetch("https://api.test/v1/mods")).json() as { slug: string }[];
  const detail = await exports.default.fetch(`https://api.test/v1/mods/${slug}`);
  return { summary: catalogue.find(mod => mod.slug === slug), detail: detail.status === 200 ? await detail.json() as object : null };
};
/** A round trip on the same socket, so everything sent before it has been handled. */
const settled = (client: Client) => client.lookup([], 99);

describe("publishing", () => {
  it("can default to a minimal profile while preserving explicit privacy and deletion", async () => {
    const xuid = "2535400000071002";
    const player = await account({ handle: "DefaultPlayer", xuid });
    await runInDurableObject(hub(), (_, state) => {
      const storage = state.storage.sql;
      const market = new MarketplaceStore(storage, new Set());
      const wardrobe = { owned: vi.fn(() => new Set<string>()), admit: vi.fn(() => ({})), wearable: vi.fn(() => []), wearing: vi.fn(() => ({})) };
      const profiles = new ProfileStore(state.storage, market, wardrobe, true);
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

  it("keeps an open report's evidence through deletion and erases it once staff resolve the report", async () => {
    const player = await account({ handle: "ReportedDelete" }), reporter = await account(), moderator = await account({ role: "moderator" });
    const reports = async () => (await (await moderator.get("/staff/profiles/reports")).json() as Report[]).filter(row => row.account_id === player.id);
    const report = async (details: string) => expect((await reporter.post("/profiles/ReportedDelete/reports", { reason: "spam", details })).status).toBe(200);
    const resolve = async (id: number) => expect((await moderator.post(`/staff/profiles/reports/${id}/resolve`, { note: "Reviewed" })).status).toBe(200);
    expect((await player.save({ bio: "Reported bio" })).status).toBe(200);
    await report("Already reviewed");
    await resolve((await reports())[0]!.id);
    await report("Reporter text");
    for (let i = 0; i < 2; i++) expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect((await player.save({ bio: "New profile text" })).status).toBe(200);
    expect(await reports()).toEqual([expect.objectContaining({ status: "open", reason: "spam", handle: "ReportedDelete", bio: "Reported bio",
      details: "Reporter text", current_handle: "ReportedDelete" })]);

    await report("New evidence");
    for (const { id } of await reports()) await resolve(id);
    expect(await reports()).toEqual([
      expect.objectContaining({ status: "resolved", handle: "ReportedDelete", bio: "New profile text", details: "New evidence" }),
      expect.objectContaining({ status: "resolved", reason: "spam", resolution: "Reviewed", handle: "", bio: "", details: "" }),
    ]);
  });

  it("lets a suspended account delete its profile but not the reports about it", async () => {
    const player = await account({ handle: "BannedScrubber" }), reporter = await account(), moderator = await account({ role: "moderator" });
    const reports = async () => (await (await moderator.get("/staff/profiles/reports")).json() as Report[]).filter(row => row.account_id === player.id);
    const resolve = async (id: number) => expect((await moderator.post(`/staff/profiles/reports/${id}/resolve`, { note: "Reviewed" })).status).toBe(200);
    expect((await player.save({ bio: "Evidence" })).status).toBe(200);
    for (const details of ["First", "Second"]) {
      expect((await reporter.post("/profiles/BannedScrubber/reports", { reason: "abusive", details })).status).toBe(200);
    }
    await resolve((await reports())[0]!.id);
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", player.id);
    const before = await reports();
    expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect(await sql("SELECT * FROM profiles WHERE account_id = ?", player.id)).toEqual([]);
    expect(await reports()).toEqual(before);
    await resolve(before.find(row => row.status === "open")!.id);
    expect((await reports()).map(row => [row.handle, row.bio, row.details])).toEqual([["BannedScrubber", "Evidence", "Second"], ["BannedScrubber", "Evidence", "First"]]);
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
      [player, "/me/profile/skin", pngIcon(64, 64)],
      [player, "/me/profile/skin/delete", undefined],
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

  it("refuses any cookie-authenticated method but a read from another origin", async () => {
    const { get } = await account({ handle: "MethodPlayer" });
    expect((await get("/me/profile")).status).toBe(200);
    for (const [method, status] of [["PUT", 403], ["PATCH", 403], ["DELETE", 403], ["HEAD", 200]] as const) {
      const response = await exports.default.fetch("https://api.test/v1/me/profile", { method, headers: {
        Cookie: `__Host-cinnabar_session=session-${serial}`, Origin: "https://evil.test" } });
      expect(response.status, method).toBe(status);
    }
  });

  it("refuses requests without a session or a possible handle before reading the body or calling the Hub", async () => {
    const calls = vi.spyOn(env.HUB, "get");
    try {
      const send = (path: string, headers = {}) => exports.default.fetch(`https://api.test/v1${path}`, { method: "POST", body: "not json", headers });
      for (const path of ["/me/profile", "/me/profile/username", "/profiles/Somebody/reports", "/staff/profiles/hide", "/staff/profiles/reports/1/resolve"]) {
        expect((await send(path)).status, path).toBe(401);
      }
      expect((await send("/profiles/not-a-handle/reports", { Cookie: "__Host-cinnabar_session=any", Origin: SITE })).status).toBe(404);
      expect(calls).not.toHaveBeenCalled();
    } finally {
      calls.mockRestore();
    }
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

  it("refuses a bio that only looks empty", async () => {
    const player = await account({ handle: "Blank" });
    for (const bio of ["\u3164", "\u115f\u1160 \uffa0", "\u2800\u2800", "\u200d", "\u200c\ufe0f"]) {
      expect((await player.save({ bio })).status, JSON.stringify(bio)).toBe(400);
    }
    for (const bio of ["❤️", "안녕", "\u2801", "a\u3164", ""]) expect((await player.save({ bio })).status, JSON.stringify(bio)).toBe(200);
  });

  it("limits edits per account and forgets them after the window", async () => {
    const player = await account({ handle: "Busy" });
    for (let i = 0; i < 20; i++) expect((await player.save()).status).toBe(200);
    expect((await player.save()).status).toBe(429);
    // Deleting shares the limit, and a refused delete erases nothing.
    expect((await player.post("/me/profile/delete")).status).toBe(429);
    expect((await player.mine()).saved).toBe(true);
    await sql("UPDATE profile_edits SET at = at - 600000 WHERE account_id = ?", player.id);
    expect((await player.save()).status).toBe(200);
    for (let i = 0; i < 19; i++) expect((await player.post("/me/profile/delete")).status).toBe(200);
    expect((await player.post("/me/profile/delete")).status).toBe(429);
  });

  it("treats only a true rollout variable as public by default", async () => {
    await account({ handle: "RolloutPlayer" });
    await runInDurableObject(hub(), async (_, state) => {
      for (const [value, status] of [["false", 404], ["true", 404], [1, 404], [undefined, 404], [false, 404], [true, 200]] as const) {
        const instance = new Hub(state, { ...env, PUBLIC_PROFILES_BY_DEFAULT: value } as unknown as Env);
        expect((await instance.profile({ op: "read", handle: "RolloutPlayer" })).status, `${typeof value} ${value}`).toBe(status);
      }
    });
  });

  it("reports the owner's own choice while a suspension or staff hide overrides it", async () => {
    const player = await account({ handle: "BenchedDefault" });
    await runInDurableObject(hub(), (_, state) => {
      const storage = state.storage.sql, now = Date.now();
      const wardrobe = { owned: () => new Set<string>(), admit: () => ({}), wearable: () => [], wearing: () => null };
      const profiles = new ProfileStore(state.storage, new MarketplaceStore(storage, new Set()), wardrobe, true);
      const mine = () => profiles.mine(player.caller, now).body as Mine;
      expect(mine()).toMatchObject({ saved: false, profile: { published: true, visible: [] }, public: { handle: "BenchedDefault" } });
      for (const [apply, lift] of [
        ["UPDATE accounts SET suspended = 1 WHERE id = ?", "UPDATE accounts SET suspended = 0 WHERE id = ?"],
        ["INSERT INTO profile_blocks (account_id, reason, at) VALUES (?, 'Note', 0)", "DELETE FROM profile_blocks WHERE account_id = ?"],
      ] as const) {
        storage.exec(apply, player.id);
        expect(mine()).toMatchObject({ saved: false, profile: { published: true, visible: [] }, public: null });
        expect(profiles.read("BenchedDefault").status).toBe(404);
        storage.exec(lift, player.id);
        expect(mine().public).not.toBeNull();
      }
      expect(profiles.save(player.caller, { ...EDIT, showcase: [], published: false }, now).status).toBe(200);
      expect(mine()).toMatchObject({ saved: true, profile: { published: false }, public: null });
    });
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
  it.each(["C1nnabar", "cinnabar_team", "Adm1n", "_staff_", "Support", "m0jang", "setup", "Clips", "dashboard", "Dev", "X8ox", "cinna8ar"])("reserves %s", async username => {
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

      const renamed = await player.post("/me/profile/username", { username: "NewSoloProfile" });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ handle: "NewSoloProfile", handle_change_at: expect.any(String) });
      expect((await publicRead("SoloProfile")).status).toBe(404);
      expect((await publicRead("NewSoloProfile")).status).toBe(200);
      expect((await player.post("/me/profile/username", { username: "NextSoloProfile" })).status).toBe(409);
      expect((await claimant.post("/me/profile/username", { username: "FirstSoloProfile" })).status).toBe(200);
      // Only the marketplace route and the listing's creator had anything to publish.
      expect(publish).toHaveBeenCalledTimes(2);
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
      // The rename itself is saved, so it succeeds and its attribution waits for the next publication.
      const renamed = await reviewer.post("/me/profile/username", { username: "NewReviewer" });
      expect([renamed.status, (await renamed.json() as Mine).handle]).toEqual([200, "NewReviewer"]);
      expect(await history()).toContainEqual(expect.objectContaining({ version: "0.9.0", pulled: true, reviewers: ["OldReviewer"] }));
      await hub().recoverModPublications();
      expect(await history()).toContainEqual(expect.objectContaining({ version: "0.9.0", pulled: true, reviewers: ["NewReviewer"] }));
    } finally {
      publish.mockRestore();
    }
  });

  it("acknowledges a rename while storage fails and lets cron finish its attribution", async () => {
    const creator = await account({ handle: "PriorCredit" }), reviewer = await account({ handle: "PriorReviewer" }), legacy = await account();
    await liveVersion(77011, "credited", "1.0.0", creator.id, reviewer.id);
    await liveVersion(77012, "credited", "2.0.0", creator.id, creator.id);
    await hub().recoverModPublications();
    const write = env.API_CACHE.put.bind(env.API_CACHE);
    for (const failing of [CATALOGUE_KEY, listingKey("credited")]) {
      const put = vi.spyOn(env.API_CACHE, "put").mockImplementation(async (key, value, options) => {
        if (key === failing) throw new Error("Storage unavailable");
        return write(key, value, options);
      });
      const [player, before, after] = failing === CATALOGUE_KEY ? [creator, "PriorCredit", "CurrentCredit"] as const : [reviewer, "PriorReviewer", "LatestReviewer"] as const;
      try {
        for (let i = 0; i < 2; i++) {
          const renamed = await player.post("/me/profile/username", { username: after });
          expect([renamed.status, (await renamed.json() as Mine).handle]).toEqual([200, after]);
        }
        expect(JSON.stringify(await publicMod("credited"))).toContain(before);
        // The marketplace's own route still reports that its publication is pending.
        if (failing === CATALOGUE_KEY) expect((await legacy.post("/me/username", { username: "LegacyCredit" })).status).toBe(503);
      } finally {
        put.mockRestore();
      }
      await hub().recoverModPublications();
      expect(JSON.stringify(await publicMod("credited"))).not.toContain(before);
    }
    expect(await publicMod("credited")).toMatchObject({ summary: { creator_name: "CurrentCredit", reviewed_by: "CurrentCredit" },
      detail: { creator_name: "CurrentCredit", history: [{ version: "2.0.0", reviewers: ["CurrentCredit"] }, { version: "1.0.0", reviewers: ["LatestReviewer"] }] } });
  });

  it("never wedges a rename when a newly approved mod is withdrawn before its first projection", async () => {
    const creator = await account({ handle: "WedgedCreator" }), admin = await account({ role: "admin" });
    await hub().recoverModPublications();
    await liveVersion(77031, "never-projected", "1.0.0", creator.id, admin.id);
    const rename = async () => (await creator.post("/me/profile/username", { username: "FreedCreator" })).status;
    const put = vi.spyOn(env.API_CACHE, "put").mockRejectedValue(new Error("Storage unavailable"));
    try { expect(await rename()).toBe(200); } finally { put.mockRestore(); }
    const hide = async (hidden: boolean) => expect((await admin.post("/staff/mods/never-projected/hide", { hidden, reason: "Race" })).status).toBe(200);
    await hide(true);
    expect(await rename()).toBe(200);
    expect(await publicMod("never-projected")).toEqual({ summary: undefined, detail: null });
    expect(await sql("SELECT slug FROM mod_snapshots WHERE generation > 0")).toEqual([]);
    await hide(false);
    expect(await publicMod("never-projected")).toMatchObject({ summary: { creator_name: "FreedCreator" }, detail: { creator_name: "FreedCreator" } });
  });

  it.each(["listing", "catalogue"] as const)("replaces a staged credit when its reviewer renames and a newer version lands during the %s upload", async upload => {
    const slug = `racing-${upload}`, base = upload === "listing" ? 77041 : 77051, [oldName, newName] = [`Racing_${upload}`, `Raced_${upload}`];
    const creator = await account(), reviewer = await account({ handle: oldName });
    await liveVersion(base, slug, "1.0.0", creator.id, creator.id);
    await hub().recoverModPublications();
    // Only version 2 credits the reviewer, and the catalogue still shows version 1.
    await liveVersion(base + 1, slug, "2.0.0", creator.id, reviewer.id);
    const write = env.API_CACHE.put.bind(env.API_CACHE);
    let renaming: Promise<Response> | undefined;
    const put = vi.spyOn(env.API_CACHE, "put").mockImplementation(async (key, value, options) => {
      if (key === (upload === "listing" ? listingKey(slug) : CATALOGUE_KEY) && !renaming) {
        expect(value).toContain(oldName);
        await liveVersion(base + 2, slug, "3.0.0", creator.id, creator.id);
        renaming = reviewer.post("/me/profile/username", { username: newName });
        await vi.waitFor(async () => expect((await reviewer.mine()).handle).toBe(newName));
      }
      return write(key, value, options);
    });
    try {
      await hub().recoverModPublications();
      expect((await renaming)!.status).toBe(200);
      const published = await publicMod(slug);
      expect(published).toMatchObject({ summary: { version: "3.0.0" }, detail: { version: "3.0.0" } });
      expect((published.detail as { history: object[] }).history).toContainEqual(expect.objectContaining({ version: "2.0.0", reviewers: [newName] }));
      expect(JSON.stringify(published)).not.toContain(oldName);
      expect((await reviewer.post("/me/profile/username", { username: newName })).status).toBe(200);
    } finally {
      put.mockRestore();
    }
    expect(await sql("SELECT slug FROM mod_snapshots WHERE generation > 0")).toEqual([]);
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
      expect((await reviewer.post("/me/profile/username", { username: newName })).status).toBe(200);
      const detail = await (await exports.default.fetch(`https://api.test/v1/mods/${slug}`)).json<{ history: unknown[] }>();
      expect(detail.history).toContainEqual(expect.objectContaining({ version: "1.0.0", reviewers: [newName] }));
      const catalogue = await (await exports.default.fetch("https://api.test/v1/mods")).json();
      expect(catalogue).toContainEqual(expect.objectContaining({ slug, reviewed_by: oldCredit ? oldName : "", update_pending: false }));
    } finally {
      put.mockRestore();
    }
    await hub().recoverModPublications();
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

  it("doesn't hold a name against its own account when only its capitals change", async () => {
    const player = await account({ handle: "Alice" });
    expect((await player.post("/me/profile/username", { username: "ALICE" })).status).toBe(200);
    expect((await player.mine()).handle).toBe("ALICE");
    expect(await sql("SELECT * FROM username_holds WHERE username = 'alice'")).toEqual([]);
    // A real change still holds the name it replaces.
    await sql("UPDATE username_changes SET at = 0 WHERE account_id = ?", player.id);
    expect((await player.post("/me/profile/username", { username: "Alicia" })).status).toBe(200);
    expect(await sql("SELECT username FROM username_holds WHERE username = 'alice'")).toEqual([{ username: "ALICE" }]);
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
    expect((await staff.post("/staff/roles", { kind: "partner", action: "grant", gamertag: "Secret Gamertag", reason: "Badge test" })).status).toBe(200);
    await sql("UPDATE accounts SET role = 'admin' WHERE id = ?", player.id);
    // An unpublished listing earns nothing.
    await sql("INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at) VALUES ('badge-mod', ?, '', '', '', '', 0)", player.id);
    expect(await badges()).toEqual(["developer", "contributor", "partner", "early_adopter"]);
    await sql(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, signature, statement)
      VALUES (77001, 'badge-mod', '1.0.0', 'x', 1, '{}', 0, 'approved', 0, 's', 's')`);
    await sql("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (77001, '{}', 'badge', 'manual')");
    expect(await badges()).toEqual(["developer", "contributor", "partner", "verified_creator", "early_adopter"]);
    await sql("UPDATE mod_versions SET pulled = 1 WHERE id = 77001");
    const [membership] = await sql<{ id: number }>("SELECT id FROM contributors WHERE xuid = ?", xuid);
    expect((await staff.post("/staff/roles", { action: "revoke", id: membership!.id, reason: "Badge test" })).status).toBe(200);
    await sql("UPDATE accounts SET role = 'player' WHERE id = ?", player.id);
    expect(await badges()).toEqual(["partner", "early_adopter"]);
    expect(publicProfile.validate(await (await publicRead("Badged")).json()).errors).toEqual([]);
    const [partner] = await sql<{ id: number }>("SELECT id FROM partners WHERE xuid = ?", xuid);
    expect((await staff.post("/staff/roles", { kind: "partner", action: "revoke", id: partner!.id, reason: "Badge test" })).status).toBe(200);
    expect(await badges()).toEqual(["early_adopter"]);
  });
});

describe("profile skins", () => {
  const frame = (bytes: Uint8Array, slim = true) => ({ type: "profile_skin", png_base64: btoa(String.fromCharCode(...bytes)), slim });
  const editorSkin = validatorFor("ProfileEditorSkin");
  const remove = "/me/profile/skin/delete";

  /** Builds a 64x64 grayscale image with controlled, CRC-correct IDAT chunks. */
  const withImageData = (...data: Uint8Array[]) => {
    const png = pngIcon(64, 64);
    return new Uint8Array([...png.subarray(0, 33), ...data.flatMap(chunk => [...pngChunk("IDAT", chunk)]), ...png.subarray(-12)]);
  };

  it("adds skin storage to the deployed Partner schema without losing memberships", async () => {
    await runInDurableObject(env.HUB.getByName("profile-skins-upgrade"), (_, state) => {
      const storage = state.storage.sql;
      const xuid = "2535400000071009";
      storage.exec("DROP TABLE IF EXISTS profile_skins");
      storage.exec("DELETE FROM market_schema WHERE version >= 20");
      storage.exec("INSERT INTO partners (xuid, gamertag) VALUES (?, 'Sample Partner')", xuid);

      new MarketplaceStore(storage, new Set());
      expect(storage.exec("SELECT xuid FROM partners").toArray()).toEqual([{ xuid }]);
      expect(storage.exec("SELECT version FROM market_schema WHERE version >= 19 ORDER BY version").toArray())
        .toEqual([{ version: 19 }, { version: 20 }]);
      expect(storage.exec("SELECT sha256 FROM profile_skins").toArray()).toEqual([]);
    });
  });

  it("stores each supported size, including the HTTP byte limit, and replaces the private preview", async () => {
    const player = await account();
    expect((await player.mine()).skin).toBeNull();
    let previous: string | undefined;
    for (const [width, height, query, slim] of [[64, 64, "", false], [64, 32, "?slim=1", true], [128, 128, "?slim=true", true],
      [64, 32, "?slim=0", false], [64, 64, "?slim=false", false]] as const) {
      const bytes = pngIcon(width, height, 11, query ? undefined : MAX_SKIN_BYTES);
      const hash = await sha256(bytes);
      const response = await player.upload(bytes, query, { "Content-Type": "image/png; charset=binary" });
      expect(response.status).toBe(200);
      const mine = await response.json() as Mine;
      expect(mine).toEqual(await player.mine());
      expect(mine.skin).toEqual({ url: `/v1/me/profile/skin/${hash}`, slim, source: "upload" });
      expect(editorSkin.validate(mine.skin).errors).toEqual([]);
      expect((await env.MOD_FILES.head(`skins/${hash}`))?.httpMetadata?.contentType).toBe("image/png");
      if (previous) expect((await player.get(previous)).status).toBe(404);
      previous = `/me/profile/skin/${hash}`;
      expect(new Uint8Array(await (await player.get(previous)).arrayBuffer())).toEqual(bytes);
    }
  });

  it("refuses invalid or oversized PNGs, media types and model flags before storage", async () => {
    const player = await account(), png = pngIcon(64, 64);
    const versions = async () => (await env.MOD_FILES.list({ prefix: "skins/" })).objects.map(object => object.version);
    const before = await versions();
    const animated = new Uint8Array([...png.slice(0, 33), ...pngChunk("acTL", new Uint8Array(8)), ...png.slice(33)]);
    const damaged = png.slice();
    damaged[30] = damaged[30]! ^ 1;
    for (const bytes of [new Uint8Array(), new Uint8Array([1, 2]), pngIcon(32, 32), pngIcon(128, 64), pngIcon(256, 256),
      animated, damaged, new Uint8Array([...png, 0])]) expect((await player.upload(bytes)).status).toBe(400);
    expect((await player.upload(pngIcon(64, 64, 0, MAX_SKIN_BYTES + 1))).status).toBe(413);
    for (const value of ["", "yes", "2"]) expect((await player.upload(png, "?slim=" + value)).status).toBe(400);
    expect((await player.upload(png, "", { "Content-Type": "image/jpeg" })).status).toBe(400);
    expect((await player.mine()).skin).toBeNull();
    expect(await versions()).toEqual(before);
  });

  it("rejects invalid PNG pixels on both upload paths before replacing a skin", async () => {
    const xuid = "2535400000071407", player = await account({ handle: "SkinPixels", xuid }), client = await game(xuid);
    await player.save();
    const png = pngIcon(64, 64, 29), hash = await sha256(png);
    client.send(frame(png, false));
    await vi.waitFor(async () => expect((await player.mine()).skin).toEqual({
      url: "/v1/me/profile/skin/" + hash, slim: false, source: "client",
    }));
    const invalidFilter = new Uint8Array(65 * 64);
    invalidFilter[65] = 5;
    const complete = deflateSync(new Uint8Array(65 * 64));
    const corruptChecksum = Uint8Array.from(complete);
    corruptChecksum[corruptChecksum.length - 1] = corruptChecksum[corruptChecksum.length - 1]! ^ 1;
    const invalid = [new Uint8Array(0), deflateSync(new Uint8Array(65)), deflateSync(new Uint8Array(65 * 64 + 1)),
      deflateSync(invalidFilter), complete.subarray(0, -1), corruptChecksum];
    const retained = await player.mine();
    for (const pixels of invalid) {
      const bytes = withImageData(pixels);
      expect((await player.upload(bytes)).status).toBe(400);
      client.send(frame(bytes));
      expect(await client.next()).toEqual({ type: "error", code: "invalid_skin" });
      expect(await env.MOD_FILES.head("skins/" + await sha256(bytes))).toBeNull();
      expect(await player.mine()).toEqual(retained);
    }
    const split = withImageData(complete.subarray(0, 3), complete.subarray(3));
    expect((await player.upload(split)).status).toBe(200);
    for (const pixels of invalid) expect((await player.upload(withImageData(pixels))).status).toBe(400);
    const splitHash = await sha256(split);
    expect((await player.mine()).skin).toEqual({ url: "/v1/me/profile/skin/" + splitHash, slim: false, source: "upload" });
    expect(new Uint8Array(await (await player.get("/me/profile/skin/" + splitHash)).arrayBuffer())).toEqual(split);
    expect(new Uint8Array(await (await publicRead("skins/" + splitHash)).arrayBuffer())).toEqual(split);
  });

  it("accepts a packed interlaced skin", async () => {
    const png = pngIcon(64, 64), header = png.slice(16, 29);
    header[8] = 1;
    header[12] = 1;
    // Adam7 pass sizes for a 64×64 one-bit grayscale image, including the filter bytes.
    const scanlines = new Uint8Array(16 + 16 + 24 + 48 + 80 + 160 + 288);
    const bytes = new Uint8Array([...png.subarray(0, 8), ...pngChunk("IHDR", header),
      ...pngChunk("IDAT", deflateSync(scanlines)), ...png.subarray(-12)]);
    expect((await (await account()).upload(bytes)).status).toBe(200);
  });

  it("keeps HTTP upload admission across a Hub restart", async () => {
    const player = await account();
    const initial = pngIcon(64, 64, 81), next = pngIcon(64, 64, 82);
    expect((await player.upload(initial)).status).toBe(200);
    const realPut = env.MOD_FILES.put.bind(env.MOD_FILES);
    const writes = vi.spyOn(env.MOD_FILES, "put")
      .mockImplementationOnce(async (...args) => {
        const stored = await realPut(...args);
        await evictDurableObject(hub());
        return stored;
      });
    try {
      const response = await player.upload(next, "?slim=true");
      expect(response.status).toBe(200);
      expect(writes).toHaveBeenCalledOnce();
      const url = "/v1/me/profile/skin/" + await sha256(next);
      expect((await response.json() as Mine).skin).toEqual({ url, slim: true, source: "upload" });
      expect(new Uint8Array(await (await player.get(url.slice(3))).arrayBuffer())).toEqual(next);
    } finally {
      writes.mockRestore();
    }
  });

  it("cannot consume a newer upload admission with a token from before a Hub restart", async () => {
    const player = await account();
    await evictDurableObject(hub());
    const admit = async () => {
      const response: ProfileResult = await hub().profile({ ...player.caller, op: "skin", edit: "admit" });
      expect(response.status).toBe(200);
      return (response.body as { token: string }).token;
    };
    const complete = (token: string, sha256: string): Promise<ProfileResult> =>
      hub().profile({ ...player.caller, op: "skin", edit: { token, sha256, slim: false } });
    const older = await admit();
    await evictDurableObject(hub());
    const newer = await admit();
    expect((await complete(older, "a".repeat(64))).status).toBe(409);
    expect((await player.mine()).skin).toBeNull();
    expect((await complete(newer, "b".repeat(64))).body).toMatchObject({
      skin: { url: "/v1/me/profile/skin/" + "b".repeat(64), slim: false, source: "upload" },
    });
  });

  it("reports a superseded HTTP upload without replacing either preview", async () => {
    const player = await account();
    const initial = pngIcon(64, 64, 83), older = pngIcon(64, 64, 84), newer = pngIcon(64, 64, 85);
    const selected = await player.upload(initial);
    expect(selected.status).toBe(200);
    await selected.json();
    const preview = async (bytes: Uint8Array) => player.get("/me/profile/skin/" + await sha256(bytes));
    const realPut = env.MOD_FILES.put.bind(env.MOD_FILES);
    const writes = vi.spyOn(env.MOD_FILES, "put").mockImplementationOnce(async (...args) => {
      const stored = await realPut(...args);
      expect(new Uint8Array(await (await preview(initial)).arrayBuffer())).toEqual(initial);
      const replacement = await player.upload(newer);
      expect(replacement.status).toBe(200);
      await replacement.json();
      return stored;
    });
    try {
      const conflict = await player.upload(older);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: "Skin upload did not finish. Try again." });
      const discarded = await preview(older);
      expect(discarded.status).toBe(404);
      await discarded.text();
      expect(new Uint8Array(await (await preview(newer)).arrayBuffer())).toEqual(newer);
    } finally {
      writes.mockRestore();
    }
  });

  it("charges authenticated writers before R2 and permits suspended owners to delete", async () => {
    const player = await account(), png = pngIcon(64, 64, 22);
    const writes = vi.spyOn(env.MOD_FILES, "put");
    try {
      for (const [headers, status] of [[{ Cookie: null }, 401], [{ Cookie: "__Host-cinnabar_session=expired" }, 401],
        [{ "X-Cinnabar-CSRF": null }, 403], [{ Origin: "https://other.test" }, 403]] as const) {
        expect((await player.upload(png, "", headers)).status).toBe(status);
        expect((await player.post(remove, undefined, headers)).status).toBe(status);
      }
      await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", player.id);
      expect((await player.upload(png)).status).toBe(403);
      const limited = await account();
      for (let i = 0; i < 20; i++) expect((await limited.save({ published: false })).status).toBe(200);
      expect((await limited.upload(png)).status).toBe(429);
      expect((await limited.post(remove)).status).toBe(429);
      expect(writes).not.toHaveBeenCalled();
      await sql("UPDATE accounts SET suspended = 0 WHERE id = ?", player.id);
      expect((await player.upload(png)).status).toBe(200);
      expect(writes).toHaveBeenCalledOnce();
      await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", player.id);
      expect(await (await player.post(remove)).json()).toMatchObject({ skin: null });
      expect((await player.mine()).skin).toBeNull();
    } finally { writes.mockRestore(); }
  });

  it("rechecks public character visibility on each read and reserves the preview for its owner", async () => {
    const player = await account({ handle: "SkinOwner" }), other = await account({ role: "admin" });
    const png = pngIcon(64, 64, 33), hash = await sha256(png);
    const path = `/profiles/skins/${hash}`, preview = `/me/profile/skin/${hash}`;
    const status = async () => (await other.get(path)).status;
    expect((await player.upload(png, "?slim=true")).status).toBe(200);
    expect(await status()).toBe(404);
    expect((await other.get(preview)).status).toBe(404);
    expect((await exports.default.fetch("https://api.test/v1" + preview)).status).toBe(401);
    const owner = await player.get(preview);
    expect(owner.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(owner.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    const saved = await (await player.save()).json() as Mine;
    const page = await (await publicRead("SkinOwner")).json();
    expect(page).toEqual(saved.public);
    expect(publicProfile.validate(page).errors).toEqual([]);
    expect(saved.public?.skin).toEqual({ url: "/v1" + path, slim: true });
    const texture = await other.get(path);
    expect(texture.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(texture.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    for (const response of [owner, texture]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    }
    for (const method of ["HEAD", "OPTIONS"]) {
      const response = await exports.default.fetch("https://api.test/v1" + path, { method, headers: { Origin: "https://other.test" } });
      expect(response.status).toBe(method === "OPTIONS" ? 204 : 200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");
    }
    await player.save({ published: false });
    expect(await status()).toBe(404);
    await player.save({ visible: [] });
    expect((await player.mine()).public).not.toHaveProperty("skin");
    expect(await status()).toBe(404);
    await player.save();
    expect(await status()).toBe(200);
    for (const hidden of [true, false]) {
      expect((await other.post("/staff/profiles/hide", { id: player.id, hidden, reason: "Check visibility" })).status).toBe(200);
      expect(await status()).toBe(hidden ? 404 : 200);
    }
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", player.id);
    expect(await status()).toBe(404);
    await sql("UPDATE accounts SET suspended = 0 WHERE id = ?", player.id);
    expect(await status()).toBe(200);
    expect(await (await player.post("/me/profile/delete")).json()).toMatchObject({ skin: null });
    expect(await status()).toBe(404);
    expect((await player.get(preview)).status).toBe(404);
  });

  it("serves a shared digest only while a public character references it and its bytes exist", async () => {
    const first = await account({ handle: "SharedOne" }), second = await account({ handle: "SharedTwo" });
    const png = pngIcon(128, 128, 34), hash = await sha256(png);
    const read = async () => (await publicRead("skins/" + hash)).status;
    for (const player of [first, second]) { await player.upload(png); await player.save(); }
    await first.save({ published: false });
    expect(await read()).toBe(200);
    await second.post(remove);
    expect(await read()).toBe(404);
    await first.save();
    expect(await read()).toBe(200);
    await env.MOD_FILES.delete("skins/" + hash);
    expect(await read()).toBe(404);
    expect((await first.get("/me/profile/skin/" + hash)).status).toBe(404);
  });

  it("keeps credentialed report preflights for a player named skins", async () => {
    const response = await exports.default.fetch("https://api.test/v1/profiles/skins/reports", {
      method: "OPTIONS", headers: { Origin: SITE, "Access-Control-Request-Method": "POST" },
    });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(response.headers.get("Access-Control-Allow-Methods")).toContain("POST");
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
  });

  it("discards a pending client write after the owner deletes the skin or chooses a website upload", async () => {
    const xuid = "2535400000071406", player = await account({ handle: "SkinRace", xuid });
    await player.save();
    await runInDurableObject(hub(), async (_, state) => {
      const storage = state.storage.sql, market = new MarketplaceStore(storage, new Set());
      const profiles = new ProfileStore(state.storage, market, {
        owned: () => new Set(), admit: () => ({}), wearable: () => [], wearing: () => null,
      }, false);
      const now = Date.now(), sha256Hex = "a".repeat(64);
      const sender = { socket: new WebSocketPair()[0], visible: () => true };
      for (const mode of ["delete", "upload"] as const) {
        await profiles.syncSkin(player.id, xuid, "b".repeat(64), true, now, sender, async () => {
          if (mode === "delete") {
            expect(profiles.editSkin(player.caller, "delete", now).status).toBe(200);
          } else {
            const admitted = profiles.editSkin(player.caller, "admit", now);
            expect(admitted.status).toBe(200);
            const { token } = admitted.body as { token: string };
            expect(profiles.editSkin(player.caller, { sha256: sha256Hex, slim: false, token }, now).status).toBe(200);
          }
          return true;
        });
        const mine = profiles.mine(player.caller, now).body as Mine;
        expect(mine.skin).toEqual(mode === "delete" ? null : { url: "/v1/me/profile/skin/" + sha256Hex, slim: false, source: "upload" });
      }
      // Deleting while an HTTP upload is in flight discards the stale upload instead of resurrecting it.
      const admitted = profiles.editSkin(player.caller, "admit", now);
      expect(admitted.status).toBe(200);
      const { token } = admitted.body as { token: string };
      expect(profiles.editSkin(player.caller, "delete", now).status).toBe(200);
      expect(profiles.editSkin(player.caller, { sha256: "c".repeat(64), slim: true, token }, now).status).toBe(409);
      expect((profiles.mine(player.caller, now).body as Mine).skin).toBeNull();
      // Client sync or Xbox unlink during an in-flight HTTP upload never discards the manual upload.
      const admitted2 = profiles.editSkin(player.caller, "admit", now);
      expect(admitted2.status).toBe(200);
      const { token: token2 } = admitted2.body as { token: string };
      profiles.clearOutfit(player.id);
      await profiles.syncSkin(player.id, xuid, "d".repeat(64), false, now, sender, async () => true);
      expect(profiles.editSkin(player.caller, { sha256: "e".repeat(64), slim: false, token: token2 }, now).status).toBe(200);
      expect((profiles.mine(player.caller, now).body as Mine).skin).toEqual({
        url: "/v1/me/profile/skin/" + "e".repeat(64), slim: false, source: "upload",
      });
    });
  });

  it("syncs a visible linked player once per change and clears client skins on opt-out and unlink", async () => {
    const xuid = "2535400000071401", player = await account({ handle: "SkinSync", xuid }), client = await game(xuid);
    const bytes = pngIcon(64, 32, 44), hash = await sha256(bytes);
    await player.save();
    const send = async (slim: boolean) => {
      client.send(frame(bytes, slim));
      await vi.waitFor(async () => expect((await player.mine()).skin).toEqual({ url: "/v1/me/profile/skin/" + hash, slim, source: "client" }));
    };
    await send(true);
    expect((await player.mine()).public?.skin).toEqual({ url: "/v1/profiles/skins/" + hash, slim: true });
    const version = async () => (await env.MOD_FILES.head("skins/" + hash))!.version;
    const edits = () => sql("SELECT * FROM profile_edits WHERE account_id = ?", player.id);
    const before = [await version(), await edits()];
    client.send(frame(bytes));
    await settled(client);
    expect([await version(), await edits()]).toEqual(before);
    await send(false);
    await player.save({ visible: [] });
    expect((await player.mine()).skin).toBeNull();
    await player.save({ published: false });
    await send(true);
    expect((await player.post("/me/xbox/unlink")).status).toBe(204);
    expect((await player.mine()).skin).toBeNull();
  });

  it.each(["hide", "disconnect"])("shares a pending skin with a second visible socket when the first must %s", async mode => {
    const xuid = mode === "hide" ? "2535400000071408" : "2535400000071410";
    const player = await account({ handle: mode === "hide" ? "SecondSkin" : "OtherSkin", xuid });
    await player.save();
    await game(xuid);
    await game(xuid);
    const bytes = pngIcon(64, 64, 52), message = JSON.stringify(frame(bytes));
    const edits = () => sql("SELECT at FROM profile_edits WHERE account_id = ?", player.id);
    const before = await edits();
    await runInDurableObject(hub(), async (instance, state) => {
      const senders = state.getWebSockets().filter(ws => ws.deserializeAttachment().xuid === xuid);
      expect(senders).toHaveLength(2);
      const [first, second] = senders as [WebSocket, WebSocket];
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const bucket = (instance as unknown as { env: Env }).env.MOD_FILES;
      const put = bucket.put.bind(bucket);
      const writes = vi.spyOn(bucket, "put")
        .mockImplementationOnce(async (...args) => { started.resolve(); await release.promise; return put(...args); });
      const sync = vi.spyOn(ProfileStore.prototype, "syncSkin");
      const pending = instance.webSocketMessage(first, message);
      let duplicate: Promise<void> | undefined;
      try {
        await Promise.race([started.promise, pending.then(() => { throw new Error("Sync finished before its R2 write paused."); })]);
        duplicate = instance.webSocketMessage(second, message);
        await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
        if (mode === "hide") await instance.webSocketMessage(first, JSON.stringify({ type: "visibility", visible: false }));
        else await instance.webSocketClose(first, 1000, "");
        release.resolve();
        await Promise.all([pending, duplicate]);
        expect(writes).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await Promise.allSettled(duplicate ? [pending, duplicate] : [pending]);
        sync.mockRestore();
        writes.mockRestore();
      }
    });
    expect(await edits()).toHaveLength(before.length + 1);
    expect((await player.mine()).skin).toEqual({ url: "/v1/me/profile/skin/" + await sha256(bytes), slim: true, source: "client" });
  });

  it("silently ignores ineligible clients and preserves manual uploads through Xbox unlink", async () => {
    const xuid = "2535400000071402", player = await account({ handle: "SkinChoice", xuid });
    const client = await game(xuid), hidden = await game(xuid, false), unlinked = await game("2535400000071403");
    const png = pngIcon(64, 64, 55), hash = await sha256(png);
    const ignored = async (socket: Client) => {
      socket.send(frame(new Uint8Array([1])));
      socket.send(frame(png));
      expect((await settled(socket)).type).toBe("lookup_result");
      expect(await env.MOD_FILES.head("skins/" + hash)).toBeNull();
    };
    await ignored(client);
    await player.save({ visible: [] });
    await ignored(client);
    await player.save();
    await ignored(hidden);
    await ignored(unlinked);
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", player.id);
    await ignored(client);
    await sql("UPDATE accounts SET suspended = 0 WHERE id = ?", player.id);
    const manual = (await (await player.upload(pngIcon(64, 32, 56))).json() as Mine).skin;
    expect(manual?.source).toBe("upload");
    await ignored(client);
    expect((await player.post("/me/xbox/unlink")).status).toBe(204);
    expect((await player.mine()).skin).toEqual(manual);
  });

  it("rejects malformed and oversized client payloads without closing the socket, then accepts 10 KiB", async () => {
    const xuid = "2535400000071404", player = await account({ handle: "SkinLimits", xuid }), client = await game(xuid);
    await player.save();
    const valid = frame(pngIcon(64, 64, 66, MAX_WS_SKIN_BYTES));
    const oversized = { ...valid, png_base64: "A".repeat(MAX_WS_SKIN_BASE64 + 1) };
    expect(JSON.stringify(oversized).length).toBeLessThan(MAX_FRAME_BYTES);
    const validator = validatorFor("ClientMessage");
    expect(validator.validate(valid).valid).toBe(true);
    expect(validator.validate(oversized).valid).toBe(false);
    expect(validator.validate({ ...valid, xuid }).valid).toBe(false);
    for (const message of [frame(pngIcon(32, 32)), { ...valid, png_base64: "!!!" }, { ...valid, png_base64: " " + valid.png_base64 },
      frame(pngIcon(64, 64, 66, MAX_WS_SKIN_BYTES + 1)), oversized]) {
      client.send(message);
      expect(await client.next()).toEqual({ type: "error", code: "invalid_skin" });
    }
    expect((await player.mine()).skin).toBeNull();
    client.send(valid);
    await vi.waitFor(async () => expect((await player.mine()).skin?.source).toBe("client"));
  });

  it("applies the shared edit limit before a client write", async () => {
    const xuid = "2535400000071405", player = await account({ handle: "SkinBudget", xuid }), client = await game(xuid);
    for (let i = 0; i < 20; i++) expect((await player.save()).status).toBe(200);
    const png = pngIcon(64, 64, 77);
    client.send(frame(png));
    expect((await settled(client)).type).toBe("lookup_result");
    expect((await player.mine()).skin).toBeNull();
    expect(await env.MOD_FILES.head("skins/" + await sha256(png))).toBeNull();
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
    expect((await staff.post("/staff/roles", { kind: "partner", action: "grant", gamertag: "Findable Signed", reason: "Lookup test" })).status).toBe(200);
    await game(quiet);
    const found = { type: "lookup_result", id: 1, cinnabar: [xuid, quiet], cinnabar_uuids: [uuid], contributors: [xuid, uuid], partners: [xuid, uuid] };
    expect(validatorFor("LookupResult").validate(found).errors).toEqual([]);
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
    expect((await staff.post("/staff/roles", { kind: "partner", action: "grant", gamertag: "Departed Signed", reason: "Retained lookup test" })).status).toBe(200);
    expect((await player.save()).status).toBe(200);
    const uuid = await identityUuid(xuid);
    const lookup = async () => {
      watcher.send({ type: "lookup", id: 1, xuids: [xuid], uuids: [uuid] });
      return watcher.next();
    };
    client.close();
    await client.closed;
    const found = { type: "lookup_result", id: 1, cinnabar: [xuid], cinnabar_uuids: [uuid], contributors: [xuid, uuid], partners: [xuid, uuid] };
    const linked = { ...found, profiles: [{ id: xuid, handle: "Departed" }, { id: uuid, handle: "Departed" }] };
    expect(await lookup()).toEqual(linked);
    const suspend = async (suspended: boolean) =>
      expect((await staff.post("/staff/people/suspend", { account_id: player.id, suspended, reason: "Retained lookup test" })).status).toBe(200);
    await suspend(true);
    expect(await lookup()).toEqual(found);
    expect((await publicRead("Departed")).status).toBe(404);
    await suspend(false);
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
    expect(await player.mine()).toMatchObject({ public: null, hidden_reason: "Contact staff if you think this is a mistake." });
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

  it("lets only owners hide or restore an admin's or owner's profile", async () => {
    const owner = await account({ email: OWNER_EMAIL }), admin = await account({ role: "admin" }), peer = await account({ role: "admin" });
    const hide = async (by: typeof admin, id: string, hidden: boolean) => (await by.post("/staff/profiles/hide", { id, hidden, reason: "Hierarchy" })).status;
    for (const target of [owner, peer]) for (const hidden of [true, false]) expect(await hide(admin, target.id, hidden)).toBe(403);
    expect(await sql("SELECT * FROM profile_blocks WHERE account_id IN (?, ?)", owner.id, peer.id)).toEqual([]);
    expect(await hide(owner, peer.id, true)).toBe(200);
    expect(await hide(admin, peer.id, false)).toBe(403);
    expect(await hide(owner, peer.id, false)).toBe(200);
  });

  it("drops only a repeat of the same open report and keeps every new piece of evidence", async () => {
    const player = await account({ handle: "Changing" }), reporter = await account(), moderator = await account({ role: "moderator" });
    const reports = async () => (await (await moderator.get("/staff/profiles/reports")).json() as Report[]).filter(row => row.account_id === player.id);
    const report = async (handle: string, body: object) => expect((await reporter.post(`/profiles/${handle}/reports`, body)).status).toBe(200);
    await player.save({ bio: "First bio" });
    const first = { reason: "abusive", details: "Rude" };
    for (const body of [first, first, { ...first, details: "  Rude  " }]) await report("Changing", body);
    expect(await reports()).toHaveLength(1);
    await report("Changing", { ...first, reason: "impersonation" });
    await report("Changing", { ...first, details: "Rude, and pretends to be me" });
    await player.save({ bio: "Second bio" });
    await report("Changing", first);
    expect((await player.post("/me/profile/username", { username: "Changed" })).status).toBe(200);
    for (let i = 0; i < 2; i++) await report("Changed", first);
    expect((await reports()).map(row => [row.handle, row.bio, row.reason, row.details])).toEqual([
      ["Changed", "Second bio", "abusive", "Rude"], ["Changing", "Second bio", "abusive", "Rude"],
      ["Changing", "First bio", "abusive", "Rude, and pretends to be me"], ["Changing", "First bio", "impersonation", "Rude"],
      ["Changing", "First bio", "abusive", "Rude"],
    ]);
  });

  it("shows a hidden player what staff wrote for them, never the staff note", async () => {
    const player = await account({ handle: "NotedPlayer" }), moderator = await account({ role: "moderator" }), admin = await account({ role: "admin" });
    const hide = (body: object) => moderator.post("/staff/profiles/hide", { id: player.id, hidden: true, reason: "Reported by Watchful", ...body });
    for (const [body, shown] of [[{}, "Contact staff if you think this is a mistake."], [{ player_reason: "Your bio breaks the rules." }, "Your bio breaks the rules."]] as const) {
      expect((await hide(body)).status).toBe(200);
      const text = await (await player.get("/me/profile")).text();
      expect((JSON.parse(text) as Mine).hidden_reason).toBe(shown);
      expect(text).not.toContain("Watchful");
    }
    expect(await (await admin.get("/staff/audit")).json()).toContainEqual(expect.objectContaining({ target: player.id, note: "Reported by Watchful" }));
  });

  it("answers 422 to malformed Unicode in staff text and 400 when a note is missing", async () => {
    const player = await account({ handle: "MalformedNote" }), reporter = await account(), moderator = await account({ role: "moderator" });
    await player.save();
    expect((await reporter.post("/profiles/MalformedNote/reports", { reason: "other" })).status).toBe(200);
    const [report] = await sql<{ id: number }>("SELECT id FROM profile_reports WHERE account_id = ?", player.id);
    const resolve = async (note?: string) => (await moderator.post(`/staff/profiles/reports/${report!.id}/resolve`, { note })).status;
    const hide = async (body: object) => (await moderator.post("/staff/profiles/hide", { id: player.id, hidden: true, ...body })).status;
    expect([await resolve("\ud800"), await resolve(" "), await resolve()]).toEqual([422, 400, 400]);
    expect([await hide({ reason: "\udfff" }), await hide({ reason: "Fine", player_reason: "\ud800" }), await hide({})]).toEqual([422, 422, 400]);
    expect((await publicRead("MalformedNote")).status).toBe(200);
  });

  it("refuses to resolve a report twice", async () => {
    const player = await account({ handle: "TwiceResolved" }), reporter = await account(), moderator = await account({ role: "moderator" });
    await player.save();
    await reporter.post("/profiles/TwiceResolved/reports", { reason: "spam" });
    const [report] = await sql<{ id: number }>("SELECT id FROM profile_reports WHERE account_id = ?", player.id);
    const resolve = async (note: string) => (await moderator.post(`/staff/profiles/reports/${report!.id}/resolve`, { note })).status;
    expect([await resolve("First"), await resolve("Second")]).toEqual([200, 409]);
    expect(await sql("SELECT resolution FROM profile_reports WHERE id = ?", report!.id)).toEqual([{ resolution: "First" }]);
    expect(await sql("SELECT note FROM staff_audit WHERE target = ?", player.id)).toEqual([{ note: "First" }]);
  });

  it("pages through every open report before resolved ones without repeating or losing any", async () => {
    const moderator = await account({ role: "moderator" }), reporter = await account({ handle: "PagingReporter" });
    await sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450)
      INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at, status)
      SELECT 'paged', ?, 'spam', '', '', '', i / 100, IIF(i % 45 = 0, 'resolved', 'open') FROM n`, reporter.id);
    const seen: Report[] = [];
    let path: string | undefined = "/staff/profiles/reports", pages = 0;
    while (path) {
      const response = await moderator.get(path);
      expect(response.status).toBe(200);
      const page = await response.json() as Report[];
      expect(page.length).toBeLessThanOrEqual(200);
      seen.push(...page);
      // A report filed or resolved between pages must not shift the ones still to come.
      if (!pages++) {
        await sql("INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at) VALUES ('paged', ?, 'spam', 'late', '', '', ?)", reporter.id, Date.now());
        const listed = page.find(row => row.account_id === "paged" && row.status === "open")!;
        expect((await moderator.post(`/staff/profiles/reports/${listed.id}/resolve`, { note: "Between pages" })).status).toBe(200);
      }
      path = /^<\/v1([^>]+)>; rel="next"$/.exec(response.headers.get("Link") ?? "")?.[1];
      if (path) expect(response.headers.get("Access-Control-Expose-Headers")).toContain("Link");
    }
    const all = await sql<{ id: number }>("SELECT id FROM profile_reports WHERE account_id = 'paged' AND details = ''");
    const paged = seen.filter(row => row.account_id === "paged");
    expect(paged).toHaveLength(450);
    expect(paged.map(row => row.id).sort((a, b) => a - b)).toEqual(all.map(row => row.id).sort((a, b) => a - b));
    const open = paged.filter(row => row.status === "open").map(row => row.id);
    expect(open).toHaveLength(440);
    expect(open).toEqual([...open].sort((a, b) => b - a));
    expect(seen.findIndex(row => row.status === "resolved")).toBeGreaterThan(seen.findLastIndex(row => row.status === "open"));
    for (const after of ["", "open", "open.1.1", "closed.1.1.1", "open.1.1.1;", "open.-1.1.1"]) {
      expect((await moderator.get(`/staff/profiles/reports?after=${encodeURIComponent(after)}`)).status, after).toBe(400);
    }
    await sql("DELETE FROM profile_reports WHERE account_id = 'paged'");
  });

  it("hides who reported a moderator, and what staff noted, from that moderator only", async () => {
    const moderator = await account({ role: "moderator", handle: "ReportedStaff" }), other = await account({ role: "admin" }), reporter = await account({ handle: "BraveReporter" });
    await moderator.save();
    expect((await reporter.post("/profiles/ReportedStaff/reports", { reason: "abusive", details: "Power trip" })).status).toBe(200);
    const read = async (by: typeof other) => (await (await by.get("/staff/profiles/reports")).json() as Report[]).find(row => row.account_id === moderator.id);
    expect(await read(moderator)).toMatchObject({ reporter: null, reporter_name: null, details: "Power trip" });
    const report = await read(other);
    expect(report).toMatchObject({ reporter: reporter.id, reporter_name: "BraveReporter" });
    const note = "BraveReporter is right";
    expect((await other.post(`/staff/profiles/reports/${report!.id}/resolve`, { note })).status).toBe(200);
    for (const hidden of [true, false]) expect((await other.post("/staff/profiles/hide", { id: moderator.id, hidden, reason: note })).status).toBe(200);
    expect(await read(moderator)).toMatchObject({ status: "resolved", resolution: "" });
    expect(await read(other)).toMatchObject({ resolution: note });
    const notes = async (by: typeof other) => (await (await by.get("/staff/audit")).json() as { target: string; note: string }[]).filter(entry => entry.target === moderator.id).map(entry => entry.note);
    expect(await notes(moderator)).toEqual(["", "", ""]);
    expect(await notes(other)).toEqual([note, note, note]);
  });

  it("keeps a repeated report when the first one's evidence is due to be erased", async () => {
    const player = await account({ handle: "Republisher" }), reporter = await account(), moderator = await account({ role: "moderator" });
    const reports = async () => (await (await moderator.get("/staff/profiles/reports")).json() as Report[]).filter(row => row.account_id === player.id);
    const report = async () => expect((await reporter.post("/profiles/Republisher/reports", { reason: "spam", details: "Same" })).status).toBe(200);
    await player.save();
    await report();
    expect((await player.post("/me/profile/delete")).status).toBe(200);
    await player.save();
    for (let i = 0; i < 2; i++) await report();
    const open = await reports();
    expect(open).toHaveLength(2);
    for (const { id } of open) expect((await moderator.post(`/staff/profiles/reports/${id}/resolve`, { note: "Done" })).status).toBe(200);
    expect((await reports()).map(row => row.details)).toEqual(["Same", ""]);
  });
});

it("implements exactly the badges and sections the schema lists", () => {
  expect(BADGES).toEqual(schema.$defs.ProfileBadge.enum);
  expect(SECTIONS).toEqual(schema.$defs.ProfileSection.enum);
});
