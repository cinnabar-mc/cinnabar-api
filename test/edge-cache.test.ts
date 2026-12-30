import contract from "../.generated/contract.json";
import { MarketplaceStore, type MarketCall, type MarketResult } from "../src/marketplace/store";
import { CATALOGUE_KEY, listingKey, MarketplaceSnapshots } from "../src/marketplace/snapshots";
import { publishRevocations, revocationBody, REVOCATIONS_KEY } from "../src/marketplace/revocations";
import { hub } from "./helpers";
import { component } from "./component-fixtures";
import { sha256 } from "../src/marketplace/uploads";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { snapshotKey } from "../src/editorial";
import { CATALOG_KEY, loadCatalog } from "../src/catalog-store";
import { catalog } from "../src/cosmetics";

const asset = catalog.items[0]!.assets.texture;
let edge: Cache;
let origin: string;

beforeEach(async () => {
  origin = `https://${crypto.randomUUID()}.api.test`;
  edge = await caches.open("cinnabar-api-v1");
  vi.spyOn(caches, "open").mockResolvedValue(edge);
  await env.COSMETIC_ASSETS.delete(asset.sha256);
  await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify(catalog));
  // Expire the metadata cache so an HTTP miss must read R2 in these tests.
  await loadCatalog(env.COSMETIC_ASSETS, Date.now() - 60_000, true);
});
afterEach(() => vi.restoreAllMocks());

