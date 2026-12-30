import schema from "../../schema/v1.json";
import { ROUTE_SLUGS } from "../marketplace/policy";
import { visibleText } from "../profiles/policy";
import { validatorFor } from "../protocol";

const documentValidator = validatorFor("SetupDocument");
export const MAX_SETUP_BYTES = schema.$defs.SetupDocument["x-max-bytes"];
export const MAX_SETUPS_PER_ACCOUNT = schema.$defs.SetupListResponse.properties.setups.maxItems;

/** The shareable parts, in display order. */
export const SETUP_PARTS = schema.$defs.SetupSummary.properties.parts.items.enum as readonly SetupPart[];
export type SetupPart = Exclude<keyof SetupDocument, "name" | "schema">;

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
  hud?: SetupSettings & { gui_scale_percent?: number };
  video?: SetupSettings;
  controls?: SetupSettings & { keys?: Record<string, number>; touch_layout?: string };
}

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

/** Rejects hidden or malformed text in the fields copied into the public document. */
function validText(value: Json): boolean {
  if (typeof value === "string") return visibleText(value);
  return value === null || typeof value !== "object" || Object.values(value).every(validText);
}

/** The document as published, with undeclared fields, outer spaces and repeated packs dropped, or null when it can't be. */
export function admitSetup(value: unknown): SetupDocument | null {
  if (!documentValidator.validate(value).valid) return null;
  const fields = declared(value as Json, schema.$defs.SetupDocument);
  if (!validText(fields)) return null;
  const document = fields as unknown as SetupDocument;
  if (document.mods?.some(({ slug }) => slug !== undefined && ROUTE_SLUGS.includes(slug))) return null;
  document.name = document.name.trim();
  for (const line of [document.hud, document.video, document.controls].flatMap((part) => part?.summary ?? [])) {
    line.label = line.label.trim();
    line.value = line.value.trim();
  }
  // The client keeps one active entry per pack too, the one with the highest priority.
  const packs = new Set<string>();
  if (document.packs) document.packs = document.packs.filter(({ id }) => !packs.has(id) && packs.add(id));
  return new TextEncoder().encode(JSON.stringify(document)).byteLength > MAX_SETUP_BYTES ? null : document;
}
