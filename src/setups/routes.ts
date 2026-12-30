import { Hono } from "hono";
import { cors, reply, signedIn, signedInJson, type Ctx } from "../marketplace/routes";
import type { MarketResult } from "../marketplace/store";
import { validatorFor } from "../protocol";
import { hubFor } from "../routing";
import { NO_SETUP, type SetupCall } from "./store";

const setupId = validatorFor("SetupId");
const setupOwner = validatorFor("SetupOwner");

/** The Hub's answer; naming its type here restores what the RPC types drop. */
const ask = (c: Ctx, call: SetupCall): Promise<MarketResult> => hubFor(c.env).setupRequest(call);

/** Sends a signed-in request with its bounded JSON body to the Hub. */
const forwardJson = (c: Ctx, call: (body: unknown) => SetupCall) =>
  signedInJson(c, "Send the request as JSON.", (who, body) => ask(c, { ...call(body), ...who }));

/**
 * Anonymous reads of published setups, reports about them and staff moderation, mounted under `/v1`. Publishing travels
 * over the authenticated game connection.
 */
export const setupRoutes = new Hono<{ Bindings: Env }>();
for (const path of ["/setups/:id/reports", "/staff/setups/*"]) setupRoutes.use(path, cors);

// Never cached: an edit, deletion, staff hide or suspension must apply to the very next read.
setupRoutes.get("/setups", async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  const owner = c.req.query("owner");
  return reply(c, owner && setupOwner.validate(owner).valid ? { status: 200, body: { setups: await hubFor(c.env).ownerSetups(owner) } }
    : { status: 400, body: { error: "Invalid setup owner." } });
});
setupRoutes.get("/setups/:id", async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  const id = c.req.param("id");
  const setup = setupId.validate(id).valid ? await hubFor(c.env).setup(id) : null;
  return reply(c, setup ? { status: 200, body: setup } : NO_SETUP);
});
setupRoutes.post("/setups/:id/reports", (c) => {
  const id = c.req.param("id");
  return setupId.validate(id).valid ? forwardJson(c, (body) => ({ op: "report", id, body })) : reply(c, NO_SETUP);
});

setupRoutes.get("/staff/setups/reports", (c) => signedIn(c, (who) => ask(c, { op: "reports", ...who })));
setupRoutes.post("/staff/setups/reports/:id/resolve", (c) => {
  const id = c.req.param("id");
  return /^[0-9]{1,12}$/.test(id) ? forwardJson(c, (body) => ({ op: "resolve", id: Number(id), body })) : c.json({ error: "No such report." }, 404);
});
setupRoutes.post("/staff/setups/hide", (c) => forwardJson(c, (body) => ({ op: "hide", body })));