/** Sends a request through the real Worker and waits for any background cache writes. */
async function request(path: string, init?: RequestInit) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${origin}${path}`, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it.each([
  ["/v1/health", "public, max-age=60", false, false],
  ["/v1/presence/count", "public, max-age=30", true, false],
  ["/v1/presence/history?range=24h", "public, max-age=60", false, false],
  ["/v1/presence/history?range=7d", "public, max-age=60", false, false],
  ["/v1/presence/history?range=30d", "public, max-age=60", false, false],
  ["/v1/cosmetics/catalog", "public, max-age=300", false, true],
  [asset.url, "public, max-age=31536000, immutable", false, true],
])("caches %s at the edge without another Hub or R2 call", async (path, policy, usesHub, usesR2) => {
  await env.COSMETIC_ASSETS.put(asset.sha256, new Uint8Array(asset.bytes).fill(42));
  const hub = vi.spyOn(env.HUB, "get");
  const r2 = vi.spyOn(env.COSMETIC_ASSETS, "get");
  const put = vi.spyOn(edge, "put");

  const first = await request(path);
  expect(first.status).toBe(200);
  expect(first.headers.get("Cache-Control")).toBe(policy);
  const bytes = await first.arrayBuffer();
  const hubReads = hub.mock.calls.length, r2Reads = r2.mock.calls.length;
  expect(hubReads > 0).toBe(usesHub);
  expect(r2Reads > 0).toBe(usesR2);
  expect(put).toHaveBeenCalledTimes(1);
  const key = put.mock.calls[0]![0];
  expect((await edge.match(key))?.headers.get("Cache-Control")).toBe(policy);

  const second = await request(path);
  expect(second.status).toBe(200);
  expect(second.headers.get("Cache-Control")).toBe(policy);
  expect(await second.arrayBuffer()).toEqual(bytes);
  expect(hub).toHaveBeenCalledTimes(hubReads);
  expect(r2).toHaveBeenCalledTimes(r2Reads);
  expect(put).toHaveBeenCalledTimes(1);
});

it.each(["/v1/presence/count", "/v1/presence/history?range=24h"])("reads fresh Hub state after edge eviction of %s", async (path) => {
  const hub = vi.spyOn(env.HUB, "get");
  const put = vi.spyOn(edge, "put");
  await (await request(path)).text();
  await edge.delete(put.mock.calls[0]![0]);
  await (await request(path)).text();
  expect(hub).toHaveBeenCalledTimes(path.includes("history") ? 0 : 2);
});

it("streams assets from R2 again after edge eviction", async () => {
  const original = new Uint8Array(asset.bytes).fill(42);
  await env.COSMETIC_ASSETS.put(asset.sha256, original);
  const r2 = vi.spyOn(env.COSMETIC_ASSETS, "get");
  const put = vi.spyOn(edge, "put");
  expect(await (await request(asset.url)).arrayBuffer()).toEqual(original.buffer);
  await edge.delete(put.mock.calls[0]![0]);
  expect(await (await request(asset.url)).arrayBuffer()).toEqual(original.buffer);
  expect(r2.mock.calls.filter(([key]) => key === asset.sha256)).toHaveLength(2);
});

it("adds CORS to immutable cosmetic assets cached before cross-origin access was enabled", async () => {
  const stored = new Uint8Array(asset.bytes).fill(42);
  await edge.put(`${origin}${asset.url}`, new Response(stored, { headers: {
    "Cache-Control": "public, max-age=31536000, immutable", ETag: `"${asset.sha256}"`, Link: "<https://example.test/license>; rel=license",
  } }));
  const r2 = vi.spyOn(env.COSMETIC_ASSETS, "get");
  const response = await request(asset.url, { headers: { Origin: "https://site.test" } });
  expect(response.status).toBe(200);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(response.headers.get("Link")).toBe("<https://example.test/license>; rel=license");
  expect(response.headers.get("ETag")).toBe(`"${asset.sha256}"`);
  expect(await response.arrayBuffer()).toEqual(stored.buffer);
  expect(r2).not.toHaveBeenCalled();
});

it("adds CORS to cosmetic catalogue cache hits, including conditional hits from before deployment", async () => {
  const path = "/v1/cosmetics/catalog";
  const headers = { Origin: "https://site.test" };
  const cold = await request(path, { headers });
  expect(cold.headers.get("Access-Control-Allow-Origin")).toBe("*");
  const etag = cold.headers.get("ETag")!;
  const body = await cold.text();
  await edge.delete(`${origin}${path}`);
  await edge.put(`${origin}${path}`, new Response(body, { headers: {
    "Cache-Control": "public, max-age=300", "Content-Type": "application/json", ETag: etag,
  } }));
  const get = vi.spyOn(env.COSMETIC_ASSETS, "get");
  const cached = await request(path, { headers });
  expect(cached.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(await cached.text()).toBe(body);
  const unchanged = await request(path, { headers: { ...headers, "If-None-Match": etag } });
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(unchanged.headers.get("ETag")).toBe(etag);
  expect(get).not.toHaveBeenCalled();
});

it("keeps history ranges in distinct cache entries", async () => {
  const r2 = vi.spyOn(env.API_CACHE, "get");
  for (let repeat = 0; repeat < 2; repeat++) {
    for (const range of ["24h", "7d", "30d"]) {
      expect(await (await request(`/v1/presence/history?range=${range}`)).json()).toMatchObject({ range });
    }
  }
  expect(r2).toHaveBeenCalledTimes(3);
});

it.each([["24h", "30d"], ["30d", "24h"]])("keeps encoded duplicate range %s separate from literal range %s", async (encoded, literal) => {
  const r2 = vi.spyOn(env.API_CACHE, "get");
  expect(await (await request(`/v1/presence/history?%72ange=${encoded}&range=${literal}`)).json())
    .toMatchObject({ range: literal });
  for (let repeat = 0; repeat < 2; repeat++) {
    for (const range of [encoded, literal]) {
      expect(await (await request(`/v1/presence/history?range=${range}`)).json()).toMatchObject({ range });
    }
  }
  expect(r2).toHaveBeenCalledTimes(2);
});

it("revalidates cached catalogs without reading R2 or replacing the full cached response", async () => {
  const r2 = vi.spyOn(env.COSMETIC_ASSETS, "get");
  const put = vi.spyOn(edge, "put");
  const first = await request("/v1/cosmetics/catalog");
  const etag = first.headers.get("ETag")!;
  expect(await first.json()).toEqual(catalog);
  for (const condition of [etag, `W/${etag}`, `"older", W/${etag}`, "*"]) {
    const response = await request("/v1/cosmetics/catalog", { headers: { "If-None-Match": condition } });
    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");
    expect(response.headers.get("ETag")).toBe(etag);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
  }
  const stale = await request("/v1/cosmetics/catalog", { headers: { "If-None-Match": '"older"' } });
  expect(stale.status).toBe(200);
  expect(await stale.json()).toEqual(catalog);
  expect(await (await request("/v1/cosmetics/catalog")).json()).toEqual(catalog);
  expect(r2).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledTimes(1);
});

it("fills the catalog cache even when the first request is conditional", async () => {
  const first = await request("/v1/cosmetics/catalog", { headers: { "If-None-Match": "*" } });
  expect(first.status).toBe(304);
  const r2 = vi.spyOn(env.COSMETIC_ASSETS, "get");
  const full = await request("/v1/cosmetics/catalog");
  expect(full.status).toBe(200);
  expect(full.headers.get("ETag")).toBe(first.headers.get("ETag"));
  expect(await full.json()).toEqual(catalog);
  expect(r2).not.toHaveBeenCalled();
});

it("does not cache errors or retain an asset miss after it is published", async () => {
  const put = vi.spyOn(edge, "put");
  for (const path of ["/v1/presence/history?range=invalid", "/v1/cosmetics/assets/invalid", asset.url]) {
    const response = await request(path);
    expect(response.status).toBe(path.includes("history") ? 400 : 404);
    expect(response.headers.get("Cache-Control")).toBeNull();
  }
  expect(put).not.toHaveBeenCalled();
  await env.COSMETIC_ASSETS.put(asset.sha256, new Uint8Array(asset.bytes));
  expect((await request(asset.url)).status).toBe(200);
});

it("reuses anonymous responses when Authorization is present", async () => {
  const hub = vi.spyOn(env.HUB, "get");
  const put = vi.spyOn(edge, "put");
  await (await request("/v1/presence/count")).text();
  for (let repeat = 0; repeat < 2; repeat++) {
    await (await request("/v1/presence/count", { headers: { Authorization: "Bearer fixture" } })).text();
  }
  expect(hub).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledTimes(1);
});

it("never reads or writes the edge cache for the private directory, hooks or connections", async () => {
  const match = vi.spyOn(edge, "match"), put = vi.spyOn(edge, "put");
  const hub = vi.spyOn(env.HUB, "get");
  for (let repeat = 0; repeat < 2; repeat++) {
    const names = await request("/v1/presence/players", { headers: { Authorization: "Bearer test-presence-secret" } });
    expect(names.status).toBe(200);
    expect(names.headers.get("Cache-Control")).toBe("no-store");
    expect(names.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(await names.json()).toEqual({ names: [] });
  }
  expect(hub).toHaveBeenCalledTimes(2);
  expect((await request("/v1/presence/players")).status).toBe(401);
  for (const path of ["/v1/releases", "/v1/cosmetics/entitlements"]) {
    expect((await request(path, { method: "POST" })).status).toBe(401);
  }
  expect((await request("/v1/connect")).status).toBe(426);
  expect(match).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it("never caches published setups, and refuses malformed ids and owners without calling the Hub", async () => {
  const match = vi.spyOn(edge, "match"), put = vi.spyOn(edge, "put"), hub = vi.spyOn(env.HUB, "get");
  for (const path of ["/v1/setups/nope", "/v1/setups/" + "a".repeat(200), "/v1/setups", "/v1/setups?owner=nope"]) {
    const response = await request(path);
    expect(response.status, path).toBe(path.includes("/setups/") ? 404 : 400);
    expect(response.headers.get("Cache-Control"), path).toBe("no-store");
  }
  expect(hub).not.toHaveBeenCalled();
  for (const path of ["/v1/setups/AAAAAAAAAAAA", "/v1/setups?owner=AAAAAAAAAAAAAAAA"]) {
    for (let repeat = 0; repeat < 2; repeat++) expect((await request(path)).headers.get("Cache-Control"), path).toBe("no-store");
  }
  expect(hub).toHaveBeenCalledTimes(4);
  expect(match).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it("briefly caches unknown digests without retaining misses for known unpublished assets", async () => {
  const hash = "f".repeat(64);
  const get = vi.spyOn(env.COSMETIC_ASSETS, "get");
  for (const suffix of ["", "?unused=one"]) {
    const response = await request(`/v1/cosmetics/assets/${hash}${suffix}`);
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
  }
  expect(get.mock.calls.filter(([key]) => key === CATALOG_KEY)).toHaveLength(1);
});

it.each(["read", "write"])("keeps public responses available during cache %s failures", async (failure) => {
  if (failure === "read") vi.spyOn(caches, "open").mockRejectedValueOnce(new Error("cache unavailable"));
  else vi.spyOn(edge, "put").mockRejectedValueOnce(new Error("cache unavailable"));
  const response = await request("/v1/health");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
  expect(await response.json()).toEqual({ ok: true, api: "v1" });
});

it("serves cached marketplace reads with the catalogue's CORS and signed revocation headers", async () => {
  await hub().recoverModPublications();
  const get = vi.spyOn(env.HUB, "get");
  const first = await request("/v1/mods/revocations");
  const body = await first.text();
  const cached = await request("/v1/mods/revocations", { headers: { Origin: "https://elsewhere.test" } });
  expect(await cached.text()).toBe(body);
  expect(cached.headers.get("X-Cinnabar-Signature")).toBe(first.headers.get("X-Cinnabar-Signature"));
  expect(cached.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(cached.headers.get("Access-Control-Expose-Headers")).toBe("X-Cinnabar-Signature, ETag");
  expect(get).not.toHaveBeenCalled();
});

it("distinguishes an unavailable catalogue from a missing listing without contacting the Hub", async () => {
  await hub().recoverModPublications();
  const get = vi.spyOn(env.HUB, "get").mockImplementation(() => { throw new Error("Hub unavailable"); });
  const put = vi.spyOn(edge, "put");
  const query = new URLSearchParams({ api_revisions: contract.api_revision, host_revision: "a".repeat(40),
    current_version: "1.0.0", current_sha256: "0".repeat(64) });
  for (const suffix of ["", "/update?" + query]) {
    const path = "/v1/mods/no-such-listing" + suffix;
    const head = vi.spyOn(env.API_CACHE, "head").mockResolvedValue(null);
    const response = await request(path);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("30");
    head.mockRestore();
    const missing = await request(path);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
  }
  expect(get).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it.each(["servers", "news"] as const)("serves and revalidates %s snapshots without Hub access", async (feed) => {
  const key = snapshotKey(feed);
  const data = feed === "news" ? { items: [] } : { revision: 12, servers: [], placements: [], popular: [] };
  const object = await env.API_CACHE.put(key, JSON.stringify(data));
  const path = "/v1/" + feed;
  const get = vi.spyOn(env.HUB, "get").mockImplementation(() => { throw new Error("Hub unavailable"); });
  const read = vi.spyOn(env.API_CACHE, "get");
  const first = await request(path);
  expect(first.status).toBe(200);
  const etag = first.headers.get("ETag")!;
  expect(etag).toBe(object!.httpEtag);
  expect(first.headers.get("Cache-Control")).toBe("public, max-age=60");
  const bytes = await first.text();
  expect(JSON.parse(bytes)).toEqual(data);
  expect(await (await request(path + "?ignored=yes")).text()).toBe(bytes);
  const conditional = { headers: { "If-None-Match": "W/" + etag } };
  expect((await request(path, conditional)).status).toBe(304);
  expect(read).toHaveBeenCalledTimes(1);
  await edge.delete(origin + path);
  expect((await request(path, conditional)).status).toBe(304);
  expect(read).toHaveBeenCalledTimes(2);
  await edge.delete(origin + path);
  read.mockRejectedValueOnce(new Error("R2 outage"));
  expect((await request(path)).status).toBe(503);
  await env.API_CACHE.delete(key);
  const empty = await request(path, conditional);
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual(feed === "servers" ? { ...data, revision: 0 } : data);
  expect(get).not.toHaveBeenCalled();
});

it("caches missing server images by valid digest for ten seconds", async () => {
  const path = "/v1/servers/assets/" + "a".repeat(64);
  const read = vi.spyOn(env.API_CACHE, "get");
  const put = vi.spyOn(edge, "put");
  for (const suffix of ["", "?ignored=1"]) {
    const response = await request(path + suffix);
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
  }
  expect((await request("/v1/servers/assets/invalid")).headers.get("Cache-Control")).toBeNull();
  expect(read).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
});

/** Runs real staff writes against a Hub that is unreachable from the public Worker. */
it("observes publication and withdrawal on warm marketplace edges without contacting the Hub", async () => {
  const stub = hub();
  const market = async (call: MarketCall): Promise<MarketResult> => stub.marketplace(call);
  const owner = "2535400000009001", creator = "cache-author";
  for (const subject of [owner, creator]) {
    await market({ op: "signin", identity: { provider: "google", subject, email: subject + "@test.invalid", email_verified: true },
      newSession: subject, newCsrf: "csrf" });
  }
  const author = { session: creator, csrf: "csrf" }, staff = { session: owner, csrf: "csrf" };
  const slug = "edge-gallery", path = "/v1/mods/" + slug;
  const query = new URLSearchParams({ api_revisions: contract.api_revision, host_revision: "a".repeat(40),
    current_version: "1.0.0", current_sha256: "0".repeat(64) });
  const update = path + "/update?" + query;
  const bytes = component([]), hash = await sha256(bytes);
  await env.MOD_FILES.put("mods/" + hash, bytes);
  const submitted = await market({ op: "submit", ...author, body: { slug, name: slug, version: "1.1.0", summary: "Fixture for warm caches." },
    file: { sha256: hash, bytes: bytes.length, grants: {}, media: [] } });
  const id = Number((submitted.body as { id: string }).id);
  expect((await request(path)).status).toBe(404);
  expect((await market({ op: "decide", ...staff, id, body: { decision: "approve" } })).status).toBe(200);
  const get = vi.spyOn(env.HUB, "get").mockImplementation(() => { throw new Error("Hub unavailable"); });
  const put = vi.spyOn(edge, "put");
  const reads = vi.spyOn(env.API_CACHE, "get");
  const tags = new Map<string, string>();
  for (const url of ["/v1/mods", path, update, "/v1/mods/revocations"]) {
    const response = await request(url);
    expect(response.status, url).toBe(200);
    const etag = response.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    tags.set(url, etag);
    const body = await response.text();
    expect(body.includes(slug)).toBe(!url.endsWith("/revocations"));
    const hits = reads.mock.calls.length;
    expect((await request(url, { headers: { "If-None-Match": "W/" + etag } })).status).toBe(304);
    expect(await (await request(url)).text()).toBe(body);
    expect(reads).toHaveBeenCalledTimes(hits);
  }
  expect(put.mock.calls.map(([, response]) => response.headers.get("Cache-Control"))).toEqual([
    "public, max-age=30", "public, max-age=30", "public, max-age=60",
  ]);
  expect((await request(update.replace("1.0.0", "1.1.0"))).status).toBe(204);
  const check = async (visible: boolean, pulled = false) => {
    const read = (url: string) => request(url, { headers: { "If-None-Match": visible ? '"old"' : tags.get(url)! } });
    const catalogue = await read("/v1/mods");
    expect(catalogue.status).toBe(200);
    expect((await catalogue.text()).includes(slug)).toBe(visible);
    expect((await read(path)).status).toBe(visible ? 200 : 404);
    expect((await read(update)).status).toBe(visible ? 200 : pulled ? 204 : 404);
  };
  for (const hidden of [true, false]) {
    expect((await market({ op: "hide", ...staff, slug, body: { hidden, reason: "Fixture" } })).status).toBe(200);
    await check(!hidden);
  }
  const { account } = (await market({ op: "me", ...author })).body as { account: { id: string } };
  for (const suspended of [true, false]) {
    expect((await market({ op: "suspend", ...staff, body: { account_id: account.id, suspended, reason: "Fixture" } })).status).toBe(200);
    await check(!suspended);
  }
  expect((await market({ op: "pull", ...staff, id, body: { reason: "Withdrawn" } })).status).toBe(200);
  await check(false, true);
  const revoked = await request("/v1/mods/revocations", { headers: { "If-None-Match": tags.get("/v1/mods/revocations")! } });
  expect(await revoked.json()).toMatchObject({ revoked: expect.arrayContaining([expect.objectContaining({ slug, reason: "Withdrawn" })]) });
  expect(get).not.toHaveBeenCalled();
});

it("pages large catalogues in stable order without fetching unrelated listings", async () => {
  const stub = hub();
  await runInDurableObject(stub, (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO accounts (id, username, email, created_at) VALUES ('bulk', 'Bulk', '', 0)");
    const slugs: string[] = [];
    for (let i = 0; i < 121; i++) {
      const slug = "large-" + i.toString().padStart(3, "0");
      slugs.push(slug);
      sql.exec("INSERT INTO mod_listings VALUES (?, 'bulk', '', '', '', '', 0, 0)", slug);
      const id = sql.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at,
        decided_at, statement, signature) VALUES (?, '1.0.0', ?, 1, '{}', 0, 'approved', 0, 1, '{}', 'fixture') RETURNING id`, slug, "b".repeat(64)).one().id;
      sql.exec("INSERT INTO mod_pipeline (version_id, metadata, job_id) VALUES (?, ?, ?)", id,
        JSON.stringify({ name: slug, summary: "Fixture", description: "x".repeat(40_000) }), slug);
    }
    // Model an upgrade with existing signed rows and no prior publication queue.
    sql.exec("DELETE FROM mod_snapshots");
    sql.exec("DELETE FROM market_schema WHERE version = 16");
    const store = new MarketplaceStore(sql, new Set());
    const queries = vi.spyOn(sql, "exec");
    try {
      expect(store.projections(slugs).filter(row => row.summary)).toHaveLength(slugs.length);
      expect(queries).toHaveBeenCalledOnce();
    } finally { queries.mockRestore(); }
  });
  await hub().recoverModPublications();
  const get = vi.spyOn(env.HUB, "get").mockImplementation(() => { throw new Error("Hub unavailable"); });
  const reads = vi.spyOn(env.API_CACHE, "get");
  let url: string | undefined = "/v1/mods", previousLink: string | undefined;
  const seen: string[] = [];
  while (url) {
    const response: Response = await request(url);
    expect(response.status).toBe(200);
    const json = await response.text();
    expect(new TextEncoder().encode(json).length).toBeLessThan(64 * 1024);
    const page = JSON.parse(json) as { slug: string }[];
    expect(page.length).toBeGreaterThan(0);
    expect(page.length).toBeLessThanOrEqual(50);
    seen.push(...page.map(item => item.slug));
    expect(seen.length).toBeLessThanOrEqual(121);
    url = /^<([^>]+)>; rel="next"$/.exec(response.headers.get("Link") ?? "")?.[1];
    if (url) previousLink = url;
  }
  expect(seen).toEqual(Array.from({ length: 121 }, (_, i) => "large-" + i.toString().padStart(3, "0")));
  expect(reads).toHaveBeenCalledTimes(3);
  expect((await request("/v1/mods?page=-1")).status).toBe(400);
  // A failed first-page commit must preserve all pages of the previous revision on a cold edge.
  await runInDurableObject(stub, async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("UPDATE accounts SET username = 'Renamed' WHERE id = 'bulk'");
    const bucket = {
      head: (key: string) => env.API_CACHE.head(key),
      async put(key: string, body: string, options: R2PutOptions) {
        if (key === CATALOGUE_KEY) throw new Error("Throttled");
        return env.API_CACHE.put(key, body, options);
      },
      delete: (key: string) => env.API_CACHE.delete(key),
    };
    const writer = new MarketplaceSnapshots(new MarketplaceStore(sql, new Set()), sql, bucket as unknown as R2Bucket, undefined);
    await expect(writer.publish("edit")).rejects.toThrow("Throttled");
  });
  origin = `https://${crypto.randomUUID()}.api.test`;
  expect((await request("/v1/mods")).status).toBe(200);
  expect(await (await request(previousLink!)).json()).toContainEqual(expect.objectContaining({ slug: "large-120", creator_name: "Bulk" }));
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("UPDATE accounts SET suspended = 1 WHERE id = 'bulk'");
  });
  await stub.recoverModPublications();
  expect((await request(previousLink!)).status).toBe(409);
  expect((await request("/v1/mods?page=3")).status).toBe(404);
  expect(await (await request("/v1/mods")).json()).toEqual([]);
  expect((await request("/v1/mods/large-120")).status).toBe(404);
  expect(get).not.toHaveBeenCalled();
});

