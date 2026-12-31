import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { revalidateCatalog } from "../cosmetics";
import { count } from "../metrics";
import { CATALOGUE_KEY, listingKey, pageKey, type ListingSnapshot } from "./snapshots";
import { REVOCATIONS_KEY } from "./revocations";
import { hubFor } from "../routing";
import { downloadModAsset } from "../mod-assets";
import { MAX_COMPONENT_BYTES, readComponent } from "./component";
import { LISTING_SLUG, clip, fieldsOf, malformedText } from "./policy";
import { USERNAME_RULES, linkCode, normalizeLinkCode, randomToken, sha256Base64Url } from "./auth";
import { authorizeUrl, googleIdentity } from "./google";
import { MAX_RETURN_TO, OAUTH_STATE_MS, openSignIn, sealSignIn } from "./oauth-state";
import { SESSION_MS, SIGNED_OUT, anonymousResult, type Caller, type MarketCall, type MarketResult, type MediaFile } from "./store";
import { BodyLimitError, MAX_IMAGES, MAX_UPLOAD_BYTES, imageType, readLimited, sha256, storeComponentIcon } from "./uploads";
import { isMarketplaceUpdateQuery, selectUpdate } from "./updates";
import { OFFICIAL_SLUG } from "./official";

const SESSION_COOKIE = "cinnabar_session";
const OAUTH_COOKIE = "cinnabar_oauth";
/** Header carrying the Ed25519 signature of a signed public body, such as the revocation list. */
const SIGNATURE_HEADER = "X-Cinnabar-Signature";
const CSRF_HEADER = "X-Cinnabar-CSRF";
const MAX_JSON_BYTES = 64 * 1024;
export const SHA256 = /^[0-9a-f]{64}$/;
/** Keeps stored images inert even if a browser is tricked into rendering one as a document. */
export const IMAGE_CSP = "default-src 'none'; sandbox";
const REVALIDATE = "public, max-age=0, must-revalidate";

export type Ctx = Context<{ Bindings: Env }>;

/** The configured website origin, normalised, or null while the marketplace's web access is unconfigured. */
function siteOrigin(env: Env): string | null {
  try {
    return env.MARKETPLACE_ORIGIN ? new URL(env.MARKETPLACE_ORIGIN).origin : null;
  } catch {
    return null;
  }
}

/** The caller's session hash and CSRF header, read from the request. */
export async function caller(c: Ctx): Promise<Caller> {
  const token = getCookie(c, SESSION_COOKIE, "host");
  return { session: token ? await sha256Base64Url(token) : undefined, csrf: c.req.header(CSRF_HEADER) };
}

/** The store's answer to `request`; one that needs a session but carries none is answered here without calling the Hub. */
async function call(c: Ctx, request: MarketCall): Promise<MarketResult> {
  return (!request.session && anonymousResult(request.op)) || hubFor(c.env).marketplace(request);
}

/** Keeps staff and account responses out of shared caches. */
export function reply(c: Ctx, result: MarketResult, cache = "no-store"): Response {
  c.header("Cache-Control", cache);
  return result.status === 204 ? c.body(null, 204) : c.json(result.body as object, result.status as 200);
}

/** Answers with the store's result for `request` made as the signed-in caller. */
async function forward(c: Ctx, request: MarketCall): Promise<Response> {
  return reply(c, await call(c, { ...request, ...(await caller(c)) }));
}

/** Answers with `send`'s result for the signed-in caller; anyone else is refused before their body or the Hub is touched. */
export async function signedIn(c: Ctx, send: (who: Caller) => Promise<MarketResult>): Promise<Response> {
  const who = await caller(c);
  return reply(c, who.session ? await send(who) : SIGNED_OUT);
}

/** Like `signedIn`, adding the bounded JSON body; an oversized or malformed body is a 400 carrying `invalid`. */
export function signedInJson(c: Ctx, invalid: string, send: (who: Caller, body: unknown) => Promise<MarketResult>): Promise<Response> {
  return signedIn(c, async who => {
    const body = await readJson(c);
    return body === null ? { status: 400, body: { error: invalid } } : send(who, body);
  });
}

/** Like `forward`, for session-only operations that take a JSON body. */
function forwardJson(c: Ctx, invalid: string, request: (body: unknown) => MarketCall): Promise<Response> {
  return signedInJson(c, invalid, (who, body) => call(c, { ...request(body), ...who }));
}

