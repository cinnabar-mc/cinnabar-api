import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { bearerMatches } from "../bearer";
import { revalidateCatalog } from "../cosmetics";
import { snapshot } from "../marketplace/routes";
import { BodyLimitError, readLimited } from "../marketplace/uploads";
import { publicCache } from "../public-cache";
import { isRun, RUN_ID } from "./manifest";
import { EMPTY_INDEX, INDEX_KEY, publishRun, runKey } from "./store";

type Ctx = Context<{ Bindings: Env }>;
export const benchmarkRoutes = new Hono<{ Bindings: Env }>();
const MAX_BYTES = 8 * 1024 * 1024;
const publicRead = cors({ allowMethods: ["GET", "HEAD"], allowHeaders: ["If-None-Match"], exposeHeaders: ["ETag"] });

/** Transient errors never echo credentials, request data or storage exceptions. */
function unavailable(c: Ctx) {
  return c.body(null, 503, { "Cache-Control": "no-store", "Retry-After": "5" });
}

benchmarkRoutes.post("/benchmarks/runs", async c => {
  c.header("Cache-Control", "no-store");
  const token = c.env.BENCHMARK_UPLOAD_TOKEN;
  if (!token?.trim()) return unavailable(c);
  if (!await bearerMatches(c.req.header("Authorization"), token)) return c.body(null, 401, { "WWW-Authenticate": "Bearer" });
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return c.body(null, 415);
  let value: unknown;
  try {
    const bytes = await readLimited(c.req.raw, MAX_BYTES);
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    if (!isRun(value)) return c.body(null, 400);
  } catch (error) {
    return c.body(null, error instanceof BodyLimitError ? 413 : 400);
  }
  try {
    const status = await publishRun(c.env.API_CACHE, value);
    if (status === 503) return unavailable(c);
    if (status === 409) return c.body(null, 409);
    return c.json({ runId: value.runId }, status);
  } catch { return unavailable(c); }
});

benchmarkRoutes.options("/benchmarks", publicRead);
benchmarkRoutes.options("/benchmarks/runs/:runId", publicRead);

benchmarkRoutes.get("/benchmarks", publicRead, revalidateCatalog, async c => {
  const policy = "public, max-age=0, must-revalidate";
  try {
    const head = await c.env.API_CACHE.head(INDEX_KEY);
    if (!head) return c.json(EMPTY_INDEX, 200, { ETag: '"benchmarks-empty-v1"', "Cache-Control": policy });
    const { response, current } = await snapshot(c, INDEX_KEY, head);
    return c.body(response.body!, 200, { "Content-Type": "application/json", ETag: current.httpEtag, "Cache-Control": policy });
  } catch { return unavailable(c); }
});

benchmarkRoutes.get("/benchmarks/runs/:runId", publicRead, revalidateCatalog,
  publicCache("public, max-age=31536000, immutable"), async c => {
    const id = c.req.param("runId");
    if (!RUN_ID.test(id)) return c.notFound();
    try {
      const object = await c.env.API_CACHE.get(runKey(id));
      if (!object) return c.notFound();
      return c.body(object.body, 200, { "Content-Type": "application/json", ETag: object.httpEtag });
    } catch { return unavailable(c); }
  });
