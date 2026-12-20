import { decodeBase64 } from "./identity";

export const PAYNOW_API = "https://api.paynow.gg/v1";
/** PayNow's recommended limit on webhook age, which also bounds signature replay. */
export const WEBHOOK_TOLERANCE_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;

/** The store and server credential the shop needs; null until both are configured. */
export interface PayNowConfig {
  storeId: string;
  apiKey: string;
}

/** Where a storefront request is made for, so PayNow can apply regional pricing and tax. */
export interface Shopper {
  ip: string;
  country?: string;
}

/** The storefront fields the shop reads from a PayNow product. */
export interface PayNowProduct {
  id: string;
  name: string;
  description: string;
  image_url: string | null;
  price: number;
  original_price: number;
  currency: string;
  hidden: boolean;
  metadata: Record<string, string>;
}

/** The fields of a PayNow order that decide delivery. */
export interface PayNowOrder {
  id: string;
  status: string;
  xuid: string | null;
  lines: { product_id: string; quantity: number; gift: boolean }[];
}

export class PayNowError extends Error {}

/** Reads the shop's PayNow configuration; the shop is closed while any part is missing. */
export function paynowConfig(env: Pick<Env, "PAYNOW_STORE_ID" | "PAYNOW_API_KEY">): PayNowConfig | null {
  return env.PAYNOW_STORE_ID && env.PAYNOW_API_KEY ? { storeId: env.PAYNOW_STORE_ID, apiKey: env.PAYNOW_API_KEY } : null;
}

/** Calls PayNow with the server credential, returning parsed JSON, or null for 404; other failures throw. */
async function request(config: PayNowConfig, path: string, init: { method?: string; body?: unknown; shopper?: Shopper } = {}): Promise<unknown> {
  const headers: Record<string, string> = { Authorization: `APIKey ${config.apiKey}`, Accept: "application/json" };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.shopper) {
    headers["x-paynow-store-id"] = config.storeId;
    if (init.shopper.ip) headers["x-paynow-customer-ip"] = init.shopper.ip;
    if (init.shopper.country) headers["x-paynow-customer-countrycode"] = init.shopper.country;
  }
  const response = await fetch(`${PAYNOW_API}${path}`, {
    method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 404) { await response.body?.cancel(); return null; }
  if (!response.ok) { await response.body?.cancel(); throw new PayNowError(`PayNow answered ${response.status}`); }
  return response.json();
}

const text = (value: unknown, fallback = ""): string => typeof value === "string" ? value : fallback;
const amount = (value: unknown): number | null => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strings = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(record(value)).filter(([, v]) => typeof v === "string")) as Record<string, string>;

/** Keeps only well-formed storefront products, with the final price after any sale. */
function product(value: unknown): PayNowProduct | null {
  const raw = record(value), pricing = record(raw.pricing);
  const price = amount(pricing.price_final) ?? amount(raw.price);
  const original = amount(pricing.price_original) ?? amount(raw.price);
  if (typeof raw.id !== "string" || !raw.id || price === null || original === null || typeof raw.currency !== "string") return null;
  const image = text(raw.image_url);
  return { id: raw.id, name: text(raw.name, raw.id), description: text(raw.description), image_url: image.startsWith("https://") ? image : null,
    price, original_price: original, currency: raw.currency.toLowerCase(), hidden: raw.hidden === true, metadata: strings(raw.metadata) };
}

/** Lists the store's storefront products as `shopper` would see them priced. */
export async function storefrontProducts(config: PayNowConfig, shopper: Shopper): Promise<PayNowProduct[]> {
  const body = await request(config, "/store/products", { shopper });
  if (!Array.isArray(body)) throw new PayNowError("PayNow returned no product list");
  return body.map(product).filter((p): p is PayNowProduct => p !== null);
}

/** Reads one storefront product, or null when PayNow has no such product. */
export async function storefrontProduct(config: PayNowConfig, id: string, shopper: Shopper): Promise<PayNowProduct | null> {
  const body = await request(config, `/store/products/${encodeURIComponent(id)}`, { shopper });
  return body === null ? null : product(body);
}