it("keeps a valid signed snapshot through a failed renewal and refuses it after expiry", async () => {
  const path = "/v1/mods/revocations";
  await hub().recoverModPublications();
  const original = await request(path);
  const text = await original.text();
  const { expires_at } = JSON.parse(text);
  await runInDurableObject(hub(), async (_, state) => {
    const sql = state.storage.sql;
    const unavailable = { put: async () => { throw new Error("Storage unavailable"); }, delete: vi.fn() };
    const publisher = new MarketplaceSnapshots(new MarketplaceStore(sql, new Set()), sql, unavailable as unknown as R2Bucket, env.MARKETPLACE_SIGNING_KEY);
    await expect(publisher.publish("refresh")).rejects.toThrow("Storage unavailable");
    expect(unavailable.delete).not.toHaveBeenCalled();
  });
  const get = vi.spyOn(env.HUB, "get").mockImplementation(() => { throw new Error("Hub unavailable"); });
  const cached = await request(path);
  expect(await cached.text()).toBe(text);
  expect(cached.headers.get("X-Cinnabar-Signature")).toBe(original.headers.get("X-Cinnabar-Signature"));
  vi.spyOn(Date, "now").mockReturnValue(expires_at);
  expect((await request(path)).status).toBe(503);
  await env.API_CACHE.delete(REVOCATIONS_KEY);
  expect((await request(path)).status).toBe(503);
  expect(get).not.toHaveBeenCalled();
});