/** Whether the store lets anyone download the public file `request` names. */
async function publicFile(c: Ctx, request: MarketCall): Promise<boolean> {
  return ((await call(c, request)).body as { allowed: boolean }).allowed;
}

/** Streams a stored object with `headers`, or Hono's 404 when it's missing. */
export async function stream(c: Ctx, key: string, headers: Record<string, string>): Promise<Response> {
  const object = await c.env.MOD_FILES.get(key);
  return object ? c.body(object.body, 200, headers) : c.notFound();
}

/** Parses a small JSON body, or returns null when it's oversized or not JSON. */
export async function readJson(c: Ctx): Promise<unknown | null> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readLimited(c.req.raw, MAX_JSON_BYTES));
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const id = (value: string): number | null => (/^[0-9]{1,12}$/.test(value) ? Number(value) : null);
const callbackUrl = (c: Ctx) => new URL("/v1/auth/google/callback", c.req.url).toString();

/** Marketplace and web sign-in routes, mounted under `/v1`. */
export const marketplaceRoutes = new Hono<{ Bindings: Env }>();

/** Credentialed CORS for the configured website; anyone may read the public catalogue without credentials. */
export const cors = async (c: Ctx, next: () => Promise<void>) => {
  const origin = c.req.header("Origin");
  const site = siteOrigin(c.env);
  const trusted = !!origin && origin === site;
  if (c.req.method === "OPTIONS") {
    if (!trusted) return c.body(null, 403);
    return c.body(null, 204, {
      "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": `Content-Type, If-None-Match, ${CSRF_HEADER}`,
      "Access-Control-Max-Age": "600", Vary: "Origin",
    });
  }
  // Cookie-authenticated writes require the website Origin as well as the session's CSRF token.
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && !trusted && (origin || getCookie(c, SESSION_COOKIE, "host"))) {
    return c.json({ error: "Unknown origin." }, 403, { "Cache-Control": "no-store" });
  }
  await next();
  c.res.headers.append("Vary", "Origin");
  if (trusted) {
    c.res.headers.set("Access-Control-Allow-Origin", origin);
    c.res.headers.set("Access-Control-Allow-Credentials", "true");
  } else if (c.req.method === "GET" && /^\/v1\/(?:mods|profiles)/.test(c.req.path)) {
    c.res.headers.set("Access-Control-Allow-Origin", "*");
  }
  // Browsers hide custom headers cross-origin unless they are exposed, and the signature is needed to verify the body.
  const expose = [SIGNATURE_HEADER, "ETag", "Link"].filter(name => c.res.headers.has(name));
  if (expose.length) c.res.headers.set("Access-Control-Expose-Headers", expose.join(", "));
};
// Only marketplace paths, so the cached presence routes keep their own headers.
for (const path of ["/auth/*", "/me", "/me/*", "/mods", "/mods/*", "/submissions", "/staff/*"]) marketplaceRoutes.use(path, cors);

marketplaceRoutes.get("/auth/google/start", async (c) => {
  c.header("Cache-Control", "no-store");
  const site = siteOrigin(c.env);
  const secret = c.env.MARKETPLACE_SIGNING_KEY;
  if (!site || !c.env.GOOGLE_CLIENT_ID || c.env.GOOGLE_CLIENT_ID.startsWith("REPLACE_") || !c.env.GOOGLE_CLIENT_SECRET || !secret) return c.json({ error: "Sign-in isn't configured yet." }, 503);
  let returnTo = `${site}/mods/`;
  const requested = c.req.query("return_to");
  if (requested) {
    try {
      const url = new URL(requested);
      if (url.origin === site && url.toString().length <= MAX_RETURN_TO) returnTo = url.toString();
    } catch {
      // Fall back to the marketplace page.
    }
  }
  const state = randomToken();
  const verifier = randomToken();
  // The pending sign-in lives only in this browser's sealed cookie, which also binds it to this browser, so a link
  // can't sign someone into another person's account and anonymous starts never write to the Hub.
  setCookie(c, OAUTH_COOKIE, await sealSignIn(secret, { provider: "google", state, verifier, returnTo }, Date.now()),
    { prefix: "host", httpOnly: true, sameSite: "Lax", maxAge: OAUTH_STATE_MS / 1000 });
  return c.redirect(authorizeUrl(c.env.GOOGLE_CLIENT_ID, callbackUrl(c), state, await sha256Base64Url(verifier)), 302);
});

