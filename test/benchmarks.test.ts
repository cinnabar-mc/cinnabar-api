import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import schema from "../schema/benchmark-run.json";
import type { Run, Visit } from "../src/benchmarks/manifest";
import { metrics } from "../src/benchmarks/reduce";
import { INDEX_KEY, runKey, type BenchmarkIndex } from "../src/benchmarks/store";
import worker from "../src/index";
import { sha256 } from "../src/marketplace/uploads";

const token = "test-benchmark-publisher";
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
const suite = schema.$defs.Suite.const;
let origin: string;

beforeEach(async () => {
  origin = `https://${crypto.randomUUID()}.api.test/v1/benchmarks`;
  const { objects } = await env.API_CACHE.list({ prefix: "benchmarks/" });
  if (objects.length) await env.API_CACHE.delete(objects.map(o => o.key));
});
afterEach(() => vi.restoreAllMocks());

/** Build a synthetic publication with the pinned visit order, independently clocked, distinct 60-second traces. */
function fixture(runId = "run-1", scene = "vista_12", clients = ["cinnabar", "retail"]): Run {
  const order = clients.length === 2 ? [0, 1, 1, 0] : [0, 1, 2, 1, 2, 0, 2, 0, 1];
  const visits: Visit[] = [];
  for (const speed_bps of scene === "fly_32" ? suite.flight_speeds : [null]) {
    for (const index of order) {
      const number = visits.length + 1, ms = [10, 20, 25][index]!;
      const frames = Array<number>(60_000 / ms).fill(ms);
      frames[0] = ms + number / 10;
      frames[1] = ms - number / 10;
      visits.push({
        slot: { number, client: clients[index]!, scene, speed_bps }, frames,
        observation: {
          wall_ms: 60_000, generated_frames: 0, unfocused_frames: 0, join_ms: scene === "cold_join" ? 370 : null,
          flight: speed_bps ? { server_columns_per_s: 5000, visible_columns: 65 * speed_bps * 60 / 16,
            min_complete_bp: 10_000, p99_visible_ms: speed_bps === 128 ? 1001 : 300 } : null,
          settings: { width: 1920, height: 1080, vertical_fov: 70, render_scale_percent: 100,
            granted_chunks: scene === "fly_32" ? 32 : scene === "vista_96_lod" ? 96 : 12,
            entity_cap: 200, msaa_samples: 1, vsync: false, fps_cap: 0, dynamic_resolution: false,
            frame_generation: false, shaders: false, far_terrain: false, streaming_memory_guard: false },
          census: { vertical_fov: 70, render_scale_percent: 100, visible_actors: 0, msaa_samples: 1,
            visible_nametags: 0, visible_items: 0, visible_particles: 0, distance_probes: [true, true, true, true],
            detail_probes: [true, true, true, true], image_diff_bp: scene === "vista_96_lod" ? 300 : null },
        },
      });
    }
  }
  return {
    runId, rigId: "rig-1", recordedAt: "2026-01-02T00:00:00Z", status: "verified", commit: "a".repeat(40), driver: "24.1.1",
    manifest: { synthetic: false, provenance: "custom", visits,
      hardware: { os: "windows", cpu: "ryzen5_3600", gpu: "radeon_rx570", ram_gib: 32, refresh_hz: 144 },
      plan: { suite: structuredClone(suite), clients, scenes: [scene], profile: "competitive-1080p-v1", collector: "presentmon" } },
  };
}

/** Exercise the real Worker and settle background edge-cache fills before the next request. */
async function request(path = "", init?: RequestInit, secret: string | null = token) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(origin + path, init), secret === null ? env : { ...env, BENCHMARK_UPLOAD_TOKEN: secret }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** Publish a JSON value as the test publisher. */
function post(value: unknown) {
  return request("/runs", { method: "POST", headers, body: JSON.stringify(value) });
}

/** Fetch the public snapshot through the same origin on each call. */
async function index() {
  const response = await request();
  expect(response.status).toBe(200);
  return response.json<BenchmarkIndex>();
}

