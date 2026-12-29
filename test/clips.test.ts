import { createScheduledController, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ClipError, MAX_CLIP_SECONDS, headerLength, readClip } from "../src/clips/mp4";
import { MAX_CLIP_BYTES, MAX_TOTAL_BYTES } from "../src/clips/store";
import { clipRoutes } from "../src/clips/routes";
import { sha256Base64Url } from "../src/marketplace/auth";
import worker from "../src/index";
import { CLIP_MP4 } from "./clip-fixtures";
import { hub } from "./helpers";

const SITE = "https://site.test";
const HOUR_MS = 3_600_000;
const api = (path: string, init?: RequestInit) => exports.default.fetch(`https://api.test/v1${path}`, init);
const sql = <T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) =>
  runInDurableObject(hub(), (_, state) => state.storage.sql.exec<T>(query, ...args).toArray());
const maintain = () => worker.scheduled(createScheduledController(), env);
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
const code = (text: string) => [...text].map(char => char.charCodeAt(0));

beforeAll(() => { vi.spyOn(caches, "open").mockRejectedValue(new Error("Edge cache disabled for clip state tests")); });
beforeEach(async () => {
  for (const table of ["clips", "clip_reports"]) await sql(`DELETE FROM ${table}`);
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
    await sql("UPDATE clips SET created_at = 0, state = 'public'");
    await sql("INSERT INTO clips SELECT 'second' || id, account_id, state, title, show_owner, bytes, seconds, width, height, created_at, purged FROM clips");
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
      { actor: staff.name, action: "removed clip", target: id, note: "Private information" }]);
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
