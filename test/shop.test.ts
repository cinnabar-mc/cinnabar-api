import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog } from "../src/cosmetics";
import { CATALOG_KEY, loadCatalog } from "../src/catalog-store";
import { PAYNOW_API, paynowConfig, verifyWebhook, WEBHOOK_TOLERANCE_MS } from "../src/paynow";
import { ShopOrders } from "../src/shop-orders";
import { productItems, shopRoutes } from "../src/shop";
import { hub, installFakeIssuer, login, type Client } from "./helpers";

const SITE = "https://site.test";
const STORE = `${PAYNOW_API}/stores/${env.PAYNOW_STORE_ID}`;
const crown = { ...catalog.items[0]!, id: "fixture:shop_crown", free: false };
const cape = { ...catalog.items[0]!, id: "fixture:shop_cape", free: false };
const release = { ...catalog, version: catalog.version + 1, items: [...catalog.items, crown, cape] };
const details = (item: typeof crown) => ({ id: item.id, display_name: item.display_name, slot: item.slot, tags: item.tags });
const sockets: Client[] = [];
let serial = 0;

interface FakeProduct { id: string; name: string; price: number; currency: string; metadata: Record<string, string>; hidden?: boolean }
interface FakeOrder { id: string; status: string; customer: { xbox_xuid: string | null }; lines: { product_id: string; quantity: number; gift?: boolean }[] }
const paynow = {
  products: new Map<string, FakeProduct>(),
  customers: new Map<string, { id: string; name: string; xbox_xuid: string }>(),
  orders: new Map<string, FakeOrder>(),
  checkouts: [] as Record<string, unknown>[],
  requests: [] as { url: string; headers: Headers }[],
  down: false,
};

const api = (path: string, init?: RequestInit) => exports.default.fetch(`https://api.test/v1${path}`, { redirect: "manual", ...init });
const cookie = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0];
const profiles = new Map<string, object>();

/** Answers the PayNow storefront and management routes the shop uses from in-memory state. */
function fakePayNow(url: URL, init: RequestInit | undefined): Response {
  const headers = new Headers(init?.headers);
  paynow.requests.push({ url: url.toString(), headers });
  if (paynow.down) return new Response(null, { status: 500 });
  if (headers.get("Authorization") !== `APIKey ${env.PAYNOW_API_KEY}`) return new Response(null, { status: 401 });
  const path = url.pathname.slice("/v1".length);
  const storefront = (p: FakeProduct) => ({ ...p, description: "", pricing: { price_final: p.price, price_original: p.price + 100 } });
  if (path === "/store/products") return Response.json([...paynow.products.values()].map(storefront));
  let match = path.match(/^\/store\/products\/([^/]+)$/);
  if (match) { const p = paynow.products.get(match[1]!); return p ? Response.json(storefront(p)) : new Response(null, { status: 404 }); }
  const store = `/stores/${env.PAYNOW_STORE_ID}`;
  if (path === `${store}/customers/lookup`) {
    const found = [...paynow.customers.values()].find(c => c.xbox_xuid === url.searchParams.get("xbox_xuid"));
    return found ? Response.json(found) : new Response(null, { status: 404 });
  }
  if (path === `${store}/customers` && init?.method === "POST") {
    const body = JSON.parse(String(init.body));
    const customer = { id: `customer-${++serial}`, name: body.name, xbox_xuid: body.xbox_xuid };
    paynow.customers.set(customer.id, customer);
    return Response.json(customer);
  }
  if (path === `${store}/checkouts` && init?.method === "POST") {
    paynow.checkouts.push(JSON.parse(String(init.body)));
    return Response.json({ id: `checkout-${++serial}`, token: "token", url: `https://checkout.paynow.test/${serial}` });
  }
  match = path.match(new RegExp(`^${store}/products/([^/]+)$`));
  if (match) { const p = paynow.products.get(match[1]!); return p ? Response.json(p) : new Response(null, { status: 404 }); }
  match = path.match(new RegExp(`^${store}/orders/([^/]+)$`));
  if (match) { const o = paynow.orders.get(match[1]!); return o ? Response.json(o) : new Response(null, { status: 404 }); }
  return new Response(null, { status: 404 });
}