marketplaceRoutes.get("/auth/google/callback", async (c) => {
  c.header("Cache-Control", "no-store");
  const site = siteOrigin(c.env);
  const secret = c.env.MARKETPLACE_SIGNING_KEY;
  if (!site || !c.env.GOOGLE_CLIENT_ID || c.env.GOOGLE_CLIENT_ID.startsWith("REPLACE_") || !c.env.GOOGLE_CLIENT_SECRET || !secret) return c.json({ error: "Sign-in isn't configured yet." }, 503);
  const state = c.req.query("state") ?? "";
  const pending = await openSignIn(secret, getCookie(c, OAUTH_COOKIE, "host"), Date.now());
  // Clearing the cookie makes the pending sign-in single-use in this browser; Google redeems each code only once.
  deleteCookie(c, OAUTH_COOKIE, { prefix: "host" });
  const failed = () => c.redirect(`${site}/mods/?signin_error=failed`, 302);
  if (pending === "expired") return failed();
  if (!pending || pending.provider !== "google" || !state || state !== pending.state
    || !URL.canParse(pending.returnTo) || new URL(pending.returnTo).origin !== site) {
    return failed();
  }
  const { verifier, returnTo } = pending;
  const back = (error?: string) => {
    const url = new URL(returnTo);
    if (error) url.searchParams.set("signin_error", error);
    return c.redirect(url.toString(), 302);
  };
  const code = c.req.query("code");
  if (!code) return back(c.req.query("error") === "access_denied" ? "cancelled" : "failed");
  let identity;
  try {
    identity = await googleIdentity({
      clientId: c.env.GOOGLE_CLIENT_ID, clientSecret: c.env.GOOGLE_CLIENT_SECRET,
      redirectUri: callbackUrl(c), code, verifier,
    });
  } catch (error) {
    console.error("Google sign-in failed:", error instanceof Error ? error.message : "unknown error");
    return back("failed");
  }
  const token = randomToken();
  const signedIn = await call(c, { op: "signin", identity, newSession: await sha256Base64Url(token), newCsrf: randomToken(24) });
  if (signedIn.status !== 200) {
    console.error("Google sign-in was refused by the store:", signedIn.status);
    return back("failed");
  }
  setCookie(c, SESSION_COOKIE, token, { prefix: "host", httpOnly: true, sameSite: "Lax", maxAge: SESSION_MS / 1000 });
  return back();
});

marketplaceRoutes.post("/auth/signout", async (c) => {
  const result = await call(c, { op: "signout", ...(await caller(c)) });
  deleteCookie(c, SESSION_COOKIE, { prefix: "host" });
  return reply(c, result);
});

marketplaceRoutes.get("/me", (c) => forward(c, { op: "me" }));
marketplaceRoutes.post("/me/username", c => forwardJson(c, USERNAME_RULES, body => ({ op: "username", body })));
marketplaceRoutes.post("/me/xbox/link-code", async c => {
  const code = linkCode();
  const result = await call(c, { op: "link-code", ...(await caller(c)), codeHash: await sha256Base64Url(normalizeLinkCode(code)) });
  return reply(c, result.status === 200 ? { ...result, body: { code, expires_in: 600 } } : result);
});
marketplaceRoutes.post("/me/xbox/unlink", c => forward(c, { op: "unlink" }));
marketplaceRoutes.get("/me/mods", (c) => forward(c, { op: "mine" }));

/** An R2 metadata check retires stale edge entries globally, including writes still in flight at withdrawal. */
export async function snapshot(c: Ctx, key: string, head: R2Object) {
  const url = new URL(`/__snapshots/${key}`, c.req.url);
  url.searchParams.set("version", head.version);
  let edge: Cache | undefined;
  try {
    edge = await caches.open("cinnabar-api-v1");
    const cached = await edge.match(url.href);
    if (cached) return { response: cached, current: head };
  } catch { count(c.env.METRICS, "cache_failed"); }
  const object = await c.env.API_CACHE.get(key);
  if (!object || (head.key === CATALOGUE_KEY && object.customMetadata?.generation !== head.customMetadata?.generation)) {
    await object?.body.cancel();
    throw new Error("Marketplace snapshot changed during read.");
  }
  // A renewal can land between HEAD and GET. The signature, cache key and ETag must travel with the bytes.
  const current = head.key === key ? object : head;
  url.searchParams.set("version", current.version);
  const response = new Response(object.body, { headers: { "Content-Type": "application/json",
    "Cache-Control": key === REVOCATIONS_KEY ? "public, max-age=60" : "public, max-age=30" } });
  if (edge) c.executionCtx.waitUntil(edge.put(url.href, response.clone()).catch(() => count(c.env.METRICS, "cache_failed")));
  return { response, current };
}

