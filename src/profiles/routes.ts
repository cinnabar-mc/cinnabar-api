import { Hono } from "hono";
import { caller, cors, readJson, reply, type Ctx } from "../marketplace/routes";
import { hubFor } from "../routing";
import type { ProfileCall } from "./store";

const HANDLE = /^[A-Za-z0-9_]{3,16}$/;

/** Sends a signed-in request to the Hub after CORS has checked any supplied Origin. Writes require one. */
async function forward(c: Ctx, call: ProfileCall): Promise<Response> {
  const who = await caller(c);
  if (!who.session) return c.json({ error: "Sign in to Cinnabar first." }, 401, { "Cache-Control": "no-store" });
  if (c.req.method === "POST" && !c.req.header("Origin")) return c.json({ error: "Unknown origin." }, 403, { "Cache-Control": "no-store" });
  return reply(c, await hubFor(c.env).profile({ ...call, ...who }));
}

/** Like `forward`, with the bounded JSON body. */
async function forwardJson(c: Ctx, call: (body: unknown) => ProfileCall): Promise<Response> {
  const body = await readJson(c);
  return body === null ? c.json({ error: "Send the request as JSON." }, 400) : forward(c, call(body));
}

/** Public profiles, their owners' editor and staff moderation, mounted under `/v1`. */
export const profileRoutes = new Hono<{ Bindings: Env }>();
for (const path of ["/profiles/*", "/me/profile/*", "/staff/profiles/*"]) profileRoutes.use(path, cors);

// Never cached: unpublishing, hiding and suspending must apply to the very next read.
profileRoutes.get("/profiles/:handle", async c => {
  const handle = c.req.param("handle");
  return reply(c, HANDLE.test(handle) ? await hubFor(c.env).profile({ op: "read", handle })
    : { status: 404, body: { error: "No public profile with that name." } });
});
profileRoutes.post("/profiles/:handle/reports", c => forwardJson(c, body => ({ op: "report", handle: c.req.param("handle"), body })));

profileRoutes.get("/me/profile", c => forward(c, { op: "mine" }));
profileRoutes.post("/me/profile", c => forwardJson(c, body => ({ op: "save", body })));
profileRoutes.post("/me/profile/username", c => forwardJson(c, body => ({ op: "rename", body })));
profileRoutes.post("/me/profile/delete", c => forward(c, { op: "remove" }));

profileRoutes.get("/staff/profiles/reports", c => forward(c, { op: "reports" }));
profileRoutes.post("/staff/profiles/reports/:id/resolve", c => {
  const id = c.req.param("id");
  return /^[0-9]{1,12}$/.test(id) ? forwardJson(c, body => ({ op: "resolve", id: Number(id), body })) : c.json({ error: "No such report." }, 404);
});
profileRoutes.post("/staff/profiles/hide", c => forwardJson(c, body => ({ op: "hide", body })));
