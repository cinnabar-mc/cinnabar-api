import { Hono } from "hono";
import schema from "../schema/v1.json";
import { randomToken } from "./marketplace/auth";
import { isSetupDocument, isSetupId, isSetupOwner } from "./protocol";
import { publicCache } from "./public-cache";
import { hubFor } from "./routing";

export const MAX_SETUP_BYTES = 12 * 1024;
export const MAX_SETUPS_PER_ACCOUNT = schema.$defs.SetupListResponse.properties.setups.maxItems;
export const SETUP_WRITES_MAX = 20;
export const SETUP_WRITE_WINDOW_MS = 10 * 60_000;

/** The shareable parts, in display order. */
export const SETUP_PARTS = schema.$defs.SetupSummary.properties.parts.items.enum as readonly SetupPart[];
export type SetupPart = "cosmetics" | "packs" | "mods" | "hud" | "video" | "controls";

export interface SetupSettings {
  schema: number;
  values: Record<string, number>;
  gui_scale?: number;
  keys?: Record<string, number>;
  touch_layout?: string;
  summary?: { label: string; value: string }[];
}
export interface SetupDocument {
  schema: 1;
  name: string;
  cosmetics?: Record<string, string>;
  packs?: { id: string; name: string; version: string; subpack?: string }[];
  mods?: { name: string; version?: string; slug?: string }[];
  hud?: SetupSettings;
  video?: SetupSettings;
  controls?: SetupSettings;
}
export interface SetupSummary { id: string; name: string; updated_at: string; parts: SetupPart[] }
export interface PublicSetup {
  id: string; owner: string; creator: string; created_at: string; updated_at: string; document: SetupDocument;
  cosmetic_names?: Record<string, string>;
}
export type SetupError = "invalid" | "not_found" | "limit" | "rate_limited";

type Json = { [key: string]: Json } | Json[] | string | number | boolean | null;
type Node = { $ref?: string; properties?: Record<string, Node>; items?: Node };

/** Copies only the fields `node` declares, so nothing a client adds beside the contract is stored or served. */
function declared(value: Json, node: Node): Json {
  if (node.$ref) return declared(value, (schema.$defs as unknown as Record<string, Node>)[node.$ref.slice("#/$defs/".length)]!);
  if (Array.isArray(value)) return node.items ? value.map((entry) => declared(entry, node.items!)) : value;
  if (value === null || typeof value !== "object" || !node.properties) return value;
  return Object.fromEntries(Object.entries(node.properties).filter(([key]) => Object.hasOwn(value, key))
    .map(([key, child]) => [key, declared(value[key]!, child)]));
}

/** Every string in `value`, including object keys. */
function wellFormed(value: Json): boolean {
  if (typeof value === "string") return value.isWellFormed();
  if (value === null || typeof value !== "object") return true;
  return Array.isArray(value) ? value.every(wellFormed) : Object.entries(value).every(([key, child]) => key.isWellFormed() && wellFormed(child));
}

/** Validates an untrusted document and drops undeclared fields, or returns null when it can't be published. */
export function admitSetup(value: unknown): SetupDocument | null {
  if (!isSetupDocument(value)) return null;
  const document = declared(value as unknown as Json, { $ref: "#/$defs/SetupDocument" });
  if (!wellFormed(document) || new TextEncoder().encode(JSON.stringify(document)).byteLength > MAX_SETUP_BYTES) return null;
  return document as unknown as SetupDocument;
}

type Row = { id: string; owner: string; creator: string; created_at: number; updated_at: number; document: string };