/** Reads a product's delivery metadata through the management API, including for hidden or retired products. */
export async function productMetadata(config: PayNowConfig, id: string): Promise<Record<string, string> | null> {
  const body = await request(config, `/stores/${encodeURIComponent(config.storeId)}/products/${encodeURIComponent(id)}`);
  return body === null ? null : strings(record(body).metadata);
}

/** Finds the PayNow customer for an Xbox account, creating one named after its gamertag. */
export async function customerForXbox(config: PayNowConfig, xbox: { xuid: string; gamertag: string }): Promise<string> {
  const store = `/stores/${encodeURIComponent(config.storeId)}/customers`;
  const found = record(await request(config, `${store}/lookup?xbox_xuid=${encodeURIComponent(xbox.xuid)}`));
  if (typeof found.id === "string" && found.id) return found.id;
  const created = record(await request(config, store, { method: "POST",
    body: { name: xbox.gamertag, xbox_xuid: xbox.xuid, minecraft_platform: "bedrock" } }));
  if (typeof created.id !== "string" || !created.id) throw new PayNowError("PayNow created no customer");
  return created.id;
}

/** Opens a one-item hosted checkout for a customer and returns its HTTPS address. */
export async function createCheckout(config: PayNowConfig, checkout: { customerId: string; productId: string; xuid: string; returnUrl: string; cancelUrl: string }): Promise<string> {
  const body = record(await request(config, `/stores/${encodeURIComponent(config.storeId)}/checkouts`, { method: "POST", body: {
    customer_id: checkout.customerId, lines: [{ product_id: checkout.productId, quantity: 1 }],
    return_url: checkout.returnUrl, cancel_url: checkout.cancelUrl, metadata: { xuid: checkout.xuid },
  } }));
  const url = text(body.url);
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") throw new PayNowError("PayNow returned no checkout address");
  return url;
}

/** Reads an order's current status, customer Xbox account and lines, or null when PayNow has no such order. */
export async function fetchOrder(config: PayNowConfig, id: string): Promise<PayNowOrder | null> {
  const body = await request(config, `/stores/${encodeURIComponent(config.storeId)}/orders/${encodeURIComponent(id)}`);
  if (body === null) return null;
  const raw = record(body);
  if (typeof raw.id !== "string" || typeof raw.status !== "string" || !Array.isArray(raw.lines)) throw new PayNowError("PayNow returned a malformed order");
  const xuid = text(record(raw.customer).xbox_xuid);
  return { id: raw.id, status: raw.status, xuid: /^[0-9]{1,20}$/.test(xuid) ? xuid : null,
    lines: raw.lines.map(record).filter(line => typeof line.product_id === "string")
      .map(line => ({ product_id: line.product_id as string, quantity: amount(line.quantity) ?? 0, gift: line.gift === true })) };
}

/**
 * Checks a webhook's `PayNow-Signature`: base64 HMAC-SHA256 of `<PayNow-Timestamp>.<raw body>` under the webhook secret,
 * with the millisecond timestamp no further than five minutes from `now`.
 */
export async function verifyWebhook(secret: string, timestamp: string | undefined, signature: string | undefined, body: string, now: number): Promise<boolean> {
  if (!timestamp || !/^[0-9]{1,16}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > WEBHOOK_TOLERANCE_MS) return false;
  const provided = signature ? decodeBase64(signature.trim(), false) : null;
  if (!provided) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, provided, encoder.encode(`${timestamp}.${body}`));
}

/** The order an ownership-relevant webhook event concerns, or null for events the shop ignores. */
export function webhookOrderId(value: unknown): string | null {
  const event = record(value), body = record(event.body);
  const id = event.event_type === "ON_ORDER_COMPLETED" ? body.id
    : ["ON_REFUND", "ON_CHARGEBACK", "ON_CHARGEBACK_CLOSED"].includes(text(event.event_type)) ? body.order_id : null;
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}
