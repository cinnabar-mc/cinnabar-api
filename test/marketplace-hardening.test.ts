import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import contract from "../.generated/contract.json";
import type { Hub } from "../src/hub";
import { sha256Base64Url } from "../src/marketplace/auth";
import { OFFICIAL_CREATOR, OFFICIAL_SLUG } from "../src/marketplace/official";
import { grantDiff, reachOf, requestedCapabilities } from "../src/marketplace/policy";
import { HIDDEN_BY_STAFF, MarketplaceStore, type MarketCall, type MarketResult } from "../src/marketplace/store";
import { imageType, sha256 } from "../src/marketplace/uploads";
import { MarketplaceSnapshots } from "../src/marketplace/snapshots";
import { ProfileStore } from "../src/profiles/store";
import { component, pngChunk, pngIcon } from "./component-fixtures";
import { hub } from "./helpers";

const SITE = "https://site.test";
const OWNER = "2535400000009001";
const OWNERS = new Set([`${OWNER}@test.invalid`]);
const HOUR = 3_600_000;
beforeAll(() => { vi.spyOn(caches, "open").mockRejectedValue(new Error("Edge cache disabled for marketplace state tests")); });

const api = (path: string, init?: RequestInit) => exports.default.fetch(`https://api.test/v1${path}`, init);
/** Preserves the HTTP-shaped result type across the test RPC boundary. */
const market = async (call: MarketCall): Promise<MarketResult> => hub().marketplace(call);
const sql = <T>(run: (storage: SqlStorage) => T) => runInDurableObject(hub(), (_: Hub, state) => run(state.storage.sql));

