import { createScheduledController, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClipError, MAX_HEADER_BYTES, MAX_CLIP_SECONDS, headerLength, readClip } from "../src/clips/mp4";
import { MAX_CLIP_BYTES, MAX_TOTAL_BYTES, type ClipCall, type ClipResult } from "../src/clips/store";
import { clipRoutes } from "../src/clips/routes";
import { sha256Base64Url } from "../src/marketplace/auth";
import { HIDDEN_BY_STAFF, MarketplaceStore } from "../src/marketplace/store";
import worker from "../src/index";
import { CLIP_MP4 } from "./clip-fixtures";
import { hub } from "./helpers";

const SITE = "https://site.test";
const HOUR_MS = 3_600_000;
/** Call the public Worker in the Workers test runtime. */
const api = (path: string, init?: RequestInit) => exports.default.fetch(`https://api.test/v1${path}`, init);
/** Execute a fixture query inside the production Hub's storage transaction context. */
const sql = <T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) =>
  runInDurableObject(hub(), (_, state) => state.storage.sql.exec<T>(query, ...args).toArray());
/** Exercise the same RPC used when a streaming upload finishes. */
const clipCall = (call: ClipCall): Promise<ClipResult> => hub().clip(call);
/** Run one full minute of scheduled maintenance. */
const maintain = () => worker.scheduled(createScheduledController(), env);
/** List objects still present in the private clip bucket. */
const files = async () => (await env.CLIP_FILES.list()).objects.map(object => object.key);
interface Clip { id: string; title: string; owner: string | null; seconds: number; width: number; height: number; bytes: number; created_at: string }

let serial = 0;
/** A signed-in browser for a new account. */
async function player(role = "player") {
  const name = `player${++serial}`, token = `token-${serial}`, csrf = `csrf-${serial}`;
  await sql("INSERT INTO accounts (id, username, email, email_verified, role, suspended, created_at) VALUES (?, ?, ?, 1, ?, 0, 0)",
    name, name, `${name}@test.invalid`, role);
  await sql("INSERT INTO web_sessions (id_hash, account_id, csrf, created_at) VALUES (?, ?, ?, ?)",
    await sha256Base64Url(token), name, csrf, Date.now());
  const headers = { Cookie: `__Host-cinnabar_session=${token}`, Origin: SITE, "X-Cinnabar-CSRF": csrf };
  const get = (path: string) => api(path, { headers });
  const post = (path: string, body: unknown = {}) => api(path, { method: "POST", headers, body: JSON.stringify(body) });
  const upload = (video: Uint8Array = CLIP_MP4, query = "public=1", extra: Record<string, string> = {}) =>
    api(`/clips?${query}`, { method: "POST", body: video as BufferSource,
      headers: { ...headers, "Content-Type": "video/mp4", "Content-Length": String(video.length), ...extra } });
  const publish = async (query?: string) => {
    const response = await upload(undefined, query);
    expect(response.status).toBe(200);
    return await response.json() as Clip;
  };
  return { name, headers, get, post, upload, publish };
}

/** The fixture with the bytes `offset` past the last `box` replaced; the file type also names some of them. */
function patched(box: string, offset: number, bytes: number[]): Uint8Array {
  const copy = CLIP_MP4.slice();
  const at = new TextDecoder("latin1").decode(copy).lastIndexOf(box);
  expect(at).toBeGreaterThan(0);
  copy.set(bytes, at + offset);
  return copy;
}
/** Encode a fixture box type as bytes. */
const code = (text: string) => [...text].map(char => char.charCodeAt(0));

beforeEach(async () => {
  for (const table of ["clips", "clip_reports", "clip_report_edits", "clip_removals", "clip_report_cleanup"]) await sql(`DELETE FROM ${table}`);
  for (const key of await files()) await env.CLIP_FILES.delete(key);
});