/** A missing or inconsistent snapshot is never a reason to fan public requests back into the Hub. */
function unavailable(c: Ctx) {
  return c.json({ error: "Marketplace snapshot unavailable." }, 503, { "Cache-Control": "no-store", "Retry-After": "30" });
}

marketplaceRoutes.get("/mods", revalidateCatalog, async c => {
  const value = c.req.query("page") ?? "1";
  if (!/^[1-9][0-9]{0,8}$/.test(value)) return c.body(null, 400, { "Cache-Control": "no-store" });
  try {
    const head = await c.env.API_CACHE.head(CATALOGUE_KEY);
    if (!head) return unavailable(c);
    const page = Number(value), pages = Number(head.customMetadata?.pages);
    if (!Number.isSafeInteger(pages) || pages < 1 || !head.customMetadata?.generation) return unavailable(c);
    const revision = c.req.query("revision");
    if (revision && revision !== head.version) return c.json({ error: "Catalogue changed. Restart at page one." }, 409, { "Cache-Control": "no-store" });
    if (page > pages) return c.body(null, 404, { "Cache-Control": "no-store" });
    const { response } = await snapshot(c, pageKey(page, head.customMetadata.slot), head);
    if (page < pages) c.header("Link", `</v1/mods?page=${page + 1}&revision=${head.version}>; rel="next"`);
    return c.body(response.body!, 200, { "Content-Type": "application/json", "Cache-Control": REVALIDATE, ETag: `"${head.version}-${page}"` });
  } catch { return unavailable(c); }
});

marketplaceRoutes.get("/mods/revocations", revalidateCatalog, async c => {
  try {
    const head = await c.env.API_CACHE.head(REVOCATIONS_KEY);
    if (!head) return unavailable(c);
    const { response, current } = await snapshot(c, REVOCATIONS_KEY, head);
    const metadata = current.customMetadata;
    if (!metadata?.signature || !(Number(metadata.expires) > Date.now())) {
      await response.body?.cancel();
      return unavailable(c);
    }
    return c.body(response.body!, 200, { "Content-Type": "application/json", "Cache-Control": REVALIDATE,
      ETag: current.httpEtag, [SIGNATURE_HEADER]: metadata.signature });
  } catch { return unavailable(c); }
});

marketplaceRoutes.get("/mods/assets/:sha256", async (c) => {
  const hash = c.req.param("sha256");
  if (SHA256.test(hash)) {
    const size = await hubFor(c.env).officialModAssetSize(hash);
    if (size !== null) {
      const response = await downloadModAsset(hash, size, c.env.MOD_ASSETS);
      response.headers.set("Cache-Control", "no-store");
      return response;
    }
  }
  const object = SHA256.test(hash) && await publicFile(c, { op: "asset", sha256: hash }) ? await c.env.MOD_FILES.get(`mods/${hash}`) : null;
  if (!object) return c.json({ error: "Not found." }, 404);
  return c.body(object.body, 200, { "Content-Type": "application/wasm", "Cache-Control": "no-store", ETag: `"${hash}"`,
    "X-Content-Type-Options": "nosniff", "Content-Disposition": "attachment" });
});
marketplaceRoutes.get("/mods/media/:sha256", async c => {
  const hash = c.req.param("sha256");
  const object = SHA256.test(hash) && await publicFile(c, { op: "media", sha256: hash }) ? await c.env.MOD_FILES.get(`media/${hash}`) : null;
  if (!object) return c.notFound();
  return c.body(object.body, 200, { "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": IMAGE_CSP });
});
/** Cache only the public projection. Installed digests and supported revisions never enter a shared cache key. */
async function listing(c: Ctx, slug: string) {
  if (!LISTING_SLUG.test(slug)) return null;
  const key = listingKey(slug), head = await c.env.API_CACHE.head(key);
  if (!head) {
    if (!await c.env.API_CACHE.head(CATALOGUE_KEY)) throw new Error("Marketplace catalogue unavailable.");
    return null;
  }
  const { response, current } = await snapshot(c, key, head);
  return { ...await response.json<ListingSnapshot>(), etag: current.httpEtag };
}