/** Seeds a published version so write failures exercise replacement of a live snapshot. */
async function liveListing(sql: SqlStorage, slug: string) {
  sql.exec("INSERT INTO mod_listings VALUES (?, 'writer', '', '', '', '', 0, 0)", slug);
  const id = sql.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at,
    decided_at, statement, signature) VALUES (?, '1.0.0', ?, 1, '{}', 0, 'approved', 0, 1, '{}', 'fixture') RETURNING id`, slug, "c".repeat(64)).one().id;
  sql.exec("INSERT INTO mod_pipeline (version_id, metadata, job_id) VALUES (?, '{}', ?)", id, slug);
  const store = new MarketplaceStore(sql, new Set());
  await new MarketplaceSnapshots(store, sql, env.API_CACHE, env.MARKETPLACE_SIGNING_KEY).publish("refresh");
  return { store, id };
}

it("keeps the last good catalogue and listing through a throttled edit until cron retries", async () => {
  const slug = "throttled";
  await runInDurableObject(hub(), async (_, state) => {
    const sql = state.storage.sql;
    const { store } = await liveListing(sql, slug);
    sql.exec(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at)
      VALUES (?, '1.1.0', ?, 1, '{}', 0, 'submitted', 1)`, slug, "a".repeat(64));
    const bucket = { put: async () => { throw new Error("429"); }, delete: (key: string) => env.API_CACHE.delete(key) };
    const writer = new MarketplaceSnapshots(store, sql, bucket as unknown as R2Bucket, undefined);
    await expect(writer.publish("edit")).rejects.toThrow("429");
    expect(sql.exec("SELECT generation FROM mod_snapshots WHERE slug = ?", slug).one().generation).toBeGreaterThan(0);
  });
  const catalogue = await request("/v1/mods");
  expect(catalogue.status).toBe(200);
  expect(await catalogue.json()).toContainEqual(expect.objectContaining({ slug, update_pending: false }));
  expect(await (await request("/v1/mods/" + slug)).json()).toMatchObject({ slug, update_pending: false });
  await hub().recoverModPublications();
  expect(await (await request("/v1/mods/" + slug)).json()).toMatchObject({ slug, update_pending: true });
  expect(await (await request("/v1/mods")).json()).toContainEqual(expect.objectContaining({ slug, update_pending: true }));
});