describe("clip videos", () => {
  it("reads the size and length of an exported video", () => {
    const media = headerLength(CLIP_MP4, CLIP_MP4.length)!;
    expect(readClip(CLIP_MP4.subarray(0, media))).toEqual({ seconds: expect.closeTo(0.5, 1), width: 36, height: 64 });
  });

  it("asks for more until the whole header arrived", () => {
    const media = headerLength(CLIP_MP4, CLIP_MP4.length)!;
    for (let length = 0; length < media + 8; length++) expect(headerLength(CLIP_MP4.subarray(0, length), CLIP_MP4.length), `${length}`).toBeNull();
  });

  it("refuses a file cut anywhere or with anything appended", () => {
    for (let length = 1; length < CLIP_MP4.length; length += 7) {
      expect(() => headerLength(CLIP_MP4.subarray(0, length), length), `${length}`).toThrow(ClipError);
    }
    expect(() => headerLength(CLIP_MP4, CLIP_MP4.length + 1)).toThrow(ClipError);
  });

  it("refuses damaged headers without reading outside them", () => {
    const media = headerLength(CLIP_MP4, CLIP_MP4.length)!;
    for (let at = 0; at < media; at++) {
      for (const value of [0, 0xff]) {
        const header = CLIP_MP4.slice(0, media);
        header[at] = value;
        try { readClip(header); } catch (error) { expect(error, `byte ${at}`).toBeInstanceOf(ClipError); }
      }
    }
  });
});