it("fails closed before reading or storing a body and never echoes credentials", async () => {
  const put = vi.spyOn(env.API_CACHE, "put"), log = vi.spyOn(console, "error");
  for (const [secret, authorization, status] of [
    [null, headers.Authorization, 503], ["", headers.Authorization, 503], ["   ", headers.Authorization, 503],
    [token, "", 401], [token, token, 401], [token, "Bearer test-mod-hook-secret", 401], [token, headers.Authorization + "!", 401],
  ] as const) {
    const r = await request("/runs", { method: "POST", body: "invalid", headers: authorization ? { authorization } : {} }, secret);
    expect(r.status).toBe(status);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(await r.text()).toBe("");
    expect(JSON.stringify([...r.headers])).not.toContain(token);
  }
  expect(log).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it("rejects captures more than five minutes ahead of the Worker clock before writing to R2", async () => {
  const now = Date.parse("2026-01-02T12:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const put = vi.spyOn(env.API_CACHE, "put");
  for (const recordedAt of ["2026-01-02T12:05:00.001Z", "2026-01-02T20:00:00Z", "2099-01-01T00:00:00Z"]) {
    expect((await post({ ...fixture(), recordedAt })).status, recordedAt).toBe(400);
  }
  expect(put).not.toHaveBeenCalled();
  for (const minutes of [4, 5]) {
    const recordedAt = new Date(now + minutes * 60_000).toISOString();
    expect((await post({ ...fixture("skew-" + minutes), recordedAt })).status).toBe(201);
  }
});

it("accepts a three-client fly_32 capture at 144 FPS with about 2.1 MiB of JSON", async () => {
  const run = fixture("flight-144", "fly_32", ["cinnabar", "retail", "perlin"]);
  for (const visit of run.manifest.visits) {
    // Vary the 6.9444 ms intervals by up to 0.5 ms, starting each visit at a different offset.
    visit.frames = Array.from({ length: 60 * 144 }, (_, i) =>
      (69_444 + 10 * ((i + visit.slot.number) % 101 - 50)) / 10_000);
  }
  const body = JSON.stringify(run);
  expect(new TextEncoder().encode(body).byteLength / (1024 * 1024)).toBeCloseTo(2.1, 1);
  expect((await request("/runs", { method: "POST", headers, body })).status).toBe(201);
});

it("enforces the 8 MiB limit on actual streamed bytes, JSON content type and UTF-8", async () => {
  const send = (body: BodyInit) => request("/runs", { method: "POST", headers, body });
  const limit = 8 * 1024 * 1024;
  const exact = JSON.stringify(fixture()).padEnd(limit);
  expect((await send(exact)).status).toBe(201);
  expect((await send(exact + " ")).status).toBe(413);
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(exact));
    controller.enqueue(new Uint8Array([32]));
    controller.close();
  } });
  expect((await send(stream)).status).toBe(413);
  for (const body of ["{", "null", "NaN", "Infinity", new Uint8Array([0xff])]) expect((await send(body)).status).toBe(400);
  expect((await request("/runs", { method: "POST", headers: { authorization: headers.Authorization }, body: "{}" })).status).toBe(415);
});

it("rejects missing or invalid provenance, forged pins, private fields and malformed plans", async () => {
  const run = fixture(), { hardware, plan } = run.manifest;
  for (const key of ["runId", "rigId", "commit", "driver", "status", "recordedAt", "manifest"]) {
    expect((await post({ ...run, [key]: undefined })).status, key).toBe(400);
  }
  for (const key of Object.keys(hardware)) {
    expect((await post({ ...run, manifest: { ...run.manifest, hardware: { ...hardware, [key]: undefined } } })).status, key).toBe(400);
  }
  for (const change of [{ runId: "../index" }, { rigId: "lab/1" }, { driver: "" }, { commit: "abc123" },
    { status: "valid" }, { recordedAt: "2026-02-30T00:00:00Z" }, { metrics: { avg_fps: -1 } }]) {
    expect((await post({ ...run, ...change })).status).toBe(400);
  }
  for (const change of [{ synthetic: true }, { provenance: "verified_lab" }, { hardware: { ...hardware, gpu: "unknown" } },
    { hardware: { ...hardware, hostname: "private" } }, { hardware: { ...hardware, os: "linux" } },
    { visits: run.manifest.visits.slice(0, -1) }, { visits: run.manifest.visits.toReversed() }]) {
    expect((await post({ ...run, manifest: { ...run.manifest, ...change } })).status).toBe(400);
  }
  for (const change of [{ clients: ["cinnabar", "java"] }, { clients: ["retail", "retail"] }, { scenes: ["vista_13"] },
    { scenes: ["vista_12", "vista_12"] }, { suite: { ...suite, window_seconds: 59 } }, { profile: "custom" }]) {
    expect((await post({ ...run, manifest: { ...run.manifest, plan: { ...plan, ...change } } })).status).toBe(400);
  }
  expect(await env.API_CACHE.head(INDEX_KEY)).toBeNull();
});

