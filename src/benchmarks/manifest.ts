import { Validator, type Schema } from "@cfworker/json-schema";
import schema from "../../schema/benchmark-run.json";

const validator = new Validator(schema as unknown as Schema, "2020-12");
const suite = schema.$defs.Suite.const;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
export const RUN_ID = new RegExp(schema.$defs.Id.pattern);

type Flight = { server_columns_per_s: number; visible_columns: number; min_complete_bp: number; p99_visible_ms: number };
export interface Visit {
  slot: { number: number; speed_bps: number | null; client: string; scene: string };
  frames: number[];
  observation: {
    wall_ms: number; generated_frames: number | null; unfocused_frames: number | null;
    join_ms: number | null; flight: Flight | null;
    settings: {
      width: number; height: number; vertical_fov: number; render_scale_percent: number; granted_chunks: number;
      entity_cap: number; msaa_samples: number; vsync: boolean; fps_cap: number; dynamic_resolution: boolean;
      frame_generation: boolean; shaders: boolean; far_terrain: boolean; streaming_memory_guard: boolean;
    } | null;
    census: {
      vertical_fov: number; render_scale_percent: number; visible_actors: number; msaa_samples: number;
      visible_nametags: number; visible_items: number; visible_particles: number; distance_probes: boolean[];
      detail_probes: boolean[]; image_diff_bp: number | null;
    } | null;
  };
  presentmon?: { dropped: number | null; modes: string[]; sync_intervals: number[]; frame_type_tracked: boolean } | null;
}

export interface Run {
  runId: string;
  rigId: string;
  commit: string;
  driver: string;
  recordedAt: string;
  status: "verified" | "withheld" | "failed";
  manifest: {
    plan: { suite: typeof suite; profile: string; collector: string; clients: string[]; scenes: string[] };
    hardware: { os: "windows" | "linux" | "macos"; cpu: string; gpu: string; ram_gib: number; refresh_hz: number };
    provenance: "custom";
    synthetic: boolean;
    visits: Visit[];
  };
}

const collectors = { windows: "presentmon", linux: "mangohud", macos: "metal_hud" };
const distance: Record<string, number> = {
  vista_32: 32, vista_96_full: 96, vista_96_lod: 96, fly_32: 32, fly_64: 64, fly_96: 96,
};
const actors: Record<string, number> = { armor_200: 200, mobs_500: 500, tnt_1024: 1024 };

/** Use the pinned rail's render distance and whole-disc allowance from bench-schema/flight.rs. */
function plausibleFlight(f: Flight, chunks: number, speed: number, wall: number): boolean {
  const strip = 2 * chunks + 1, disc = strip * strip;
  const demand = strip * speed * wall / 16_000;
  const misses = Math.floor(Math.ceil(demand / disc) * disc * (10_000 - f.min_complete_bp) / 10_000);
  return f.visible_columns >= Math.floor(demand) - misses - strip && f.visible_columns <= Math.ceil(demand) + strip;
}

/** Only verified publications may contribute scores. Every scheduled visit must pass the v1 parity gates. */
function passesParity(visit: Visit, profile: string): boolean {
  const { slot: { scene, speed_bps }, observation, presentmon } = visit;
  const { wall_ms, settings: s, census: c, join_ms, flight } = observation;
  if (!s || !c || observation.generated_frames !== 0 || observation.unfocused_frames !== 0 ||
      presentmon?.sync_intervals.some(n => n > 0)) return false;
  const chunks = distance[scene] ?? 12;
  const lod = scene === "vista_96_lod", join = scene === "cold_join" || scene === "warm_join";
  if (join ? !join_ms || join_ms >= wall_ms : join_ms !== null) return false;
  if (speed_bps ? !flight || !plausibleFlight(flight, chunks, speed_bps, wall_ms) : flight !== null) return false;
  const hd = profile === "competitive-1080p-v1";
  const items = scene === "items_1024" ? 1024 : 0;
  const particles = scene === "particles_4000" ? 4000 : scene === "particles_8000" ? 8000 : 0;
  if (s.width !== (hd ? 1920 : 2560) || s.height !== (hd ? 1080 : 1440) || s.granted_chunks !== chunks ||
      s.entity_cap !== Math.max(200, actors[scene] ?? 0, items) || s.vsync || s.fps_cap || s.dynamic_resolution ||
      s.frame_generation || s.shaders || (!lod && (s.far_terrain || s.streaming_memory_guard))) return false;
  return [s, c].every(v => v.vertical_fov === 70 && v.render_scale_percent === 100 && v.msaa_samples === 1) &&
    c.visible_actors * 100 >= 99 * (actors[scene] ?? 0) && c.visible_nametags >= (scene === "armor_200" ? 198 : 0) &&
    c.visible_items * 100 >= 99 * items && c.visible_particles * 100 >= 99 * particles &&
    (!lod || c.image_diff_bp !== null) && suite.detail_chunks.every((d, i) =>
      d > chunks || (c.distance_probes[i] && (lod || c.detail_probes[i])));
}

/** Reject implausible, flat, repeated or reused traces even when the publisher withholds a result. */
function validTrace({ frames, observation: { wall_ms } }: Visit, seen: Set<string>): boolean {
  const target = suite.window_seconds * 1000;
  if (Math.abs(wall_ms - target) > target / 50 ||
      Math.abs(frames.reduce((a, b) => a + b, 0) - wall_ms) > wall_ms / 50 ||
      frames.every(ms => ms === frames[0])) return false;
  const half = frames.length / 2;
  if (half >= 4 && Number.isInteger(half) && frames.every((ms, i) => i >= half || ms === frames[i + half])) return false;
  const trace = JSON.stringify(frames);
  if (seen.has(trace)) return false;
  seen.add(trace);
  return true;
}

/** Validate the closed wire format, then reconstruct every ABBA or three-client slot from the pinned suite. */
export function isRun(value: unknown): value is Run {
  if (!validator.validate(value).valid) return false;
  const { status, recordedAt, manifest: { plan, hardware, synthetic, visits } } = value as Run;
  const timestamp = Date.parse(recordedAt);
  const utc = recordedAt.includes(".") ? recordedAt : recordedAt.replace("Z", ".000Z");
  if (!Number.isFinite(timestamp) || timestamp > Date.now() + MAX_CLOCK_SKEW_MS || new Date(timestamp).toISOString() !== utc ||
      collectors[hardware.os] !== plan.collector || (status === "verified" && synthetic)) return false;
  const order = plan.clients.length === 2 ? [0, 1, 1, 0] : [0, 1, 2, 1, 2, 0, 2, 0, 1];
  const traces = new Set<string>();
  let index = 0;
  for (const scene of plan.scenes) {
    for (const speed of scene.startsWith("fly_") ? suite.flight_speeds : [null]) {
      for (const client of order) {
        const visit = visits[index++];
        if (!visit || visit.slot.number !== index || visit.slot.client !== plan.clients[client] ||
            visit.slot.scene !== scene || visit.slot.speed_bps !== speed) return false;
        const pm = visit.presentmon;
        if (pm && (plan.collector !== "presentmon" || (pm.dropped ?? 0) > visit.frames.length)) return false;
        if (!validTrace(visit, traces) || (status === "verified" && !passesParity(visit, plan.profile))) return false;
      }
    }
  }
  return index === visits.length;
}