let accounts = 0;
/** Signs a website account in and returns its authenticated requests; the owner is the configured email. */
async function person(subject = `hardening-${++accounts}`) {
  const token = `${subject}-token`, session = await sha256Base64Url(token);
  await sql(storage => storage.exec("DELETE FROM web_sessions WHERE id_hash = ?", session));
  await market({ op: "signin", identity: { provider: "google", subject, email: `${subject}@test.invalid`, email_verified: true }, newSession: session, newCsrf: "csrf" });
  const headers = { Cookie: `__Host-cinnabar_session=${token}`, Origin: SITE, "X-Cinnabar-CSRF": "csrf" };
  const { account } = await (await api("/me", { headers })).json() as { account: { id: string } };
  return {
    id: account.id, email: `${subject}@test.invalid`,
    get: (path: string) => api(path, { headers }),
    post: (path: string, body: object) => api(path, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    upload: (form: FormData) => api("/submissions", { method: "POST", headers, body: form }),
    /** Ages this sign-in past the window for sensitive staff actions. */
    age: () => sql(storage => { storage.exec("UPDATE web_sessions SET created_at = created_at - ? WHERE id_hash = ?", HOUR, session); }),
  };
}
type Person = Awaited<ReturnType<typeof person>>;

async function staff(owner: Person, role: "moderator" | "admin") {
  const member = await person();
  expect((await owner.post("/staff/people/role", { account_id: member.id, role, reason: "Fixture staff" })).status).toBe(200);
  return member;
}

function form(slug: string, version: string, grants: object, images: Uint8Array[] = []) {
  const data = new FormData();
  data.set("listing", JSON.stringify({ slug, name: slug, summary: `A test mod called ${slug}.`, version }));
  data.set("file", new File([component([["version", version], ["cinnabar:grants", JSON.stringify(grants)]])], `${slug}.wasm`));
  for (const image of images) data.append("images", new File([image], "Screenshot"));
  return data;
}

async function submit(creator: Person, slug: string, version: string, grants: object = { hud: true }) {
  const response = await creator.upload(form(slug, version, grants));
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as { id: string; sha256: string; reach: number; capabilities: string[] };
}

const approve = (by: Person, id: string) => by.post(`/staff/versions/${id}/decision`, { decision: "approve" });

describe("creator uploads against the pinned client", () => {
  it("offers a new upload to a client reporting every revision it supports", async () => {
    const owner = await person(OWNER), creator = await person();
    expect((await approve(owner, (await submit(creator, "current-client", "1.1.0")).id)).status).toBe(200);
    const query = new URLSearchParams({ api_revisions: contract.api_revisions.join(","), host_revision: "a".repeat(40),
      current_version: "1.0.0", current_sha256: "0".repeat(64) });
    const response = await api(`/mods/current-client/update?${query}`);
    expect(response.status).toBe(200);
    const { release } = await response.json() as { release: { statement: string } };
    expect(contract.api_revisions).toContain(JSON.parse(release.statement).api_revision);
  });

  it("accepts every capability the pinned client declares, in its declared shape", () => {
    for (const { name, type } of contract.capabilities) {
      const list = type !== "bool";
      expect(requestedCapabilities({ [name]: list ? ["fixture"] : true }), name).toEqual([name]);
      expect(requestedCapabilities({ [name]: list ? [] : false }), name).toEqual([]);
      expect(() => requestedCapabilities({ [name]: list ? true : ["fixture"] }), name).toThrow();
    }
  });

  it("accepts file, chat and local terrain grants and reports list changes to reviewers", async () => {
    const creator = await person();
    const version = await submit(creator, "schematics", "1.0.0", { files: ["schematic"], chat: true, local_terrain: true });
    expect(version.capabilities).toEqual(["files", "chat", "local_terrain"]);
    expect(reachOf({ local_terrain: true })).toBe(reachOf({ terrain: true }));
    expect(reachOf({ chat: true })).toBe(reachOf({ commands: ["tp"] }));
    // Writing outside the client needs the strictest review.
    expect(version.reach).toBe(4);
    expect(grantDiff({ files: ["a"] }, { files: ["a", "b"] })).toMatchObject({ added: [], changed: ["files"],
      values: { files: { added: ["b"], removed: [] } }, expanded: true });
    expect((await creator.upload(form("bad-files", "1.0.0", { files: true }))).status).toBe(422);
    expect((await creator.upload(form("bad-files", "1.0.0", { files: ["\ud83d"] }))).status).toBe(422);
  });

  it("still lists releases holding a permission the client has since retired, but refuses new ones", async () => {
    const owner = await person(OWNER), creator = await person();
    const { id } = await submit(creator, "retired-grant", "1.0.0");
    expect((await approve(owner, id)).status).toBe(200);
    await sql(storage => storage.exec("UPDATE mod_versions SET grants = ? WHERE id = ?", '{"hud":true,"packet_delay":true}', Number(id)));
    await hub().recoverModPublications();
    expect(await (await api("/mods/retired-grant")).json()).toMatchObject({ capabilities: ["hud", "packet_delay"] });
    expect((await api("/mods")).status).toBe(200);
    const next = await submit(creator, "retired-grant", "1.1.0");
    expect(await (await owner.get(`/staff/versions/${next.id}`)).json()).toMatchObject({ previous: { diff: { removed: ["packet_delay"] } } });
    expect((await creator.upload(form("retired-grant", "1.2.0", { packet_delay: true }))).status).toBe(422);
  });

  it("keeps the highest version live when an older one is approved later", async () => {
    const owner = await person(OWNER), creator = await person();
    const older = await submit(creator, "semver-head", "1.9.0"), newer = await submit(creator, "semver-head", "1.10.0");
    expect((await approve(owner, newer.id)).status).toBe(200);
    expect((await approve(owner, older.id)).status).toBe(200);
    expect(await (await api("/mods/semver-head")).json()).toMatchObject({ version: "1.10.0" });
  });
});

describe("staff authority", () => {
  it("lets only admins hide the official listing", async () => {
    const owner = await person(OWNER), moderator = await staff(owner, "moderator"), admin = await staff(owner, "admin");
    await sql(storage => storage.exec(`INSERT OR IGNORE INTO mod_listings (slug, creator, name, summary, description, source, created_at)
      VALUES (?, ?, 'Official', '', '', '', 0)`, OFFICIAL_SLUG, OFFICIAL_CREATOR));
    const hide = (by: Person, hidden: boolean) => by.post(`/staff/mods/${OFFICIAL_SLUG}/hide`, { hidden, reason: "Fixture" });
    expect((await hide(moderator, true)).status).toBe(403);
    expect((await hide(admin, true)).status).toBe(200);
    expect((await hide(admin, false)).status).toBe(200);
  });

  it("needs a recent sign-in to pull and suspend, but not to approve, reject or hide", async () => {
    const owner = await person(OWNER), admin = await staff(owner, "admin"), creator = await person();
    const live = await submit(creator, "fresh-sign-in", "1.0.0"), next = await submit(creator, "fresh-sign-in", "1.1.0");
    const rejected = await submit(creator, "fresh-sign-in", "1.2.0");
    expect((await approve(admin, live.id)).status).toBe(200);
    const suspend = () => admin.post("/staff/people/suspend", { account_id: creator.id, suspended: false, reason: "Fixture" });
    const pull = () => admin.post(`/staff/versions/${live.id}/pull`, { reason: "Fixture" });
    await admin.age();
    for (const attempt of [pull, suspend]) {
      const refused = await attempt();
      expect(refused.status).toBe(401);
      expect((await refused.json() as { error: string }).error).toMatch(/sign out and sign in again/);
    }
    expect((await approve(admin, next.id)).status).toBe(200);
    expect(await (await admin.get(`/staff/versions/${next.id}`)).json()).toMatchObject({ status: "approved" });
    expect((await admin.post(`/staff/versions/${rejected.id}/decision`, { decision: "reject", note: "Fixture" })).status).toBe(200);
    expect((await admin.post("/staff/mods/fresh-sign-in/hide", { hidden: true, reason: "Fixture" })).status).toBe(200);
    // A moderator learns they lack the authority, not that their sign-in is old.
    const moderator = await staff(owner, "moderator");
    await moderator.age();
    expect((await moderator.post(`/staff/versions/${live.id}/pull`, { reason: "Fixture" })).status).toBe(403);
  });

  it("shows people's emails to admins only", async () => {
    const owner = await person(OWNER), moderator = await staff(owner, "moderator"), admin = await staff(owner, "admin");
    const people = async (by: Person) => await (await by.get("/staff/people")).json() as Record<string, unknown>[];
    const limited = await people(moderator);
    expect(limited.map(row => row.id)).toEqual(expect.arrayContaining([owner.id, moderator.id]));
    expect(JSON.stringify(limited)).not.toContain("@");
    expect(limited.every(row => !("email" in row) && !("email_verified" in row))).toBe(true);
    expect(await people(admin)).toEqual(expect.arrayContaining([expect.objectContaining({ id: owner.id, email: owner.email })]));
  });
});

const ascii = (text: string) => [...text].map(c => c.charCodeAt(0));
const u16 = (value: number) => [value >> 8, value & 255];
const le = (value: number, size: number) => Array.from({ length: size }, (_, i) => (value >> (8 * i)) & 255);

/** A PNG header with the given sides; its pixel data is never decoded. */
function png(width: number, height: number, extra: Uint8Array[] = []): Uint8Array {
  const header = new Uint8Array(13), view = new DataView(header.buffer);
  view.setUint32(0, width); view.setUint32(4, height); header[8] = 8;
  return new Uint8Array([137, ...ascii("PNG"), 13, 10, 26, 10, ...pngChunk("IHDR", header), ...extra.flatMap(chunk => [...chunk]),
    ...pngChunk("IDAT", new Uint8Array(1)), ...pngChunk("IEND", new Uint8Array())]);
}
/** A framed baseline JPEG with the given sides, holding escaped and restart markers in its scan. */
function jpeg(width: number, height: number, scans = 1): Uint8Array {
  const scan = [255, 218, ...u16(8), 1, 1, 0, 0, 63, 0, 1, 255, 0, 2, 255, 208, 3];
  return new Uint8Array([255, 216, 255, 224, ...u16(7), ...ascii("JFIF"), 0, 255, 192, ...u16(11), 8, ...u16(height), ...u16(width), 1, 1, 17, 0,
    ...Array.from({ length: scans }, () => scan).flat(), 255, 217]);
}
const chunk = (name: string, data: number[]) => [...ascii(name), ...le(data.length, 4), ...data, ...(data.length % 2 ? [0] : [])];
const riff = (...chunks: number[][]) => new Uint8Array([...ascii("RIFF"), ...le(4 + chunks.flat().length, 4), ...ascii("WEBP"), ...chunks.flat()]);
const vp8 = (width: number, height: number) => chunk("VP8 ", [16, 0, 0, 157, 1, 42, ...le(width, 2), ...le(height, 2)]);
const vp8l = (width: number, height: number) => chunk("VP8L", [47, ...le((width - 1) | ((height - 1) << 14), 4)]);
const vp8x = (width: number, height: number, flags = 0) => chunk("VP8X", [flags, 0, 0, 0, ...le(width - 1, 3), ...le(height - 1, 3)]);

describe("screenshot validation", () => {
  it("accepts still images up to 4096 pixels a side", () => {
    for (const image of [png(4096, 4096), pngIcon(2, 2)]) expect(imageType(image)).toBe("image/png");
    for (const image of [jpeg(4096, 4096), jpeg(640, 480, 10)]) expect(imageType(image)).toBe("image/jpeg");
    for (const image of [riff(vp8(4096, 4096)), riff(vp8l(4096, 4096)), riff(vp8x(640, 480), vp8(640, 480))]) expect(imageType(image)).toBe("image/webp");
  });

  it.each<[string, Uint8Array]>([
    ["a wide PNG", png(4097, 1)], ["an empty PNG", png(0, 1)], ["a decompression-bomb PNG", png(65535, 65535)],
    ["an animated PNG", png(8, 8, [pngChunk("acTL", new Uint8Array(8))])], ["a PNG with appended data", new Uint8Array([...png(8, 8), ...ascii("PK<script>")])],
    ["a truncated PNG", png(8, 8).slice(0, -4)], ["a PNG signature alone", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...ascii("<html></html>")])],
    ["a tall JPEG", jpeg(1, 4097)], ["an empty JPEG", jpeg(0, 1)], ["a JPEG with appended data", new Uint8Array([...jpeg(8, 8), ...ascii("PK<script>")])],
    ["a truncated JPEG", jpeg(8, 8).slice(0, -2)], ["a JPEG signature alone", new Uint8Array([255, 216, 255, ...ascii("<html></html>")])],
    ["a JPEG with thousands of scans", jpeg(8, 8, 2000)],
    ["a wide WebP", riff(vp8(4097, 1))], ["a wide lossless WebP", riff(vp8l(4097, 1))], ["a wide WebP canvas", riff(vp8x(4097, 1), vp8(1, 1))],
    ["a WebP frame larger than its canvas", riff(vp8x(8, 8), vp8(4096, 4096))], ["an animated WebP", riff(vp8x(8, 8, 2), chunk("ANIM", le(0, 6)))],
    ["a WebP with appended data", new Uint8Array([...riff(vp8(8, 8)), ...ascii("PK<script>")])],
    ["a truncated WebP", riff(vp8(8, 8)).slice(0, -2)], ["a WebP header alone", riff()],
    ["a GIF", new Uint8Array([...ascii("GIF89a"), ...new Array(20).fill(0)])], ["an SVG", new Uint8Array(ascii("<svg xmlns='http://www.w3.org/2000/svg'/>"))],
  ])("refuses %s", (_, image) => { expect(() => imageType(image)).toThrow(); });

  it("stores nothing from a submission holding a refused image", async () => {
    const creator = await person(), good = png(16, 9), bad = new Uint8Array([...png(16, 10), ...ascii("PK")]);
    const response = await creator.upload(form("polyglot-image", "1.0.0", {}, [good, bad]));
    expect(response.status).toBe(422);
    for (const image of [good, bad]) expect(await env.MOD_FILES.head(`media/${await sha256(image)}`)).toBeNull();
    expect(await (await creator.get("/me/mods")).json()).toEqual([]);
  });
});

