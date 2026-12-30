import { Hono } from "hono";
import schema from "../schema/v1.json";
import { randomToken } from "./marketplace/auth";
import { visibleText } from "./profiles/policy";
import { validatorFor } from "./protocol";
import { publicCache } from "./public-cache";
import { hubFor } from "./routing";

const documentValidator = validatorFor("SetupDocument");
const setupId = validatorFor("SetupId");
const setupOwner = validatorFor("SetupOwner");
export const MAX_SETUP_BYTES = schema.$defs.SetupDocument["x-max-bytes"];
export const MAX_SETUPS_PER_ACCOUNT = schema.$defs.SetupListResponse.properties.setups.maxItems;
export const SETUP_WRITES_MAX = 20;
export const SETUP_WRITE_WINDOW_MS = 10 * 60_000;

/** The shareable parts, in display order. */
const SETUP_PARTS = schema.$defs.SetupSummary.properties.parts.items.enum as readonly SetupPart[];
type SetupPart = Exclude<keyof SetupDocument, "name" | "schema">;

interface SetupSettings {
  schema: number;
  values: Record<string, number>;
  summary?: { label: string; value: string }[];
}
export interface SetupDocument {
  schema: 1;
  name: string;
  cosmetics?: Record<string, string>;
  packs?: { id: string; name: string; version: string; subpack?: string }[];
  mods?: { name: string; version?: string; slug?: string }[];
  hud?: SetupSettings & { gui_scale?: number };
  video?: SetupSettings;
  controls?: SetupSettings & { keys?: Record<string, number>; touch_layout?: string };
}
export interface SetupSummary { id: string; name: string; updated_at: string; parts: SetupPart[] }
export interface PublicSetup {
  id: string; owner: string; creator: string; created_at: string; updated_at: string; document: SetupDocument;
  cosmetic_names?: Record<string, string>;
}
export type SetupError = "invalid" | "not_found" | "limit" | "rate_limited";

type Json = { [key: string]: Json } | Json[] | string | number | boolean | null;
type Node = { [key: string]: unknown; $ref?: string; properties?: Record<string, Node>; items?: Node };

/** Copies only the fields `node` declares, so nothing a client adds beside the contract is stored or served. */
function declared(value: Json, node: Node): Json {
  if (node.$ref) return declared(value, (schema.$defs as Record<string, Node>)[node.$ref.slice("#/$defs/".length)]!);
  if (Array.isArray(value)) return node.items ? value.map((entry) => declared(entry, node.items!)) : value;
  if (value === null || typeof value !== "object" || !node.properties) return value;
  return Object.fromEntries(Object.entries(node.properties).filter(([key]) => Object.hasOwn(value, key))
    .map(([key, child]) => [key, declared(value[key]!, child)]));
}

/** Checks the launcher v1 touch frame: base32 padding, version, control mask, mode and CRC-8. */
function validTouchCode(code: string): boolean {
  const bytes: number[] = [];
  let pending = 0, bits = 0;
  for (const symbol of code.replaceAll("-", "")) {
    pending = (pending << 5) | "0123456789ABCDEFGHJKMNPQRSTVWXYZ".indexOf(symbol);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((pending >> bits) & 255);
    }
  }
  if (bits >= 5 || (pending & ((1 << bits) - 1)) || bytes[0] !== 1) return false;
  const flags = bytes[1]! | (bytes[2]! << 8);
  let placements = 0;
  for (let mask = flags & 0x3ff; mask; mask &= mask - 1) placements++;
  if ((flags >> 10) >= 3 || bytes.length !== 4 + 3 * placements) return false;
  const checksum = bytes.pop();
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 128 ? 7 : 0)) & 255;
  }
  return checksum === crc;
}

/** Rejects hidden or malformed text in the fields copied into the public document. */
function validText(value: Json): boolean {
  if (typeof value === "string") return visibleText(value);
  return value === null || typeof value !== "object" || Object.values(value).every(validText);
}