it("backs off and retries throttled withdrawal writes before retiring any snapshot", async () => {
  const slug = "retry-pull";
  await runInDurableObject(hub(), async (_, state) => {
    const sql = state.storage.sql;
    const { store, id } = await liveListing(sql, slug);
    const attempted = new Set<string>();
    const bucket = {
      async put(key: string, body: string, options: R2PutOptions) {
        if (attempted.has(key)) return env.API_CACHE.put(key, body, options);
        attempted.add(key);
        throw new Error("429");
      },
      delete: vi.fn().mockRejectedValueOnce(new Error("429")).mockImplementation((key: string) => env.API_CACHE.delete(key)),
    };
    const writer = new MarketplaceSnapshots(store, sql, bucket as unknown as R2Bucket, env.MARKETPLACE_SIGNING_KEY);
    const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    try {
      sql.exec("UPDATE mod_versions SET pulled = 1, pull_reason = 'Withdrawn' WHERE id = ?", id);
      await writer.publish("pull");
      expect(attempted).toEqual(new Set([listingKey(slug), REVOCATIONS_KEY, CATALOGUE_KEY]));
      expect(bucket.delete).not.toHaveBeenCalled();
      expect(await (await env.API_CACHE.get(REVOCATIONS_KEY))!.json()).toMatchObject({
        revoked: expect.arrayContaining([expect.objectContaining({ slug })]),
      });
      sql.exec("UPDATE mod_listings SET hidden = 1 WHERE slug = ?", slug);
      await writer.publish("edit");
      expect(await env.API_CACHE.head(listingKey(slug))).toBeNull();
      expect(wait.mock.calls).toHaveLength(4);
      for (const [delay] of wait.mock.calls) expect(delay).toBeGreaterThanOrEqual(1000);
    } finally { wait.mockRestore(); }
  });
});