describe("query plans and publication recovery", () => {
  it("answers hot lookups from indexes", async () => {
    const plans = await sql(storage => [
      "DELETE FROM web_sessions WHERE created_at <= 0", "DELETE FROM web_sessions WHERE account_id = ''",
      "DELETE FROM mod_upload_attempts WHERE at <= 0", "DELETE FROM username_attempts WHERE at <= 0", "DELETE FROM account_link_attempts WHERE at <= 0",
      "SELECT account_id FROM mod_library WHERE version_id = 0",
      "SELECT v.*, l.creator FROM mod_versions v JOIN mod_listings l ON l.slug = v.slug WHERE l.creator = '' ORDER BY v.submitted_at DESC",
      "SELECT COUNT(*) AS n FROM mod_reports WHERE reporter = '' AND at > 0",
      "DELETE FROM profile_edits WHERE at <= 0", "SELECT COUNT(*) AS n FROM profile_edits WHERE account_id = ''",
      "DELETE FROM username_holds WHERE until <= 0",
    ].map(query => [query, storage.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`).toArray().map(row => row.detail)] as const));
    for (const [query, details] of plans) for (const detail of details) expect(detail, query).not.toMatch(/^SCAN/);
  });

  it("answers profile requests from indexes, in order, without sorting", async () => {
    const session = await sha256Base64Url("plan-session");
    await market({ op: "signin", identity: { provider: "google", subject: OWNER, email: `${OWNER}@test.invalid`, email_verified: true }, newSession: session, newCsrf: "csrf" });
    await runInDurableObject(hub(), (_, state) => {
      const storage = state.storage.sql;
      const queries: [string, SqlStorageValue[]][] = [];
      const recording = { exec: (query: string, ...bindings: SqlStorageValue[]) => {
        queries.push([query, bindings]);
        return storage.exec(query, ...bindings);
      } } as unknown as SqlStorage;
      const store = new MarketplaceStore(recording, OWNERS);
      const profiles = new ProfileStore({ sql: recording, kv: state.storage.kv }, store,
        { owned: () => new Set(), admit: () => ({}), wearable: () => [], wearing: () => null }, true);
      queries.length = 0;
      expect(profiles.read("NobodyAtAll").status).toBe(404);
      for (const after of [undefined, "open.5.5.5", "resolved.5.5.5"]) expect(profiles.reports({ session }, after, Date.now()).status).toBe(200);
      expect(store.hasPublicMod("nobody")).toBe(false);
      expect(store.credited("nobody")).toBe(false);
      for (const [query, bindings] of queries) {
        const plan = storage.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray().map(row => row.detail);
        for (const detail of plan) expect(detail, query).not.toMatch(/^SCAN|TEMP B-TREE/);
        if (query.includes("FROM profile_reports")) expect(plan.some(detail => detail.includes("profile_reports_queue"))).toBe(true);
      }
      expect(queries.length).toBeGreaterThan(4);
    });
  });

  it("reads no historical versions when nothing is waiting to publish", async () => {
    await sql(storage => {
      const queries: string[] = [], cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const counting = { exec: (query: string, ...bindings: SqlStorageValue[]) => {
        const cursor = storage.exec(query, ...bindings);
        queries.push(query); cursors.push(cursor);
        return cursor;
      } } as unknown as SqlStorage;
      const store = new MarketplaceStore(counting, OWNERS);
      storage.exec("UPDATE mod_pipeline SET next_attempt_at = NULL");
      for (let i = 0; i < 200; i++) {
        const id = storage.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at)
          VALUES ('idle-history', ?, '', 1, '{}', 0, ?, 0) RETURNING id`, `0.0.${i}`, i % 2 ? "submitted" : "approved").one().id;
        storage.exec("INSERT INTO mod_pipeline (version_id, metadata, job_id) VALUES (?, '{}', ?)", id, `idle-history-${i}`);
      }
      queries.length = cursors.length = 0;
      expect(store.pendingPublications(Date.now())).toEqual([]);
      expect(cursors.reduce((total, cursor) => total + cursor.rowsRead, 0)).toBeLessThanOrEqual(1);
      const plan = storage.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${queries[0]}`, 0).toArray().map(row => row.detail);
      expect(plan.some(detail => detail.includes("mod_pipeline_due"))).toBe(true);
      expect(plan.some(detail => detail.startsWith("SCAN"))).toBe(false);
      storage.exec("DELETE FROM mod_pipeline WHERE job_id LIKE 'idle-history-%'");
      storage.exec("DELETE FROM mod_versions WHERE slug = 'idle-history'");
    });
  });

  it("retries a stuck publication with growing delays and forgets it once published or rejected", async () => {
    const owner = await person(OWNER), creator = await person();
    const { id, sha256: hash } = await submit(creator, "stuck-publication", "1.0.0");
    const key = `mods/${hash}`, bytes = await (await env.MOD_FILES.get(key))!.arrayBuffer();
    await env.MOD_FILES.delete(key);
    expect((await approve(owner, id)).status).toBe(503);
    const decided = await sql(storage => storage.exec<{ at: number }>("SELECT decided_at AS at FROM mod_versions WHERE id = ?", Number(id)).one().at);
    await sql(storage => {
      const store = new MarketplaceStore(storage, OWNERS);
      const due = (now: number) => store.pendingPublications(now).includes(Number(id));
      const attempts: number[] = [];
      for (let now = decided; now < decided + 24 * HOUR; now += 60_000) if (due(now)) { attempts.push(now - decided); store.publicationAttempt(Number(id), now); }
      const gaps = attempts.slice(1).map((at, i) => at - attempts[i]!);
      expect(attempts[0]).toBeLessThanOrEqual(2 * 60_000);
      expect(gaps.every((gap, i) => i === 0 || gap >= gaps[i - 1]!)).toBe(true);
      expect(Math.max(...gaps)).toBe(15 * 60_000);
      expect(attempts.length).toBeLessThan(110);
      storage.exec("UPDATE mod_pipeline SET next_attempt_at = 0 WHERE version_id = ?", Number(id));
    });
    await env.MOD_FILES.put(key, bytes);
    await hub().recoverModPublications();
    expect((await api("/mods/stuck-publication")).status).toBe(200);
    const next = await submit(creator, "stuck-publication", "1.1.0");
    await sql(storage => storage.exec("UPDATE mod_pipeline SET publish_mode = 'manual', next_attempt_at = 0 WHERE version_id = ?", Number(next.id)));
    expect((await owner.post(`/staff/versions/${next.id}/decision`, { decision: "reject", note: "Fixture" })).status).toBe(200);
    expect(await sql(storage => storage.exec("SELECT version_id FROM mod_pipeline WHERE next_attempt_at IS NOT NULL").toArray())).toEqual([]);
  });

  it("keeps the retry queue in step while a rolled-back release writes without it", async () => {
    const owner = await person(OWNER), creator = await person();
    const [interrupted, published, rejected] = await Promise.all(["1.0.0", "1.1.0", "1.2.0"].map(version => submit(creator, "rollback-queue", version)));
    // The statements the release before migration 15 runs, none of which name the queue.
    const decide = (storage: SqlStorage, id: string) => {
      storage.exec("INSERT INTO mod_approvals (version_id, account_id, admin, at) VALUES (?, ?, 1, ?)", Number(id), owner.id, Date.now());
      storage.exec("UPDATE mod_versions SET decided_at = ?, note = '' WHERE id = ?", Date.now(), Number(id));
      storage.exec("UPDATE mod_pipeline SET publish_mode = 'manual' WHERE version_id = ?", Number(id));
      storage.exec("UPDATE mod_pipeline SET promotion_attempt_at = ? WHERE version_id = ?", Date.now(), Number(id));
    };
    const official = await sql(storage => {
      for (const { id } of [interrupted!, published!, rejected!]) decide(storage, id);
      storage.exec("UPDATE mod_versions SET status = 'approved', statement = '{}', signature = 'old' WHERE id = ?", Number(published!.id));
      storage.exec("UPDATE mod_versions SET status = 'rejected', decided_at = ?, note = 'Fixture' WHERE id = ?", Date.now(), Number(rejected!.id));
      const id = storage.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at)
        VALUES ('rollback-queue', '2.0.0', '', 1, '{}', 0, 'submitted', 0, ?) RETURNING id`, Date.now()).one().id;
      storage.exec(`INSERT INTO mod_pipeline (version_id, metadata, media, icon_error, job_id, state, completed_at, publish_mode)
        VALUES (?, '{}', '[]', NULL, 'rollback-official', 'complete', 0, 'official')`, id);
      return id;
    });
    await sql(storage => {
      const store = new MarketplaceStore(storage, OWNERS);
      expect(store.pendingPublications(Date.now()).sort()).toEqual([Number(interrupted!.id), official].sort());
      storage.exec("DELETE FROM mod_pipeline WHERE version_id = ?", official);
      storage.exec("DELETE FROM mod_versions WHERE id = ?", official);
    });
    await hub().recoverModPublications();
    expect((await api(`/mods/rollback-queue/releases/1.0.0/${interrupted!.sha256}`)).status).toBe(200);
    expect(await sql(storage => storage.exec("SELECT version_id FROM mod_pipeline WHERE next_attempt_at IS NOT NULL").toArray())).toEqual([]);
  });

  it("queues publications that were already waiting when the index was added", async () => {
    const { id } = await submit(await person(), "waiting-publication", "1.0.0");
    await sql(storage => {
      for (const trigger of ["mod_pipeline_added", "mod_pipeline_decided", "mod_versions_decided"]) storage.exec(`DROP TRIGGER ${trigger}`);
      storage.exec("DROP INDEX mod_pipeline_due");
      storage.exec("ALTER TABLE mod_pipeline DROP COLUMN next_attempt_at");
      storage.exec("DELETE FROM market_schema WHERE version = 15");
      storage.exec("UPDATE mod_pipeline SET publish_mode = 'manual' WHERE version_id = ?", Number(id));
      expect(new MarketplaceStore(storage, OWNERS).pendingPublications(Date.now())).toEqual([Number(id)]);
      storage.exec("UPDATE mod_pipeline SET publish_mode = NULL, next_attempt_at = NULL WHERE version_id = ?", Number(id));
    });
  });
});