beforeAll(() => {
  installFakeIssuer();
  vi.spyOn(caches, "open").mockRejectedValue(new Error("Edge cache disabled for shop tests"));
  const previous = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === new URL(PAYNOW_API).origin) return fakePayNow(url, init);
    if (url.toString() === "https://oauth2.googleapis.com/token") {
      const code = new URLSearchParams(String(init?.body)).get("code")!;
      return Response.json({ access_token: code, token_type: "Bearer" });
    }
    if (url.toString() === "https://openidconnect.googleapis.com/v1/userinfo") {
      return Response.json(profiles.get(new Headers(init?.headers).get("Authorization")!.slice(7)) ?? {});
    }
    return previous(input, init);
  });
});
beforeEach(async () => {
  paynow.products.clear(); paynow.customers.clear(); paynow.orders.clear();
  paynow.checkouts.length = 0; paynow.requests.length = 0; paynow.down = false;
  paynow.products.set("crown", { id: "crown", name: "Shard Crown", price: 499, currency: "USD", metadata: { cinnabar_items: crown.id } });
  paynow.products.set("bundle", { id: "bundle", name: "Bundle", price: 899, currency: "usd", metadata: { cinnabar_items: `${crown.id}, ${cape.id}` } });
  paynow.products.set("free", { id: "free", name: "Free hat", price: 100, currency: "usd", metadata: { cinnabar_items: catalog.items[0]!.id } });
  paynow.products.set("rank", { id: "rank", name: "Server rank", price: 100, currency: "usd", metadata: {} });
  paynow.products.set("hidden", { id: "hidden", name: "Hidden", price: 100, currency: "usd", metadata: { cinnabar_items: cape.id }, hidden: true });
  await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify(release));
  await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
});
afterEach(async () => {
  await Promise.all(sockets.splice(0).map(c => (c.close(), c.closed)));
  await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
  await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
});

/** Signs in through mocked Google and returns a browser carrying the session cookie and CSRF token. */
async function browser() {
  const start = await api("/auth/google/start?return_to=" + encodeURIComponent(`${SITE}/store/`));
  const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
  const code = `shop-code-${++serial}`;
  profiles.set(code, { sub: `shop-${serial}`, email: `shop-${serial}@test.invalid`, email_verified: true });
  const callback = await api(`/auth/google/callback?state=${state}&code=${code}`, { headers: { Cookie: cookie(start, "__Host-cinnabar_oauth")! } });
  const session = cookie(callback, "__Host-cinnabar_session")!;
  const me = async () => (await api("/me", { headers: { Cookie: session, Origin: SITE } })).json() as Promise<{ csrf: string; owned_cosmetics: string[] }>;
  const { csrf } = await me();
  const checkout = (body: unknown) => api("/shop/checkout", { method: "POST", body: JSON.stringify(body),
    headers: { Cookie: session, Origin: SITE, "X-Cinnabar-CSRF": csrf, "Content-Type": "application/json" } });
  return { session, csrf, me, checkout };
}

/** Signs in a game client for `xuid` and links it to the browser's account. */
async function linkXbox(b: Awaited<ReturnType<typeof browser>>, xuid: string): Promise<Client> {
  const { code } = await (await api("/me/xbox/link-code", { method: "POST",
    headers: { Cookie: b.session, Origin: SITE, "X-Cinnabar-CSRF": b.csrf } })).json() as { code: string };
  const { client } = await login({ xuid, xname: "Shop Gamertag" });
  sockets.push(client);
  client.send({ type: "account_link", code });
  expect(await client.next()).toMatchObject({ type: "account_link_result", ok: true });
  expect(await client.next()).toMatchObject({ type: "mod_library" });
  return client;
}

