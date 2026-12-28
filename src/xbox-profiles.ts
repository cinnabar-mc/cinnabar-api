/** Public Xbox names, for showing and choosing players by gamertag. Access is always stored against the XUID. */
export interface XboxPlayer {
  xuid: string;
  gamertag: string;
}

const PROFILES_URL = "https://api.geysermc.org/v2/xbox";

/** A gamertag as typed by staff, without the `#` Xbox shows before a suffix; null when it can't be one. */
export function parseGamertag(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const gamertag = value.trim().replace("#", "").replace(/ +/g, " ");
  return /^[\p{L}\p{M}\p{N} ]{1,16}$/u.test(gamertag) ? gamertag : null;
}

/** Whether two spellings name the same Xbox profile; Xbox ignores case and spaces. */
export function sameGamertag(a: string, b: string): boolean {
  const key = (name: string) => name.normalize("NFC").replaceAll(" ", "").toLowerCase();
  return key(a) === key(b);
}

/** Reads one field of a lookup, or null when the service has no answer or fails. */
async function lookup(path: string, field: "xuid" | "gamertag"): Promise<unknown> {
  try {
    const response = await fetch(`${PROFILES_URL}/${path}`, {
      headers: { Accept: "application/json", "User-Agent": "Cinnabar-API" }, redirect: "manual", signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return null;
    return (await response.json<Record<string, unknown> | null>())?.[field] ?? null;
  } catch {
    return null;
  }
}

/** The current gamertag of an Xbox account, or null when it can't be looked up. */
export async function gamertagOf(xuid: string): Promise<string | null> {
  const name = await lookup(`gamertag/${xuid}`, "gamertag");
  return typeof name === "string" && name.length > 0 && name.length <= 64 ? name : null;
}

/** Finds the Xbox account that holds a gamertag now, confirming the name in both directions so a stale one can't match. */
export async function findPlayer(gamertag: string): Promise<XboxPlayer | null> {
  const id = await lookup(`xuid/${encodeURIComponent(gamertag)}`, "xuid");
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  const xuid = String(id);
  const current = await gamertagOf(xuid);
  return current && sameGamertag(current, gamertag) ? { xuid, gamertag: current } : null;
}
