import schema from "../../schema/v1.json";
import { DAY_MS } from "../history-snapshot";
import { malformedText } from "../marketplace/policy";
import { safeLink } from "../news/store";
import { validatorFor } from "../protocol";
import { Popular } from "./popular";

const serverSchema = validatorFor("ServerEntry");
const placementSchema = validatorFor("PlacementEdit");
const MAX_PLACEMENTS = schema.$defs.ServersResponse.properties.placements.maxItems;

type Server = {
  id: string; name: string; summary: string; join_host: string; join_port: number; match_hosts: string[];
  match_suffixes: string[]; experience_ids: string[]; website_url?: string; icon?: string; banner?: string;
};
type ServerRow = Omit<Server, "match_hosts" | "match_suffixes" | "experience_ids" | "website_url" | "icon" | "banner"> & {
  match_hosts: string; match_suffixes: string; experience_ids: string; website_url: string | null;
  icon: string | null; banner: string | null; enabled: number; created_at: number; updated_at: number;
};
type Placement = {
  server_id: string; relationship: "paid" | "partner" | "pick"; position: number; starts_at: number; ends_at: number; enabled: boolean;
};

/** Validates the public directory fields separately from the administrative switch. */
export function isServer(value: unknown): value is Server & { enabled: boolean } {
  if (!value || typeof value !== "object" || !("enabled" in value)) return false;
  const { enabled, ...fields } = value;
  if (typeof enabled !== "boolean" || !serverSchema.validate(fields).valid) return false;
  const server = fields as Server;
  return !malformedText(server.name, server.summary, server.website_url) && (!server.website_url || safeLink(server.website_url));
}

/** Schedule intervals are half-open and measured in Unix milliseconds. */
export function isPlacement(value: unknown): value is Placement {
  const row = value as Placement;
  return placementSchema.validate(value).valid && row.starts_at < row.ends_at;
}

/** Omits staff controls, timestamps and absent optional fields from the published directory. */
function publicServer(row: ServerRow): Server {
  return {
    id: row.id, name: row.name, summary: row.summary, join_host: row.join_host, join_port: row.join_port,
    match_hosts: JSON.parse(row.match_hosts), match_suffixes: JSON.parse(row.match_suffixes), experience_ids: JSON.parse(row.experience_ids),
    ...(row.website_url && { website_url: row.website_url }), ...(row.icon && { icon: row.icon }), ...(row.banner && { banner: row.banner }),
  };
}

/** Owns reviewed destinations, placement schedules and the public projection. */
export class Directory {
  private readonly sql: SqlStorage;
  readonly popular: Popular;

  constructor(storage: DurableObjectStorage) {
    const sql = this.sql = storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS server_directory (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, summary TEXT NOT NULL, join_host TEXT NOT NULL, join_port INTEGER NOT NULL,
      match_hosts TEXT NOT NULL, match_suffixes TEXT NOT NULL, experience_ids TEXT NOT NULL,
      website_url TEXT, icon TEXT, banner TEXT, enabled INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS server_placements (
      server_id TEXT PRIMARY KEY REFERENCES server_directory(id), relationship TEXT NOT NULL CHECK(relationship IN ('paid','partner','pick')),
      position INTEGER NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, enabled INTEGER NOT NULL
    )`);
    this.popular = new Popular(storage);
  }

  /** Only enabled, known IDs may enter a socket's dwell state. */
  enabled(id: string): boolean {
    return !!this.sql.exec("SELECT 1 FROM server_directory WHERE id = ? AND enabled", id).toArray().length;
  }

  /** Preserves creation time when correcting a listing, including when placements reference it. */
  save(server: Server & { enabled: boolean }, now: number): void {
    this.sql.exec(`INSERT INTO server_directory VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, summary=excluded.summary, join_host=excluded.join_host,
        join_port=excluded.join_port, match_hosts=excluded.match_hosts, match_suffixes=excluded.match_suffixes,
        experience_ids=excluded.experience_ids, website_url=excluded.website_url, icon=excluded.icon, banner=excluded.banner,
        enabled=excluded.enabled, updated_at=excluded.updated_at`,
      server.id, server.name, server.summary, server.join_host, server.join_port, JSON.stringify(server.match_hosts),
      JSON.stringify(server.match_suffixes), JSON.stringify(server.experience_ids), server.website_url ?? null,
      server.icon ?? null, server.banner ?? null, Number(server.enabled), now, now);
  }

  /** A server has one current or scheduled placement, editable independently of the directory. */
  place(p: Placement): boolean {
    return !!this.sql.exec(`INSERT OR REPLACE INTO server_placements SELECT ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM server_directory WHERE id = ?)`, p.server_id, p.relationship, p.position, p.starts_at,
      p.ends_at, Number(p.enabled), p.server_id).rowsWritten;
  }

  /** Removing a placement leaves its reviewed destination intact. */
  unplace(id: string): boolean {
    return !!this.sql.exec("DELETE FROM server_placements WHERE server_id = ?", id).rowsWritten;
  }

  /** The owner's view includes disabled and future slots. */
  schedules() {
    return this.sql.exec<Omit<Placement, "enabled"> & { enabled: number }>("SELECT * FROM server_placements ORDER BY position, server_id")
      .toArray().map(row => ({ ...row, enabled: !!row.enabled }));
  }

  /** Staff can inspect disabled destinations before enabling them. */
  list() {
    return this.sql.exec<ServerRow>("SELECT * FROM server_directory ORDER BY id").toArray()
      .map(row => ({ ...publicServer(row), enabled: !!row.enabled, created_at: row.created_at, updated_at: row.updated_at }));
  }

  /** R2 receives only currently active relationships, never the underlying timetable. */
  snapshot(now: number) {
    this.popular.rollover(now);
    const servers = this.sql.exec<ServerRow>("SELECT * FROM server_directory WHERE enabled ORDER BY id").toArray().map(publicServer);
    const placements = this.sql.exec<{ server_id: string; relationship: string }>(`SELECT p.server_id, p.relationship
      FROM server_placements p JOIN server_directory s ON s.id = p.server_id
      WHERE s.enabled AND p.enabled AND p.starts_at <= ? AND p.ends_at > ? ORDER BY p.position, p.server_id LIMIT ?`,
      now, now, MAX_PLACEMENTS).toArray();
    return { servers, placements, popular: this.popular.publicIds(now) };
  }

  /** Cron recomputes the projection only at schedule boundaries, day changes or the end of shadow mode. */
  nextChange(now: number): number {
    const { start, end } = this.sql.exec<{ start: number | null; end: number | null }>(`SELECT
      MIN(CASE WHEN starts_at > ? THEN starts_at END) AS start, MIN(ends_at) AS end
      FROM server_placements WHERE enabled AND ends_at > ?`, now, now).one();
    const { shadow_until } = this.popular.settings();
    return Math.min((Math.floor(now / DAY_MS) + 1) * DAY_MS, start ?? Infinity, end ?? Infinity, shadow_until > now ? shadow_until : Infinity);
  }
}