/** Drops undeclared fields and admits only publishable documents within the stored UTF-8 limit. */
export function admitSetup(value: unknown): SetupDocument | null {
  if (!documentValidator.validate(value).valid) return null;
  const fields = declared(value as Json, schema.$defs.SetupDocument);
  if (!validText(fields) || new TextEncoder().encode(JSON.stringify(fields)).byteLength > MAX_SETUP_BYTES) return null;
  const document = fields as unknown as SetupDocument;
  const code = document.controls?.touch_layout;
  return code === undefined || validTouchCode(code) ? document : null;
}

type Row = { id: string; owner: string; creator: string; created_at: number; updated_at: number; document: string };

// Suspension follows the current Xbox link. Unlinked game accounts may publish.
const SUSPENDED = "SELECT x.xuid FROM xbox_links x JOIN accounts a ON a.id = x.account_id WHERE a.suspended = 1";

/** Assigns a fresh public token without overwriting a row on a uniqueness conflict. */
function allocate(bytes: number, insert: (token: string) => boolean): string {
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = randomToken(bytes);
    if (insert(token)) return token;
  }
  throw new Error("Could not allocate a unique setup token.");
}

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
    sql.exec("CREATE INDEX IF NOT EXISTS setup_expiry ON setup_owners (window_started) WHERE creator = ''");
  }

  /** Publishes `document`, or replaces the caller's setup `id`. Call inside a transaction. */
  save(xuid: string, creator: string, document: SetupDocument, now: number, id?: string): { saved: string } | { error: SetupError } {
    if (!visibleText(creator) || this.sql.exec(`${SUSPENDED} AND x.xuid = ?`, xuid).toArray().length) return { error: "invalid" };
    const row = this.sql.exec<{ owner: string; window_started: number; writes: number }>(
      "SELECT owner, window_started, writes FROM setup_owners WHERE xuid = ?", xuid).toArray()[0];
    if (id !== undefined && !row) return { error: "not_found" };
    let owner: string;
    if (row) {
      const fresh = now - row.window_started >= SETUP_WRITE_WINDOW_MS;
      if (!fresh && row.writes >= SETUP_WRITES_MAX) return { error: "rate_limited" };
      owner = row.owner;
      this.sql.exec("UPDATE setup_owners SET window_started = ?, writes = ? WHERE xuid = ?",
        fresh ? now : row.window_started, fresh ? 1 : row.writes + 1, xuid);
    } else {
      owner = allocate(12, token => this.sql.exec(`INSERT INTO setup_owners (xuid, owner, creator, window_started, writes)
        VALUES (?, ?, ?, ?, 1) ON CONFLICT(owner) DO NOTHING`, xuid, token, creator, now).rowsWritten > 0);
    }
    const text = JSON.stringify(document);
    if (id !== undefined) {
      const changed = this.sql.exec("UPDATE setups SET document = ?, updated_at = ? WHERE id = ? AND owner = ?", text, now, id, owner);
      return changed.rowsWritten ? { saved: id } : { error: "not_found" };
    }
    if (this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM setups WHERE owner = ?", owner).one().count >= MAX_SETUPS_PER_ACCOUNT) {
      return { error: "limit" };
    }
    const saved = allocate(9, token => this.sql.exec(`INSERT INTO setups (id, owner, document, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`, token, owner, text, now, now).rowsWritten > 0);
    if (row) this.sql.exec("UPDATE setup_owners SET creator = ? WHERE xuid = ? AND creator = ''", creator, xuid);
    return { saved };
  }

  /** Deletes only the caller's setup and clears the last publication's gamertag in the same transaction. */
  remove(xuid: string, id: string): SetupError | null {
    const deleted = this.sql.exec("DELETE FROM setups WHERE id = ? AND owner = (SELECT owner FROM setup_owners WHERE xuid = ?)", id, xuid);
    if (!deleted.rowsWritten) return "not_found";
    this.sql.exec(`UPDATE setup_owners SET creator = '' WHERE xuid = ?
      AND NOT EXISTS (SELECT 1 FROM setups WHERE owner = setup_owners.owner)`, xuid);
    return null;
  }

  /** Drops empty owner records once their write window ends and returns the next cleanup deadline. */
  expire(now: number): number | null {
    this.sql.exec("DELETE FROM setup_owners WHERE creator = '' AND window_started <= ?", now - SETUP_WRITE_WINDOW_MS);
    const { oldest } = this.sql.exec<{ oldest: number | null }>(
      "SELECT MIN(window_started) AS oldest FROM setup_owners WHERE creator = ''").one();
    return oldest === null ? null : oldest + SETUP_WRITE_WINDOW_MS;
  }

  /** Follows a publisher's gamertag change; accounts without setups are not recorded. */
  rename(xuid: string, creator: string): void {
    if (visibleText(creator)) this.sql.exec("UPDATE setup_owners SET creator = ? WHERE xuid = ? AND creator NOT IN ('', ?)", creator, xuid, creator);
  }

  /** One setup as the public sees it. */
  find(id: string): PublicSetup | null {
    const row = this.sql.exec<Row>(`SELECT s.id, s.owner, o.creator, s.created_at, s.updated_at, s.document
      FROM setups s JOIN setup_owners o ON o.owner = s.owner WHERE s.id = ? AND NOT EXISTS (${SUSPENDED} AND x.xuid = o.xuid)`, id).toArray()[0];
    return row ? { ...row, created_at: timestamp(row.created_at), updated_at: timestamp(row.updated_at), document: JSON.parse(row.document) as SetupDocument } : null;
  }

  /** Public summaries exclude publishers linked to suspended accounts. */
  byOwner(owner: string): SetupSummary[] {
    return this.summaries(`o.owner = ? AND NOT EXISTS (${SUSPENDED} AND x.xuid = o.xuid)`, owner);
  }

  /** A signed-in player can still find and remove their own hidden setups. */
  byXuid(xuid: string): SetupSummary[] {
    return this.summaries("o.xuid = ?", xuid);
  }

  /** Returns one publisher's summaries in stable newest-first order. */
  private summaries(condition: string, key: string): SetupSummary[] {
    return this.sql.exec<Pick<Row, "id" | "document" | "updated_at">>(`SELECT s.id, s.document, s.updated_at
      FROM setup_owners o JOIN setups s ON s.owner = o.owner WHERE ${condition}
      ORDER BY s.updated_at DESC, s.id LIMIT ?`, key, MAX_SETUPS_PER_ACCOUNT).toArray().map(row => {
      const document = JSON.parse(row.document) as SetupDocument;
      return { id: row.id, name: document.name, updated_at: timestamp(row.updated_at), parts: SETUP_PARTS.filter(part => document[part] !== undefined) };
    });
  }
}

/** Formats a stored millisecond timestamp for the public contract. */
function timestamp(ms: number): string {
  return new Date(ms).toISOString();
}

/** Anonymous reads of published setups; writes travel over the authenticated game connection. */
export const setupRoutes = new Hono<{ Bindings: Env }>();

setupRoutes.get("/", publicCache("public, max-age=30", { owner: "" }), async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  const owner = c.req.query("owner");
  if (!owner || !setupOwner.validate(owner).valid) return c.json({ error: "Invalid setup owner." }, 400, { "Cache-Control": "no-store" });
  return c.json({ setups: await hubFor(c.env).ownerSetups(owner) });
});

setupRoutes.get("/:id", publicCache("public, max-age=30"), async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  const id = c.req.param("id");
  const setup = setupId.validate(id).valid ? await hubFor(c.env).setup(id) : null;
  return setup ? c.json(setup) : c.json({ error: "Setup not found." }, 404, { "Cache-Control": "public, max-age=10" });
});