marketplaceRoutes.get("/mods/:slug", revalidateCatalog, async c => {
  try {
    const data = await listing(c, c.req.param("slug"));
    if (!data?.detail) return c.json({ error: "No public mod with that name." }, 404, { "Cache-Control": "no-store" });
    return c.json(data.detail, 200, { "Cache-Control": REVALIDATE, ETag: data.etag });
  } catch { return unavailable(c); }
});
marketplaceRoutes.get("/mods/:slug/releases/:version/:sha256", async c => {
  const hash = c.req.param("sha256");
  return SHA256.test(hash) ? reply(c, await call(c, { op: "release", slug: c.req.param("slug"), version: c.req.param("version"), sha256: hash })) : c.notFound();
});
marketplaceRoutes.get("/mods/:slug/update", revalidateCatalog, async c => {
  c.header("Cache-Control", "no-store");
  const query = { api_revisions: c.req.query("api_revisions") ?? "", host_revision: c.req.query("host_revision") ?? "",
    current_version: c.req.query("current_version") ?? "", current_sha256: c.req.query("current_sha256") ?? "" };
  if (!isMarketplaceUpdateQuery(query)) return c.body(null, 400);
  try {
    const data = await listing(c, c.req.param("slug"));
    if (!data) return c.json({ error: "No such mod." }, 404);
    const release = selectUpdate(data.updates, query);
    if (!release) return c.body(null, 204);
    return c.json({ release }, 200, { "Cache-Control": REVALIDATE, ETag: `"${release.signature}"` });
  } catch { return unavailable(c); }
});

marketplaceRoutes.post("/mods/:slug/send", (c) => forward(c, { op: "send", slug: c.req.param("slug") }));
marketplaceRoutes.post("/mods/:slug/remove", (c) =>
  forwardJson(c, "Send the library selection as JSON.", (body) => ({ op: "remove", slug: c.req.param("slug"), body })));
marketplaceRoutes.post("/mods/:slug/reports", (c) =>
  forwardJson(c, "Send the report as JSON.", (body) => ({ op: "report", slug: c.req.param("slug"), body })));