it("refuses invalid intervals, forged metrics and verification without parity evidence", async () => {
  const run = fixture(), visits = run.manifest.visits, first = visits[0]!, obs = first.observation;
  for (const change of [
    { frames: null }, { frames: [] }, { frames: [10, 20] }, { frames: [30_000, 30_000] },
    { frames: [1, 2, 3, 29994, 1, 2, 3, 29994] }, { frames: visits[1]!.frames },
    ...[0, -1, 1e-10, NaN, Infinity].map(t => ({ frames: [t, ...first.frames.slice(1)] })),
    { metrics: { avg_fps: 999 } }, { metrics: { avg_fps: -10 } }, { slot: { ...first.slot, client: "perlin" } },
    { presentmon: { dropped: 0, modes: [], sync_intervals: [1], frame_type_tracked: true } },
    ...[{ generated_frames: 1 }, { unfocused_frames: null }, { census: null }, { wall_ms: 400 },
      { settings: { ...obs.settings, vsync: true } }, { settings: { ...obs.settings, granted_chunks: 32 } },
    ].map(change => ({ observation: { ...obs, ...change } })),
  ]) {
    const modified = { ...run.manifest, visits: [{ ...first, ...change }, ...visits.slice(1)] };
    expect((await post({ ...run, manifest: modified })).status).toBe(400);
  }
  const body = JSON.stringify(run).replace('"frames":[10.1', '"frames":[1e999');
  expect((await request("/runs", { method: "POST", headers, body })).status).toBe(400);
  expect(await env.API_CACHE.head(runKey(run.runId))).toBeNull();
});

it("stores canonical immutable JSON with a digest, accepts equivalent retries and rejects ID reuse", async () => {
  const run = fixture();
  const first = await post(run);
  expect(first.status).toBe(201);
  expect(first.headers.get("Cache-Control")).toBe("no-store");
  expect(await first.json()).toEqual({ runId: run.runId });
  const object = await env.API_CACHE.get(runKey(run.runId)), data = await object!.arrayBuffer();
  expect(JSON.parse(new TextDecoder().decode(data))).toEqual(run);
  const digest = await sha256(new Uint8Array(data));
  expect(object!.customMetadata?.sha256).toBe(digest);
  const before = await env.API_CACHE.head(INDEX_KEY);
  expect((await post(Object.fromEntries(Object.entries(run).reverse()))).status).toBe(200);
  expect((await post({ ...run, driver: "25.1" })).status).toBe(409);
  expect((await env.API_CACHE.head(runKey(run.runId)))!.version).toBe(object!.version);
  expect((await env.API_CACHE.head(INDEX_KEY))!.version).toBe(before!.version);
  const published = await index();
  expect(published.runs).toEqual([expect.objectContaining({ sha256: digest, status: "verified" })]);
  expect(published.rigs[0]!.series[0]!.latest).toMatchObject({
    runId: run.runId, pooled: [{ client: "cinnabar", metrics: { avg_fps: 100 } }, { client: "retail", metrics: { avg_fps: 50 } }],
    pairs: [{ left: "cinnabar", right: "retail", result: { verdict: "win", lead_percent: 100 } }],
  });
});

it("allows only one payload to claim a run ID under concurrent writes", async () => {
  const run = fixture();
  const candidates = [run, { ...run, commit: "b".repeat(40) }];
  const responses = await Promise.all(candidates.map(post));
  expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
  const winner = candidates[responses.findIndex(r => r.status === 201)]!;
  expect(await (await request("/runs/" + run.runId)).json()).toEqual(winner);
  const published = await index();
  expect(published.runs.map(r => r.commit)).toEqual([winner.commit]);
  expect(published.rigs[0]!.series[0]!.latest.commit).toBe(winner.commit);
});