describe("uploading clips", () => {
  it("publishes a clip that anyone can watch, without naming the uploader", async () => {
    const owner = await player();
    const clip = await owner.publish("public=1&title=Triple%20kill");
    expect(clip).toEqual({ id: expect.stringMatching(/^[A-Za-z0-9]{12}$/), title: "Triple kill", owner: null, seconds: expect.any(Number),
      width: 36, height: 64, bytes: CLIP_MP4.length, created_at: expect.any(String) });
    const shown = await api(`/clips/${clip.id}`);
    expect(await shown.json()).toEqual(clip);
    expect(shown.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const video = await api(`/clips/${clip.id}/video`);
    expect([video.status, video.headers.get("Content-Type"), video.headers.get("X-Content-Type-Options")]).toEqual([200, "video/mp4", "nosniff"]);
    expect(new Uint8Array(await video.arrayBuffer())).toEqual(CLIP_MP4);
    expect(await (await api(`/clips?owner=${owner.name}`)).json()).toEqual({ clips: [] });
  });

  it("lists a clip under its uploader only when they chose to be shown", async () => {
    const owner = await player();
    await owner.publish();
    const named = await owner.publish("public=1&show_owner=1");
    expect(named.owner).toBe(owner.name);
    expect(await (await api(`/clips?owner=${owner.name.toUpperCase()}`)).json()).toEqual({ clips: [named] });
    expect(await (await owner.get("/clips/mine")).json()).toEqual({ clips: expect.arrayContaining([named]), limit: 20,
      max_bytes: MAX_CLIP_BYTES, max_seconds: MAX_CLIP_SECONDS });
    expect((await api("/clips")).status).toBe(400);
  });

  it("serves the byte ranges players seek with", async () => {
    const { id } = await (await player()).publish();
    const size = CLIP_MP4.length;
    for (const [range, start, end] of [["bytes=0-", 0, size], ["bytes=100-199", 100, 200], ["bytes=-50", size - 50, size], ["bytes=100-999999", 100, size]] as const) {
      const part = await api(`/clips/${id}/video`, { headers: { Range: range } });
      expect([part.status, part.headers.get("Content-Range")], range).toEqual([206, `bytes ${start}-${end - 1}/${size}`]);
      expect(new Uint8Array(await part.arrayBuffer()), range).toEqual(CLIP_MP4.slice(start, end));
    }
    expect((await api(`/clips/${id}/video`, { headers: { Range: `bytes=${size}-` } })).status).toBe(416);
  });

  it("needs a signed-in account, its CSRF token, the website and a confirmation", async () => {
    const owner = await player();
    expect((await owner.upload(undefined, "")).status).toBe(400);
    expect((await owner.upload(undefined, "public=1", { Cookie: "" })).status).toBe(401);
    expect((await owner.upload(undefined, "public=1", { "X-Cinnabar-CSRF": "wrong" })).status).toBe(403);
    expect((await owner.upload(undefined, "public=1", { Origin: "https://evil.test" })).status).toBe(403);
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", owner.name);
    expect((await owner.upload()).status).toBe(403);
    expect(await files()).toEqual([]);
  });

  it("stays closed until uploads are switched on", async () => {
    const response = await clipRoutes.request("https://api.test/clips?public=1", { method: "POST" }, { ...env, CLIP_UPLOADS: "off" } as unknown as Env);
    expect(response.status).toBe(503);
  });

  it("refuses oversized uploads before reading them and other types", async () => {
    const owner = await player();
    const request = (headers: Record<string, string>) => clipRoutes.request("https://api.test/clips?public=1",
      { method: "POST", headers: { ...owner.headers, "Content-Type": "video/mp4", ...headers }, body: "x" }, env);
    expect((await request({ "Content-Length": String(MAX_CLIP_BYTES + 1) })).status).toBe(413);
    expect((await request({})).status).toBe(411);
    expect((await request({ "Content-Type": "text/html", "Content-Length": "1" })).status).toBe(415);
  });

  it("refuses anything but a short, plain H.264 video and stores none of it", async () => {
    const owner = await player();
    const refused: Record<string, Uint8Array> = {
      "a web page": new TextEncoder().encode("<!doctype html><script>alert(1)</script>"),
      "another codec": patched("avc1", 0, code("hvc1")),
      "another sound": patched("mp4a", 0, code("ac-3")),
      "embedded metadata": patched("\u00a9too", 0, [0xa9, ...code("xyz")]),
      "a huge picture": patched("avc1", 28, [0x10, 0, 0x10, 0]),
      "a long video": patched("mvhd", 20, [0, 0xff, 0xff, 0xff]),
      "a truncated video": CLIP_MP4.slice(0, -10),
      "appended data": Uint8Array.from([...CLIP_MP4, 1, 2, 3, 4]),
    };
    for (const [what, video] of Object.entries(refused)) {
      // The daily limit counts refused uploads too.
      await sql("UPDATE clips SET created_at = 0");
      const response = await owner.upload(video);
      expect(response.status, what).toBe(422);
      expect(await response.json(), what).toEqual({ error: expect.any(String) });
    }
    expect(await files()).toEqual([]);
    expect(MAX_CLIP_SECONDS).toBe(120);
  });

  it("limits uploads a day, clips an account and storage overall", async () => {
    const owner = await player();
    for (let count = 0; count < 10; count++) await owner.upload(new Uint8Array(100));
    expect((await owner.upload()).status).toBe(429);
    await sql("UPDATE clips SET created_at = 0, state = 'public', purged = 0");
    await sql("INSERT INTO clips SELECT 'second' || id, account_id, state, title, show_owner, bytes, seconds, width, height, created_at, purged, purge_token FROM clips");
    expect((await owner.upload()).status).toBe(409);
    expect((await (await player()).upload()).status).toBe(200);
    await sql("UPDATE clips SET bytes = ? WHERE id LIKE 'second%'", MAX_TOTAL_BYTES / 10);
    expect((await (await player()).upload()).status).toBe(503);
  });
});

describe("withdrawing clips", () => {
  it("lets only the uploader delete a clip, then deletes its file", async () => {
    const owner = await player(), other = await player();
    const { id } = await owner.publish();
    expect((await other.post(`/clips/${id}/delete`)).status).toBe(404);
    expect((await api(`/clips/${id}/delete`, { method: "POST" })).status).toBe(401);
    expect((await owner.post(`/clips/${id}/delete`)).status).toBe(200);
    expect((await api(`/clips/${id}`)).status).toBe(404);
    expect((await api(`/clips/${id}/video`)).status).toBe(404);
    expect((await owner.post(`/clips/${id}/delete`)).status).toBe(404);
    await maintain();
    expect(await files()).toEqual([]);
    expect((await api(`/clips/${id}/video`)).status).toBe(404);
  });

  it("keeps a clip's file on the list until deleting it works", async () => {
    const owner = await player();
    const { id } = await owner.publish();
    await owner.post(`/clips/${id}/delete`);
    const failure = new Error("storage unavailable");
    const remove = vi.spyOn(env.CLIP_FILES, "delete").mockRejectedValueOnce(failure);
    await expect(maintain()).rejects.toBe(failure);
    remove.mockRestore();
    expect(await files()).toHaveLength(1);
    await maintain();
    expect(await files()).toEqual([]);
  });

  it("cleans up uploads that never finished and forgets old ones", async () => {
    await (await player()).publish();
    await sql("UPDATE clips SET state = 'uploading', created_at = ?", Date.now() - 2 * HOUR_MS);
    await maintain();
    expect(await files()).toEqual([]);
    expect(await sql("SELECT state, purged FROM clips")).toEqual([{ state: "removed", purged: 1 }]);
    await sql("UPDATE clips SET created_at = ?", Date.now() - 25 * HOUR_MS);
    await maintain();
    expect(await sql("SELECT id FROM clips")).toEqual([]);
  });
});

describe("moderating clips", () => {
  it("shows reports to staff, who can remove the clip", async () => {
    const owner = await player(), viewer = await player(), staff = await player("moderator");
    const { id } = await owner.publish("public=1&title=Bad%20clip");
    expect((await api(`/clips/${id}/reports`, { method: "POST", body: JSON.stringify({ reason: "private" }) })).status).toBe(401);
    expect((await viewer.post(`/clips/${id}/reports`, { reason: "because" })).status).toBe(400);
    await viewer.post(`/clips/${id}/reports`, { reason: "other" });
    expect((await viewer.post(`/clips/${id}/reports`, { reason: "private", details: "Shows my name" })).status).toBe(200);
    expect((await viewer.get("/clips/reports")).status).toBe(403);
    expect((await viewer.post(`/clips/${id}/remove`, { reason: "I dislike it" })).status).toBe(403);
    expect(await (await staff.get("/clips/reports")).json()).toEqual({ reports: [{ clip_id: id, title: "Bad clip", uploader: owner.name,
      reason: "private", details: "Shows my name", at: expect.any(String) }] });
    expect((await staff.post(`/clips/${id}/remove`, {})).status).toBe(400);
    expect((await staff.post(`/clips/${id}/remove`, { reason: "Private information" })).status).toBe(200);
    expect((await api(`/clips/${id}`)).status).toBe(404);
    expect(await (await staff.get("/clips/reports")).json()).toEqual({ reports: [] });
    expect(await sql("SELECT actor, action, target, note FROM staff_audit WHERE target = ?", id)).toEqual([
      { actor: staff.name, action: "removed clip", target: id, note: HIDDEN_BY_STAFF }]);
    expect(await sql("SELECT staff_note FROM clip_removals WHERE clip_id = ?", id)).toEqual([{ staff_note: "Private information" }]);
  });

  it("limits how many clips an account can report a day", async () => {
    const owner = await player(), viewer = await player();
    const { id } = await owner.publish();
    for (let count = 0; count < 10; count++) {
      await sql("INSERT INTO clip_reports (clip_id, reporter, reason, details, at) VALUES (?, ?, 'other', '', ?)", `clip${count}`, viewer.name, Date.now());
    }
    expect((await viewer.post(`/clips/${id}/reports`, { reason: "other" })).status).toBe(429);
  });
});

describe("clip publication and privacy", () => {
  it("follows current account handles and refuses suspended, missing or withdrawn media", async () => {
    const owner = await player();
    const { id } = await owner.publish("public=1&show_owner=1");
    await sql("UPDATE accounts SET username = 'NewHandle' WHERE id = ?", owner.name);
    expect(await (await api(`/clips/${id}`)).json()).toMatchObject({ owner: "NewHandle" });
    expect(await (await api(`/clips?owner=${owner.name}`)).json()).toEqual({ clips: [] });
    expect((await api("/clips?owner=bad-name")).status).toBe(400);
    for (const update of ["UPDATE accounts SET suspended = 1 WHERE id = ?", "DELETE FROM accounts WHERE id = ?"]) {
      await sql(update, owner.name);
      expect((await api(`/clips/${id}`)).status).toBe(404);
      expect((await api(`/clips/${id}/video`)).status).toBe(404);
    }
    await maintain();
    expect(await files()).toEqual([]);
  });

  it("protects session responses and applies origin checks before writes", async () => {
    const owner = await player();
    for (const path of ["/clips/mine", "/clips/reports"]) {
      const response = await api(path, { headers: { Cookie: owner.headers.Cookie, Origin: "https://other.test" } });
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
    }
    expect((await owner.upload(undefined, "public=1", { Origin: "" })).status).toBe(403);
    const { id } = await owner.publish();
    expect((await api(`/clips/${id}/reports`, { method: "POST", body: "not JSON" })).status).toBe(401);
    expect((await owner.post(`/clips/${id}/reports`, { reason: "other" })).status).toBe(409);
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", owner.name);
    expect((await owner.post(`/clips/${id}/delete`)).status).toBe(200);
  });

  it("rejects invalid single ranges and exposes seek headers only on public video", async () => {
    const { id } = await (await player()).publish();
    const video = (Range: string) => api(`/clips/${id}/video`, { headers: { Range, Origin: SITE } });
    for (const range of ["bytes=-0", "bytes=99-12", "bytes=1-2,4-6", "bytes=99999999999999999999-", "bytes=-"]) {
      const response = await video(range);
      expect(response.status, range).toBe(416);
      expect(response.headers.get("Content-Range")).toBe(`bytes */${CLIP_MP4.length}`);
    }
    const response = await video("bytes=-99999");
    expect(response.status).toBe(206);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("Content-Range");
    expect(response.headers.get("Content-Disposition")).toBe(`inline; filename="cinnabar-${id}.mp4"`);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(CLIP_MP4);
  });

  it("accepts 80 Unicode characters and rejects invisible or misleading titles", async () => {
    const owner = await player();
    for (const title of ["\u2800", "abc\u202e", "x".repeat(81)]) {
      expect((await owner.upload(undefined, "public=1&title=" + encodeURIComponent(title))).status).toBe(422);
    }
    const title = "\u{1f3ae}".repeat(80);
    expect((await owner.publish("public=1&title=" + encodeURIComponent(title))).title).toBe(title);
  });

  it("rejects oversized headers even in one chunk, unbounded sibling lists and inconsistent media totals", () => {
    const oversized = new Uint8Array(MAX_HEADER_BYTES + 16);
    oversized.set(CLIP_MP4.subarray(0, 40));
    new DataView(oversized.buffer).setUint32(32, MAX_HEADER_BYTES - 32);
    expect(() => headerLength(oversized, oversized.length)).toThrow(ClipError);
    const children = new Uint8Array(33 * 8);
    for (let i = 0; i < children.length; i += 8) children.set([0, 0, 0, 8, ...code("free")], i);
    expect(() => readClip(children)).toThrow(ClipError);
    const at = headerLength(CLIP_MP4, CLIP_MP4.length)!;
    expect(() => readClip(CLIP_MP4.subarray(0, at), CLIP_MP4.length + 1)).toThrow(ClipError);
    for (const size of [0, 1, 7, 0xffffffff]) {
      const bytes = CLIP_MP4.slice();
      new DataView(bytes.buffer).setUint32(32, size);
      expect(() => headerLength(bytes, bytes.length)).toThrow(ClipError);
    }
  });

  it("refuses inconsistent format declarations, invalid clocks and empty media", () => {
    for (const bytes of [patched("mvhd", 4, [2]), patched("stsd", 8, [0, 0, 0, 0]), patched("avcC", 4, [0]),
      patched("url ", 4, [0, 0, 0, 0]), patched("avc1", 29, [40]),
      patched("esds", 0, code("free")), patched("esds", 21, [0x6b]), patched("esds", 9, [0xff, 0xff, 0xff, 0xff]), patched("stco", 0, code("udta")), patched("ftyp", 4, code("junk")),
      patched("data", 12, code("User")), patched("stts", 16, [0xff, 0xff, 0xff, 0xff])]) {
      expect(() => readClip(bytes.subarray(0, headerLength(bytes, bytes.length)!))).toThrow(ClipError);
    }
    const at = headerLength(CLIP_MP4, CLIP_MP4.length)!;
    const empty = CLIP_MP4.slice(0, at + 8);
    new DataView(empty.buffer).setUint32(at, 8);
    expect(() => headerLength(empty, empty.length)).toThrow(ClipError);
  });
});

describe("clip moderation policy", () => {
  it("requires a fresh owner session to remove an admin clip and keeps notes private after purge", async () => {
    const admin = await player("admin"), other = await player("admin"), owner = await player();
    await sql("UPDATE accounts SET email = ? WHERE id = ?", env.OWNER_EMAILS!, owner.name);
    const { id } = await admin.publish();
    const path = `/clips/${id}/remove`;
    const protectedClip = await owner.publish();
    expect((await other.post(`/clips/${protectedClip.id}/remove`, { reason: "Reported clip" })).status).toBe(403);
    await owner.post(`/clips/${protectedClip.id}/delete`);
    const body = { reason: "Internal staff evidence", player_reason: "Privacy complaint" };
    expect((await admin.post(path, body)).status).toBe(403);
    expect((await other.post(path, body)).status).toBe(403);
    await sql("UPDATE web_sessions SET created_at = ? WHERE account_id = ?", Date.now() - HOUR_MS, owner.name);
    expect((await owner.post(path, body)).status).toBe(401);
    await sql("UPDATE web_sessions SET created_at = ? WHERE account_id = ?", Date.now(), owner.name);
    expect((await owner.post(path, { reason: "\u2800".repeat(6) })).status).toBe(400);
    expect((await owner.post(path, body)).status).toBe(200);
    expect((await api(`/clips/${id}/video`)).status).toBe(404);
    const mine = await (await admin.get("/clips/mine")).text();
    expect(mine).toContain(body.player_reason);
    expect(mine).not.toContain(body.reason);
    await sql("UPDATE clips SET created_at = 0");
    await maintain();
    await maintain();
    expect(await files()).toEqual([]);
    expect(await (await admin.get("/staff/audit")).text()).not.toContain(body.reason);
    expect(await (await owner.get("/staff/audit")).text()).toContain(body.reason);
    expect(await sql("SELECT note FROM staff_audit WHERE target = ?", id)).toEqual([{ note: body.player_reason }]);
  });

  it("paginates tied reports without exposing complaints to their subject or bumping duplicates", async () => {
    const subject = await player("moderator"), viewer = await player(), staff = await player("admin");
    const { id } = await subject.publish();
    const path = `/clips/${id}/reports`;
    const body = { reason: "other", details: "private details" };
    await viewer.post(path, body);
    await sql("UPDATE clip_reports SET at = 123");
    expect((await viewer.post(path, body)).status).toBe(200);
    expect(await sql("SELECT at FROM clip_reports")).toEqual([{ at: 123 }]);
    expect(await (await subject.get("/clips/reports")).json()).toEqual({ reports: [] });
    await sql(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<200)
      INSERT INTO clip_reports (clip_id, reporter, reason, details, at) SELECT ?, i, 'other', i, 123 FROM n`, id);
    const page = await staff.get("/clips/reports");
    expect((await page.json() as { reports: unknown[] }).reports).toHaveLength(200);
    const next = page.headers.get("Link")!.match(/after=([\d.]+)/)![1];
    expect(await (await staff.get("/clips/reports?after=" + next)).json()).toMatchObject({ reports: [body] });
    expect((await staff.get("/clips/reports?after=bad")).status).toBe(400);
  });
});

describe("durable clip state", () => {
  it("bounds idle cleanup reads independently of retained reports", async () => {
    const owner = await player();
    const { id } = await owner.publish();
    await sql(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<10001)
      INSERT INTO clip_reports (clip_id, reporter, reason, details, at) SELECT ?, i, 'other', '', 1 FROM n`, id);
    const reads = await runInDurableObject(hub(), (instance, state) => {
      const exec = vi.spyOn(state.storage.sql, "exec");
      /** Count physical rows read by the whole cleanup pass, including subqueries. */
      const pass = () => {
        exec.mockClear();
        instance.clipGarbage();
        return exec.mock.results.reduce((total, result) => total + result.value.rowsRead, 0);
      };
      try { return [pass(), pass()]; } finally { exec.mockRestore(); }
    });
    for (const count of reads) expect(count).toBeLessThan(100);
    expect(await sql("SELECT COUNT(*) AS n FROM clip_reports")).toEqual([{ n: 10001 }]);
    await owner.post(`/clips/${id}/delete`);
    await maintain();
    expect(await sql("SELECT COUNT(*) AS n FROM clip_reports")).toEqual([{ n: 9901 }]);
    await maintain();
    expect(await sql("SELECT COUNT(*) AS n FROM clip_reports")).toEqual([{ n: 9801 }]);
  });

  it("recovers old orphan reports on upgrade and keeps recent reports until their quota expires", async () => {
    await runInDurableObject(hub(), (instance, state) => {
      const db = state.storage.sql;
      db.exec("DELETE FROM market_schema WHERE version = 20");
      db.exec("DROP TRIGGER clip_reports_withdrawn");
      db.exec("DROP TABLE clip_report_cleanup");
      db.exec("ALTER TABLE clips DROP COLUMN purge_token");
      db.exec(`INSERT INTO clip_reports (clip_id, reporter, reason, details, at) VALUES
        ('gone', 'first', 'other', '', 1), ('gone', 'second', 'other', '', ?)`, Date.now());
      state.storage.transactionSync(() => new MarketplaceStore(db, new Set()));
      instance.clipGarbage();
      expect(db.exec("SELECT reporter FROM clip_reports").toArray()).toEqual([{ reporter: "second" }]);
      expect(db.exec("SELECT clip_id FROM clip_report_cleanup").toArray()).toEqual([{ clip_id: "gone" }]);
    });
  });

  it("keeps a late upload queued when the expired upload's deletion is acknowledged last", async () => {
    const { id } = await (await player()).publish();
    await sql("UPDATE clips SET state = 'uploading', created_at = 0 WHERE id = ?", id);
    const pending = await hub().clipGarbage();
    expect(pending).toHaveLength(1);
    const key = `clips/${id}.mp4`;
    await env.CLIP_FILES.delete(key);
    await env.CLIP_FILES.put(key, CLIP_MP4);
    await clipCall({ op: "abandon", id });
    // Immediate deletion failed. Only the delayed acknowledgement from the first delete arrives.
    await hub().clipsPurged(pending);
    await maintain();
    expect(await files()).toEqual([]);
    expect(await sql("SELECT purged FROM clips WHERE id = ?", id)).toEqual([{ purged: 1 }]);
  });

  it("replays migration 19 over the original tables without losing uploads, reports or private notes", async () => {
    const owner = await player();
    const { id } = await owner.publish();
    await sql("INSERT INTO clip_reports (clip_id, reporter, reason, details, at) VALUES (?, 'viewer', 'other', 'evidence', 1)", id);
    await runInDurableObject(hub(), (_, state) => {
      const db = state.storage.sql;
      db.exec("DROP TABLE clip_removals");
      db.exec("INSERT INTO staff_audit (actor, action, target, note, at) VALUES ('staff', 'removed clip', ?, 'private', 2)", id);
      for (let run = 0; run < 2; run++) {
        db.exec("DELETE FROM market_schema WHERE version = 19");
        state.storage.transactionSync(() => new MarketplaceStore(db, new Set()));
        expect(db.exec("SELECT version FROM market_schema WHERE version IN (18, 19) ORDER BY version").toArray())
          .toEqual([{ version: 18 }, { version: 19 }]);
        expect(db.exec("SELECT id FROM clips WHERE id = ?", id).one()).toEqual({ id });
        expect(db.exec("SELECT details FROM clip_reports WHERE clip_id = ?", id).one()).toEqual({ details: "evidence" });
        expect(db.exec("SELECT reason, staff_note FROM clip_removals WHERE clip_id = ?", id).one())
          .toEqual({ reason: HIDDEN_BY_STAFF, staff_note: "private" });
        expect(db.exec("SELECT note FROM staff_audit WHERE target = ?", id).one()).toEqual({ note: HIDDEN_BY_STAFF });
      }
    });
  });

  it("retries a failed R2 delete after the publication transaction rolls back", async () => {
    const owner = await player();
    await sql(`CREATE TRIGGER fail_clip_publish BEFORE UPDATE OF state ON clips WHEN NEW.state = 'public'
      BEGIN SELECT RAISE(ABORT, 'publication failed'); END`);
    const remove = vi.spyOn(env.CLIP_FILES, "delete").mockRejectedValueOnce(new Error("unavailable"));
    try {
      const response = await clipRoutes.request("https://api.test/clips?public=1", {
        method: "POST", body: CLIP_MP4,
        headers: { ...owner.headers, "Content-Type": "video/mp4", "Content-Length": String(CLIP_MP4.length) },
      }, env);
      expect(response.status).toBe(503);
      expect(await files()).toHaveLength(1);
      expect(await sql("SELECT state, purged FROM clips")).toEqual([{ state: "removed", purged: 0 }]);
    } finally {
      remove.mockRestore();
      await sql("DROP TRIGGER fail_clip_publish");
    }
    await maintain();
    expect(await files()).toEqual([]);
  });

  it("preserves a committed upload after a lost reply and rejects late or suspended publication", async () => {
    const owner = await player();
    const { id, seconds, width, height } = await owner.publish();
    const video = { seconds, width, height };
    const who = { session: await sha256Base64Url(owner.headers.Cookie.split("=")[1]!), csrf: owner.headers["X-Cinnabar-CSRF"] };
    expect((await clipCall({ op: "abandon", id })).body).toEqual({ purge: null });
    await sql("UPDATE clips SET state = 'uploading' WHERE id = ?", id);
    expect((await api(`/clips/${id}/video`)).status).toBe(404);
    expect((await clipCall({ op: "publish", id, video })).status).toBe(401);
    await sql("UPDATE accounts SET suspended = 1 WHERE id = ?", owner.name);
    expect((await clipCall({ op: "publish", id, video, ...who })).status).toBe(403);
    await sql("UPDATE accounts SET suspended = 0 WHERE id = ?", owner.name);
    await sql("UPDATE clips SET created_at = 0 WHERE id = ?", id);
    expect((await clipCall({ op: "publish", id, video, ...who })).status).toBe(409);
    await maintain();
    await env.CLIP_FILES.put(`clips/${id}.mp4`, CLIP_MP4);
    expect((await clipCall({ op: "abandon", id })).body).toEqual({ purge: { id, token: expect.any(String) } });
    await maintain();
    expect(await files()).toEqual([]);
  });

  it("counts changed reports through removal, while an identical retry costs nothing", async () => {
    const owner = await player(), viewer = await player();
    const { id } = await owner.publish();
    await sql("UPDATE clips SET created_at = 0 WHERE id = ?", id);
    const report = (details: string) => viewer.post(`/clips/${id}/reports`, { reason: "other", details });
    for (let n = 0; n < 10; n++) expect((await report(String(n))).status).toBe(200);
    expect((await report("9")).status).toBe(200);
    expect((await report("10")).status).toBe(429);
    await owner.post(`/clips/${id}/delete`);
    await maintain();
    await maintain();
    const next = await owner.publish();
    expect((await viewer.post(`/clips/${next.id}/reports`, { reason: "other" })).status).toBe(429);
  });
});