/** A multipart upload: `listing` (JSON listing fields) and `file` (the `.wasm` component). */
marketplaceRoutes.post("/submissions", async (c) => {
  const who = await caller(c);
  const authenticated = await call(c, { op: "upload-auth", ...who });
  if (authenticated.status !== 200) return reply(c, authenticated);
  let form: FormData;
  try {
    const bytes = await readLimited(c.req.raw, MAX_UPLOAD_BYTES);
    form = await new Response(bytes, { headers: { "Content-Type": c.req.header("Content-Type") ?? "" } }).formData();
  } catch (error) {
    if (error instanceof BodyLimitError) return c.json({ error: error.message }, 413);
    return c.json({ error: "Send the listing and file as a form." }, 400);
  }
  if (form.getAll("listing").length !== 1 || form.getAll("file").length !== 1) return c.json({ error: "Supply one listing and one component." }, 422);
  let listing: unknown;
  try {
    listing = JSON.parse(String(form.get("listing") ?? ""));
  } catch {
    return c.json({ error: "Send the listing as JSON." }, 400);
  }
  const checked = await call(c, { op: "precheck", body: listing, ...who });
  if (checked.status !== 200) return reply(c, checked);
  const file = form.get("file");
  if (!(file instanceof File)) return c.json({ error: "Choose your mod's .wasm file.", fields: { file: "Choose a file." } }, 422);
  if (file.size > MAX_COMPONENT_BYTES) return c.json({ error: "The file is over 16 MiB." }, 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  let declarations: ReturnType<typeof readComponent>;
  try {
    declarations = readComponent(bytes);
    if (declarations.version && declarations.version !== (listing as { version?: string }).version) {
      throw new Error("The component version must match the release version.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "This file can't be read.";
    return c.json({ error: message, fields: { file: message } }, 422);
  }
  const images = form.getAll("images");
  if (images.length > MAX_IMAGES) return c.json({ error: "Upload at most four images." }, 422);
  const metadata = form.getAll("image_metadata");
  let imageMetadata: { caption: string; alt: string }[] = [];
  if (metadata.length) {
    try {
      if (metadata.length !== 1 || typeof metadata[0] !== "string" || metadata[0].length > 8192) throw new Error();
      const raw: unknown = JSON.parse(metadata[0]);
      if (!Array.isArray(raw) || raw.length !== images.length) throw new Error();
      imageMetadata = raw.map(item => {
        if (!item || typeof item.caption !== "string" || item.caption.length > 160 || typeof item.alt !== "string" || item.alt.length > 300
          || malformedText(item.caption, item.alt)) throw new Error();
        return { caption: item.caption, alt: item.alt };
      });
    } catch { return c.json({ error: "Supply one caption and alt text per image, within their limits.", fields: { images: "Invalid image metadata." } }, 422); }
  }
  const media: { file: MediaFile; data: Uint8Array }[] = [];
  try {
    for (const [i, image] of images.entries()) {
      if (!(image instanceof File)) throw new Error("Choose an image file.");
      const data = new Uint8Array(await image.arrayBuffer());
      const type = imageType(data);
      const details = imageMetadata[i];
      media.push({ data, file: { sha256: await sha256(data), bytes: data.length, type,
        caption: details?.caption ?? clip(image.name.toWellFormed(), 160), alt: details?.alt ?? "" } });
    }
  } catch (error) { return c.json({ error: error instanceof Error ? error.message : "Invalid image." }, 422); }
  const hash = await sha256(bytes);
  for (const { file, data } of media) await c.env.MOD_FILES.put(`media/${file.sha256}`, data, { httpMetadata: { contentType: file.type } });
  const icon = await storeComponentIcon(c.env.MOD_FILES, declarations.icon);
  await c.env.MOD_FILES.put(`mods/${hash}`, bytes, { httpMetadata: { contentType: "application/wasm" } });
  return reply(c, await call(c, { op: "submit", body: listing,
    file: { sha256: hash, bytes: bytes.byteLength, grants: declarations.grants, iconError: declarations.iconError,
      media: [...media.map(m => m.file), ...(icon ? [icon] : [])] }, ...who }));
});

for (const op of ["queue", "reports", "people", "roles", "audit"] as const) marketplaceRoutes.get(`/staff/${op}`, (c) => forward(c, { op }));

marketplaceRoutes.get("/staff/roles/audit", (c) => forward(c, { op: "role-audit" }));
marketplaceRoutes.post("/staff/roles", c => forwardJson(c, INVALID_REQUEST, body =>
  ({ op: fieldsOf(body).kind === "partner" ? "partner" : "contributor", body })));

marketplaceRoutes.get("/staff/versions/:id", async (c) => {
  const versionId = id(c.req.param("id"));
  if (versionId === null) return c.json({ error: "No such version." }, 404);
  return forward(c, { op: "version", id: versionId });
});

marketplaceRoutes.get("/staff/versions/:id/file", async (c) => {
  const versionId = id(c.req.param("id"));
  if (versionId === null) return reply(c, { status: 404, body: { error: "No such version." } });
  const version = await call(c, { op: "version", id: versionId, ...(await caller(c)) });
  if (version.status !== 200) return reply(c, version);
  const details = version.body as { slug: string; sha256: string; bytes: number; pulled: boolean; file_withdrawn?: boolean };
  if (details.slug === OFFICIAL_SLUG) {
    if (details.pulled || details.file_withdrawn) return c.notFound();
    const response = await downloadModAsset(details.sha256, details.bytes, c.env.MOD_ASSETS);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
  return stream(c, `mods/${(version.body as { sha256: string }).sha256}`, { "Content-Type": "application/wasm",
    "Cache-Control": "private, no-store", "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff" });
});

marketplaceRoutes.get("/me/mods/:id/media/:sha256", async c => {
  c.header("Cache-Control", "private, no-store");
  const target = id(c.req.param("id"));
  const hash = c.req.param("sha256");
  if (target === null || !SHA256.test(hash)) return c.notFound();
  const result = await call(c, { op: "private-media", id: target, sha256: hash, ...(await caller(c)) });
  if (result.status !== 200) return reply(c, result);
  const { key, type } = result.body as { key: string; type: string };
  return stream(c, key, { "Content-Type": type, "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": IMAGE_CSP });
});

const INVALID_REQUEST = "Send the request as JSON.";
for (const [path, op] of [["/staff/versions/:id/decision", "decide"], ["/staff/versions/:id/pull", "pull"],
  ["/staff/reports/:id/resolve", "resolve"]] as const) {
  marketplaceRoutes.post(path, (c) => {
    const target = id(c.req.param("id"));
    if (target === null) return c.json({ error: "Not found." }, 404);
    return forwardJson(c, INVALID_REQUEST, (body) => ({ op, id: target, body }));
  });
}
marketplaceRoutes.post("/staff/mods/:slug/hide", (c) =>
  forwardJson(c, INVALID_REQUEST, (body) => ({ op: "hide", slug: c.req.param("slug"), body })));
for (const op of ["role", "suspend"] as const) {
  marketplaceRoutes.post(`/staff/people/${op}`, (c) => forwardJson(c, INVALID_REQUEST, (body) => ({ op, body })));
}