/** Stores published setups. The publisher's XUID stays in this table's database; only the opaque owner id is served. */
export class Setups {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS setup_owners (
      xuid TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE, creator TEXT NOT NULL,
      window_started INTEGER NOT NULL, writes INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS setups (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, document TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS setups_owner ON setups (owner, updated_at DESC)");
  }

  /** Publishes `document`, or replaces the caller's setup `id`. Call inside a transaction. */
  save(xuid: string, creator: string, document: SetupDocument, now: number, id?: string): { saved: string } | { error: SetupError } {
    const owner = this.admitWrite(xuid, creator, now);
    if (owner === null) return { error: "rate_limited" };
    const text = JSON.stringify(document);
    if (id !== undefined) {
      const changed = this.sql.exec("UPDATE setups SET document = ?, updated_at = ? WHERE id = ? AND owner = ? RETURNING id", text, now, id, owner).toArray();
      return changed.length ? { saved: id } : { error: "not_found" };
    }
    if (this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM setups WHERE owner = ?", owner).one().count >= MAX_SETUPS_PER_ACCOUNT) {
      return { error: "limit" };
    }
    const saved = randomToken(9);
    this.sql.exec("INSERT INTO setups (id, owner, document, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", saved, owner, text, now, now);
    return { saved };
  }

  /** Deletes the caller's own setup. */
  remove(xuid: string, id: string): SetupError | null {
    return this.sql.exec("DELETE FROM setups WHERE id = ? AND owner = (SELECT owner FROM setup_owners WHERE xuid = ?) RETURNING id", id, xuid)
      .toArray().length ? null : "not_found";
  }

  /** Follows a publisher's gamertag change; accounts without setups are not recorded. */
  rename(xuid: string, creator: string): void {
    this.sql.exec("UPDATE setup_owners SET creator = ? WHERE xuid = ? AND creator <> ?", creator, xuid, creator);
  }

  /** One setup as the public sees it. */
  find(id: string): PublicSetup | null {
    const row = this.sql.exec<Row>("SELECT s.id, s.owner, o.creator, s.created_at, s.updated_at, s.document FROM setups s JOIN setup_owners o ON o.owner = s.owner WHERE s.id = ?", id).toArray()[0];
    return row ? { ...row, created_at: timestamp(row.created_at), updated_at: timestamp(row.updated_at), document: JSON.parse(row.document) as SetupDocument } : null;
  }

  /** A publisher's setups, newest first. */
  byOwner(owner: string): SetupSummary[] {
    return this.sql.exec<Row>("SELECT id, document, updated_at FROM setups WHERE owner = ? ORDER BY updated_at DESC, id LIMIT ?", owner, MAX_SETUPS_PER_ACCOUNT)
      .toArray().map((row) => {
        const document = JSON.parse(row.document) as SetupDocument;
        return { id: row.id, name: document.name, updated_at: timestamp(row.updated_at), parts: SETUP_PARTS.filter((part) => document[part] !== undefined) };
      });
  }

  /** The setups of a verified Xbox account, for that account's own client and for public profiles. */
  byXuid(xuid: string): SetupSummary[] {
    const row = this.sql.exec<{ owner: string }>("SELECT owner FROM setup_owners WHERE xuid = ?", xuid).toArray()[0];
    return row ? this.byOwner(row.owner) : [];
  }

  /** Counts one write in the account's window and returns its owner id, or null when the window is spent. */
  private admitWrite(xuid: string, creator: string, now: number): string | null {
    const row = this.sql.exec<{ owner: string; window_started: number; writes: number }>(
      "SELECT owner, window_started, writes FROM setup_owners WHERE xuid = ?", xuid).toArray()[0];
    if (!row) {
      const owner = randomToken(12);
      this.sql.exec("INSERT INTO setup_owners (xuid, owner, creator, window_started, writes) VALUES (?, ?, ?, ?, 1)", xuid, owner, creator, now);
      return owner;
    }
    const fresh = now - row.window_started >= SETUP_WRITE_WINDOW_MS;
    if (!fresh && row.writes >= SETUP_WRITES_MAX) return null;
    this.sql.exec("UPDATE setup_owners SET creator = ?, window_started = ?, writes = ? WHERE xuid = ?",
      creator, fresh ? now : row.window_started, fresh ? 1 : row.writes + 1, xuid);
    return row.owner;
  }
}

function timestamp(ms: number): string {
  return new Date(ms).toISOString();
}

/** Anonymous reads of published setups; writes travel over the authenticated game connection. */
export const setupRoutes = new Hono<{ Bindings: Env }>();

setupRoutes.get("/", publicCache("public, max-age=30", { owner: "" }), async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  const owner = c.req.query("owner");
  if (!isSetupOwner(owner)) return c.json({ error: "unknown owner" }, 400);
  return c.json({ setups: await hubFor(c.env).ownerSetups(owner) });
});

setupRoutes.get("/:id", publicCache("public, max-age=30"), async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  const id = c.req.param("id");
  const setup = isSetupId(id) ? await hubFor(c.env).setup(id) : null;
  return setup ? c.json(setup) : c.json({ error: "setup not found" }, 404, { "Cache-Control": "public, max-age=10" });
});