it("retires stale objects after a failed pull and recovers from the durable queue", async () => {
  const slug = "interrupted", key = listingKey(slug);
  await runInDurableObject(hub(), async (_, state) => {
    const sql = state.storage.sql;
    const { store, id } = await liveListing(sql, slug);
    for (const object of [key, CATALOGUE_KEY, REVOCATIONS_KEY]) expect(await env.API_CACHE.head(object)).toBeTruthy();
    sql.exec("UPDATE mod_versions SET pulled = 1, pull_reason = 'Withdrawn' WHERE id = ?", id);
    const broken = { put: async () => { throw new Error("Write refused"); }, delete: (key: string) => env.API_CACHE.delete(key) };
    const writer = new MarketplaceSnapshots(store, sql, broken as unknown as R2Bucket, env.MARKETPLACE_SIGNING_KEY);
    await expect(writer.publish("pull")).rejects.toThrow("Write refused");
    for (const object of [key, CATALOGUE_KEY, REVOCATIONS_KEY]) expect(await env.API_CACHE.head(object)).toBeNull();
  });
  await hub().recoverModPublications();
  expect((await request("/v1/mods/" + slug)).status).toBe(404);
  expect(await (await request("/v1/mods/revocations")).json()).toMatchObject({ revoked: expect.arrayContaining([expect.objectContaining({ slug })]) });
  expect(await (await request("/v1/mods")).json()).not.toContainEqual(expect.objectContaining({ slug }));
});

