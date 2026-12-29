import { Hono, type Context } from "hono";
import { revalidateCatalog } from "../cosmetics";
import { imageKey, snapshotKey, type EditorialCall, type Feed } from "../editorial";
import { caller, readJson, reply } from "../marketplace/routes";
import { MAX_IMAGE_BYTES, readLimited } from "../marketplace/uploads";
import { publicCache } from "../public-cache";
import { hubFor } from "../routing";

export const editorialRoutes = new Hono<{ Bindings: Env }>();
type Ctx = Context<{ Bindings: Env }>;

/** A fresh installation has a valid empty feed even before its first cron tick. */
async function readFeed(bucket: R2Bucket, feed: Feed): Promise<Response> {
  const object = await bucket.get(snapshotKey(feed));
  const empty = feed === "news" ? { items: [] } : { revision: 0, servers: [], placements: [], popular: [] };
  return new Response(object?.body ?? JSON.stringify(empty), { headers: {
    "Content-Type": "application/json", ETag: object?.httpEtag ?? '"empty-v1"',
    "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "ETag",
  } });
}

for (const feed of ["servers", "news"] as const) {
  editorialRoutes.get(`/${feed}`, revalidateCatalog, publicCache("public, max-age=60"), async c => {
    try { return await readFeed(c.env.API_CACHE, feed); }
    catch { return c.json({ error: "Feed unavailable." }, 503, { "Retry-After": "60" }); }
  });
}

editorialRoutes.get("/servers/assets/:hash", revalidateCatalog, publicCache("public, max-age=31536000, immutable"), async c => {
  const hash = c.req.param("hash");
  if (!/^[a-f0-9]{64}$/.test(hash)) return c.notFound();
  const image = await c.env.API_CACHE.get(imageKey(hash));
  if (!image) return c.body(null, 404, { "Cache-Control": "public, max-age=10" });
  return c.body(image.body, 200, {
    "Content-Type": image.httpMetadata!.contentType!, ETag: `"${hash}"`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox",
    "Access-Control-Allow-Origin": "*",
  });
});

/** The marketplace's /staff middleware already applies the website origin policy. */
async function staff(c: Ctx, request: EditorialCall) {
  const who = await caller(c);
  if (!who.session) return reply(c, { status: 401, body: { error: "Sign in first." } });
  return reply(c, await hubFor(c.env).editorialRequest({ ...request, ...who }));
}

for (const section of ["news", "servers", "placements", "popular"] as const) {
  editorialRoutes.get(`/staff/${section}`, c => staff(c, { action: "list", section }));
  editorialRoutes.post(`/staff/${section}`, async c => staff(c, { action: "save", section, body: await readJson(c) }));
}
for (const section of ["news", "placements"] as const) {
  editorialRoutes.post(`/staff/${section}/:id/delete`, c => staff(c, { action: "delete", section, id: c.req.param("id") }));
}
editorialRoutes.post("/staff/servers/assets", async c => {
  const authorized = await staff(c, { action: "upload-auth", section: "servers" });
  if (!authorized.ok) return authorized;
  let bytes: Uint8Array;
  try { bytes = await readLimited(c.req.raw, MAX_IMAGE_BYTES); }
  catch { return reply(c, { status: 413, body: { error: "Image exceeds 1 MiB." } }); }
  return staff(c, { action: "upload", section: "servers", bytes });
});
