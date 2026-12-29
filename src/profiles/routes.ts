import { Hono } from "hono";
import { HANDLE } from "../marketplace/auth";
import { cors, reply, signedIn, signedInJson, type Ctx } from "../marketplace/routes";
import { hubFor } from "../routing";
import { NO_PROFILE, type ProfileCall, type ProfileResult } from "./store";

/** The Hub's answer; naming its type here restores what the RPC types drop. */
const ask = (c: Ctx, call: ProfileCall): Promise<ProfileResult> => hubFor(c.env).profile(call);

/** Sends a signed-in request to the Hub. */
const forward = (c: Ctx, call: ProfileCall) => signedIn(c, who => ask(c, { ...call, ...who }));

/** Like `forward`, with the bounded JSON body. */
const forwardJson = (c: Ctx, call: (body: unknown) => ProfileCall) =>
  signedInJson(c, "Send the request as JSON.", (who, body) => ask(c, { ...call(body), ...who }));

/** Public profiles, their owners' editor and staff moderation, mounted under `/v1`. */
export const profileRoutes = new Hono<{ Bindings: Env }>();
for (const path of ["/profiles/*", "/me/profile/*", "/staff/profiles/*"]) profileRoutes.use(path, cors);

// Never cached: unpublishing, hiding and suspending must apply to the very next read.
profileRoutes.get("/profiles/:handle", async c => {
  const handle = c.req.param("handle");
  return reply(c, HANDLE.test(handle) ? await ask(c, { op: "read", handle }) : NO_PROFILE);
});
profileRoutes.post("/profiles/:handle/reports", c => {
  const handle = c.req.param("handle");
  return HANDLE.test(handle) ? forwardJson(c, body => ({ op: "report", handle, body })) : reply(c, NO_PROFILE);
});

profileRoutes.get("/me/profile", c => forward(c, { op: "mine" }));
profileRoutes.post("/me/profile", c => forwardJson(c, body => ({ op: "save", body })));
profileRoutes.post("/me/profile/username", c => forwardJson(c, body => ({ op: "rename", body })));
profileRoutes.post("/me/profile/delete", c => forward(c, { op: "remove" }));

profileRoutes.get("/staff/profiles/reports", c => signedIn(c, async who => {
  const result = await ask(c, { op: "reports", after: c.req.query("after"), ...who });
  if (result.next) c.header("Link", `</v1/staff/profiles/reports?after=${result.next}>; rel="next"`);
  return result;
}));
profileRoutes.post("/staff/profiles/reports/:id/resolve", c => {
  const id = c.req.param("id");
  return /^[0-9]{1,12}$/.test(id) ? forwardJson(c, body => ({ op: "resolve", id: Number(id), body })) : c.json({ error: "No such report." }, 404);
});
profileRoutes.post("/staff/profiles/hide", c => forwardJson(c, body => ({ op: "hide", body })));