it("keeps a visibility change made during a listing upload queued until applied", async () => {
  const slug = "overlapping";
  await runInDurableObject(hub(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO mod_listings VALUES (?, 'writer', '', '', '', '', 0, 0)", slug);
    sql.exec(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at)
      VALUES (?, '1.0.0', ?, 1, '{}', 0, 'submitted', 0)`, slug, "d".repeat(64));
    const bucket = {
      async put(key: string, body: string, options: R2PutOptions) {
        if (key === listingKey(slug)) sql.exec("UPDATE mod_listings SET hidden = 1 WHERE slug = ?", slug);
        return env.API_CACHE.put(key, body, options);
      },
      delete: (key: string) => env.API_CACHE.delete(key),
    };
    const store = new MarketplaceStore(sql, new Set());
    await new MarketplaceSnapshots(store, sql, bucket as unknown as R2Bucket, env.MARKETPLACE_SIGNING_KEY).publish("edit");
    expect(sql.exec("SELECT 1 FROM mod_snapshots WHERE generation > 0").toArray()).toEqual([]);
    expect(await env.API_CACHE.head(listingKey(slug))).toBeNull();
  });
});

it("pairs revocation bytes with their own signature when a cron refresh races a cold read", async () => {
  const now = Date.now();
  await publishRevocations(env.API_CACHE, env.MARKETPLACE_SIGNING_KEY!, revocationBody(now - 60_000, []), now - 60_000);
  const previous = await env.API_CACHE.head(REVOCATIONS_KEY);
  const text = revocationBody(now, []);
  await publishRevocations(env.API_CACHE, env.MARKETPLACE_SIGNING_KEY!, text, now);
  const current = await env.API_CACHE.head(REVOCATIONS_KEY);
  vi.spyOn(env.API_CACHE, "head").mockResolvedValueOnce(previous);
  const response = await request("/v1/mods/revocations");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(text);
  expect(response.headers.get("X-Cinnabar-Signature")).toBe(current!.customMetadata!.signature);
  expect(response.headers.get("ETag")).toBe(current!.httpEtag);
});
