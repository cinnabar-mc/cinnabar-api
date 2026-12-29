import type { Run, Visit } from "./manifest";

/** Median of a non-empty ascending sample, averaging the middle two for even lengths. */
function median(sorted: number[]): number {
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}

/** Pool external intervals within one client, scene and speed, following bench-schema/stats.rs. */
export function metrics(ms: number[]) {
  const frames = ms.length, seconds = ms.reduce((a, b) => a + b, 0) / 1000;
  const sorted = ms.toSorted((a, b) => a - b);
  const quantile = (perMille: number) => sorted[Math.ceil(frames * perMille / 1000) - 1]!;
  const low = (divisor: number) => {
    const tail = sorted.slice(-Math.ceil(frames / divisor));
    return 1000 * tail.length / tail.reduce((a, b) => a + b, 0);
  };
  const median_ms = median(sorted);
  const hitches = sorted.filter(t => t > 2 * median_ms && t > 33).length;
  return {
    frames, avg_fps: frames / seconds, median_ms, p95_ms: quantile(950), p99_ms: quantile(990),
    p999_ms: quantile(999), max_ms: sorted[frames - 1]!, low_1_fps: low(100),
    low_01_fps: frames >= 10_000 ? low(1000) : null, hitches, hitches_per_minute: hitches * 60 / seconds,
  };
}

/** A win requires at least a three percent median lead and fully separated visit averages. */
function compare(a: number[], b: number[]) {
  const x = median(a), y = median(b);
  const faster = Math.max(x, y), slower = Math.min(x, y);
  const verdict = faster / slower < 1.03 ? "tie" : a[0]! > b.at(-1)! ? "win" : b[0]! > a.at(-1)! ? "loss" : "tie";
  return { verdict, left_median_fps: x, right_median_fps: y, lead_percent: (faster - slower) * 100 / slower };
}

/** Measure the weakest visit at each speed. A failed speed ends qualification for all faster steps. */
function flightLadder(scene: string, client: string, visits: Visit[], speeds: number[]) {
  let sustainable = true;
  const steps = speeds.map(speed_bps => {
    const group = visits.filter(v => v.slot.speed_bps === speed_bps);
    const own = group.filter(v => v.slot.client === client);
    const demanded_columns_per_sec = (2 * own[0]!.observation.settings!.granted_chunks + 1) * speed_bps / 16;
    const server_limited = group.some(v => v.observation.flight!.server_columns_per_s < 2 * demanded_columns_per_sec);
    const min_complete_bp = Math.min(...own.map(v => v.observation.flight!.min_complete_bp));
    const p99_visible_ms = Math.max(...own.map(v => v.observation.flight!.p99_visible_ms));
    const visible_columns_per_sec = Math.min(...own.map(({ observation: o }) => o.flight!.visible_columns * 1000 / o.wall_ms));
    sustainable = sustainable && !server_limited && min_complete_bp >= 9900 && p99_visible_ms <= 1000;
    return { speed_bps, demanded_columns_per_sec, server_limited, visible_columns_per_sec, min_complete_bp,
      p99_visible_ms, frames: metrics(own.flatMap(v => v.frames)), sustainable };
  });
  const best = steps.findLast(step => step.sustainable);
  return { scene, client, steps, max_sustainable_bps: best?.speed_bps ?? null,
    visible_columns_per_sec: best?.visible_columns_per_sec ?? null };
}

/** Reduce one verified scene. Joins, LOD and flight ladders never decide FPS wins. */
export function reduceScene({ plan, visits }: Run["manifest"], scene: string) {
  const group = visits.filter(v => v.slot.scene === scene);
  const flights = [], pooled = [], lod = [], pairs = [];
  const samples: { client: string; fps: number[] }[] = [];
  for (const client of plan.clients) {
    if (scene.startsWith("fly_")) {
      flights.push(flightLadder(scene, client, group, plan.suite.flight_speeds));
      continue;
    }
    const own = group.filter(v => v.slot.client === client);
    const summary = { scene, client, metrics: metrics(own.flatMap(v => v.frames)) };
    if (scene === "vista_96_lod") {
      lod.push({ summary, worst_image_diff_bp: Math.max(...own.map(v => v.observation.census!.image_diff_bp!)) });
      continue;
    }
    pooled.push(summary);
    if (scene === "cold_join" || scene === "warm_join") continue;
    const fps = own.map(({ frames }) => frames.length / (frames.reduce((a, b) => a + b, 0) / 1000)).sort((a, b) => a - b);
    samples.push({ client, fps });
  }
  for (const [i, left] of samples.entries()) {
    for (const right of samples.slice(i + 1)) {
      pairs.push({ scene, left: left.client, right: right.client, result: compare(left.fps, right.fps) });
    }
  }
  return { pooled, pairs, lod, flights };
}
