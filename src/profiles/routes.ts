import { Hono } from "hono";
import { HANDLE } from "../marketplace/auth";
import { IMAGE_CSP, SHA256, caller, cors, reply, signedIn, signedInJson, stream, type Ctx } from "../marketplace/routes";
import { SIGNED_OUT } from "../marketplace/store";
import { BodyLimitError, readLimited, sha256 } from "../marketplace/uploads";
import { hubFor } from "../routing";
import { MAX_SKIN_BYTES, skinError } from "./policy";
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

/** Serve a permitted digest as inert PNG data without caching the authorization decision. */
const skinResponse = (c: Ctx, hash: string) => stream(c, `skins/${hash}`, {
  "Content-Type": "image/png", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": IMAGE_CSP,
});

// Public textures use anonymous CORS even for the website, before the credentialed profile middleware.
profileRoutes.on(["GET", "OPTIONS"], "/profiles/skins/:sha256", async (c, next) => {
  const hash = c.req.param("sha256");
  // /profiles/skins/reports is also the report endpoint for the handle "skins".
  if (!SHA256.test(hash)) return next();
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  c.header("Cache-Control", "no-store");
  if (c.req.method === "OPTIONS") return c.body(null, 204);
  return await hubFor(c.env).skinPublic(hash) ? skinResponse(c, hash) : c.notFound();
});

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
profileRoutes.post("/me/profile/skin", c => signedIn(c, async who => {
  const slim = c.req.query("slim") ?? "false";
  if (!["true", "1", "false", "0"].includes(slim)) return { status: 400, body: { error: "Choose true or false for slim." } };
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "image/png") {
    return { status: 400, body: { error: "Send a PNG as image/png." } };
  }
  let bytes: Uint8Array;
  try { bytes = await readLimited(c.req.raw, MAX_SKIN_BYTES); }
  catch (error) {
    if (error instanceof BodyLimitError) return { status: 413, body: { error: error.message } };
    throw error;
  }
  const error = await skinError(bytes);
  if (error) return { status: 400, body: { error } };
  const admitted = await ask(c, { ...who, op: "skin", edit: "admit" });
  if (admitted.status !== 200) return admitted;
  const { token } = admitted.body as { token: string };
  const hash = await sha256(bytes);
  await c.env.MOD_FILES.put(`skins/${hash}`, bytes, { httpMetadata: { contentType: "image/png" } });
  return ask(c, { ...who, op: "skin", edit: { sha256: hash, slim: slim === "true" || slim === "1", token } });
}));
profileRoutes.post("/me/profile/skin/delete", c => forward(c, { op: "skin", edit: "delete" }));
profileRoutes.get("/me/profile/skin/:sha256", async c => {
  c.header("Cache-Control", "no-store");
  const hash = c.req.param("sha256"), who = await caller(c);
  if (!who.session) return reply(c, SIGNED_OUT);
  return SHA256.test(hash) && await hubFor(c.env).ownsSkin(who, hash) ? skinResponse(c, hash) : c.notFound();
});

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
