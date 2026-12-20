import { Hono, type Context } from "hono";
import schema from "../schema/v1.json";
import { loadCatalog, type Catalog } from "./catalog-store";
import { call, caller, cors, siteOrigin } from "./marketplace/routes";
import { BodyLimitError, readLimited } from "./marketplace/uploads";
import {
  createCheckout, customerForXbox, fetchOrder, paynowConfig, productMetadata, storefrontProduct, storefrontProducts,
  verifyWebhook, webhookOrderId, type PayNowConfig, type PayNowProduct, type Shopper,
} from "./paynow";
import { hubFor } from "./routing";

/** The PayNow product metadata key listing the catalog items a product delivers, comma-separated. */
export const ITEMS_METADATA_KEY = "cinnabar_items";
const MAX_WEBHOOK_BYTES = 256 * 1024;
const PRODUCT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const itemIdPattern = new RegExp(schema.$defs.CosmeticItemId.pattern);
const STORE_CLOSED = "The store isn't open yet.";
const STORE_UNAVAILABLE = "The store can't be reached right now. Try again in a minute.";

type Ctx = Context<{ Bindings: Env }>;

/** The restricted catalog items a product delivers, or null unless it lists at least one and every listed ID is one. */
export function productItems(metadata: Record<string, string>, catalog: Catalog): string[] | null {
  const ids = [...new Set((metadata[ITEMS_METADATA_KEY] ?? "").split(",").map((id) => id.trim()).filter(Boolean))];
  const restricted = new Set(catalog.items.filter((item) => !item.free).map((item) => item.id));
  return ids.length && ids.every((id) => itemIdPattern.test(id) && restricted.has(id)) ? ids : null;
}

/** A product as the website shows it, or null when it isn't a visible cosmetic offer. */
function offer(product: PayNowProduct | null, catalog: Catalog) {
  const items = product && !product.hidden ? productItems(product.metadata, catalog) : null;
  if (!product || !items) return null;
  const { id, name, description, image_url, price, original_price, currency } = product;
  const details = new Map(catalog.items.map((item) => [item.id, item]));
  return { id, name, description, image_url, price, original_price, currency, items: items.map((itemId) => {
    const { display_name, slot, tags } = details.get(itemId)!;
    return { id: itemId, display_name, slot, tags };
  }) };
}

/** The visitor PayNow prices a storefront request for. */
function shopper(c: Ctx): Shopper {
  const country = (c.req.raw as Request<unknown, IncomingRequestCfProperties>).cf?.country;
  return { ip: c.req.header("CF-Connecting-IP") ?? "", country: typeof country === "string" ? country : undefined };
}

/** Answers 503 while the shop is unconfigured, or runs `handler` with its PayNow configuration, mapping PayNow failures to 502. */
async function withStore(c: Ctx, handler: (config: PayNowConfig) => Promise<Response>): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const config = paynowConfig(c.env);
  if (!config) return c.json({ error: STORE_CLOSED }, 503);
  try {
    return await handler(config);
  } catch (error) {
    console.error("PayNow request failed:", error instanceof Error ? error.message : "unknown error");
    return c.json({ error: STORE_UNAVAILABLE }, 502);
  }
}

/** Cosmetic shop routes, mounted under `/v1`. */
export const shopRoutes = new Hono<{ Bindings: Env }>();
for (const path of ["/shop/products", "/shop/checkout"]) shopRoutes.use(path, cors);

shopRoutes.get("/shop/products", (c) => withStore(c, async (config) => {
  const [catalog, products] = await Promise.all([loadCatalog(c.env.COSMETIC_ASSETS), storefrontProducts(config, shopper(c))]);
  return c.json({ products: products.map((product) => offer(product, catalog)).filter(Boolean) });
}));

shopRoutes.post("/shop/checkout", (c) => withStore(c, async (config) => {
  const site = siteOrigin(c.env);
  if (!site) return c.json({ error: STORE_CLOSED }, 503);
  let productId: unknown;
  try {
    productId = (JSON.parse(new TextDecoder().decode(await readLimited(c.req.raw, 1024))) as { product_id?: unknown }).product_id;
  } catch {
    return c.json({ error: "Send the product as JSON." }, 400);
  }
  if (typeof productId !== "string" || !PRODUCT_ID.test(productId)) return c.json({ error: "No such product." }, 404);
  const buyer = await call(c, { op: "buyer", ...(await caller(c)) });
  if (buyer.status !== 200) return c.json(buyer.body as object, buyer.status as 401);
  const { xbox, owned_cosmetics: owned } = buyer.body as { xbox: { xuid: string; gamertag: string }; owned_cosmetics: string[] };
  const catalog = await loadCatalog(c.env.COSMETIC_ASSETS);
  const product = offer(await storefrontProduct(config, productId, shopper(c)), catalog);
  if (!product) return c.json({ error: "No such product." }, 404);
  if (product.items.every((item) => owned.includes(item.id))) return c.json({ error: "You already own this." }, 409);
  const url = await createCheckout(config, {
    customerId: await customerForXbox(config, xbox), productId, xuid: xbox.xuid,
    returnUrl: `${site}/store/?checkout=complete`, cancelUrl: `${site}/store/?checkout=cancelled`,
  });
  return c.json({ url });
}));

/**
 * PayNow webhook. PayNow signs each event subscription with its own secret, so a delivery may match any configured one.
 * Each verified order, refund or chargeback event rereads the order from PayNow and applies its current
 * status, so redelivered or reordered events converge on the same ownership.
 */
shopRoutes.post("/shop/paynow/webhook", async (c) => {
  const secrets = (c.env.PAYNOW_WEBHOOK_SECRETS ?? "").split(",").map((secret) => secret.trim()).filter(Boolean);
  if (!secrets.length || !paynowConfig(c.env)) return c.body(null, 503);
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readLimited(c.req.raw, MAX_WEBHOOK_BYTES));
  } catch (error) {
    return c.body(null, error instanceof BodyLimitError ? 413 : 400);
  }
  const timestamp = c.req.header("PayNow-Timestamp"), signature = c.req.header("PayNow-Signature"), now = Date.now();
  const verified = await Promise.all(secrets.map((secret) => verifyWebhook(secret, timestamp, signature, body, now)));
  if (!verified.includes(true)) return c.body(null, 401);
  let event: unknown;
  try { event = JSON.parse(body); } catch { return c.body(null, 400); }
  const orderId = webhookOrderId(event);
  if (!orderId) return c.body(null, 204);
  return withStore(c, async (config) => {
    const order = await fetchOrder(config, orderId);
    if (!order || !order.xuid) {
      console.error("PayNow order has no Xbox account to deliver to:", orderId);
      return c.body(null, 204);
    }
    if (order.status === "completed") {
      const catalog = await loadCatalog(c.env.COSMETIC_ASSETS);
      const items: string[] = [];
      for (const productId of new Set(order.lines.filter((line) => line.quantity > 0 && !line.gift).map((line) => line.product_id))) {
        const metadata = await productMetadata(config, productId);
        items.push(...(metadata ? productItems(metadata, catalog) ?? [] : []));
      }
      if (items.length) await hubFor(c.env).applyShopOrder(order.id, order.xuid, items, true);
    } else if (order.status === "refunded" || order.status === "chargeback") {
      await hubFor(c.env).applyShopOrder(order.id, order.xuid, [], false);
    }
    return c.body(null, 204);
  });
});