it.each([false, true])("retries concurrent snapshot writes without losing either run (existing index %s)", async existing => {
  if (existing) expect((await post(fixture("prior"))).status).toBe(201);
  const get = env.API_CACHE.get.bind(env.API_CACHE);
  const barrier = Promise.withResolvers<void>();
  let reads = 0;
  vi.spyOn(env.API_CACHE, "get").mockImplementation(async key => {
    const obj = await get(key);
    if (key === INDEX_KEY && ++reads <= 2) {
      if (reads === 2) barrier.resolve();
      await barrier.promise;
    }
    return obj;
  });
  const results = await Promise.all([post(fixture("run-a")), post(fixture("run-b"))]);
  expect(results.map(r => r.status)).toEqual([201, 201]);
  expect(reads).toBe(3);
  const expected = ["run-b", "run-a", ...(existing ? ["prior"] : [])];
  const snapshot = await index();
  expect(snapshot.runs.map(r => r.runId)).toEqual(expected);
  expect(snapshot.rigs[0]!.series[0]!.history.map(p => p.runId)).toEqual(expected);
});

it("repairs a failed snapshot publication on retry without replacing immutable content or leaking exceptions", async () => {
  const run = fixture();
  vi.spyOn(env.API_CACHE, "get").mockRejectedValueOnce(new Error(token));
  const log = vi.spyOn(console, "error");
  const response = await post(run);
  expect(response.status).toBe(503);
  expect(await response.text()).toBe("");
  expect(log).not.toHaveBeenCalled();
  expect(await env.API_CACHE.head(INDEX_KEY)).toBeNull();
  const saved = await env.API_CACHE.head(runKey(run.runId));
  expect(saved).not.toBeNull();
  expect((await post(run)).status).toBe(200);
  expect((await env.API_CACHE.head(runKey(run.runId)))!.version).toBe(saved!.version);
  expect((await index()).runs.map(r => r.runId)).toEqual([run.runId]);
});

it("keeps history in capture order per rig and scene, excluding withheld and failed runs from verified results", async () => {
  const latest = fixture("latest");
  expect((await post(latest)).status).toBe(201);
  const cached = await request();
  const older = { ...fixture("older"), recordedAt: "2026-01-01T12:34:00Z", commit: "b".repeat(40) };
  expect((await post(older)).status).toBe(201);
  expect((await post({ ...fixture("other-rig"), rigId: "rig-2" })).status).toBe(201);
  expect((await post(fixture("other-scene", "dense_base"))).status).toBe(201);
  for (const status of ["withheld", "failed"] as const) {
    const run = fixture(status);
    run.status = status;
    run.recordedAt = "2026-01-03T00:00:00Z";
    run.manifest.visits[0]!.observation.census = null;
    expect((await post(run)).status).toBe(201);
    expect(await (await request("/runs/" + status)).json()).toEqual(run);
  }
  const fresh = await request("", { headers: { "If-None-Match": cached.headers.get("ETag")! } });
  expect(fresh.status).toBe(200);
  expect(fresh.headers.get("ETag")).not.toBe(cached.headers.get("ETag"));
  const snapshot = await fresh.json<BenchmarkIndex>();
  expect(snapshot.updatedAt).toMatch(/Z$/);
  expect(snapshot.runs.map(r => r.status)).toEqual(["withheld", "failed", "verified", "verified", "verified", "verified"]);
  expect(snapshot.rigs).toHaveLength(2);
  const [rig, other] = snapshot.rigs;
  expect(rig!.series).toHaveLength(2);
  expect(other!.series[0]!.latest.runId).toBe("other-rig");
  expect(rig!.series[0]!.latest.runId).toBe("latest");
  expect(rig!.series[0]!.history.map(p => p.commit)).toEqual([latest.commit, older.commit]);
  expect(rig!.series[0]!.history[0]!.samples[0]).toMatchObject({ client: "cinnabar", avg_fps: 100, p99_ms: 10 });
});