describe("migration 18", () => {
  /** The profile tables exactly as the release before migration 18 created them, outside the numbered migrations. */
  const PROFILE_TABLES = [
    `CREATE TABLE IF NOT EXISTS profiles (account_id TEXT PRIMARY KEY, published INTEGER NOT NULL, bio TEXT NOT NULL,
        banner TEXT NOT NULL, color TEXT NOT NULL, showcase TEXT NOT NULL, visible TEXT NOT NULL, outfit TEXT NOT NULL DEFAULT '{}',
        outfit_xuid TEXT)`,
    `CREATE TABLE IF NOT EXISTS profile_deletions (account_id TEXT PRIMARY KEY)`,
    `CREATE TABLE IF NOT EXISTS profile_blocks (account_id TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS profile_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, reporter TEXT NOT NULL,
        reason TEXT NOT NULL, details TEXT NOT NULL, handle TEXT NOT NULL, bio TEXT NOT NULL, at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', resolution TEXT NOT NULL DEFAULT '')`,
    `CREATE INDEX IF NOT EXISTS profile_reports_reporter ON profile_reports (reporter, at)`,
    `CREATE INDEX IF NOT EXISTS profile_reports_account ON profile_reports (account_id)`,
    `CREATE TABLE IF NOT EXISTS profile_edits (account_id TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS profile_edits_account ON profile_edits (account_id, at)`,
  ];
  /** Rebuilds an empty database at migration `last` by running the real migrations and stopping before the next one. */
  async function databaseAt(state: DurableObjectState, last: number): Promise<SqlStorage> {
    await state.storage.deleteAll();
    const storage = state.storage.sql, stop = new Error("Stopped");
    const partial = { exec: (query: string, ...bindings: SqlStorageValue[]) => {
      if (query.includes("market_schema WHERE version = ?") && Number(bindings[0]) > last) throw stop;
      return storage.exec(query, ...bindings);
    } } as unknown as SqlStorage;
    try { new MarketplaceStore(partial, OWNERS); } catch (error) { if (error !== stop) throw error; }
    expect(storage.exec<{ v: number }>("SELECT MAX(version) AS v FROM market_schema").one().v).toBe(last);
    return storage;
  }
  const schemaOf = (storage: SqlStorage) => storage.exec<{ type: string; name: string; sql: string }>(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY type, name").toArray()
    .map(row => ({ ...row, sql: row.sql.replace(/\s+/g, " ") }));
  const migrated = (state: DurableObjectState) => state.storage.transactionSync(() => new MarketplaceStore(state.storage.sql, OWNERS));
  const isolated = <T>(name: string, run: (state: DurableObjectState) => Promise<T>) =>
    runInDurableObject(env.HUB.get(env.HUB.idFromName(name)), (_: Hub, state) => run(state));

  it("reaches one schema from an empty database, migration 16 and migration 17, and replays safely", async () => {
    await isolated("migration-18-schema", async state => {
      await state.storage.deleteAll();
      migrated(state);
      const fresh = schemaOf(state.storage.sql), names = fresh.map(row => row.name);
      expect(names).toEqual(expect.arrayContaining(["profiles", "profile_reports_queue", "profile_edits_at", "username_holds_until"]));
      expect(names.filter(name => name.startsWith("mod_attribution")))
        .toEqual(["mod_attribution_pending_slug", "mod_attribution_pending", "mod_attribution_catalogue", "mod_attribution_detail"]);
      for (const last of [16, 17]) {
        const storage = await databaseAt(state, last);
        if (last === 17) for (const statement of PROFILE_TABLES) storage.exec(statement);
        migrated(state);
        expect(schemaOf(storage), `from ${last}`).toEqual(fresh);
        for (const from of [19, 18, 17, 16]) {
          storage.exec("DELETE FROM market_schema WHERE version >= ?", from);
          migrated(state);
          expect(schemaOf(storage), `from ${last}, replaying ${from}`).toEqual(fresh);
        }
      }
    });
  });

  it("clears stuck attribution and keeps every production profile, report and hide", async () => {
    await isolated("migration-18-data", async state => {
      const storage = await databaseAt(state, 17);
      for (const statement of PROFILE_TABLES) storage.exec(statement);
      const now = Date.now();
      storage.exec("INSERT INTO accounts (id, username, email, email_verified, created_at) VALUES ('p', 'Upgraded', '', 0, 1), ('o', 'Boss', ?, 1, 1)", `${OWNER}@test.invalid`);
      storage.exec("INSERT INTO web_sessions (id_hash, account_id, csrf, created_at) VALUES ('p', 'p', 'c', ?), ('o', 'o', 'c', ?)", now, now);
      storage.exec("INSERT INTO profiles (account_id, published, bio, banner, color, showcase, visible) VALUES ('p', 1, 'Bio', 'stars', 'tide', '[]', '[]')");
      storage.exec("INSERT INTO profile_blocks VALUES ('p', 'Reported by Watchful', 5)");
      storage.exec(`INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at) VALUES ('p', 'r', 'spam', 'Text', 'Upgraded', 'Bio', 7)`);
      storage.exec("INSERT INTO mod_listings VALUES ('stuck', 'p', '', '', '', '', 0, 0)");
      storage.exec("INSERT INTO mod_attribution_pending VALUES ('p', 'stuck', 1, 1)");
      const queued = storage.exec("SELECT * FROM mod_snapshots").toArray();

      const store = migrated(state);
      const profiles = new ProfileStore(state.storage, store, { owned: () => new Set(), admit: () => ({}), wearable: () => [], wearing: () => null }, false);
      const player = { session: "p", csrf: "c" }, owner = { session: "o", csrf: "c" };
      expect(storage.exec("SELECT * FROM mod_attribution_pending").toArray()).toEqual([]);
      expect(storage.exec("SELECT * FROM mod_snapshots").toArray()).toEqual(queued);
      const mine = JSON.stringify(profiles.mine(player, now).body);
      expect(JSON.parse(mine)).toMatchObject({ saved: true, profile: { bio: "Bio", published: true }, public: null, hidden_reason: HIDDEN_BY_STAFF });
      expect(mine).not.toContain("Watchful");
      expect(storage.exec("SELECT staff_note FROM profile_blocks").toArray()).toEqual([{ staff_note: "Reported by Watchful" }]);
      expect(profiles.reports(owner, undefined, now).body).toEqual([expect.objectContaining({ id: 1, status: "open", handle: "Upgraded", bio: "Bio", details: "Text", hidden: true })]);
      expect(profiles.resolve(owner, 1, { note: "Done" }, now).status).toBe(200);
      expect(profiles.reports(owner, undefined, now).body).toEqual([expect.objectContaining({ id: 1, status: "resolved", details: "Text" })]);
      expect(profiles.hide(owner, { id: "p", hidden: false, reason: "Fine" }, now).status).toBe(200);
      expect(profiles.read("upgraded").status).toBe(200);
    });
  });

  const wardrobe = { owned: () => new Set<string>(), admit: () => ({}), wearable: () => [], wearing: () => null };

  it.each(["creator", "reviewer"])("lets the previous release finish renaming a credited %s after a rollback", async role => {
    await isolated(`migration-18-rename-${role}`, async state => {
      const storage = await databaseAt(state, 17);
      storage.exec("INSERT INTO accounts (id, username, email, created_at) VALUES ('creator', 'Creator', '', 0), ('reviewer', 'Reviewer', '', 0)");
      storage.exec("INSERT INTO mod_listings VALUES ('credited', 'creator', '', '', '', '', 0, 0)");
      const approve = (id: number, by: string) => {
        storage.exec(`INSERT INTO mod_versions (id, slug, version, sha256, bytes, grants, reach, status, submitted_at, decided_at, signature, statement)
          VALUES (?, 'credited', ?, ?, 1, '{}', 0, 'approved', 0, 0, 's', '{}')`, id, `${id}.0.0`, String(id));
        storage.exec("INSERT INTO mod_pipeline (version_id, metadata, job_id, publish_mode) VALUES (?, '{}', ?, 'manual')", id, String(id));
        storage.exec("INSERT INTO mod_approvals VALUES (?, ?, 1, 0)", id, by);
      };
      approve(1, "reviewer");
      const publish = () => new MarketplaceSnapshots(migrated(state), storage, env.API_CACHE, undefined).publish("edit");
      await publish();
      // This release replaces the only version that credits the reviewer in the catalogue.
      approve(2, "creator");
      await publish();
      // The previous release's rename: it records which credits the catalogue owes, then retries until its triggers clear them.
      storage.exec("UPDATE accounts SET username = 'Renamed' WHERE id = ?", role);
      storage.exec(`INSERT INTO mod_attribution_pending (account_id, slug, catalogue_credit) SELECT ?1, slug, EXISTS (SELECT 1 FROM mod_listings l WHERE l.creator = ?1)
        OR EXISTS (SELECT 1 FROM mod_approvals a WHERE a.account_id = ?1 AND a.version_id IN (2, catalogue_version)) FROM mod_snapshots WHERE slug = 'credited'`, role);
      await publish();
      expect(storage.exec("SELECT * FROM mod_attribution_pending").toArray()).toEqual([]);
    });
  });

  it("keeps staff notes from the player when the previous release reads or writes a hide", async () => {
    await isolated("migration-18-notes", async state => {
      await state.storage.deleteAll();
      const storage = state.storage.sql, store = migrated(state), now = Date.now(), profiles = new ProfileStore(state.storage, store, wardrobe, false);
      storage.exec("INSERT INTO accounts (id, username, email, email_verified, created_at) VALUES ('p', 'Hidden', '', 0, 1), ('o', 'Boss', ?, 1, 1)", `${OWNER}@test.invalid`);
      storage.exec("INSERT INTO web_sessions (id_hash, account_id, csrf, created_at) VALUES ('p', 'p', 'c', ?), ('o', 'o', 'c', ?)", now, now);
      const hide = (player_reason?: string) => expect(profiles.hide({ session: "o", csrf: "c" }, { id: "p", hidden: true, reason: "Reported by Watchful", player_reason }, now).status).toBe(200);
      const previouslyShown = () => storage.exec<{ reason: string }>("SELECT reason FROM profile_blocks WHERE account_id = 'p'").one().reason;
      hide();
      expect(previouslyShown()).toBe(HIDDEN_BY_STAFF);
      hide("Your bio breaks the rules.");
      expect(previouslyShown()).toBe("Your bio breaks the rules.");
      storage.exec("INSERT OR REPLACE INTO profile_blocks (account_id, reason, at) VALUES ('p', 'Reported by Watchful', 0)");
      expect(profiles.mine({ session: "p" }, now).body).toMatchObject({ hidden_reason: HIDDEN_BY_STAFF });
    });
  });

  it("erases a deleted profile's evidence whichever release resolves the report", async () => {
    await isolated("migration-18-erase", async state => {
      await state.storage.deleteAll();
      migrated(state);
      const storage = state.storage.sql, evidence = () => storage.exec("SELECT status, handle, bio, details, erase FROM profile_reports ORDER BY id").toArray();
      for (const erase of [1, 0]) storage.exec(`INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at, erase)
        VALUES ('p', 'r', 'spam', 'Text', 'Handle', 'Bio', 0, ?)`, erase);
      // The statement the previous release resolves with.
      storage.exec("UPDATE profile_reports SET status = 'resolved', resolution = 'Done'");
      const kept = { status: "resolved", handle: "Handle", bio: "Bio", details: "Text", erase: 0 }, wiped = { ...kept, handle: "", bio: "", details: "" };
      expect(evidence()).toEqual([wiped, kept]);
      storage.exec("DROP TRIGGER profile_reports_erase");
      storage.exec("UPDATE profile_reports SET erase = 1");
      storage.exec("DELETE FROM market_schema WHERE version = 18");
      migrated(state);
      expect(evidence()).toEqual([wiped, wiped]);
    });
  });
});