/** Delivers a webhook event signed with the configured secret, or with `secret` when given. */
async function webhook(event: object, { secret = "test-paynow-order-secret", at = Date.now() } = {}): Promise<Response> {
  const body = JSON.stringify(event);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${at}.${body}`)));
  return api("/shop/paynow/webhook", { method: "POST", body,
    headers: { "Content-Type": "application/json", "PayNow-Timestamp": String(at), "PayNow-Signature": btoa(String.fromCharCode(...mac)) } });
}

describe("product mapping", () => {
  it("accepts only products whose every listed item is restricted in the catalog", () => {
    expect(productItems({ cinnabar_items: ` ${crown.id},${cape.id},${crown.id} ` }, release)).toEqual([crown.id, cape.id]);
    expect(productItems({ cinnabar_items: `${crown.id},${catalog.items[0]!.id}` }, release)).toBeNull();
    expect(productItems({ cinnabar_items: "fixture:missing" }, release)).toBeNull();
    expect(productItems({ cinnabar_items: " , " }, release)).toBeNull();
    expect(productItems({}, release)).toBeNull();
  });

  it("lists visible cosmetic products with their sale and original prices", async () => {
    const response = await api("/shop/products", { headers: { "CF-Connecting-IP": "203.0.113.9" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ products: [
      { id: "crown", name: "Shard Crown", description: "", image_url: null, price: 499, original_price: 599, currency: "usd", items: [details(crown)] },
      { id: "bundle", name: "Bundle", description: "", image_url: null, price: 899, original_price: 999, currency: "usd", items: [details(crown), details(cape)] },
    ] });
    const storefront = paynow.requests.find(r => r.url === `${PAYNOW_API}/store/products`)!;
    expect(storefront.headers.get("x-paynow-store-id")).toBe(env.PAYNOW_STORE_ID);
    expect(storefront.headers.get("x-paynow-customer-ip")).toBe("203.0.113.9");
  });

  it("stays closed without PayNow configuration and reports an unreachable PayNow", async () => {
    for (const key of ["PAYNOW_STORE_ID", "PAYNOW_API_KEY"]) {
      expect(paynowConfig({ ...env, [key]: "" })).toBeNull();
      const closed = await shopRoutes.request("https://api.test/shop/products", undefined, { ...env, [key]: "" });
      expect(closed.status, key).toBe(503);
    }
    paynow.down = true;
    expect((await api("/shop/products")).status).toBe(502);
  });
});

describe("checkout", () => {
  it("requires a session, CSRF and a linked Xbox account", async () => {
    expect((await api("/shop/checkout", { method: "POST", body: JSON.stringify({ product_id: "crown" }), headers: { Origin: SITE } })).status).toBe(401);
    const b = await browser();
    const forged = await api("/shop/checkout", { method: "POST", body: JSON.stringify({ product_id: "crown" }),
      headers: { Cookie: b.session, Origin: SITE, "X-Cinnabar-CSRF": "wrong" } });
    expect(forged.status).toBe(403);
    const foreign = await api("/shop/checkout", { method: "POST", body: JSON.stringify({ product_id: "crown" }),
      headers: { Cookie: b.session, Origin: "https://evil.test", "X-Cinnabar-CSRF": b.csrf } });
    expect(foreign.status).toBe(403);
    const unlinked = await b.checkout({ product_id: "crown" });
    expect(unlinked.status).toBe(409);
    expect(await unlinked.json()).toEqual({ error: "Link your Xbox account in Cinnabar first." });
    expect(paynow.checkouts).toHaveLength(0);
  });

  it("opens a checkout for the linked Xbox account and reuses its PayNow customer", async () => {
    const b = await browser();
    await linkXbox(b, "2535400000070001");
    for (const product of ["crown", "bundle"]) {
      const response = await b.checkout({ product_id: product });
      expect(response.status, product).toBe(200);
      expect((await response.json() as { url: string }).url).toMatch(/^https:\/\/checkout\.paynow\.test\//);
    }
    expect([...paynow.customers.values()]).toEqual([{ id: expect.any(String), name: "Shop Gamertag", xbox_xuid: "2535400000070001" }]);
    const customer = [...paynow.customers.keys()][0];
    expect(paynow.checkouts[0]).toEqual({ customer_id: customer, lines: [{ product_id: "crown", quantity: 1 }],
      return_url: `${SITE}/store/?checkout=complete`, cancel_url: `${SITE}/store/?checkout=cancelled`, metadata: { xuid: "2535400000070001" } });
    expect(paynow.checkouts[1]).toMatchObject({ customer_id: customer, lines: [{ product_id: "bundle", quantity: 1 }] });
  });

  it("refuses unknown, unmapped, hidden and fully owned products", async () => {
    const b = await browser();
    await linkXbox(b, "2535400000070002");
    for (const product_id of ["missing", "rank", "free", "hidden", "../orders/1", 7]) {
      expect((await b.checkout({ product_id })).status, String(product_id)).toBe(404);
    }
    expect((await b.checkout("not an object")).status).toBe(404);
    await hub().setCosmeticEntitlements("2535400000070002", [crown.id], true);
    expect((await b.checkout({ product_id: "crown" })).status).toBe(409);
    expect((await b.checkout({ product_id: "bundle" })).status).toBe(200);
  });
});

describe("webhook delivery", () => {
  it("verifies the base64 HMAC-SHA256 of the timestamp and body within five minutes", async () => {
    const now = 1_800_000_000_000, body = '{"event_type":"ON_ORDER_COMPLETED"}';
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sign = async (at: number, text = body) => btoa(String.fromCharCode(...new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${at}.${text}`)))));
    expect(await verifyWebhook("secret", String(now), await sign(now), body, now)).toBe(true);
    expect(await verifyWebhook("secret", String(now), await sign(now), body, now + WEBHOOK_TOLERANCE_MS)).toBe(true);
    expect(await verifyWebhook("secret", String(now), await sign(now), body, now + WEBHOOK_TOLERANCE_MS + 1)).toBe(false);
    expect(await verifyWebhook("other", String(now), await sign(now), body, now)).toBe(false);
    expect(await verifyWebhook("secret", String(now), await sign(now, "{}"), body, now)).toBe(false);
    expect(await verifyWebhook("secret", String(now + 1), await sign(now), body, now)).toBe(false);
    expect(await verifyWebhook("secret", String(now), "not base64!", body, now)).toBe(false);
    expect(await verifyWebhook("secret", undefined, await sign(now), body, now)).toBe(false);
  });

  it("grants a completed order once, revokes it on refund and restores it when a chargeback is reversed", async () => {
    const b = await browser();
    const game = await linkXbox(b, "2535400000070003");
    paynow.orders.set("order-1", { id: "order-1", status: "completed", customer: { xbox_xuid: "2535400000070003" },
      lines: [{ product_id: "bundle", quantity: 1 }] });
    expect((await webhook({ event_type: "ON_ORDER_COMPLETED", event_id: "e1", body: { id: "order-1" } })).status).toBe(204);
    expect(await game.next()).toEqual({ type: "cosmetic_ownership", owned_cosmetics: [cape.id, crown.id] });
    expect((await b.me()).owned_cosmetics).toEqual([cape.id, crown.id]);
    expect((await webhook({ event_type: "ON_ORDER_COMPLETED", event_id: "e1", body: { id: "order-1" } })).status).toBe(204);

    paynow.orders.set("order-2", { id: "order-2", status: "completed", customer: { xbox_xuid: "2535400000070003" },
      lines: [{ product_id: "crown", quantity: 1 }] });
    expect((await webhook({ event_type: "ON_ORDER_COMPLETED", event_id: "e2", body: { id: "order-2" } })).status).toBe(204);
    expect(await game.next()).toEqual({ type: "cosmetic_ownership", owned_cosmetics: [cape.id, crown.id] });

    paynow.orders.get("order-1")!.status = "refunded";
    const refund = { event_type: "ON_REFUND", event_id: "e3", body: { id: "refund-1", order_id: "order-1" } };
    expect((await webhook(refund, { secret: "test-paynow-refund-secret" })).status).toBe(204);
    expect(await game.next()).toEqual({ type: "cosmetic_ownership", owned_cosmetics: [crown.id] });

    paynow.orders.get("order-1")!.status = "completed";
    expect((await webhook({ event_type: "ON_CHARGEBACK_CLOSED", event_id: "e4", body: { id: "payment-1", order_id: "order-1" } })).status).toBe(204);
    expect(await game.next()).toEqual({ type: "cosmetic_ownership", owned_cosmetics: [cape.id, crown.id] });
    expect((await b.me()).owned_cosmetics).toEqual([cape.id, crown.id]);
  });

  it("rejects unsigned, stale and oversized deliveries and ignores events it can't deliver", async () => {
    paynow.orders.set("order-3", { id: "order-3", status: "completed", customer: { xbox_xuid: "2535400000070004" },
      lines: [{ product_id: "crown", quantity: 1 }] });
    const event = { event_type: "ON_ORDER_COMPLETED", event_id: "e5", body: { id: "order-3" } };
    expect((await webhook(event, { secret: "forged" })).status).toBe(401);
    expect((await webhook(event, { at: Date.now() - WEBHOOK_TOLERANCE_MS - 60_000 })).status).toBe(401);
    expect((await api("/shop/paynow/webhook", { method: "POST", body: "x".repeat(300 * 1024) })).status).toBe(413);
    expect(paynow.requests).toHaveLength(0);
    expect((await webhook({ event_type: "ON_PAYMENT_FAILED", body: { id: "order-3" } })).status).toBe(204);
    paynow.orders.set("order-4", { id: "order-4", status: "completed", customer: { xbox_xuid: null }, lines: [{ product_id: "crown", quantity: 1 }] });
    paynow.orders.set("order-5", { id: "order-5", status: "completed", customer: { xbox_xuid: "2535400000070004" },
      lines: [{ product_id: "crown", quantity: 1, gift: true }, { product_id: "rank", quantity: 1 }] });
    for (const id of ["order-4", "order-5", "missing"]) {
      expect((await webhook({ event_type: "ON_ORDER_COMPLETED", body: { id } })).status, id).toBe(204);
    }
    expect(await hub().setCosmeticEntitlements("2535400000070004", [cape.id], false)).toEqual([]);
    paynow.down = true;
    expect((await webhook(event)).status).toBe(502);
    paynow.down = false;
    expect((await webhook(event)).status).toBe(204);
    expect(await hub().setCosmeticEntitlements("2535400000070004", [cape.id], false)).toEqual([crown.id]);
  });
});

describe("order ledger", () => {
  it("revokes only items no other delivered order of the account still covers", async () => {
    await runInDurableObject(hub(), (_instance, state) => {
      const orders = new ShopOrders(state.storage.sql);
      const owned = () => state.storage.sql.exec<{ item_id: string }>(
        "SELECT item_id FROM cosmetic_entitlements WHERE xuid = '42' ORDER BY item_id").toArray().map(r => r.item_id);
      expect(orders.deliver("a", "42", ["x", "y"], 1)).toBe(true);
      expect(orders.deliver("a", "42", ["x", "y"], 2)).toBe(false);
      expect(orders.deliver("b", "42", ["y"], 3)).toBe(true);
      expect(orders.withdraw("a", 4)).toBe("42");
      expect(owned()).toEqual(["y"]);
      expect(orders.withdraw("a", 5)).toBeNull();
      expect(orders.withdraw("unknown", 5)).toBeNull();
      expect(orders.withdraw("b", 6)).toBe("42");
      expect(owned()).toEqual([]);
      expect(orders.deliver("a", "42", ["x", "y"], 7)).toBe(true);
      expect(owned()).toEqual(["x", "y"]);
    });
  });
});
