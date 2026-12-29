import { sha256 } from "../marketplace/uploads";
import type { Run } from "./manifest";
import { reduceScene } from "./reduce";

export const INDEX_KEY = "benchmarks/index.json";
const JSON_HEADERS = { contentType: "application/json" };
const RECENT_RUNS = 100, HISTORY_LENGTH = 30;

/** Accept only a validated run ID when addressing an immutable object. */
export const runKey = (id: string) => `benchmarks/runs/${id}.json`;

type Reference = Pick<Run, "runId" | "recordedAt" | "commit" | "driver"> & { sha256: string };
type Hardware = Run["manifest"]["hardware"];
type Recent = Reference & Pick<Run, "rigId" | "status"> & {
  hardware: Hardware; profile: string; clients: string[]; scenes: string[];
};
type Result = ReturnType<typeof reduceScene>;
type Series = {
  scene: string; profile: string; clients: string[];
  latest: Reference & Result;
  history: ReturnType<typeof point>[];
};
export type BenchmarkIndex = {
  updatedAt: string | null;
  runs: Recent[];
  rigs: { rigId: string; hardware: Hardware; series: Series[] }[];
};
export const EMPTY_INDEX: BenchmarkIndex = { updatedAt: null, runs: [], rigs: [] };

/** Normalize only object key order. The visit, client and frame order is significant. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

/** Keep chart points compact. Full statistics are available for the latest result and reproducible from each run. */
function point(ref: Reference, result: Result) {
  const summaries = [...result.pooled, ...result.lod.map(l => l.summary)];
  return { ...ref, samples: [
    ...summaries.map(({ client, metrics: m }) => ({ client, avg_fps: m.avg_fps, low_1_fps: m.low_1_fps, p99_ms: m.p99_ms })),
    ...result.flights.map(({ client, max_sustainable_bps, visible_columns_per_sec }) =>
      ({ client, max_sustainable_bps, visible_columns_per_sec })),
  ] };
}

/** Insert once, newest capture first, with a deterministic tie-breaker for backfills and retries. */
function insert<T extends Reference>(rows: T[], row: T, limit: number): boolean {
  if (rows.some(r => r.runId === row.runId)) return false;
  const time = Date.parse(row.recordedAt);
  const at = rows.findIndex(r => Date.parse(r.recordedAt) < time || (Date.parse(r.recordedAt) === time && r.runId < row.runId));
  if (at < 0 && rows.length >= limit) return false;
  rows.splice(at < 0 ? rows.length : at, 0, row);
  if (rows.length > limit) rows.pop();
  return true;
}

/** Merge into a private snapshot. A partial or unverified run cannot displace another series' latest result. */
function merge(index: BenchmarkIndex, run: Recent, results: Map<string, Result>): boolean {
  let changed = insert(index.runs, run, RECENT_RUNS);
  if (!results.size) return changed;
  const { rigId, hardware, profile, runId, recordedAt, commit, driver, sha256 } = run;
  const ref = { runId, recordedAt, commit, driver, sha256 };
  const clients = run.clients.toSorted();
  let rig = index.rigs.find(r => r.rigId === rigId && canonicalJson(r.hardware) === canonicalJson(hardware));
  if (!rig) {
    rig = { rigId, hardware, series: [] };
    index.rigs.push(rig);
  }
  for (const [scene, result] of results) {
    let series = rig.series.find(s => s.scene === scene && s.profile === profile && s.clients.join() === clients.join());
    if (!series) {
      series = { scene, profile, clients, latest: { ...ref, ...result }, history: [] };
      rig.series.push(series);
    }
    if (insert(series.history, point(ref, result), HISTORY_LENGTH)) {
      if (series.history[0]!.runId === runId) series.latest = { ...ref, ...result };
      changed = true;
    }
  }
  return changed;
}

/** Create the immutable payload first. A retry after an interrupted publication repairs the same index entry. */
export async function publishRun(bucket: R2Bucket, run: Run): Promise<200 | 201 | 409 | 503> {
  const { runId, rigId, recordedAt, commit, driver, status, manifest } = run;
  const key = runKey(runId);
  const bytes = new TextEncoder().encode(canonicalJson(run));
  const digest = await sha256(bytes);
  const createOnly = new Headers({ "If-None-Match": "*" });
  const created = await bucket.put(key, bytes, {
    onlyIf: createOnly, httpMetadata: JSON_HEADERS, customMetadata: { sha256: digest },
  });
  if (!created && (await bucket.head(key))?.customMetadata?.sha256 !== digest) return 409;

  const { hardware, plan: { profile, clients, scenes } } = manifest;
  const recent = { runId, rigId, recordedAt, commit, driver, status, hardware, profile, clients, scenes, sha256: digest };
  const results = new Map<string, Result>();
  if (status === "verified") for (const scene of scenes) results.set(scene, reduceScene(manifest, scene));

  // Compare-and-swap the entire snapshot, reapplying our change to the winner on a race (including first writes).
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await bucket.get(INDEX_KEY);
    const index = current ? await current.json<BenchmarkIndex>() : structuredClone(EMPTY_INDEX);
    if (!merge(index, recent, results)) return created ? 201 : 200;
    index.updatedAt = new Date().toISOString();
    const saved = await bucket.put(INDEX_KEY, JSON.stringify(index), {
      onlyIf: current ? { etagMatches: current.etag } : createOnly, httpMetadata: JSON_HEADERS,
    });
    if (saved) return created ? 201 : 200;
  }
  return 503;
}