it("serves the empty state, cold and cached conditional GETs and CORS preflights without using the Hub", async () => {
  const hub = vi.spyOn(env.HUB, "get").mockImplementation(() => { throw new Error("no Hub"); });
  const empty = await request();
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ updatedAt: null, runs: [], rigs: [] });
  const emptyETag = empty.headers.get("ETag")!;
  expect((await request("", { headers: { "If-None-Match": emptyETag } })).status).toBe(304);
  const run = fixture();
  expect((await post(run)).status).toBe(201);
  const get = vi.spyOn(env.API_CACHE, "get");
  for (const path of ["", "/runs/" + run.runId]) {
    const preflight = await request(path, { method: "OPTIONS", headers: { Origin: "https://site.test",
      "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "If-None-Match" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("If-None-Match");
    const first = await request(path, { headers: { "If-None-Match": "*" } });
    expect(first.status).toBe(304);
    const etag = first.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    expect(etag).not.toBe(emptyETag);
    const reads = get.mock.calls.length;
    const response = await request(path + "?unused=1", { headers: { "If-None-Match": emptyETag } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe(path ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate");
    const json = await response.json();
    if (path) expect(json).toEqual(run);
    else expect(json).toMatchObject({ runs: [{ runId: run.runId }] });
    const conditional = await request(path, { headers: { "If-None-Match": '"old", W/' + etag } });
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe("");
    for (const result of [first, response, conditional]) {
      expect(result.headers.get("ETag")).toBe(etag);
      expect(result.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(result.headers.get("Access-Control-Expose-Headers")).toBe("ETag");
    }
    expect(get).toHaveBeenCalledTimes(reads);
  }
  expect(hub).not.toHaveBeenCalled();
});

it("rejects unsafe IDs before R2 and does not cache misses or turn outages into empty data", async () => {
  const get = vi.spyOn(env.API_CACHE, "get");
  for (const path of ["", "..", "a/b", "..%2Findex", "%252e%252e%252findex", "a%5Cb", "a.json", "a%00", "a%0A", "x".repeat(65)]) {
    expect((await request("/runs/" + path)).status, path).toBe(404);
  }
  expect(get).not.toHaveBeenCalled();
  expect((await request("/runs/run-1")).status).toBe(404);
  get.mockRejectedValueOnce(new Error("R2 unavailable"));
  expect((await request("/runs/run-1")).status).toBe(503);
  vi.spyOn(env.API_CACHE, "head").mockRejectedValueOnce(new Error("R2 unavailable"));
  expect((await request()).status).toBe(503);
  expect((await post(fixture())).status).toBe(201);
  expect((await request("/runs/run-1")).status).toBe(200);
});

it.each([["linux", "mangohud"], ["macos", "metal_hud"]] as const)("accepts the %s collector and rejects foreign metadata", async (os, collector) => {
  const run = fixture();
  run.manifest.hardware.os = os;
  run.manifest.plan.collector = collector;
  if (os === "macos") {
    run.manifest.hardware.cpu = "apple_m2";
    run.manifest.hardware.gpu = "apple_m2";
  }
  expect((await post(run)).status).toBe(201);
  run.manifest.visits[0]!.presentmon = { dropped: 0, modes: [], sync_intervals: [0], frame_type_tracked: true };
  expect((await post(run)).status).toBe(400);
});

it("uses the suite's nearest ranks, tail means, hitch thresholds and minimum 0.1% sample count", () => {
  const stats = metrics(Array.from({ length: 1000 }, (_, i) => 1000 - i));
  expect(stats).toMatchObject({ avg_fps: 1000 / 500.5, median_ms: 500.5, p95_ms: 950, p99_ms: 990,
    p999_ms: 999, low_1_fps: 1000 / 995.5, low_01_fps: null });
  expect(metrics([20, 20, 20, 40, 41]).hitches).toBe(1);
  expect(metrics([...Array<number>(9999).fill(5), 15]).low_01_fps).toBeCloseTo(1000 / 6);
});

it("separates three-way comparisons, joins, LOD and flight ladders in the public summaries", async () => {
  const trio = fixture("trio", "vista_12", ["cinnabar", "retail", "perlin"]);
  expect((await post(trio)).status).toBe(201);
  for (const scene of ["cold_join", "vista_96_lod", "fly_32"]) {
    const run = fixture(scene, scene);
    expect((await post(run)).status).toBe(201);
    run.manifest.visits[0]!.observation.join_ms = scene === "cold_join" ? null : 100;
    expect((await post(run)).status).toBe(400);
  }
  const [full, join, lod, flight] = (await index()).rigs[0]!.series.map(s => s.latest);
  expect(full!.pairs).toHaveLength(3);
  expect(full!.pooled.map(s => s.client)).toEqual(["cinnabar", "retail", "perlin"]);
  for (const result of [join, lod, flight]) expect(result!.pairs).toEqual([]);
  expect(join!.pooled).toHaveLength(2);
  expect(lod!.lod[0]!.worst_image_diff_bp).toBe(300);
  expect(flight!.flights[0]!.steps.map(s => s.sustainable)).toEqual([true, true, false, false]);
  expect(flight!.flights[0]!.max_sustainable_bps).toBe(64);
});
