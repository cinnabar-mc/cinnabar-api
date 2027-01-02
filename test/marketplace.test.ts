import { catalog } from "../src/cosmetics";
import { CATALOG_KEY, loadCatalog } from "../src/catalog-store";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Hub } from "../src/hub";
import { identityUuid } from "../src/identity";
import contract from "../.generated/contract.json";
import { MAX_EXECUTABLE_BYTES, readComponent } from "../src/marketplace/component";
import { TOKEN_URL, USERINFO_URL } from "../src/marketplace/google";
import { normalizeLinkCode, sha256Base64Url } from "../src/marketplace/auth";
import { approvalRule, approvalsComplete, canApprove, canSetRole, grantDiff, reachOf, validateListing, type Actor } from "../src/marketplace/policy";
import { REVOCATION_BUDGET_BYTES } from "../src/marketplace/revocations";
import { marketplaceRoutes } from "../src/marketplace/routes";
import { CLIENT_REVISION, REVIEW_POLICY } from "../src/marketplace/review";
import { BodyLimitError, readLimited } from "../src/marketplace/uploads";
import { OAUTH_STATE_MS, sealSignIn } from "../src/marketplace/oauth-state";
import { MarketplaceStore, SESSION_OPS, anonymousResult, type MarketCall, type RoleRow } from "../src/marketplace/store";
import { signText } from "../src/marketplace/signing";
import { hub, installFakeIssuer, login, type Client } from "./helpers";
import { component, pngIcon } from "./component-fixtures";
import { ICON_SECTION } from "../src/marketplace/icon";

const SITE = "https://site.test";
const OWNER = "2535400000009001";
const PUBLIC_KEY = "MCowBQYDK2VwAyEAlSb5YEqBeXmlmyc5Xg5zqHKLWklg3zlZbCj4GAVu/TQ=";
const open: Client[] = [];

/** Fakes Google using synthetic subject:name codes, while retaining the signed game issuer mock. */
function installFakeGoogle(): void {
  const spy = vi.mocked(globalThis.fetch);
  const previous = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    // workerd throws for any other redirect mode, and the fetch mock would otherwise hide that.
    if ((url === TOKEN_URL || url === USERINFO_URL) && init?.redirect !== undefined && !["follow", "manual"].includes(init.redirect)) {
      throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
    }
    if (url === TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const code = form.get("code")!;
      return code.startsWith("bad:") ? Response.json({}, { status: 400 }) : Response.json({ access_token: code });
    }
    if (url === USERINFO_URL) {
      const code = new Headers(init?.headers).get("Authorization")!.slice(7);
      const [sub, name] = code.split(":");
      return Response.json({ sub, name, email: `${sub}@test.invalid`, email_verified: true });
    }
    return previous(input, init);
  });
}

beforeAll(() => {
  installFakeIssuer();
  installFakeGoogle();
  // These tests observe current Hub state after each change; test/edge-cache.test.ts covers the public cache path.
  vi.spyOn(caches, "open").mockRejectedValue(new Error("Edge cache disabled for marketplace state tests"));
});
afterEach(() => Promise.all(open.splice(0).map((client) => (client.close(), client.closed))));

/** Calls the Worker without following redirects, so sign-in steps can be inspected. */
const api = (path: string, init?: RequestInit) =>
  exports.default.fetch(`https://api.test/v1${path}`, { redirect: "manual", ...init });

/** A signed-in browser: its session cookie and CSRF token. */
interface Browser {
  cookie: string;
  csrf: string;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
}

function cookieValue(response: Response, name: string): string {
  const header = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`))!;
  return header.split(";")[0]!.slice(name.length + 1);
}

/** Runs the whole Google sign-in redirect dance for an Xbox identity and returns the signed-in browser. */
async function signIn(xuid: string, username: string, returnTo = `${SITE}/mods/#/staff`): Promise<Browser> {
  const start = await api(`/auth/google/start?return_to=${encodeURIComponent(returnTo)}`);
  expect(start.status).toBe(302);
  const consent = new URL(start.headers.get("Location")!);
  const state = consent.searchParams.get("state")!;
  const oauth = cookieValue(start, "__Host-cinnabar_oauth");
  const callback = await api(`/auth/google/callback?code=${encodeURIComponent(`${xuid}:${username}`)}&state=${state}`, {
    headers: { Cookie: `__Host-cinnabar_oauth=${oauth}` },
  });
  expect(callback.status).toBe(302);
  expect(callback.headers.get("Location")).toBe(returnTo);
  const cookie = `__Host-cinnabar_session=${cookieValue(callback, "__Host-cinnabar_session")}`;
  const me = (await (await api("/me", { headers: { Cookie: cookie } })).json()) as { csrf: string };
  const browser: Browser = {
    cookie, csrf: me.csrf,
    get: (path) => api(path, { headers: { Cookie: cookie, Origin: SITE } }),
    post: (path, body) => api(path, {
      method: "POST", body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Cookie: cookie, Origin: SITE, "X-Cinnabar-CSRF": me.csrf, "Content-Type": "application/json" },
    }),
  };
  // Existing behavior fixtures have an explicitly linked synthetic Xbox identity; account-link tests exercise
  // the full authenticated game WebSocket exchange separately.
  const account = (await (await browser.get("/me")).json() as { account: { xbox: unknown; username: string | null } }).account;
  if (account.username === null) expect((await browser.post("/me/username", { username })).status).toBe(200);
  if (!account.xbox) {
    const issued = await browser.post("/me/xbox/link-code");
    const { code } = await issued.json() as { code: string };
    const hash = await sha256Base64Url(normalizeLinkCode(code));
    await runInDurableObject(hub(), (_: Hub, state) => {
      const store = new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
      expect(store.linkXbox(hash, xuid, username, Date.now()).ok).toBe(true);
    });
  }
  return browser;
}

/** The client's next message, failing with `label` instead of hanging when none arrives. */
function next(client: Client, label: string): Promise<Record<string, unknown>> {
  return Promise.race([client.next(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no ${label}`)), 1500))]);
}

/** Whether `signature` (unpadded base64url) is the test signer's Ed25519 signature of `text`. */
async function verifies(text: string, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("spki", Uint8Array.from(atob(PUBLIC_KEY), (c) => c.charCodeAt(0)), "Ed25519", false, ["verify"]);
  const bytes = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return crypto.subtle.verify("Ed25519", key, bytes, new TextEncoder().encode(text));
}

/** Posts a multipart submission as `browser`. */
const upload = (browser: Browser, form: FormData) =>
  api("/submissions", { method: "POST", body: form, headers: { Cookie: browser.cookie, Origin: SITE, "X-Cinnabar-CSRF": browser.csrf } });

/** Submits a component built from `grants` through the multipart upload route. */
async function submit(browser: Browser, slug: string, version: string, grants: object, extra: object = {}): Promise<Response> {
  const form = new FormData();
  form.set("listing", JSON.stringify({ slug, name: slug, summary: `A test mod called ${slug}.`, version, ...extra }));
  form.set("file", new File([component([["version", version], ["cinnabar:grants", JSON.stringify(grants)]])], `${slug}.wasm`));
  return upload(browser, form);
}

/** The owner promotes `username` to `role` (owners manage admins; admins manage moderators). */
async function promote(by: Browser, username: string, role: string): Promise<void> {
  const res = await by.post("/staff/people/role", { username, role, reason: "Test staff" });
  expect(res.status, await res.clone().text()).toBe(200);
}

describe("marketplace policy", () => {
  const staff = (id: string, role: Actor["role"]): Actor => ({ id, role, suspended: false });

  it("files mods by their furthest capability and gates approvals by reach", () => {
    expect(reachOf({ hud: true })).toBe(0);
    expect(reachOf({ audio: true })).toBe(0);
    expect(reachOf({ clock: true })).toBe(1);
    expect(reachOf({ hud: true, entities: true })).toBe(1);
    expect(reachOf({ commands: ["tp"] })).toBe(3);
    expect(reachOf({ commands: [] })).toBe(0);
    expect(() => reachOf({ fly: true })).toThrow(/Unknown capability/);
    expect(approvalRule(4)).toEqual({ count: 2, admin: true });
    const network = { creator: "1", status: "submitted" as const, reach: 4 as const, approvals: [{ id: "2", admin: false }] };
    expect(canApprove(staff("3", "moderator"), network)).toEqual({ ok: false, reason: "Network mods need an admin's approval." });
    expect(canApprove(staff("4", "admin"), network).ok).toBe(true);
    expect(approvalsComplete(4, [{ admin: true }])).toBe(false);
    expect(approvalsComplete(4, [{ admin: true, ownerSelf: true }])).toBe(true);
    // Owners may approve their own mods; admins and moderators may not.
    expect(canApprove(staff("1", "owner"), { ...network, approvals: [] }).ok).toBe(true);
    expect(canApprove(staff("1", "admin"), { ...network, approvals: [] })).toEqual({ ok: false, reason: "You can't review your own mod." });
    expect(canApprove(staff("1", "moderator"), { ...network, approvals: [] })).toEqual({ ok: false, reason: "You can't review your own mod." });
    expect(canSetRole(staff("5", "admin"), staff("6", "player"), "admin").ok).toBe(false);
    expect(canSetRole(staff("5", "owner"), staff("6", "player"), "admin").ok).toBe(true);
  });

  it("reads component metadata and grants without compiling them", () => {
    const parsed = readComponent(component([["version", "1.2.0"], ["cinnabar:grants", '{"camera":true}']]));
    expect(parsed.version).toBe("1.2.0");
    expect(parsed.grants).toEqual({ camera: true });
    expect(() => readComponent(component([], [1, 0, 0, 0]))).toThrow(/core module/);
    expect(() => readComponent(component([["cinnabar:grants", '{"fly":true}']]))).toThrow(/Unknown capability/);
  });

  it("detects value-level authority changes and refuses ambiguous declarations", () => {
    expect(grantDiff({ commands: ["help"] }, { commands: ["help", "tp"] })).toMatchObject({
      added: [], changed: ["commands"], commands: { added: ["tp"], removed: [] }, expanded: true,
    });
    expect(grantDiff({ commands: ["help", "tp"] }, { commands: ["tp", "help", "help"] }).expanded).toBe(false);
    expect(() => readComponent(component([["cinnabar:grants", '{"hud":true,"h\\u0075d":false}']]))).toThrow(/Duplicate capability/);
    expect(() => readComponent(component([["cinnabar:grants", '{}'], ["cinnabar:grants", '{}']]))).toThrow(/Duplicate metadata/);
    expect(() => readComponent(component([], [13, 1, 1, 0]))).toThrow(/header/);
    expect(() => readComponent(new Uint8Array([0,97,115,109,13,0,1,0,0,255,255,255,255,16]))).toThrow(/Malformed length/);
  });

  it("bounds actual chunked bytes even when Content-Length lies", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(8)); }, cancel() { cancelled = true; } });
    await expect(readLimited(new Request("https://api.test", { method: "POST", body, headers: { "Content-Length": "1" } }), 10)).rejects.toBeInstanceOf(BodyLimitError);
    expect(cancelled).toBe(true);
  });
});

describe("Google sign-in", () => {
  it("starts with PKCE and a browser-bound state, then signs a Cinnabar account in", async () => {
    const start = await api(`/auth/google/start?return_to=${encodeURIComponent("https://evil.test/")}`);
    const consent = new URL(start.headers.get("Location")!);
    expect(consent.origin + consent.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(consent.searchParams.get("scope")).toBe("openid email");
    expect(consent.searchParams.get("code_challenge_method")).toBe("S256");
    expect(consent.searchParams.get("redirect_uri")).toBe("https://api.test/v1/auth/google/callback");
    expect(start.headers.getSetCookie()[0]).toMatch(/^__Host-cinnabar_oauth=.+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);

    const browser = await signIn("2535400000001001", "Steve");
    const me = await (await browser.get("/me")).json() as { account: { username: string; role: string }; game_online: boolean };
    expect(me.account).toMatchObject({ username: "Steve", role: "player" });
    expect(me.game_online).toBe(false);
  });

  it("refuses a callback that didn't start in this browser and handles Google exchange failures", async () => {
    const start = await api("/auth/google/start");
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    expect((await api(`/auth/google/callback?code=1:x&state=${state}`)).status).toBe(302);

    const again = await api("/auth/google/start");
    const next = new URL(again.headers.get("Location")!).searchParams.get("state")!;
    const oauth = cookieValue(again, "__Host-cinnabar_oauth");
    const child = await api(`/auth/google/callback?code=bad:denied&state=${next}`, { headers: { Cookie: `__Host-cinnabar_oauth=${oauth}` } });
    expect(child.headers.get("Location")).toBe(`${SITE}/mods/?signin_error=failed`);
    expect(child.headers.getSetCookie().some((c) => c.startsWith("__Host-cinnabar_session="))).toBe(false);
    // The state is single-use: the callback clears it, so the browser can't present it again.
    expect(child.headers.getSetCookie()).toContainEqual(expect.stringMatching(/^__Host-cinnabar_oauth=; Max-Age=0; Path=\/; Secure/));
    expect((await api(`/auth/google/callback?code=1:x&state=${next}`)).status).toBe(302);
  });

  it("allows credentials only for the website and checks CSRF on every write", async () => {
    const preflight = await api("/mods/x/send", { method: "OPTIONS", headers: { Origin: SITE } });
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect((await api("/mods/x/send", { method: "OPTIONS", headers: { Origin: "https://evil.test" } })).status).toBe(403);
    expect((await api("/mods", { headers: { Origin: "https://evil.test" } })).headers.get("Access-Control-Allow-Origin")).toBe("*");

    const browser = await signIn("2535400000001002", "Alex");
    const noToken = await api("/auth/signout", { method: "POST", headers: { Cookie: browser.cookie, Origin: "https://evil.test" } });
    expect(noToken.status).toBe(403);
    const missing = await api("/mods/nothing/send", { method: "POST", headers: { Cookie: browser.cookie, Origin: SITE } });
    expect(missing.status).toBe(403);
    expect((await browser.post("/mods/nothing/send")).status).toBe(404);
    expect((await api("/staff/queue", { headers: { Cookie: browser.cookie } })).status).toBe(403);
    expect((await api("/staff/queue")).status).toBe(401);
  });
});

describe("submission, review and delivery", () => {
  it("lets owners approve their own mods but not admins or moderators", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const admin = await signIn("2535400000002101", "SelfAdmin");
    await promote(owner, "SelfAdmin", "admin");

    // A Network mod normally needs two approvals; the owner's own approval publishes it alone.
    const own = await (await submit(owner, "owner-tool", "1.0.0", { packets: true })).json() as { id: string; reach: number };
    expect(own.reach).toBe(4);
    const approved = await owner.post(`/staff/versions/${own.id}/decision`, { decision: "approve" });
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect((await approved.json() as { status: string }).status).toBe("approved");
    expect((await api("/mods/owner-tool")).status).toBe(200);

    const theirs = await (await submit(admin, "admin-tool", "1.0.0", { hud: true })).json() as { id: string };
    const refused = await admin.post(`/staff/versions/${theirs.id}/decision`, { decision: "approve" });
    expect(refused.status).toBe(403);
    expect((await refused.json() as { error: string }).error).toBe("You can't review your own mod.");
  });

  it("keeps a mod private until staff approve it, signs it, and delivers it to the player's game", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000002001", "BlockSmith42");
    const moderator = await signIn("2535400000002002", "PixelWarden");
    await promote(owner, "PixelWarden", "moderator");

    const submitted = await submit(creator, "compass", "0.1.0", { hud: true, player_state: true });
    expect(submitted.status, await submitted.clone().text()).toBe(200);
    const version = await submitted.json() as { id: string; reach: number; status: string; sha256: string };
    expect(version).toMatchObject({ reach: 1, status: "submitted" });
    expect((await api("/mods/compass")).status).toBe(404);
    expect((await api(`/mods/assets/${version.sha256}`)).status).toBe(404);
    expect((await moderator.get(`/staff/versions/${version.id}/file`)).status).toBe(200);
    expect((await submit(creator, "compass", "0.1.0", {})).status).toBe(409);

    const approved = await moderator.post(`/staff/versions/${version.id}/decision`, { decision: "approve" });
    expect((await approved.json() as { status: string }).status).toBe("approved");
    const listing = await (await api("/mods/compass")).json() as {
      reviewed_by: string; capabilities: string[]; release: { statement: string; signature: string };
    };
    expect(listing.reviewed_by).toBe("PixelWarden");
    expect(listing.capabilities).toEqual(["hud", "player_state"]);
    expect(await verifies(listing.release.statement, listing.release.signature)).toBe(true);
    expect(JSON.parse(listing.release.statement)).toMatchObject({ slug: "compass", version: "0.1.0", sha256: version.sha256 });
    const file = await api(`/mods/assets/${version.sha256}`);
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([0, 0x61, 0x73, 0x6d]));

    const player = await signIn("2535400000002003", "MossyCobble");
    const { client } = await login({ xuid: "2535400000002003" });
    open.push(client);
    expect(((await (await player.get("/me")).json()) as { game_online: boolean }).game_online).toBe(true);
    expect((await player.post("/mods/compass/send")).status).toBe(200);
    const pushed = await next(client, "library push");
    expect(pushed).toMatchObject({ type: "mod_library", mods: [{ slug: "compass", version: "0.1.0", sha256: version.sha256, pulled: false }] });

    const { client: later, welcome } = await login({ xuid: "2535400000002003" });
    open.push(later);
    expect(welcome.mod_library).toMatchObject([{ slug: "compass", grants: { hud: true, player_state: true } }]);

    // Pulling tells every holder why, removes the listing and the public file, and joins the signed revocation list.
    const admin = await signIn("2535400000002004", "RedstoneRook");
    await promote(owner, "RedstoneRook", "admin");
    expect((await moderator.post(`/staff/versions/${version.id}/pull`, { reason: "x" })).status).toBe(403);
    expect((await admin.post(`/staff/versions/${version.id}/pull`, { reason: "Crashes on Android" })).status).toBe(200);
    expect(await next(client, "pull push")).toMatchObject({ type: "mod_library", mods: [{ slug: "compass", pulled: true, pull_reason: "Crashes on Android" }] });
    expect((await api("/mods/compass")).status).toBe(404);
    expect((await api(`/mods/assets/${version.sha256}`)).status).toBe(404);
    const revocations = await api("/mods/revocations");
    expect(await revocations.json()).toMatchObject({ revoked: [{ slug: "compass", reason: "Crashes on Android" }] });
    expect(revocations.headers.get("X-Cinnabar-Signature")).toMatch(/^[A-Za-z0-9_-]{86}$/);
    const audit = await (await admin.get("/staff/audit")).json() as { action: string; actor_name: string }[];
    expect(audit[0]).toMatchObject({ action: "pulled", actor_name: "RedstoneRook" });
  });

  it("needs two approvals, one from an admin, before a network mod goes public", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000003001", "QuartzQueue");
    const first = await signIn("2535400000003002", "ModOne");
    const second = await signIn("2535400000003003", "ModTwo");
    const admin = await signIn("2535400000003004", "AdminOne");
    await promote(owner, "AdminOne", "admin");
    await promote(owner, "ModOne", "moderator");
    await promote(owner, "ModTwo", "moderator");

    // A source link is optional even for network mods.
    const noSource = await submit(creator, "party-sync", "0.3.0", { packets: true });
    expect(noSource.status).toBe(200);
    const { id } = await noSource.json() as { id: string };

    expect(((await (await first.post(`/staff/versions/${id}/decision`, { decision: "approve" })).json()) as { status: string }).status).toBe("submitted");
    const blocked = await second.post(`/staff/versions/${id}/decision`, { decision: "approve" });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: string }).error).toBe("Network mods need an admin's approval.");
    expect((await first.post(`/staff/versions/${id}/decision`, { decision: "approve" })).status).toBe(403);
    expect((await creator.post(`/staff/versions/${id}/decision`, { decision: "approve" })).status).toBe(403);
    expect(((await (await admin.post(`/staff/versions/${id}/decision`, { decision: "approve" })).json()) as { status: string }).status).toBe("approved");
    expect(((await (await api("/mods/party-sync")).json()) as { reviewed_by: string }).reviewed_by).toBe("ModOne, AdminOne");
  });

  it.each([["reject", "rejected"], ["changes", "changes"]])("records a %s decision without a note", async (decision, status) => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000004101", "NoteFree");
    for (const [index, note] of [undefined, "", "  "].entries()) {
      const { id } = await (await submit(creator, `${decision}-no-note-${index}`, "0.1.0", { hud: true })).json() as { id: string };
      const decided = await owner.post(`/staff/versions/${id}/decision`, { decision, note });
      expect(decided.status).toBe(200);
      expect(await decided.json()).toMatchObject({ status, note: "" });
    }
    const mine = await (await creator.get("/me/mods")).json() as { slug: string; status: string; note: string }[];
    expect(mine.filter((mod) => mod.slug.startsWith(`${decision}-no-note-`)).map(({ status, note }) => ({ status, note }))).toEqual(Array(3).fill({ status, note: "" }));
  });

  it("sends rejections and change requests back with a note, and limits reports", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000004001", "GhastlyGus");
    const moderator = await signIn("2535400000004002", "ModThree");
    await promote(owner, "ModThree", "moderator");
    const { id } = await (await submit(creator, "ore-glow", "0.1.0", { block_highlights: true, render_through_walls: true })).json() as { id: string };
    const rejected = await moderator.post(`/staff/versions/${id}/decision`, { decision: "reject", note: "Shows ores through walls." });
    expect(((await rejected.json()) as { status: string }).status).toBe("rejected");
    const mine = await (await creator.get("/me/mods")).json() as { slug: string; status: string; note: string }[];
    expect(mine[0]).toMatchObject({ slug: "ore-glow", status: "rejected", note: "Shows ores through walls." });

    const { id: ok } = await (await submit(creator, "sky-tint", "0.1.0", { environment: true })).json() as { id: string };
    await moderator.post(`/staff/versions/${ok}/decision`, { decision: "approve" });
    const reporter = await signIn("2535400000004003", "Reporter");
    expect((await reporter.post("/mods/sky-tint/reports", { reason: "broken", details: "short" })).status).toBe(400);
    for (let i = 0; i < 10; i++) {
      expect((await reporter.post("/mods/sky-tint/reports", { reason: "broken", details: "The panel won't close with Escape." })).status).toBe(200);
    }
    expect((await reporter.post("/mods/sky-tint/reports", { reason: "broken", details: "The panel won't close with Escape." })).status).toBe(429);
    const reports = await (await moderator.get("/staff/reports")).json() as { id: string; reporter_name: string }[];
    expect(reports[0]!.reporter_name).toBe("Reporter");
    expect((await moderator.post(`/staff/reports/${reports[0]!.id}/resolve`, { note: "Fixed in 0.1.1" })).status).toBe(200);
  });

  it("only lets owners manage admins, requires a fresh sign-in, and ends a demoted moderator's sessions", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const admin = await signIn("2535400000005001", "AdminTwo");
    const target = await signIn("2535400000005002", "Helper");
    await promote(owner, "AdminTwo", "admin");
    expect((await admin.post("/staff/people/role", { username: "Helper", role: "admin", reason: "x" })).status).toBe(403);
    expect((await admin.post("/staff/people/role", { username: "OreKeeper", role: "player", reason: "x" })).status).toBe(403);
    expect((await admin.post("/staff/people/role", { username: "helper", role: "moderator", reason: "" })).status).toBe(400);
    await promote(admin, "helper", "moderator");
    expect((await target.get("/staff/queue")).status).toBe(200);
    const people = await (await admin.get("/staff/people")).json() as { username: string; role: string }[];
    expect(people.map((p) => [p.username, p.role])).toEqual(expect.arrayContaining([["OreKeeper", "owner"], ["Helper", "moderator"]]));

    await runInDurableObject(hub(), (_: Hub, state) => {
      state.storage.sql.exec("UPDATE web_sessions SET created_at = created_at - 3600000 WHERE account_id = (SELECT account_id FROM identities WHERE provider = 'google' AND subject = ?)", "2535400000005001");
    });
    const stale = await admin.post("/staff/people/role", { username: "Helper", role: "player", reason: "Stepped down" });
    expect(stale.status).toBe(401);
    await promote(await signIn("2535400000005001", "AdminTwo"), "Helper", "player");
    expect((await target.get("/staff/queue")).status).toBe(401);
  });
});

describe("upload and publication pipeline", () => {
  let creatorId = 2535400000006200n;
  /** Create a project from a fresh creator with one staff-approved release. */
  async function approvedProject(slug: string, version = "1.0.0") {
    const owner = await signIn(OWNER, "OreKeeper");
    const username = `Creator${String(++creatorId).slice(-4)}`;
    const creator = await signIn(String(creatorId), username);
    const initial = await (await submit(creator, slug, version, { hud: true })).json() as { id: string };
    expect((await owner.post(`/staff/versions/${initial.id}/decision`, { decision: "approve" })).status).toBe(200);
    return { owner, creator, initial, username };
  }

  it("persists original signed bytes across policy changes and store restarts", async () => {
    const { initial } = await approvedProject("historical-signature", "8.7.41");
    const original = await (await api("/mods/historical-signature")).json() as any;
    const historical = JSON.stringify({ ...JSON.parse(original.release.statement), policy: "historical-policy", client_revision: "a".repeat(40) });
    const signature = await signText(env.MARKETPLACE_SIGNING_KEY!, historical);
    await runInDurableObject(hub(), (_: Hub, state) => {
      expect(state.storage.sql.exec<{ statement: string }>("SELECT statement FROM mod_versions WHERE id = ?", Number(initial.id)).toArray()[0]!.statement).toBe(original.release.statement);
      // Model a release signed by an older server, then restart under today's contract/policy.
      state.storage.sql.exec("UPDATE mod_versions SET statement = ?, signature = ? WHERE id = ?", historical, signature, Number(initial.id));
      const restored = new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
      expect(restored.statement(Number(initial.id))).toBe(historical);
    });
    await hub().recoverModPublications();
    for (const path of ["/mods/historical-signature", `/mods/historical-signature/releases/${original.version}/${original.sha256}`]) {
      expect(await (await api(path)).json()).toMatchObject({ release: { statement: historical, signature } });
    }
    expect(await verifies(historical, signature)).toBe(true);
  });

  it("holds legacy signatures without original statement bytes for a fresh review", async () => {
    const { initial, owner } = await approvedProject("missing-statement", "8.7.42");
    await runInDurableObject(hub(), (_: Hub, state) => {
      state.storage.sql.exec("UPDATE mod_versions SET statement = NULL WHERE id = ?", Number(initial.id));
      state.storage.sql.exec("DELETE FROM market_schema WHERE version = 2");
      new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
      expect(state.storage.sql.exec("SELECT 1 FROM mod_approvals WHERE version_id = ?", Number(initial.id)).toArray()).toHaveLength(0);
    });
    await hub().recoverModPublications();
    expect((await api("/mods/missing-statement")).status).toBe(404);
    expect(await (await owner.get(`/staff/versions/${initial.id}`)).json()).toMatchObject({ status: "submitted" });
    expect((await owner.post(`/staff/versions/${initial.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect((await api("/mods/missing-statement")).status).toBe(200);
  });

  it("removes exact browser library selections with session, CSRF and stale-send protection", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006291", "RemovalCreator");
    const player = await signIn("2535400000006292", "RemovalPlayer");
    const other = await signIn("2535400000006293", "OtherRemoval");
    const version = await (await submit(creator, "browser-removal", "7.4.93", { hud: true })).json() as { id: string };
    expect((await owner.post(`/staff/versions/${version.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect((await player.post("/mods/browser-removal/send")).status).toBe(200);
    const read = async () => (await (await player.get("/me")).json() as {
      library: { slug: string; sha256: string; sent_at: string }[];
    }).library;
    const selected = (await read())[0]!;
    await runInDurableObject(hub(), (_: Hub, state) => {
      state.storage.sql.exec("DELETE FROM mod_library_clock WHERE account_id = (SELECT account_id FROM xbox_links WHERE xuid = ?)", "2535400000006292");
      // Migration 3 predates opaque accounts: restore its historical column layout for this migration probe.
      state.storage.sql.exec("ALTER TABLE mod_library RENAME COLUMN account_id TO xuid");
      state.storage.sql.exec("ALTER TABLE mod_library_clock RENAME COLUMN account_id TO xuid");
      state.storage.sql.exec("DELETE FROM market_schema WHERE version = 3");
      new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
      state.storage.sql.exec("ALTER TABLE mod_library RENAME COLUMN xuid TO account_id");
      state.storage.sql.exec("ALTER TABLE mod_library_clock RENAME COLUMN xuid TO account_id");
    });
    const path = "/mods/browser-removal/remove";
    expect((await api(path, { method: "POST", headers: { Origin: SITE }, body: JSON.stringify(selected) })).status).toBe(401);
    expect((await api(path, { method: "POST", headers: { Origin: SITE, Cookie: player.cookie }, body: JSON.stringify(selected) })).status).toBe(403);
    expect((await api(path, { method: "POST", headers: { Origin: "https://evil.test", Cookie: player.cookie,
      "X-Cinnabar-CSRF": player.csrf }, body: JSON.stringify(selected) })).status).toBe(403);
    expect((await other.post(path, { ...selected, xuid: "2535400000006292" })).status).toBe(409);
    expect((await player.post(path, null)).status).toBe(400);
    for (const body of [{}, [], { ...selected, sha256: "invalid" }, { ...selected, sent_at: "invalid" },
      { ...selected, sent_at: 123 }, { ...selected, sent_at: "x".repeat(1000) }]) {
      expect((await player.post(path, body)).status).toBe(422);
    }
    expect(await read()).toEqual([selected]);
    // A later send of the very same bytes is still a different selection.
    await runInDurableObject(hub(), (_: Hub, state) => {
      const store = new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
      const now = Date.parse(selected.sent_at);
      store.signIn({ provider: "google", subject: "2535400000006292", email: "2535400000006292@test.invalid", email_verified: true }, "removal-fixture-session", "removal-fixture-csrf", now);
      expect(store.send({ session: "removal-fixture-session", csrf: "removal-fixture-csrf" }, "browser-removal", now).status).toBe(200);
    });
    expect((await player.post(path, selected)).status).toBe(409);
    let current = (await read())[0]!;
    expect(current.sent_at).not.toBe(selected.sent_at);
    expect((await player.post(path, { ...current, sha256: "0".repeat(64) })).status).toBe(409);
    await runInDurableObject(hub(), (_: Hub, state) => {
      let store = new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
      expect(store.removeLibrary(store.accountForXbox("2535400000006292")!, current.slug, current.sha256, current.sent_at)).toBe(true);
      store = new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
      expect(store.send({ session: "removal-fixture-session", csrf: "removal-fixture-csrf" }, current.slug, Date.parse(current.sent_at)).status).toBe(200);
    });
    expect((await player.post(path, current)).status).toBe(409);
    const readded = (await read())[0]!;
    expect(readded.sent_at).not.toBe(current.sent_at);
    current = readded;
    // Hidden/pulled releases remain removable even though the catalogue cannot serve them.
    expect((await owner.post(`/staff/versions/${version.id}/pull`, { reason: "Removal fixture withdrawal" })).status).toBe(200);
    expect((await api("/mods/browser-removal")).status).toBe(404);
    const { client } = await login({ xuid: "2535400000006292" });
    open.push(client);
    const removed = await player.post(path, current);
    expect(removed.headers.get("Cache-Control")).toBe("no-store");
    expect(await removed.json()).toEqual({ removed: true });
    expect(await next(client, "browser removal push")).toMatchObject({ type: "mod_library", mods: [] });
    expect(await read()).toEqual([]);
  });

  it("serves the exact older signed release and signs expiring revocation evidence", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006199", "PinnedCreator");
    const initial = await (await submit(creator, "pinned-client", "7.4.91", { hud: true })).json() as { id: string };
    expect((await owner.post(`/staff/versions/${initial.id}/decision`, { decision: "approve" })).status).toBe(200);
    const baseline = await (await owner.get(`/staff/versions/${initial.id}`)).json() as { sha256: string };
    const path = `/mods/pinned-client/releases/7.4.91/${baseline.sha256}`;
    const original = await (await api(path)).json();
    expect(original).toMatchObject({ release: { statement: expect.any(String), signature: expect.any(String) } });
    expect((await api(`/mods/pinned-client/releases/7.4.90/${baseline.sha256}`)).status).toBe(404);
    const player = await signIn("2535400000006197", "RemovalUser");
    const { client } = await login({ xuid: "2535400000006197" });
    const { client: other } = await login({ xuid: "2535400000006196" });
    open.push(client, other);
    expect((await player.post("/mods/pinned-client/send")).status).toBe(200);
    const pushed = await next(client, "library selection") as { mods: { slug: string; sha256: string; sent_at: string }[] };
    const selected = pushed.mods[0]!;
    const remove = { type: "mod_library_remove", slug: selected.slug, sha256: selected.sha256, sent_at: selected.sent_at };
    other.send(remove);
    expect(await next(other, "other account removal acknowledgement")).toMatchObject({ type: "mod_library", mods: [] });
    client.send({ ...remove, sent_at: "2000-01-01T00:00:00.000Z" });
    expect(await next(client, "stale removal acknowledgement")).toMatchObject({ mods: [{ slug: "pinned-client" }] });
    client.send(remove);
    expect(await next(client, "exact removal acknowledgement")).toMatchObject({ mods: [] });
    expect(await (await player.get("/me")).json()).toMatchObject({ library: [] });
    const updated = await (await submit(creator, "pinned-client", "7.4.92", { hud: true })).json() as { id: string };
    expect((await owner.post(`/staff/versions/${updated.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect(await (await api(path)).json()).toEqual(original);
    expect((await api(`/mods/other-project/releases/7.4.91/${baseline.sha256}`)).status).toBe(404);
    expect((await owner.post(`/staff/versions/${initial.id}/pull`, { reason: "Synthetic revoked release" })).status).toBe(200);
    expect((await api(path)).status).toBe(404);
    const response = await api("/mods/revocations");
    const text = await response.text();
    const body = JSON.parse(text) as { issued_at: number; expires_at: number };
    expect(body.issued_at).toBeLessThanOrEqual(Date.now());
    expect(body.expires_at - body.issued_at).toBe(15 * 60_000);
    expect(await verifies(text, response.headers.get("X-Cinnabar-Signature")!)).toBe(true);
  });

  it("authenticates uploads before reading bodies and no longer serves the scanner protocol", async () => {
    expect((await api("/submissions", { method: "POST", body: "invalid body" })).status).toBe(401);
    expect((await api("/internal/marketplace/claim", { method: "POST", headers: { Authorization: "Bearer test-scanner-token" } })).status).toBe(404);
    expect((await api("/staff/queue", { headers: { Authorization: "Bearer test-scanner-token" } })).status).toBe(401);
    const creator = await signIn("2535400000006101", "Uploader");
    expect((await api("/submissions", { method: "POST", body: "invalid body", headers: { Cookie: creator.cookie } })).status).toBe(403);
  });

  it("stores uploads in the file bucket and publishes them on approval without an automated scan", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006102", "PendingUploader");
    const v = await (await submit(creator, "pending-mod", "1.0.0", { hud: true })).json() as any;
    expect(v).not.toHaveProperty("scan");
    expect(v).not.toHaveProperty("trust");
    expect(await env.MOD_FILES.head(`mods/${v.sha256}`)).not.toBeNull();
    expect((await api(`/mods/assets/${v.sha256}`)).status).toBe(404);
    const staffFile = await owner.get(`/staff/versions/${v.id}/file`);
    expect(staffFile.status).toBe(200);
    expect(new Uint8Array(await staffFile.arrayBuffer())).toEqual(new Uint8Array(await (await env.MOD_FILES.get(`mods/${v.sha256}`))!.arrayBuffer()));
    expect((await owner.post(`/staff/versions/${v.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect((await api(`/mods/assets/${v.sha256}`)).status).toBe(200);
  });

  it("publishes every update only after a staff approval and no longer offers trust or rescans", async () => {
    const { owner, creator } = await approvedProject("manual-update");
    const update = await (await submit(creator, "manual-update", "1.0.1", { hud: true })).json() as any;
    expect(await (await api("/mods/manual-update")).json()).toMatchObject({ version: "1.0.0" });
    expect((await owner.post("/staff/mods/manual-update/trust", { trusted: true, reason: "Retired route" })).status).toBe(404);
    expect((await owner.post(`/staff/versions/${update.id}/rescan`)).status).toBe(404);
    expect((await owner.post(`/staff/versions/${update.id}/decision`, { decision: "approve" })).status).toBe(200);
    const listing = await (await api("/mods/manual-update")).json() as any;
    expect(listing).toMatchObject({ version: "1.0.1", publication: "manual" });
    expect(listing).not.toHaveProperty("scan");
    const statement = JSON.parse(listing.release.statement);
    expect(statement).toMatchObject({ sha256: update.sha256, policy: REVIEW_POLICY, client_revision: CLIENT_REVISION, publication: "manual" });
    expect(statement).not.toHaveProperty("scan_job");
  });

  it("returns releases the retired scanner queued for automatic publication to staff review", async () => {
    const { owner, creator, initial } = await approvedProject("queued-automatic");
    const pending = await (await submit(creator, "queued-automatic", "1.0.1", { hud: true })).json() as any;
    await runInDurableObject(hub(), (_: Hub, state) => {
      const sql = state.storage.sql;
      // Model a store from before this upgrade: an automatic release already published and another queued behind it.
      sql.exec("UPDATE mod_pipeline SET publish_mode = 'automatic' WHERE version_id IN (?, ?)", Number(initial.id), Number(pending.id));
      sql.exec("UPDATE mod_versions SET note = 'Established creator; checks passed', decided_at = ? WHERE id = ?", Date.now(), Number(pending.id));
      sql.exec("CREATE TABLE IF NOT EXISTS scan_ai_days (day INTEGER PRIMARY KEY, neurons INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0)");
      sql.exec("DELETE FROM market_schema WHERE version = 12");
      const store = new MarketplaceStore(sql, new Set([`${OWNER}@test.invalid`]));
      expect(sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'scan_ai_days'").toArray()).toHaveLength(0);
      expect(store.publicationReady(Number(pending.id))).toBeNull();
      expect(store.pendingPublications(Date.now())).not.toContain(Number(pending.id));
    });
    expect(await (await owner.get(`/staff/versions/${pending.id}`)).json()).toMatchObject({ status: "submitted", publication: null, note: "", decided_at: null });
    await hub().recoverModPublications();
    const history = (await (await api("/mods/queued-automatic")).json() as any).history;
    expect(history).toEqual([expect.objectContaining({ version: "1.0.0", publication: "automatic" })]);
    expect((await owner.post(`/staff/versions/${pending.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect(await (await api("/mods/queued-automatic")).json()).toMatchObject({ version: "1.0.1", publication: "manual" });
  });

  it("does not replace approved listing text with an unreviewed edit", async () => {
    const { creator, owner } = await approvedProject("snapshot-mod");
    const edit = await (await submit(creator, "snapshot-mod", "2.0.0", { hud: true }, { description: "Unreviewed text", name: "Changed name" })).json() as any;
    expect(await (await api("/mods/snapshot-mod")).json()).toMatchObject({ name: "snapshot-mod", description: "", version: "1.0.0" });
    await owner.post(`/staff/versions/${edit.id}/decision`, { decision: "approve" });
    expect(await (await api("/mods/snapshot-mod")).json()).toMatchObject({ name: "Changed name", description: "Unreviewed text", version: "2.0.0" });
  });

  it("recovers publication after a stored file is restored without exposing an unsigned release", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006105", "RecoveryCreator");
    const v = await (await submit(creator, "recovery-mod", "1.0.0", { hud: true })).json() as any;
    const key = `mods/${v.sha256}`;
    const bytes = await (await env.MOD_FILES.get(key))!.arrayBuffer();
    await env.MOD_FILES.delete(key);
    expect((await owner.post(`/staff/versions/${v.id}/decision`, { decision: "approve" })).status).toBe(503);
    expect((await api("/mods/recovery-mod")).status).toBe(404);
    expect((await creator.post("/mods/recovery-mod/send")).status).toBe(404);
    await env.MOD_FILES.put(key, bytes);
    await hub().recoverModPublications();
    expect((await api("/mods/recovery-mod")).status).toBe(200);
  });

  it("rechecks listing visibility after signing work and cannot commit an old publication ticket", async () => {
    const { creator } = await approvedProject("race-mod");
    const v = await (await submit(creator, "race-mod", "1.0.1", { hud: true })).json() as any;
    await runInDurableObject(hub(), (_: Hub, state) => {
      const sql = state.storage.sql;
      const store = new MarketplaceStore(sql, new Set([`${OWNER}@test.invalid`]));
      // Record a complete approval without going through the Hub, which would sign and publish it at once.
      sql.exec(`INSERT INTO mod_approvals (version_id, account_id, admin, at)
        SELECT ?, account_id, 1, ? FROM identities WHERE provider = 'google' AND subject = ?`, Number(v.id), Date.now(), OWNER);
      sql.exec("UPDATE mod_pipeline SET publish_mode = 'manual' WHERE version_id = ?", Number(v.id));
      const candidate = store.publicationReady(Number(v.id))!;
      expect(candidate).not.toBeNull();
      sql.exec("UPDATE mod_listings SET hidden = 1 WHERE slug = ?", "race-mod");
      expect(store.publish(Number(v.id), candidate.statement, "signature-from-outdated-ticket", Date.now())).toBe(false);
      sql.exec("UPDATE mod_listings SET hidden = 0 WHERE slug = ?", "race-mod");
      sql.exec("DELETE FROM mod_approvals WHERE version_id = ?", Number(v.id));
      sql.exec("UPDATE mod_pipeline SET publish_mode = NULL WHERE version_id = ?", Number(v.id));
    });
    expect(await (await api("/mods/race-mod")).json()).toMatchObject({ version: "1.0.0" });
  });

  it("publishes the approved component's icon and keeps pending icons private alongside four gallery images", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006110", "IconCreator");
    /** Uploads a version with binary icon metadata and optional legacy screenshots. */
    const uploadIcon = async (version: string, png: Uint8Array | null, gallery = false) => {
      const form = new FormData();
      form.set("listing", JSON.stringify({ slug: "icon-mod", name: "Icon mod", summary: "A mod with its own icon.", version }));
      form.set("file", new File([component([["version", version], ["cinnabar:grants", "{}"], ...(png ? [[ICON_SECTION, png] as [string, Uint8Array]] : [])])], "icon-mod.wasm"));
      if (gallery) for (let i = 0; i < 4; i++) form.append("images", new File([pngIcon(2, 2, i)], `Screenshot${i}.png`));
      const response = await upload(creator, form);
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json() as any;
    };
    const firstPng = pngIcon(), first = await uploadIcon("1.0.0", firstPng, true);
    expect(first).toMatchObject({ icon: expect.stringMatching(new RegExp(`^/v1/me/mods/${first.id}/media/[a-f0-9]{64}$`)), icon_error: null });
    expect(first.gallery).toHaveLength(4);
    expect(first.gallery.every((item: any) => item.role !== "icon")).toBe(true);
    const hash = first.icon.split("/").at(-1);
    const stored = await env.MOD_FILES.get(`media/${hash}`);
    expect(stored?.httpMetadata?.contentType).toBe("image/png");
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(firstPng);
    const preview = await creator.get(first.icon.slice(3));
    expect(preview.headers.get("Content-Type")).toBe("image/png");
    expect(preview.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(firstPng);
    expect((await api(first.icon.slice(3))).status).toBe(404);
    expect((await api(`/mods/media/${hash}`)).status).toBe(404);
    expect((await api("/mods/icon-mod")).status).toBe(404);
    expect(await (await owner.get(`/staff/versions/${first.id}`)).json()).toMatchObject({ icon: first.icon });
    expect(await (await creator.get("/me/mods")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: first.id, icon: first.icon })]));
    expect((await owner.post(`/staff/versions/${first.id}/decision`, { decision: "approve" })).status).toBe(200);
    const publicIcon = `/v1/mods/media/${hash}`;
    const firstPublic = await (await api("/mods/icon-mod")).json() as any;
    expect(firstPublic.icon).toBe(publicIcon);
    expect(firstPublic.gallery).toHaveLength(4);
    expect(firstPublic.icon_error).toBeUndefined();
    const signedMedia = JSON.parse(firstPublic.release.statement).media;
    expect(signedMedia).toHaveLength(5);
    expect(signedMedia.find((item: any) => item.role === "icon")).toMatchObject({ sha256: hash, bytes: firstPng.length, type: "image/png" });
    expect(await (await api("/mods")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ slug: "icon-mod", icon: publicIcon })]));
    const publicImage = await api(publicIcon.slice(3));
    expect(publicImage.status).toBe(200);
    expect(publicImage.headers.get("Content-Type")).toBe("image/png");
    expect(publicImage.headers.get("Cache-Control")).toBe("no-store");
    expect(publicImage.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await publicImage.arrayBuffer())).toEqual(firstPng);

    const second = await uploadIcon("1.0.1", pngIcon(1, 1, 200));
    expect(second.icon).not.toBe(first.icon);
    expect(second.gallery).toEqual([]);
    const secondPublicIcon = `/v1/mods/media/${second.icon.split("/").at(-1)}`;
    expect((await api(secondPublicIcon.slice(3))).status).toBe(404);
    expect((await creator.get(second.icon.slice(3))).status).toBe(200);
    expect(await (await api("/mods/icon-mod")).json()).toMatchObject({ version: "1.0.0", icon: publicIcon });
    expect(await (await api("/mods")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ slug: "icon-mod", icon: publicIcon })]));
    expect(await (await api("/mods/icon-mod")).json()).toMatchObject({ version: "1.0.0", icon: publicIcon });
    expect((await owner.post(`/staff/versions/${second.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect(await (await api("/mods/icon-mod")).json()).toMatchObject({ version: "1.0.1", icon: secondPublicIcon, gallery: [] });
    expect((await api(secondPublicIcon.slice(3))).status).toBe(200);

    const missing = await uploadIcon("1.0.2", null);
    expect(missing).toMatchObject({ icon: null, icon_error: null });
    expect((await owner.post(`/staff/versions/${missing.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect(await (await api("/mods/icon-mod")).json()).toMatchObject({ version: "1.0.2", icon: null, gallery: [] });
    // Withdrawal uses the same indexed visibility checks as gallery media.
    expect((await owner.post(`/staff/versions/${second.id}/pull`, { reason: "Withdraw icon" })).status).toBe(200);
    expect((await api(secondPublicIcon.slice(3))).status).toBe(404);
  });

  it("accepts an unusable icon, retaining its diagnostic only in creator and staff version views", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006111", "BadIconCreator");
    const form = new FormData();
    form.set("listing", JSON.stringify({ slug: "bad-icon-mod", name: "Bad icon", summary: "A placeholder icon fixture.", version: "1.0.0" }));
    form.set("file", new File([component([[ICON_SECTION, "not a PNG"]])], "bad-icon-mod.wasm"));
    const response = await upload(creator, form);
    expect(response.status).toBe(200);
    const version = await response.json() as any;
    expect(version).toMatchObject({ icon: null, icon_error: "The icon is not a PNG.", gallery: [] });
    expect(await (await owner.get(`/staff/versions/${version.id}`)).json()).toMatchObject({ icon: null, icon_error: version.icon_error });
    expect(await (await creator.get("/me/mods")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: version.id, icon_error: version.icon_error })]));
    expect((await owner.post(`/staff/versions/${version.id}/decision`, { decision: "approve" })).status).toBe(200);
    const listing = await (await api("/mods/bad-icon-mod")).json() as any;
    expect(listing.icon).toBeNull();
    expect(listing.icon_error).toBeUndefined();
    expect(JSON.parse(listing.release.statement).media).toEqual([]);
  });

  it("stores images with components and publishes them after approval", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006106", "ImageCreator");
    const form = new FormData();
    form.set("listing", JSON.stringify({ slug: "image-mod", name: "Image mod", summary: "A mod with a screenshot.", version: "1.0.0",
      category: "Interface", license: "MIT", notes: "Initial screenshot release" }));
    form.set("file", new File([component([["cinnabar:grants", "{}"]])], "image-mod.wasm"));
    const png = pngIcon(1, 1, 90);
    form.append("images", new File([png], "Screenshot.png", { type: "image/png" }));
    form.set("image_metadata", JSON.stringify([{ caption: "HUD screenshot", alt: "Coordinates above the hotbar" }]));
    const result = await upload(creator, form);
    expect(result.status).toBe(200);
    const v = await result.json() as any;
    expect(v).toMatchObject({ category: "Interface", license: "MIT", notes: "Initial screenshot release", icon: null, icon_error: null });
    expect(v.gallery[0]).toMatchObject({ caption: "HUD screenshot", alt: "Coordinates above the hotbar" });
    const mediaHash = v.gallery[0].sha256;
    expect(await env.MOD_FILES.head(`media/${mediaHash}`)).not.toBeNull();
    expect((await api(`/mods/media/${mediaHash}`)).status).toBe(404);
    const privatePath = `/me/mods/${v.id}/media/${mediaHash}`;
    expect((await creator.get(privatePath)).status).toBe(200);
    expect((await owner.get(privatePath)).status).toBe(200);
    expect((await api(privatePath)).status).toBe(404);
    const stranger = await signIn("2535400000006108", "ImageStranger");
    expect((await stranger.get(privatePath)).status).toBe(404);
    await owner.post(`/staff/versions/${v.id}/decision`, { decision: "approve" });
    const publicView = await (await api("/mods/image-mod")).json() as any;
    expect(publicView).toMatchObject({ license: "MIT", category: "Interface", status: "approved", grants: {},
      history: [{ notes: "Initial screenshot release", publication: "manual" }] });
    expect(publicView).not.toHaveProperty("scan");
    const image = await api(`/mods/media/${mediaHash}`);
    expect(image.status).toBe(200); expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(png);
    await owner.post(`/staff/versions/${v.id}/pull`, { reason: "Withdraw screenshot" });
    expect((await api(`/mods/media/${mediaHash}`)).status).toBe(404);
  });

  it("upgrades pre-pipeline releases without moving stored files and holds them for a fresh review", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000006107", "LegacyCreator");
    const v = await (await submit(creator, "legacy-mod", "0.9.7", { hud: true })).json() as any;
    const key = `mods/${v.sha256}`;
    const bytes = await (await env.MOD_FILES.get(key))!.arrayBuffer();
    await runInDurableObject(hub(), (_: Hub, state) => {
      // Older stores retain this unused column; upgrades must work without rebuilding the table.
      state.storage.sql.exec("ALTER TABLE mod_pipeline ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0");
      state.storage.sql.exec("DELETE FROM mod_pipeline WHERE version_id = ?", Number(v.id));
      state.storage.sql.exec("UPDATE mod_versions SET status = 'approved', signature = 'old-signature' WHERE id = ?", Number(v.id));
      state.storage.sql.exec("DELETE FROM market_schema WHERE version = 1");
      new MarketplaceStore(state.storage.sql, new Set([`${OWNER}@test.invalid`]));
    });
    expect((await api(`/mods/assets/${v.sha256}`)).status).toBe(404);
    const file = await owner.get(`/staff/versions/${v.id}/file`);
    expect(file.status).toBe(200); expect(await file.arrayBuffer()).toEqual(bytes);
    expect((await owner.post(`/staff/versions/${v.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect((await api("/mods/legacy-mod")).status).toBe(200);
  });

  it("rejects unmatched or oversized image captions before storing a release", async () => {
    const creator = await signIn("2535400000006109", "MetadataCreator");
    for (const metadata of [[], [{ caption: "x".repeat(161), alt: "" }], [{ caption: "Caption", alt: null }], [{ caption: "Lone \ud83d", alt: "" }]]) {
      const form = new FormData();
      form.set("listing", JSON.stringify({ slug: "bad-image-meta", name: "Bad metadata", summary: "A metadata validation fixture.", version: "1.0.0" }));
      form.set("file", new File([component([])], "fixture.wasm"));
      form.append("images", new File([new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,0])], "fixture.png"));
      form.set("image_metadata", JSON.stringify(metadata));
      expect((await upload(creator, form)).status).toBe(422);
    }
    expect(await (await creator.get("/me/mods")).json()).toEqual([]);
  });
});

describe("marketplace revision-checked updates", () => {
  const revision = () => contract.api_revision;
  const unknownRevision = "f".repeat(40);
  const installedHash = "0".repeat(64);
  /** Build the complete anonymous update URL; overrides exercise the schema at the HTTP boundary. */
  function updateUrl(slug: string, overrides: Record<string, string> = {}) {
    return `/mods/${slug}/update?${new URLSearchParams({ api_revisions: revision(), host_revision: "a".repeat(40),
      current_version: "1.0.0", current_sha256: installedHash, ...overrides })}`;
  }
  let creatorId = 2535400000008500n;
  /** Publish a synthetic component through the real submission and staff-signing paths. */
  async function project(slug: string, versions = ["1.1.0"], apiRevisions: Record<string, string | null> = {}) {
    const owner = await signIn(OWNER, "OreKeeper");
    const username = `Updater${String(++creatorId).slice(-4)}`;
    const creator = await signIn(String(creatorId), username);
    const releases: { id: string; sha256: string }[] = [];
    for (const version of versions) {
      const response = await submit(creator, slug, version, { hud: true });
      expect(response.status).toBe(200);
      const release = await response.json() as { id: string; sha256: string };
      // Model releases validated under historical client pins, before building their signed statements.
      if (Object.hasOwn(apiRevisions, version)) await runInDurableObject(hub(), (_: Hub, state) => {
        state.storage.sql.exec("UPDATE mod_versions SET api_revision = ? WHERE id = ?", apiRevisions[version]!, Number(release.id));
      });
      expect((await owner.post(`/staff/versions/${release.id}/decision`, { decision: "approve" })).status).toBe(200);
      releases.push(release);
    }
    return { owner, creator, username, releases };
  }

  it("returns the numerically newest compatible newer signed release anonymously", async () => {
    const { releases } = await project("update-selection", ["1.2.0", "1.10.0", "1.9.0"]);
    const response = await api(updateUrl("update-selection"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("must-revalidate");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = await response.json() as any;
    expect(Object.keys(body)).toEqual(["release"]);
    expect(Object.keys(body.release)).toEqual(["statement", "signature"]);
    expect(Object.keys(JSON.parse(body.release.statement))).toEqual(["approved_at", "approvers", "bytes", "grants", "sha256",
      "slug", "version", "metadata", "media", "policy", "client_revision", "publication", "api_revision"]);
    expect(await verifies(body.release.statement, body.release.signature)).toBe(true);
    expect(JSON.parse(body.release.statement)).toMatchObject({ slug: "update-selection", version: "1.10.0",
      sha256: releases[1]!.sha256, api_revision: revision() });
    expect(revision()).toMatch(/^[0-9a-f]{40}$/);
    const exact = await (await api(`/mods/update-selection/releases/1.10.0/${releases[1]!.sha256}`)).json();
    expect(body).toEqual(exact);
  });

  it("selects the next distinct digest when the newest digest is installed", async () => {
    const { releases } = await project("distinct-update", ["1.1.0", "1.2.0", "1.3.0"]);
    const update = await api(updateUrl("distinct-update", { current_sha256: releases[2]!.sha256 }));
    const { release } = await update.json() as { release: { statement: string; signature: string } };
    expect(JSON.parse(release.statement)).toMatchObject({ version: "1.2.0", sha256: releases[1]!.sha256 });
    expect(await verifies(release.statement, release.signature)).toBe(true);
  });

  it("returns no update without a supported API, newer version and different digest", async () => {
    const { releases } = await project("update-no-fallback");
    const cases: Record<string, string>[] = [{ api_revisions: unknownRevision }, { current_version: "1.1.0" },
      { current_version: "9.0.0" }, { current_sha256: releases[0]!.sha256 }];
    for (const overrides of cases) {
      const response = await api(updateUrl("update-no-fallback", overrides));
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    const response = await api(updateUrl("update-no-fallback", { api_revisions: `${unknownRevision},${revision()}` }));
    expect(response.status).toBe(200);
  });

  it("skips a higher incompatible release and excludes versions without stored API revisions", async () => {
    await project("update-generations", ["1.1.0", "2.0.0", "3.0.0"], { "2.0.0": unknownRevision, "3.0.0": null });
    const response = await api(updateUrl("update-generations"));
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(JSON.parse(body.release.statement)).toMatchObject({ version: "1.1.0", api_revision: revision() });
    expect(await verifies(body.release.statement, body.release.signature)).toBe(true);
    expect((await api(updateUrl("update-generations", { current_version: "2.0.0" }))).status).toBe(204);
    const both = await (await api(updateUrl("update-generations", { api_revisions: `${revision()},${unknownRevision}` }))).json() as any;
    expect(JSON.parse(both.release.statement).version).toBe("2.0.0");
    expect((await api(updateUrl("update-generations", { api_revisions: "e".repeat(40) }))).status).toBe(204);
  });

  it("requires every publication gate and immediately applies pulls, hiding and creator suspension", async () => {
    const { releases, owner, username } = await project("update-gates", ["1.1.0", "1.2.0"]);
    const newest = Number(releases[1]!.id);
    const url = updateUrl("update-gates", { current_version: "1.1.0" });
    expect((await api(url)).status).toBe(200);
    const gates = [
      ["UPDATE mod_versions SET status = 'submitted' WHERE id = ?", "UPDATE mod_versions SET status = 'approved' WHERE id = ?"],
      ["UPDATE mod_versions SET signature = NULL WHERE id = ?", ""],
      ["UPDATE mod_versions SET statement = NULL WHERE id = ?", ""],
    ];
    const original = await (await api(`/mods/update-gates/releases/1.2.0/${releases[1]!.sha256}`)).json() as any;
    for (const [disable, restore] of gates) {
      await runInDurableObject(hub(), (_: Hub, state) => {
        state.storage.sql.exec(disable!, newest);
        // Keep recovery from signing the synthetic submitted version during this check.
        state.storage.sql.exec("UPDATE mod_pipeline SET next_attempt_at = NULL WHERE version_id = ?", newest);
      });
      await hub().recoverModPublications();
      const response = await api(url);
      expect(response.status, disable).toBe(204);
      expect(await response.text()).toBe("");
      await runInDurableObject(hub(), (_: Hub, state) => {
        if (restore) state.storage.sql.exec(restore, newest);
        else state.storage.sql.exec("UPDATE mod_versions SET statement = ?, signature = ? WHERE id = ?", original.release.statement, original.release.signature, newest);
      });
      await hub().recoverModPublications();
      expect((await api(url)).status).toBe(200);
    }
    expect((await owner.post(`/staff/versions/${newest}/pull`, { reason: "Synthetic update pull" })).status).toBe(200);
    expect((await api(url)).status).toBe(204);
    const fallback = await (await api(updateUrl("update-gates"))).json() as any;
    expect(JSON.parse(fallback.release.statement).version).toBe("1.1.0");
    expect((await owner.post("/staff/mods/update-gates/hide", { hidden: true, reason: "Synthetic visibility hold" })).status).toBe(200);
    const hidden = await api(updateUrl("update-gates"));
    expect(hidden.status).toBe(404);
    expect(hidden.headers.get("Cache-Control")).toBe("no-store");
    expect((await owner.post("/staff/mods/update-gates/hide", { hidden: false, reason: "Reviewed" })).status).toBe(200);
    expect((await owner.post("/staff/people/suspend", { username, suspended: true, reason: "Synthetic creator hold" })).status).toBe(200);
    expect((await api(updateUrl("update-gates"))).status).toBe(404);
    expect((await owner.post("/staff/people/suspend", { username, suspended: false, reason: "Reviewed" })).status).toBe(200);
    expect((await api(updateUrl("update-gates"))).status).toBe(200);
  });

  it("keeps legacy statements byte-identical through the additive migration without inventing compatibility", async () => {
    const { releases } = await project("update-legacy");
    const exactUrl = `/mods/update-legacy/releases/1.1.0/${releases[0]!.sha256}`;
    const original = await (await api(exactUrl)).json() as any;
    const oldFields = JSON.parse(original.release.statement);
    delete oldFields.api_revision;
    const statement = JSON.stringify(oldFields);
    const signature = await signText(env.MARKETPLACE_SIGNING_KEY!, statement);
    await runInDurableObject(hub(), (_: Hub, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE mod_versions SET statement = ?, signature = ? WHERE id = ?", statement, signature, Number(releases[0]!.id));
      sql.exec("DROP INDEX mod_versions_updates");
      sql.exec("ALTER TABLE mod_versions DROP COLUMN api_revision");
      sql.exec("DELETE FROM market_schema WHERE version = 6");
      const restored = new MarketplaceStore(sql, new Set([`${OWNER}@test.invalid`]));
      new MarketplaceStore(sql, new Set([`${OWNER}@test.invalid`])); // Reopening is idempotent.
      expect(sql.exec<{ api_revision: string | null }>("SELECT api_revision FROM mod_versions WHERE id = ?", Number(releases[0]!.id)).one().api_revision).toBeNull();
      expect(restored.statement(Number(releases[0]!.id))).toBe(statement);
    });
    await hub().recoverModPublications();
    expect(await (await api(exactUrl)).json()).toEqual({ release: { statement, signature } });
    expect(await verifies(statement, signature)).toBe(true);
    expect((await api(updateUrl("update-legacy"))).status).toBe(204);
  });

  it("records the pinned API revision at submission and signs it on approval", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn(String(++creatorId), "PendingUpdater");
    const submitted = await submit(creator, "update-submission-pin", "1.1.0", { hud: true });
    expect(submitted.status).toBe(200);
    const { id } = await submitted.json() as { id: string };
    await runInDurableObject(hub(), (_: Hub, state) => {
      expect(state.storage.sql.exec<{ api_revision: string }>("SELECT api_revision FROM mod_versions WHERE id = ?", Number(id)).one().api_revision).toBe(revision());
    });
    expect((await api(updateUrl("update-submission-pin"))).status).toBe(204);
    expect((await owner.post(`/staff/versions/${id}/decision`, { decision: "approve" })).status).toBe(200);
    const selected = await (await api(updateUrl("update-submission-pin"))).json() as any;
    expect(JSON.parse(selected.release.statement).api_revision).toBe(revision());
    expect(await verifies(selected.release.statement, selected.release.signature)).toBe(true);
  });

  it("projects updates without reading unrelated releases", async () => {
    await project("update-index");
    await runInDurableObject(hub(), (_: Hub, state) => {
      const sql = state.storage.sql;
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const counting = { exec: (query: string, ...bindings: SqlStorageValue[]) => {
        const cursor = sql.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      } } as unknown as SqlStorage;
      const store = new MarketplaceStore(counting, new Set([`${OWNER}@test.invalid`]));
      const rowsRead = () => {
        cursors.length = 0;
        expect(store.projections(["update-index"])[0]?.snapshot?.updates).toHaveLength(1);
        expect(cursors).toHaveLength(1);
        return cursors.reduce((total, cursor) => total + cursor.rowsRead, 0);
      };
      const before = rowsRead();
      sql.exec(`INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at)
        SELECT 'update-unrelated', creator, name, summary, description, source, created_at FROM mod_listings WHERE slug = 'update-index'`);
      for (let i = 0; i < 200; i++) {
        const id = sql.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status,
          submitted_at, signature, statement, api_revision) VALUES ('update-unrelated', ?, ?, 1, '{}', 0, 'approved', 0, 'fixture', 'fixture', ?) RETURNING id`,
          `0.0.${i}`, i.toString(16).padStart(64, "b"), revision()).one().id;
        sql.exec("INSERT INTO mod_pipeline (version_id, metadata, job_id, state) VALUES (?, '{}', ?, 'complete')", id, `update-unrelated-${i}`);
      }
      expect(rowsRead()).toBe(before);
      expect(sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT * FROM mod_versions WHERE slug = ? AND api_revision IN (?)", "update-index", revision()).toArray()
        .some(row => row.detail.includes("mod_versions_updates"))).toBe(true);
    });
  });

  it("rejects malformed queries and distinguishes missing listings from no update", async () => {
    await hub().recoverModPublications();
    const valid = { api_revisions: "b".repeat(40), host_revision: "a".repeat(40), current_version: "1.0.0", current_sha256: installedHash };
    const bad: Record<string, string>[] = [];
    for (const key of Object.keys(valid)) {
      const missing: Record<string, string> = { ...valid };
      delete missing[key];
      bad.push(missing, { ...valid, [key]: "" });
    }
    for (const extra of [{ host_revision: "a".repeat(39) }, { host_revision: "A".repeat(40) },
      { api_revisions: "b".repeat(39) }, { api_revisions: `${"b".repeat(40)},` },
      { api_revisions: Array(257).fill("b".repeat(40)).join(",") }, { api_revisions: "B".repeat(40) },
      { current_version: "1.0.0-beta" }, { current_version: "01.0.0" }, { current_version: "1.0" },
      { current_sha256: "a".repeat(63) }, { current_sha256: "A".repeat(64) }]) bad.push({ ...valid, ...extra });
    for (const query of bad) {
      const response = await api(`/mods/update-missing/update?${new URLSearchParams(query)}`);
      expect(response.status, JSON.stringify(query)).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    const response = await api(updateUrl("update-missing", { api_revisions: Array(256).fill("b".repeat(40)).join(",") }));
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

/** Publishes `slug` from a fresh creator with one owner approval. */
async function published(owner: Browser, creatorXuid: string, slug: string) {
  const creator = await signIn(creatorXuid, `Maker${creatorXuid.slice(-4)}`);
  const v = await (await submit(creator, slug, "1.0.0", { hud: true })).json() as { id: string };
  expect((await owner.post(`/staff/versions/${v.id}/decision`, { decision: "approve" })).status).toBe(200);
  return { creator, v };
}

describe("moderation input and targeting", () => {
  it("keeps pull reasons well-formed so every client can parse the signed revocation list", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const { v } = await published(owner, "2535400000007101", "unicode-pull");
    expect((await owner.post(`/staff/versions/${v.id}/pull`, { reason: "Broken \ud83d" })).status).toBe(422);
    // The 500th UTF-16 unit is the emoji's high surrogate.
    const reason = `${"a".repeat(499)}\u{1F600} and more`;
    expect((await owner.post(`/staff/versions/${v.id}/pull`, { reason })).status).toBe(200);
    const text = await (await api("/mods/revocations")).text();
    expect(text).not.toMatch(/\\ud[89a-f]/i);
    const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(new TextEncoder().encode(text));
    const revoked = (JSON.parse(strict) as { revoked: { slug: string; reason: string }[] }).revoked;
    const entry = revoked.find((r) => r.slug === "unicode-pull")!;
    expect(entry.reason.isWellFormed()).toBe(true);
    expect(entry.reason).toBe(`${"a".repeat(499)}\u{1F600}`);
  });

  it("refuses ill-formed staff and creator text before it reaches stored or signed bodies", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000007102", "TextCreator");
    const bad = await submit(creator, "lone-text", "1.0.0", { hud: true }, { name: "Lone \udc00" });
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ fields: { name: expect.any(String) } });
    const commands = await submit(creator, "lone-text", "1.0.0", { commands: ["lone\ud83d"] }, { source: "https://github.com/cinnabar-mc/lone-text" });
    expect(commands.status).toBe(422);
    expect(await commands.json()).toMatchObject({ error: expect.stringContaining("Unicode") });
    const v = await (await submit(creator, "lone-text", "1.0.0", { hud: true })).json() as { id: string };
    expect((await owner.post(`/staff/versions/${v.id}/decision`, { decision: "changes", note: "Fix \ud83d" })).status).toBe(422);
    expect((await owner.post(`/staff/versions/${v.id}/decision`, { decision: "approve" })).status).toBe(200);
    const reporter = await signIn("2535400000007103", "TextReporter");
    expect((await reporter.post("/mods/lone-text/reports", { reason: "broken", details: "It crashes on load \ud83d" })).status).toBe(422);
    expect((await owner.post("/staff/mods/lone-text/hide", { hidden: false, reason: "Audit \ud83d" })).status).toBe(422);
  });

  it("makes legacy stored text well-formed in signed release statements", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const creator = await signIn("2535400000007104", "LegacyTxtCreator");
    const v = await (await submit(creator, "legacy-text", "1.0.0", { hud: true })).json() as { id: string };
    await runInDurableObject(hub(), (_: Hub, state) => {
      const row = state.storage.sql.exec<{ metadata: string }>("SELECT metadata FROM mod_pipeline WHERE version_id = ?", Number(v.id)).one();
      // JSON keeps the lone surrogate as an ASCII escape, so it survives storage.
      const metadata = JSON.stringify({ ...JSON.parse(row.metadata), name: "Legacy \ud83d" });
      state.storage.sql.exec("UPDATE mod_pipeline SET metadata = ? WHERE version_id = ?", metadata, Number(v.id));
    });
    expect((await owner.post(`/staff/versions/${v.id}/decision`, { decision: "approve" })).status).toBe(200);
    const { release } = await (await api("/mods/legacy-text")).json() as { release: { statement: string; signature: string } };
    expect(release.statement).not.toMatch(/\\ud[89a-f]/i);
    expect(JSON.parse(release.statement)).toMatchObject({ metadata: { name: "Legacy \ufffd" } });
    expect(await verifies(release.statement, release.signature)).toBe(true);
  });

  it("resolves staff targets by case-insensitive username", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    await signIn("2535400000007111", "Twin");
    const role = await owner.post("/staff/people/role", { username: "TWIN", role: "moderator", reason: "Username target" });
    expect(role.status).toBe(200);
    const suspend = await owner.post("/staff/people/suspend", { username: "twin", suspended: true, reason: "Username target" });
    expect(suspend.status).toBe(200);
    const people = await (await owner.get("/staff/people")).json() as { username: string }[];
    expect(people.map(p => p.username)).toContain("Twin");
  });

  it("refuses reports from suspended accounts and against hidden listings", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    await published(owner, "2535400000007121", "report-gates");
    const details = { reason: "broken", details: "The panel won't close with Escape." };
    const suspended = await signIn("2535400000007122", "SuspReporter");
    expect((await owner.post("/staff/people/suspend", { username: "SuspReporter", suspended: true, reason: "Spam reports" })).status).toBe(200);
    expect((await suspended.post("/mods/report-gates/reports", details)).status).toBe(403);
    const reporter = await signIn("2535400000007123", "HiddenReporter");
    expect((await owner.post("/staff/mods/report-gates/hide", { hidden: true, reason: "Under review" })).status).toBe(200);
    expect((await reporter.post("/mods/report-gates/reports", details)).status).toBe(404);
    const reports = await (await owner.get("/staff/reports")).json() as { slug: string }[];
    expect(reports.filter((r) => r.slug === "report-gates")).toEqual([]);
  });

});

describe("staff conflicts, public load and revocation limits", () => {
  it("refuses staff hiding, restoring or resolving reports on their own mod, and leaves restoring to admins", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const admin = await signIn("2535400000008001", "ConflictAdmin");
    const reviewer = await signIn("2535400000008002", "ConflictReviewer");
    const { creator, v } = await published(owner, "2535400000008003", "conflict-mod");
    await promote(owner, "ConflictAdmin", "admin");
    await promote(owner, "ConflictReviewer", "moderator");
    await promote(owner, "Maker8003", "moderator");
    const hide = (by: Browser, body: unknown) => by.post("/staff/mods/conflict-mod/hide", body);
    expect((await hide(creator, { hidden: true, reason: "Hiding my own mod" })).status).toBe(403);
    expect((await hide(admin, { hidden: true, reason: "Reported as malicious" })).status).toBe(200);
    expect((await hide(creator, { hidden: false, reason: "Restoring my own mod" })).status).toBe(403);
    expect((await hide(reviewer, { hidden: false, reason: "Looks fine to me" })).status).toBe(403);
    // A missing or non-boolean value is not a restoration.
    expect((await hide(admin, { reason: "No explicit value" })).status).toBe(422);
    expect((await hide(admin, { hidden: "false", reason: "String value" })).status).toBe(422);
    expect((await hide(admin, { hidden: 0, reason: "Number value" })).status).toBe(422);
    expect((await api("/mods/conflict-mod")).status).toBe(404);
    expect((await hide(admin, { hidden: false, reason: "Administrative review completed" })).status).toBe(200);
    expect((await api("/mods/conflict-mod")).status).toBe(200);

    // Creators can't clear reports about their own mod, and their updates still wait for staff.
    const reporter = await signIn("2535400000008004", "ConflictReporter");
    expect((await reporter.post("/mods/conflict-mod/reports", { reason: "malicious", details: "It sends my inventory somewhere." })).status).toBe(200);
    const reportId = (await (await owner.get("/staff/reports")).json() as { id: string; slug: string }[]).find(r => r.slug === "conflict-mod")!.id;
    expect((await creator.post(`/staff/reports/${reportId}/resolve`, { note: "Not malicious" })).status).toBe(403);
    expect((await (await owner.get("/staff/reports")).json() as { id: string; status: string }[]).find(r => r.id === reportId)!.status).toBe("open");
    expect((await submit(creator, "conflict-mod", "1.0.1", { hud: true })).status).toBe(200);
    expect(await (await api("/mods/conflict-mod")).json()).toMatchObject({ version: "1.0.0", version_id: v.id });
    expect((await reviewer.post(`/staff/reports/${reportId}/resolve`, { note: "Checked the network calls" })).status).toBe(200);
  });

  it("refuses listing slugs that fixed routes under /mods/ would shadow", async () => {
    const fixed = new Set(marketplaceRoutes.routes.flatMap(route => /^\/mods\/([^/:*]+)/.exec(route.path)?.[1] ?? []));
    expect(fixed).toContain("revocations");
    for (const slug of fixed) {
      expect(validateListing({ slug, name: slug, summary: "A reserved slug fixture.", version: "1.0.0" }).errors.slug, slug).toBeTruthy();
    }
    const creator = await signIn("2535400000008011", "ReservedCreator");
    const refused = await submit(creator, "revocations", "1.0.0", { hud: true });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ fields: { slug: expect.any(String) } });
  });

  it("authorizes public screenshots exactly as before, through a digest index", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const admin = await signIn("2535400000008031", "MediaAdmin");
    await promote(owner, "MediaAdmin", "admin");
    const creator = await signIn("2535400000008032", "MediaCreator");
    /** Uploads a release with one PNG whose digest is unique to `version`, returning the version and image digest. */
    const release = async (version: string) => {
      const form = new FormData();
      form.set("listing", JSON.stringify({ slug: "indexed-media", name: "Indexed media", summary: "A screenshot index fixture.", version }));
      form.set("file", new File([component([["cinnabar:grants", "{}"]])], "indexed-media.wasm"));
      const png = pngIcon(3, 2, Number(version.replaceAll(".", "")));
      form.append("images", new File([png], "screenshot.png", { type: "image/png" }));
      const v = await (await upload(creator, form)).json() as { id: string; sha256: string; gallery: { sha256: string }[] };
      return { id: v.id, sha256: v.sha256, image: v.gallery[0]!.sha256 };
    };
    const status = async (image: string) => (await api(`/mods/media/${image}`)).status;
    const first = await release("1.0.0");
    expect(await status(first.image)).toBe(404);
    expect((await owner.post(`/staff/versions/${first.id}/decision`, { decision: "approve" })).status).toBe(200);
    expect(await status(first.image)).toBe(200);
    // A pending release's screenshot stays private while an older one of the same listing is public.
    const second = await release("1.1.0");
    expect(await status(second.image)).toBe(404);
    expect((await admin.post("/staff/mods/indexed-media/hide", { hidden: true, reason: "Media review" })).status).toBe(200);
    expect(await status(first.image)).toBe(404);
    expect((await admin.post("/staff/mods/indexed-media/hide", { hidden: false, reason: "Media reviewed" })).status).toBe(200);
    expect(await status(first.image)).toBe(200);
    expect((await owner.post("/staff/people/suspend", { username: "MediaCreator", suspended: true, reason: "Media review" })).status).toBe(200);
    expect(await status(first.image)).toBe(404);
    expect((await owner.post("/staff/people/suspend", { username: "MediaCreator", suspended: false, reason: "Media reviewed" })).status).toBe(200);
    expect(await status(first.image)).toBe(200);

    await runInDurableObject(hub(), (_: Hub, state) => {
      const sql = state.storage.sql;
      // Releases stored before the index existed are backfilled once.
      sql.exec("DELETE FROM mod_media");
      sql.exec("DELETE FROM market_schema WHERE version = 4");
      new MarketplaceStore(sql, new Set([`${OWNER}@test.invalid`]));
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const counting = { exec: (query: string, ...bindings: SqlStorageValue[]) => {
        const cursor = sql.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      } } as unknown as SqlStorage;
      const store = new MarketplaceStore(counting, new Set([`${OWNER}@test.invalid`]));
      /** Rows the public checks for the first release read. */
      const rowsRead = () => {
        cursors.length = 0;
        expect(store.mediaAllowed(first.image)).toBe(true);
        expect(store.assetAllowed(first.sha256)).toBe(true);
        expect(store.mediaAllowed(second.image)).toBe(false);
        return cursors.reduce((total, cursor) => total + cursor.rowsRead, 0);
      };
      const before = rowsRead();
      // Many more published releases must not make each anonymous check read more rows.
      sql.exec(`INSERT INTO mod_listings (slug, creator, name, summary, description, source, created_at)
        VALUES ('bulk-media', '2535400000008033', 'Bulk', 'Bulk media fixture.', '', '', 0)`);
      for (let i = 0; i < 200; i++) {
        const hash = i.toString(16).padStart(64, "b");
        const id = sql.exec<{ id: number }>(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at,
          decided_at, signature, statement) VALUES ('bulk-media', ?, ?, 1, '{}', 0, 'approved', 0, 0, 'fixture', 'fixture') RETURNING id`,
          `0.0.${i}`, hash).one().id;
        sql.exec("INSERT INTO mod_pipeline (version_id, metadata, media, job_id, state) VALUES (?, '{}', ?, ?, 'complete')", id,
          JSON.stringify([{ sha256: hash.replace(/b/g, "c"), bytes: 12, type: "image/png", caption: "Bulk" }]), `bulk-media-${i}`);
      }
      sql.exec("DELETE FROM market_schema WHERE version = 4");
      new MarketplaceStore(sql, new Set([`${OWNER}@test.invalid`]));
      expect(store.mediaAllowed((7).toString(16).padStart(64, "b").replace(/b/g, "c"))).toBe(true);
      expect(rowsRead()).toBe(before);
      sql.exec("DELETE FROM mod_media WHERE version_id IN (SELECT id FROM mod_versions WHERE slug = 'bulk-media')");
      sql.exec("DELETE FROM mod_pipeline WHERE version_id IN (SELECT id FROM mod_versions WHERE slug = 'bulk-media')");
      sql.exec("DELETE FROM mod_versions WHERE slug = 'bulk-media'");
      sql.exec("DELETE FROM mod_listings WHERE slug = 'bulk-media'");
    });
    expect(await status(first.image)).toBe(200);
    expect((await owner.post(`/staff/versions/${first.id}/pull`, { reason: "Withdraw indexed screenshot" })).status).toBe(200);
    expect(await status(first.image)).toBe(404);
  });

  it("refreshes signed revocations on pull and each cron tick, never on a read", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const { v } = await published(owner, "2535400000008041", "memo-pull");
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const read = async () => {
        const response = await api("/mods/revocations");
        const text = await response.text();
        expect(await verifies(text, response.headers.get("X-Cinnabar-Signature")!)).toBe(true);
        return { text, body: JSON.parse(text) as { issued_at: number; revoked: { slug: string }[] } };
      };
      const first = await read();
      clock.mockReturnValue(start + 10_000);
      expect((await read()).text).toBe(first.text);
      expect((await owner.post(`/staff/versions/${v.id}/pull`, { reason: "Memo fixture withdrawal" })).status).toBe(200);
      const pulled = await read();
      expect(pulled.body.issued_at).toBe(start + 10_000);
      expect(pulled.body.revoked.map(r => r.slug)).toContain("memo-pull");
      clock.mockReturnValue(start + 70_000);
      expect((await read()).text).toBe(pulled.text);
      await hub().recoverModPublications();
      expect((await read()).body.issued_at).toBe(start + 70_000);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses a pull whose signed revocation list would exceed the client's size budget", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    const { v } = await published(owner, "2535400000008051", "budget-pull");
    const encoder = new TextEncoder();
    await runInDurableObject(hub(), (_: Hub, state) => {
      const sql = state.storage.sql;
      const store = new MarketplaceStore(sql, new Set([`${OWNER}@test.invalid`]));
      // Fill the list to within a few hundred bytes of the budget, tracking each appended entry's size.
      let size = encoder.encode(store.revocations(Date.now())).byteLength;
      for (let i = 0; size < REVOCATION_BUDGET_BYTES - 400; i++) {
        const reason = "r".repeat(Math.max(1, Math.min(500, REVOCATION_BUDGET_BYTES - 400 - size - 150)));
        const entry = { slug: "budget-filler", version: `0.0.${i}`, sha256: "d".repeat(64), reason };
        sql.exec(`INSERT INTO mod_versions (slug, version, sha256, bytes, grants, reach, status, submitted_at, pulled, pull_reason)
          VALUES (?, ?, ?, 1, '{}', 0, 'approved', 0, 1, ?)`, entry.slug, entry.version, entry.sha256, reason);
        size += encoder.encode(JSON.stringify(entry)).byteLength + 1;
      }
      size = encoder.encode(store.revocations(Date.now())).byteLength;
      expect(size).toBeGreaterThanOrEqual(REVOCATION_BUDGET_BYTES - 400);
      expect(size).toBeLessThanOrEqual(REVOCATION_BUDGET_BYTES - 200);
    });
    try {
      const refused = await owner.post(`/staff/versions/${v.id}/pull`, { reason: "x".repeat(500) });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: expect.stringContaining("revocation list") });
      expect((await api("/mods/budget-pull")).status).toBe(200);
      expect(await (await owner.get(`/staff/versions/${v.id}`)).json()).toMatchObject({ pulled: false });
      // A shorter reason still fits, and the list clients download stays within the budget.
      expect((await owner.post(`/staff/versions/${v.id}/pull`, { reason: "Short reason" })).status).toBe(200);
      const served = await (await api("/mods/revocations")).arrayBuffer();
      expect(served.byteLength).toBeLessThanOrEqual(REVOCATION_BUDGET_BYTES);
      expect(new TextDecoder().decode(served)).toContain("budget-pull");
    } finally {
      await runInDurableObject(hub(), (_: Hub, state) => { state.storage.sql.exec("DELETE FROM mod_versions WHERE slug = 'budget-filler'"); });
    }
  });
});

/** The Worker's bindings with a Hub that throws, so a route that reaches the Hub fails instead of answering. */
const noHub = { ...env, HUB: { idFromName() { throw new Error("The Hub was called."); }, get() { throw new Error("The Hub was called."); } } } as unknown as Env;
/** Calls the marketplace routes, which the Worker mounts under `/v1`, with every Hub call failing. */
const withoutHub = (path: string, init?: RequestInit) => marketplaceRoutes.request(`https://api.test${path}`, { redirect: "manual", ...init }, noHub);

/** Unsigned LEB128, as WebAssembly section and name lengths use. */
function leb(value: number): number[] {
  const out: number[] = [];
  do {
    const byte = value & 0x7f;
    value >>>= 7;
    out.push(value ? byte | 0x80 : byte);
  } while (value);
  return out;
}

/** The encoded size of a top-level custom section named `name` holding `data` bytes. */
function sectionSize(name: string, data: number): number {
  const payload = leb(name.length).length + name.length + data;
  return 1 + leb(payload).length + payload;
}

/** A component of `sections` (name and byte count, filled with spaces) followed by a `padding` section bringing it to `total` bytes. */
function sizedComponent(total: number, sections: [string, number][] = []): Uint8Array {
  const used = 8 + sections.reduce((sum, [name, size]) => sum + sectionSize(name, size), 0);
  let padding = total - used - sectionSize("padding", 0);
  while (used + sectionSize("padding", padding) > total) padding--;
  const out = new Uint8Array(total).fill(0x20);
  out.set([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0]);
  let at = 8;
  for (const [name, size] of [...sections, ["padding", padding] as [string, number]]) {
    const header = [0, ...leb(leb(name.length).length + name.length + size), ...leb(name.length), ...new TextEncoder().encode(name)];
    out.set(header, at);
    at += header.length + size;
  }
  expect(at).toBe(total);
  return out;
}

describe("anonymous load, sign-in state and moderation probes", () => {
  const NOT_THIS_BROWSER = `${SITE}/mods/?signin_error=failed`;

  it("starts sign-in without the Hub, sealing the pending sign-in in the browser's cookie", async () => {
    const returnTo = `${SITE}/mods/#/mine`;
    const starts = await Promise.all(Array.from({ length: 20 }, () => withoutHub(`/auth/google/start?return_to=${encodeURIComponent(returnTo)}`)));
    for (const start of starts) expect(start.status).toBe(302);
    const start = starts[0]!;
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const oauth = cookieValue(start, "__Host-cinnabar_oauth");
    expect(start.headers.getSetCookie()[0]).toMatch(/^__Host-cinnabar_oauth=.+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    // Encrypted: neither the state nor the return address is readable in the cookie.
    const plain = atob(oauth.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(oauth.length / 4) * 4, "="));
    expect(oauth).not.toContain(state);
    expect(plain).not.toContain("site.test");
    await runInDurableObject(hub(), (_: Hub, durable) => {
      expect(durable.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'oauth_states'").toArray()).toEqual([]);
    });

    const callback = await api(`/auth/google/callback?code=${encodeURIComponent("2535400000009101:SealedStart")}&state=${state}`,
      { headers: { Cookie: `__Host-cinnabar_oauth=${oauth}` } });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe(returnTo);
    expect(callback.headers.getSetCookie()).toContainEqual(expect.stringMatching(/^__Host-cinnabar_oauth=; Max-Age=0;/));
    // Once the browser drops the cleared cookie, the same callback can't be presented again.
    expect((await api(`/auth/google/callback?code=${encodeURIComponent("2535400000009101:SealedStart")}&state=${state}`)).status).toBe(302);
  });

  it("refuses missing, altered, swapped, foreign, expired and replayed sign-in cookies", async () => {
    const begin = async (path = "/auth/google/start") => {
      const start = await api(path);
      return { state: new URL(start.headers.get("Location")!).searchParams.get("state")!, oauth: cookieValue(start, "__Host-cinnabar_oauth") };
    };
    const callback = (state: string, oauth?: string) => api(`/auth/google/callback?code=${encodeURIComponent("2535400000009102:SealedState")}&state=${state}`,
      oauth === undefined ? undefined : { headers: { Cookie: `__Host-cinnabar_oauth=${oauth}` } });
    const refused = async (response: Response, text = NOT_THIS_BROWSER) => {
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(text);
      expect(response.headers.getSetCookie().some(c => c.startsWith("__Host-cinnabar_session="))).toBe(false);
    };
    const first = await begin();
    const second = await begin();
    await refused(await callback(first.state));
    await refused(await callback(first.state, ""));
    const middle = Math.floor(first.oauth.length / 2);
    await refused(await callback(first.state, first.oauth.slice(0, middle) + (first.oauth[middle] === "A" ? "B" : "A") + first.oauth.slice(middle + 1)));
    await refused(await callback(first.state, first.oauth.slice(0, -4)));
    await refused(await callback(first.state, second.oauth));
    // The bare state, as cookies held before sealing, and a cookie sealed under any other key.
    await refused(await callback(first.state, first.state));
    const pending = { provider: "google", state: first.state, verifier: "v".repeat(43), returnTo: `${SITE}/mods/` };
    await refused(await callback(first.state, await sealSignIn("not-the-deployment-secret", pending, Date.now())));
    // Even a correctly sealed return address must still belong to the website.
    await refused(await callback(first.state, await sealSignIn(env.MARKETPLACE_SIGNING_KEY!, { ...pending, returnTo: "https://evil.test/" }, Date.now())));

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const timed = await begin();
      clock.mockReturnValue(now + OAUTH_STATE_MS);
      await refused(await callback(timed.state, timed.oauth), `${SITE}/mods/?signin_error=failed`);
      clock.mockReturnValue(now + OAUTH_STATE_MS - 1);
      expect((await callback(timed.state, timed.oauth)).status).toBe(302);
    } finally {
      clock.mockRestore();
    }

    // A return address too long to carry in the cookie falls back to the marketplace page.
    const long = await begin(`/auth/google/start?return_to=${encodeURIComponent(`${SITE}/mods/?${"a".repeat(3000)}`)}`);
    expect((await callback(long.state, long.oauth)).headers.get("Location")).toBe(`${SITE}/mods/`);
  });

  it("answers every session-only operation exactly as the Hub would for a caller without a session", async () => {
    const digest = "0".repeat(64);
    for (const op of SESSION_OPS) {
      const call = { op, id: 1, slug: "anonymous-probe", version: "1.0.0", sha256: digest, body: {},
        file: { sha256: digest, bytes: 1, grants: null, media: [] } } as unknown as MarketCall;
      expect(await hub().marketplace(call), op).toEqual(anonymousResult(op));
    }
    expect(anonymousResult("release")).toBeNull();
    expect(anonymousResult("me")).toEqual({ status: 200, body: { account: null, library: [], csrf: null, game_online: false } });
  });

  it("answers anonymous session-only routes without calling the Hub", async () => {
    const json = (method: string, body: unknown = { reason: "Anonymous probe" }) =>
      ({ method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    const form = new FormData();
    form.set("listing", JSON.stringify({ slug: "anonymous-upload", name: "Anonymous", summary: "An anonymous upload probe.", version: "1.0.0" }));
    form.set("file", new File([component([])], "anonymous.wasm"));
    const routes: [string, RequestInit | undefined, MarketCall["op"]][] = [
      ["/me", undefined, "me"], ["/me/mods", undefined, "mine"], [`/me/mods/1/media/${"a".repeat(64)}`, undefined, "private-media"],
      ["/auth/signout", { method: "POST" }, "signout"], ["/me/username", json("POST", { username: "AnonPlayer" }), "username"],
      ["/staff/queue", undefined, "queue"], ["/staff/reports", undefined, "reports"], ["/staff/people", undefined, "people"],
      ["/staff/audit", undefined, "audit"], ["/staff/versions/1", undefined, "version"], ["/staff/versions/1/file", undefined, "version"],
      ["/staff/versions/1/decision", json("POST", { decision: "approve" }), "decide"],
      ["/staff/versions/1/pull", json("POST"), "pull"], ["/staff/reports/1/resolve", json("POST", { note: "Probe" }), "resolve"],
      ["/staff/mods/anonymous-probe/hide", json("POST", { hidden: true, reason: "Probe" }), "hide"],
      ["/staff/people/role", json("POST", { username: "OreKeeper", role: "player", reason: "Probe" }), "role"],
      ["/staff/people/suspend", json("POST", { username: "OreKeeper", suspended: true, reason: "Probe" }), "suspend"],
      ["/mods/anonymous-probe/send", { method: "POST" }, "send"],
      ["/mods/anonymous-probe/remove", json("POST", { sha256: "a".repeat(64), sent_at: new Date(0).toISOString() }), "remove"],
      ["/mods/anonymous-probe/reports", json("POST", { reason: "broken", details: "An anonymous report probe." }), "report"],
      ["/submissions", { method: "POST", body: form }, "upload-auth"],
    ];
    for (const [path, init, op] of routes) {
      const expected = anonymousResult(op)!;
      const answered = await withoutHub(path, init);
      expect(answered.status, path).toBe(expected.status);
      expect(await answered.json(), path).toEqual(expected.body);
      expect(answered.headers.get("Cache-Control"), path).toMatch(/no-store/);
    }
    // Through the whole Worker, an anonymous browser still sees the signed-out shape the website expects.
    expect(await (await api("/me")).json()).toEqual({ account: null, library: [], csrf: null, game_online: false });
    expect(await (await api("/staff/queue")).json()).toEqual({ error: "Sign in to Cinnabar first." });
  });

  it("requires an explicit suspended value and refuses role and suspension probes before looking anyone up", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    await signIn("2535400000009201", "SuspendTarget");
    const suspend = (body: object) => owner.post("/staff/people/suspend", { username: "SuspendTarget", reason: "Explicit value fixture", ...body });
    const suspended = async () => (await (await owner.get("/staff/people")).json() as { username: string; suspended: boolean }[])
      .find(p => p.username === "SuspendTarget")?.suspended ?? false;
    expect((await suspend({ suspended: true })).status).toBe(200);
    for (const body of [{}, { suspended: "false" }, { suspended: 0 }, { suspended: null }]) {
      const response = await suspend(body);
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(await response.json()).toEqual({ error: "Supply suspended as true or false." });
    }
    expect(await suspended()).toBe(true);
    expect((await suspend({ suspended: false })).status).toBe(200);
    expect(await suspended()).toBe(false);

    const player = await signIn("2535400000009202", "RoleProber");
    const moderator = await signIn("2535400000009203", "ModProber");
    await promote(owner, "ModProber", "moderator");
    await signIn("2535400000009204", "ProbeTwin");

    // Existing and unknown usernames all get the same refusal, so nobody learns which exist.
    for (const username of ["SuspendTarget", "NobodyHasThisTag", "ProbeTwin"]) {
      for (const [by, role, suspension] of [[player, "Only admins manage staff.", "Staff only."],
        [moderator, "Only admins manage staff.", "Only admins can suspend accounts."]] as const) {
        const roleChange = await by.post("/staff/people/role", { username, role: "moderator", reason: "Probe" });
        expect(roleChange.status, username).toBe(403);
        expect(await roleChange.json()).toEqual({ error: role });
        const suspensionChange = await by.post("/staff/people/suspend", { username, suspended: true, reason: "Probe" });
        expect(suspensionChange.status, username).toBe(403);
        expect(await suspensionChange.json()).toEqual({ error: suspension });
      }
    }
    // Admins still get the precise answer.
    expect((await owner.post("/staff/people/role", { username: "NobodyHasThisTag", role: "moderator", reason: "Probe" })).status).toBe(404);
    expect((await owner.post("/staff/people/role", { username: "probetwin", role: "moderator", reason: "Probe" })).status).toBe(200);
  });

  it("refuses components whose executable bytes exceed the pinned client's ceiling", async () => {
    expect(MAX_EXECUTABLE_BYTES).toBe(contract.component.executable_bytes);
    expect(() => readComponent(sizedComponent(MAX_EXECUTABLE_BYTES))).not.toThrow();
    expect(() => readComponent(sizedComponent(MAX_EXECUTABLE_BYTES + 1))).toThrow(/code is over 4 MiB/);
    // The client strips its presentation asset sections before applying the ceiling, so those bytes don't count.
    const notices = contract.component.asset_sections.find(name => name.includes("notices"))!;
    const asset = 1024 * 1024;
    expect(() => readComponent(sizedComponent(MAX_EXECUTABLE_BYTES + sectionSize(notices, asset), [[notices, asset]]))).not.toThrow();
    expect(() => readComponent(sizedComponent(MAX_EXECUTABLE_BYTES + sectionSize(notices, asset) + 1, [[notices, asset]]))).toThrow(/code is over/);

    const creator = await signIn("2535400000009301", "OversizedCreator");
    const send = (slug: string, bytes: Uint8Array) => {
      const form = new FormData();
      form.set("listing", JSON.stringify({ slug, name: slug, summary: "An executable size fixture.", version: "1.0.0" }));
      form.set("file", new File([bytes], `${slug}.wasm`));
      return upload(creator, form);
    };
    const oversized = await send("oversized-code", sizedComponent(MAX_EXECUTABLE_BYTES + 1));
    expect(oversized.status).toBe(422);
    expect(await oversized.json()).toMatchObject({ error: expect.stringContaining("more than Cinnabar can load"), fields: { file: expect.any(String) } });
    expect(await (await creator.get("/me/mods")).json()).toEqual([]);
    const withAssets = await send("asset-heavy", sizedComponent(MAX_EXECUTABLE_BYTES + sectionSize(notices, asset), [[notices, asset]]));
    expect(withAssets.status, await withAssets.clone().text()).toBe(200);
  });
});

describe("listing addresses", () => {
  const listing = (fields: Record<string, string>) => validateListing({ summary: "A listing address fixture.", version: "1.0.0", ...fields });

  it("converts any case and spacing, and derives a blank address from the name", () => {
    expect(listing({ name: "Cinnaroids", slug: "None" }).fields.slug).toBe("none");
    expect(listing({ name: "Cinnaroids", slug: "Cinnaroids Mod" }).fields.slug).toBe("cinnaroids-mod");
    expect(listing({ name: "Steroids for Cinnabar", slug: "" }).fields.slug).toBe("steroids-for-cinnabar");
    expect(listing({ name: "Café  Déjà–Vu!", slug: "" }).fields.slug).toBe("cafe-deja-vu");
    expect(listing({ name: "x".repeat(50) }).fields.slug).toHaveLength(40);
    expect(listing({ name: "Steroids for Cinnabar", slug: "" }).errors.slug).toBeUndefined();
    // Addresses the old rules accepted, such as double dashes, keep pointing at their listing.
    expect(listing({ name: "My mod", slug: "my--mod" }).fields.slug).toBe("my--mod");
  });

  it("asks for an address only when nothing usable is left", () => {
    expect(listing({ name: "🔥🔥", slug: "" }).errors.slug).toMatch(/at least 3/);
    expect(listing({ name: "Fine name", slug: "ab" }).errors.slug).toMatch(/at least 3/);
  });

  it("never requires a source link, but checks one that is given", () => {
    expect(listing({ name: "No source" }).errors.source).toBeUndefined();
    expect(listing({ name: "Bad source", source: "None" }).errors.source).toBeTruthy();
    expect(listing({ name: "Good source", source: "https://github.com/RestartFU/cinnaroids" }).errors.source).toBeUndefined();
  });
});

describe("admin role dashboard", () => {
  const path = "/staff/roles";
  const roster = async (browser: Browser) => await (await browser.get(path)).json() as RoleRow[];
  /** Answers public Xbox lookups from `names` (XUID to gamertag) and counts them; `stale` maps an old name to an XUID. */
  function fakeProfiles(names: Record<string, string>, stale: Record<string, string> = {}): string[] {
    const spy = vi.mocked(globalThis.fetch), previous = spy.getMockImplementation()!, asked: string[] = [];
    spy.mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const [, kind, key] = /^https:\/\/api\.geysermc\.org\/v2\/xbox\/(xuid|gamertag)\/(.+)$/.exec(url) ?? [];
      if (!kind) return previous(input, init);
      const wanted = decodeURIComponent(key!);
      asked.push(`${kind}/${wanted}`);
      const xuid = Object.keys(names).find(id => names[id]!.replaceAll(" ", "").toLowerCase() === wanted.replaceAll(" ", "").toLowerCase()) ?? stale[wanted];
      if (kind === "xuid" && xuid) return Response.json({ xuid: Number(xuid) });
      if (kind === "gamertag" && names[wanted]) return Response.json({ gamertag: names[wanted] });
      return Response.json({ message: "Unable to find user in our cache." }, { status: 503 });
    });
    restore.push(() => spy.mockImplementation(previous));
    return asked;
  }
  const restore: (() => void)[] = [];
  afterEach(() => restore.splice(0).forEach(undo => undo()));

  it.each([undefined, "partner"])("checks authority, CSRF, recent sign-in and reason before resolving a %s grant", async kind => {
    const asked = fakeProfiles({ "99101": "Artist One" });
    const grant = { kind, gamertag: "artistone", action: "grant", reason: "Created a model" };
    const owner = await signIn(OWNER, "OreKeeper");
    const player = await signIn("99012", "DashPlayer"), moderator = await signIn("99015", "DashMod"), admin = await signIn("99013", "DashAdmin");
    await promote(owner, "DashAdmin", "admin");
    await promote(owner, "DashMod", "moderator");
    for (const browser of [player, moderator]) {
      for (const page of [path, path + "/audit"]) expect((await browser.get(page)).status).toBe(403);
      expect((await browser.post(path, grant)).status).toBe(403);
    }
    expect((await api(path)).status).toBe(401);
    expect((await api(path + "/audit")).status).toBe(401);
    expect((await api(path, { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json" },
      body: JSON.stringify(grant) })).status).toBe(401);
    await runInDurableObject(hub(), (_: Hub, state) => {
      state.storage.sql.exec("UPDATE accounts SET suspended = 1 WHERE username = 'DashAdmin'");
    });
    expect((await admin.post(path, grant)).status).toBe(403);
    await runInDurableObject(hub(), (_: Hub, state) => {
      state.storage.sql.exec("UPDATE accounts SET suspended = 0 WHERE username = 'DashAdmin'");
    });
    for (const kind of [null, "", "admin", 1]) expect((await admin.post(path, { ...grant, kind })).status).toBe(400);
    expect((await admin.post(path, { ...grant, reason: "\ud800" })).status).toBe(422);
    expect((await api(path, { method: "POST", headers: { Cookie: admin.cookie, Origin: SITE,
      "Content-Type": "application/json" }, body: JSON.stringify(grant) })).status).toBe(403);
    expect((await admin.post(path, { ...grant, reason: "" })).status).toBe(400);
    for (const gamertag of [undefined, "", "../gamertag/1", "x".repeat(17)]) expect((await admin.post(path, { ...grant, gamertag })).status).toBe(400);
    // Nothing above may reach the lookup service.
    expect(asked).toEqual([]);

    expect((await admin.post(path, { ...grant, gamertag: "Absent" })).status).toBe(404);
    const added = await admin.post(path, grant);
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual({ gamertag: "Artist One" });
    expect((await owner.post(path, grant)).status).toBe(409);
    expect(await (await moderator.get("/staff/audit")).text()).not.toContain(grant.reason);
    for (const page of ["/staff/audit", path + "/audit"]) expect(await (await admin.get(page)).text()).toContain(grant.reason);
    const history = await (await admin.get(path + "/audit")).json() as { action: string; target_name: string | null }[];
    expect(history).toContainEqual(expect.objectContaining({ action: "changed role to admin", target_name: "DashAdmin" }));
    expect(history.map(entry => entry.action)).toContain(`added ${kind ?? "contributor"}`);
    expect(history.every(entry => /^changed role|contributor$|partner$/.test(entry.action))).toBe(true);
    expect(await (await admin.get(path)).text()).not.toContain("@test.invalid");
    // Contributors aside, an admin's authority over staff is unchanged.
    expect((await admin.post("/staff/people/role", { username: "DashPlayer", role: "admin", reason: "No" })).status).toBe(403);
    await runInDurableObject(hub(), (_: Hub, state) => {
      state.storage.sql.exec("UPDATE web_sessions SET created_at = created_at - 3600000");
    });
    expect((await owner.post(path, { ...grant, gamertag: "Someone" })).status).toBe(401);
    expect(asked).not.toContain("xuid/Someone");
  });

  it("combines both Xbox memberships before and after linking and revokes only the selected one", async () => {
    const owner = await signIn(OWNER, "OreKeeper"), mod = await signIn("99022", "MediaMod");
    await promote(owner, "MediaMod", "moderator");
    fakeProfiles({ "99021": "Media Player" });
    const grant = { gamertag: "Media Player", action: "grant", reason: "Media program" };
    const rows = async () => (await roster(owner)).filter(row => row.xuid === "99021");
    expect((await owner.post(path, { ...grant, kind: "partner" })).status).toBe(200);
    expect(await rows()).toMatchObject([{ account_id: null, contributor_id: null, partner_id: expect.any(Number), gamertag: "Media Player" }]);
    expect((await owner.post(path, grant)).status).toBe(200);
    const both = { contributor_id: expect.any(Number), partner_id: expect.any(Number) };
    expect(await rows()).toMatchObject([{ ...both, account_id: null, role: null }]);
    await signIn("99021", "MediaPlayer");
    expect(await rows()).toMatchObject([{ ...both, username: "MediaPlayer", role: "player" }]);
    await promote(owner, "MediaPlayer", "admin");
    expect(await rows()).toMatchObject([{ ...both, role: "admin" }]);
    const revoke = { action: "revoke", kind: "partner", id: (await rows())[0]!.partner_id, reason: "Media retired" };
    expect((await owner.post(path, { ...revoke, id: "1" })).status).toBe(400);
    expect((await owner.post(path, revoke)).status).toBe(200);
    expect((await owner.post(path, revoke)).status).toBe(404);
    expect(await rows()).toMatchObject([{ contributor_id: expect.any(Number), partner_id: null, role: "admin" }]);
    const audit = await (await owner.get(path + "/audit")).json() as { action: string; target: string }[];
    expect(audit.filter(row => row.target.includes("99021") && row.action.endsWith(" partner")).map(row => row.action)).toEqual(["removed partner", "added partner"]);
    expect(await (await mod.get("/staff/audit")).text()).not.toContain("Media retired");
  });

  it("sends partner writes as their own operation, so a Hub without partners can't change a contributor instead", async () => {
    const owner = await signIn(OWNER, "OreKeeper");
    fakeProfiles({ "99051": "Shared Number", "99052": "New Partner" });
    const id = 990510;
    await runInDurableObject(hub(), (_: Hub, state) => {
      for (const table of ["contributors", "partners"]) state.storage.sql.exec(`INSERT INTO ${table} (id, xuid) VALUES (?, '99051')`, id);
    });
    const members = () => runInDurableObject(hub(), (_: Hub, state) => Object.fromEntries(["contributors", "partners"].map(table =>
      [table, state.storage.sql.exec<{ xuid: string }>(`SELECT xuid FROM ${table} WHERE xuid IN ('99051', '99052')`).toArray().map(row => row.xuid)])));
    const both = { contributors: ["99051"], partners: ["99051"] };
    const ops: string[] = [];
    /** Posts through a Worker whose Hub predates partners: it ignores `kind` and has no `partner` operation. */
    const postToOlderHub = (body: object) => marketplaceRoutes.request(`https://api.test${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { Cookie: owner.cookie, Origin: SITE, "X-Cinnabar-CSRF": owner.csrf, "Content-Type": "application/json" },
    }, { ...env, HUB: { idFromName: () => "older", get: () => ({ marketplace: async (call: MarketCall & { body: object }) => {
      ops.push(call.op);
      if (call.op !== "contributor") throw new Error(`No such operation: ${call.op}`);
      return hub().marketplace({ ...call, body: { ...call.body, kind: undefined } });
    } }) } } as unknown as Env);
    const revoke = { action: "revoke", id, reason: "Retired" }, grant = { action: "grant", gamertag: "New Partner", reason: "Welcome" };
    for (const change of [revoke, grant]) expect((await postToOlderHub({ ...change, kind: "partner" })).status).toBe(500);
    expect(await members()).toEqual(both);
    expect((await postToOlderHub(grant)).status).toBe(200);
    expect((await postToOlderHub({ ...revoke, kind: "contributor" })).status).toBe(200);
    expect(await members()).toEqual({ contributors: ["99052"], partners: ["99051"] });
    expect(ops).toEqual(["partner", "partner", "contributor", "contributor"]);

    // The Hub refuses a body that names the other membership, so neither operation can write the other's table.
    const who = { session: await sha256Base64Url(owner.cookie.split("=")[1]!), csrf: owner.csrf };
    for (const [op, kind] of [["contributor", "partner"], ["partner", "contributor"], ["partner", undefined]] as const) {
      for (const change of [revoke, grant]) expect(await hub().marketplace({ ...who, op, body: { ...change, kind } }), `${op} ${kind}`).toMatchObject({ status: 400 });
    }
    expect((await owner.post(path, { ...revoke, kind: "partner" })).status).toBe(200);
    expect(await members()).toEqual({ contributors: ["99052"], partners: [] });
  });

  it("refreshes partner ownership live and strips revoked cosmetics and emotes from nearby viewers", async () => {
    const item = { ...catalog.items[0]!, id: "fixture:partner", free: false, tags: ["partner"] };
    const emote = { ...catalog.emotes[0]!, id: "fixture:partner_dance", free: false, tags: ["partner"] };
    await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify({
      ...catalog, version: catalog.version + 1, items: [...catalog.items, item], emotes: [...catalog.emotes, emote],
    }));
    try {
      const owner = await signIn(OWNER, "OreKeeper");
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
      const xuid = "99031", watcher = "99032", lateWatcher = "99033";
      const { client } = await login({ xuid, xname: "Media Star" });
      const { client: peer } = await login({ xuid: watcher });
      const { client: late } = await login({ xuid: lateWatcher });
      open.push(client, peer, late);
      expect(await peer.lookup([xuid], 1)).toEqual({ type: "lookup_result", id: 1, cinnabar: [xuid] });
      expect((await owner.post(path, { kind: "partner", action: "grant", gamertag: "Media Star", reason: "Welcome" })).status).toBe(200);
      expect(await next(client, "grant")).toEqual({ type: "cosmetic_ownership", owned_cosmetics: [item.id, emote.id] });
      expect(await peer.lookup([xuid], 2)).toMatchObject({ partners: [xuid] });
      const reads = await runInDurableObject(hub(), (_: Hub, state) => {
        const exec = vi.spyOn(state.storage.sql, "exec");
        return () => { const count = exec.mock.calls.length; exec.mockRestore(); return count; };
      });
      expect(await peer.lookup([xuid], 5)).toMatchObject({ partners: [xuid] });
      expect(reads()).toBe(0);
      client.send({ type: "emote_state", emote_id: emote.id, elapsed_ms: 0, xuids: [watcher, lateWatcher] });
      const slots = { [item.slot]: item.id };
      client.send({ type: "loadout", revision: 1, slots });
      await client.lookup([], 3);
      peer.send({ type: "emote_state", emote_id: null, elapsed_ms: 0, xuids: [xuid] });
      expect(await next(peer, "dancing")).toMatchObject({ type: "emote", emote_id: emote.id });
      expect(await next(peer, "equipped")).toMatchObject({ type: "loadout", slots });
      const id = (await roster(owner)).find(row => row.xuid === xuid)!.partner_id;
      expect((await owner.post(path, { kind: "partner", action: "revoke", id, reason: "Retired" })).status).toBe(200);
      expect(await next(client, "revoke")).toEqual({ type: "cosmetic_ownership", owned_cosmetics: [] });
      expect(await next(peer, "emote stopped")).toMatchObject({ type: "emote", emote_id: null });
      expect((await next(peer, "withdrawn")).slots).toEqual({});
      late.send({ type: "emote_state", emote_id: null, elapsed_ms: 0, xuids: [xuid] });
      expect((await next(late, "late loadout only")).type).toBe("loadout");
      expect(await peer.lookup([xuid], 4)).toEqual({ type: "lookup_result", id: 4, cinnabar: [xuid] });
    } finally {
      await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
    }
  });

  it("never replays a revoked emote from an account's other connection", async () => {
    const emote = { ...catalog.emotes[0]!, id: "fixture:partner_duet", free: false, tags: ["partner"] };
    await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify({ ...catalog, version: catalog.version + 1, emotes: [...catalog.emotes, emote] }));
    try {
      const owner = await signIn(OWNER, "OreKeeper");
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
      const xuid = "99061", watcher = "99062";
      const first = await login({ xuid, xname: "Duet Star" }), second = await login({ xuid, xname: "Duet Star" });
      const { client: peer } = await login({ xuid: watcher });
      open.push(first.client, second.client, peer);
      expect((await owner.post(path, { kind: "partner", action: "grant", gamertag: "Duet Star", reason: "Welcome" })).status).toBe(200);
      /** The emotes the watcher received before a marker lookup, which the Hub answers in order. */
      const watched = async (id: number) => {
        peer.send({ type: "lookup", id, xuids: [] });
        const seen: unknown[] = [];
        for (let message = await next(peer, "marker"); message.type !== "lookup_result"; message = await next(peer, "marker")) {
          if (message.type === "emote") seen.push(message.emote_id);
        }
        return seen;
      };
      peer.send({ type: "emote_state", emote_id: null, elapsed_ms: 0, xuids: [xuid] });
      await watched(1);
      for (const { client } of [first, second]) {
        expect(await next(client, "grant")).toMatchObject({ type: "cosmetic_ownership", owned_cosmetics: [emote.id] });
        client.send({ type: "emote_state", emote_id: emote.id, elapsed_ms: 0, xuids: [watcher] });
        await client.lookup([], 1);
      }
      expect(await watched(2)).toEqual([emote.id, emote.id]);
      const id = (await roster(owner)).find(row => row.xuid === xuid)!.partner_id;
      expect((await owner.post(path, { kind: "partner", action: "revoke", id, reason: "Retired" })).status).toBe(200);
      const stopped = await watched(3);
      expect(stopped).toContain(null);
      expect(stopped).not.toContain(emote.id);
    } finally {
      await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
    }
  });

  it("gives contributors restricted emotes and relays them for nobody else", async () => {
    const member = "99114", stranger = "99115", watcher = "99116";
    const emote = { ...catalog.emotes[0]!, id: "fixture:member_dance", free: false, tags: ["contributor"] };
    await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify({ ...catalog, version: catalog.version + 1, emotes: [...catalog.emotes, emote] }));
    try {
      fakeProfiles({ [member]: "Member" });
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
      const owner = await signIn(OWNER, "OreKeeper");
      expect((await owner.post(path, { action: "grant", gamertag: "Member", reason: "Helped" })).status).toBe(200);
      const a = await login({ xuid: member }), b = await login({ xuid: stranger }), c = await login({ xuid: watcher });
      open.push(a.client, b.client, c.client);
      expect(a.welcome.owned_cosmetics).toContain(emote.id);
      expect(b.welcome.owned_cosmetics).not.toContain(emote.id);
      c.client.send({ type: "emote_state", xuids: [member, stranger], emote_id: null, elapsed_ms: 0 });
      await c.client.lookup([], 1);
      // The stranger's refused emote never arrives, so the first one seen is the member's.
      b.client.send({ type: "emote_state", xuids: [watcher], emote_id: emote.id, elapsed_ms: 0 });
      await b.client.lookup([], 2);
      a.client.send({ type: "emote_state", xuids: [watcher], emote_id: emote.id, elapsed_ms: 0 });
      let seen = await c.client.next();
      while (seen.type !== "emote") seen = await c.client.next();
      expect(seen).toMatchObject({ xuid: member, emote_id: emote.id });
    } finally {
      await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
    }
  });

  it("refuses names it can't confirm and prefers a connected player's signed name", async () => {
    const asked = fakeProfiles({ "99102": "Renamed" }, { OldName: "99102" });
    const owner = await signIn(OWNER, "OreKeeper");
    const add = (gamertag: string) => owner.post(path, { action: "grant", gamertag, reason: "Helped" });
    expect((await add("Nobody")).status).toBe(404);
    expect((await add("OldName")).status).toBe(404);
    // Losing the role while the lookup runs loses the grant.
    const admin = await signIn("99016", "BriefAdmin");
    await promote(owner, "BriefAdmin", "admin");
    fakeProfiles({ "99104": "Late Grant" });
    const spy = vi.mocked(globalThis.fetch), answer = spy.getMockImplementation()!;
    spy.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/xuid/Late%20Grant")) await runInDurableObject(hub(), (_: Hub, state) => {
        state.storage.sql.exec("UPDATE accounts SET suspended = 1 WHERE username = 'BriefAdmin'");
      });
      return answer(input, init);
    });
    expect((await admin.post(path, { action: "grant", gamertag: "Late Grant", reason: "Helped" })).status).toBe(403);
    expect((await admin.get(path)).status).toBe(403);
    expect((await roster(owner)).some(row => row.xuid === "99104")).toBe(false);
    const { client } = await login({ xuid: "99103", xname: "Playing Now" });
    open.push(client);
    const before = asked.length;
    expect(await (await add("playingnow")).json()).toEqual({ gamertag: "Playing Now" });
    expect(asked).toHaveLength(before);
  });

  it("gives contributors their items with no website account, before and after linking, and shows gamertags", async () => {
    const xuid = "99014";
    const make = (tag: string) => ({ ...catalog.items[0]!, id: "fixture:" + tag, free: false, tags: [tag] });
    const contributor = make("contributor"), founder = make("founder"), other = make("gift");
    await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify({ ...catalog, version: catalog.version + 1,
      items: [...catalog.items, contributor, founder, other] }));
    try {
      fakeProfiles({ [xuid]: "Artist Two" });
      const owner = await signIn(OWNER, "OreKeeper");
      await hub().setCosmeticEntitlements(OWNER, [contributor.id], true);
      expect(await hub().importContributor(OWNER)).toEqual({ linked: true, founder: true });
      expect(await hub().importContributor(xuid)).toBeNull();
      await hub().setCosmeticEntitlements(xuid, [contributor.id, other.id], true);
      expect(await hub().importContributor(xuid)).toEqual({ linked: false, founder: false });
      // The name comes from the lookup the first time and from storage after it.
      const row = { account_id: null, username: null, role: null, xuid, gamertag: "Artist Two" };
      expect(await roster(owner)).toContainEqual(expect.objectContaining(row));
      fakeProfiles({});
      expect(await roster(owner)).toContainEqual(expect.objectContaining(row));

      const { client, welcome } = await login({ xuid, xname: "Artist Renamed" });
      open.push(client);
      expect(welcome.owned_cosmetics).toEqual([other.id, contributor.id]);
      expect(await roster(owner)).toContainEqual(expect.objectContaining({ xuid, gamertag: "Artist Renamed" }));

      // Rosters learn who contributes, by XUID or UUID, only for players the lookup already reports.
      const plain = await login({ xuid: "99015" });
      open.push(plain.client);
      const uuid = await identityUuid(xuid);
      plain.client.send({ type: "lookup", id: 1, xuids: [xuid, "99015", OWNER], uuids: [uuid] });
      expect(await plain.client.next()).toEqual({ type: "lookup_result", id: 1, cinnabar: [xuid, "99015"],
        cinnabar_uuids: [uuid], contributors: [xuid, uuid] });

      // Only a membership that really changed makes the next lookup read the list again.
      const listReads = await runInDurableObject(hub(), (_: Hub, state) => {
        const exec = vi.spyOn(state.storage.sql, "exec");
        return () => exec.mock.calls.filter(([query]) => query === "SELECT xuid FROM contributors").length;
      });
      expect((await owner.post(path, { action: "grant", gamertag: "Artist Renamed", reason: "Retry" })).status).toBe(409);
      expect((await owner.post(path, { action: "revoke", id: 999_999, reason: "Stale" })).status).toBe(404);
      await hub().setCosmeticEntitlements(OWNER, [contributor.id], true);
      expect(await hub().importContributor(OWNER)).toEqual({ linked: true, founder: true });
      expect(await plain.client.lookup([xuid], 5)).toEqual({ type: "lookup_result", id: 5, cinnabar: [xuid], contributors: [xuid] });
      expect(listReads()).toBe(0);

      // A contributor who just left is still reported for a while, and still marked, until the role ends.
      const left = await login({ xuid: "99317" });
      const leftUuid = await identityUuid("99317");
      await hub().setCosmeticEntitlements("99317", [contributor.id], true);
      expect(await hub().importContributor("99317")).toEqual({ linked: false, founder: false });
      left.client.close();
      await left.client.closed;
      const lookup = { type: "lookup", xuids: ["99317"], uuids: [leftUuid] };
      const answer = { type: "lookup_result", cinnabar: ["99317"], cinnabar_uuids: [leftUuid] };
      plain.client.send({ ...lookup, id: 3 });
      expect(await plain.client.next()).toEqual({ ...answer, id: 3, contributors: ["99317", leftUuid] });
      expect(listReads()).toBe(1);
      const departed = (await roster(owner)).find(r => r.xuid === "99317")!;
      expect((await owner.post(path, { action: "revoke", id: departed.contributor_id, reason: "Retired" })).status).toBe(200);
      plain.client.send({ ...lookup, id: 4 });
      expect(await plain.client.next()).toEqual({ ...answer, id: 4 });

      const player = await signIn(xuid, "ArtistTwo");
      await promote(owner, "ArtistTwo", "admin");
      expect(await next(client, "promoted")).toMatchObject({ owned_cosmetics: [other.id, contributor.id, founder.id] });
      const members = (await roster(owner)).filter(r => r.xuid === xuid);
      expect(members).toEqual([expect.objectContaining({ role: "admin", username: "ArtistTwo", gamertag: "Artist Renamed" })]);
      expect((await player.post("/me/xbox/unlink")).status).toBe(204);
      expect(await next(client, "unlinked")).toMatchObject({ owned_cosmetics: [other.id, contributor.id] });
      expect(await next(client, "library")).toMatchObject({ type: "mod_library" });
      expect((await owner.post(path, { action: "revoke", id: members[0]!.contributor_id, reason: "Retired" })).status).toBe(200);
      // An import recorded before the name was known is still shown by name after the membership ends.
      const history = await (await owner.get(path + "/audit")).json() as { target: string; target_name: string }[];
      expect(history.filter(entry => entry.target.includes(xuid)).map(entry => entry.target_name)).toEqual(["Artist Renamed", "Artist Renamed"]);
      expect(await next(client, "removed")).toMatchObject({ owned_cosmetics: [other.id] });
      expect(await plain.client.lookup([xuid], 2)).toEqual({ type: "lookup_result", id: 2, cinnabar: [xuid] });
    } finally {
      await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
      await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
    }
  });

  it("preserves partners on migration replay and only fills missing names from public guesses", async () => {
    await runInDurableObject(env.HUB.get(env.HUB.idFromName("partner-migration")), (_: Hub, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO partners (xuid) VALUES ('99041')");
      sql.exec("DELETE FROM market_schema WHERE version = 19");
      const store = new MarketplaceStore(sql, new Set());
      expect(store.collections("99041")).toEqual(["partner"]);
      store.nameContributor("99041", "Guessed", true);
      expect(sql.exec("SELECT gamertag FROM partners").one().gamertag).toBe("Guessed");
      store.nameContributor("99041", "Signed");
      store.nameContributor("99041", "Stale", true);
      const exec = vi.spyOn(sql, "exec");
      store.nameContributor("99042", "Nonmember");
      expect(exec).not.toHaveBeenCalled();
      exec.mockRestore();
      expect(sql.exec("SELECT xuid, gamertag FROM partners").toArray()).toEqual([{ xuid: "99041", gamertag: "Signed" }]);
    });
  });

  it("moves linked and unlinked memberships to their Xbox account and records any without one", async () => {
    await runInDurableObject(env.HUB.get(env.HUB.idFromName("contributor-migration")), (_, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE contributors");
      sql.exec(`CREATE TABLE contributors (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT UNIQUE, pending_xuid TEXT UNIQUE)`);
      for (const trigger of ["mod_pipeline_added", "mod_pipeline_decided", "mod_versions_decided"]) sql.exec(`DROP TRIGGER ${trigger}`);
      sql.exec("DROP INDEX mod_pipeline_due");
      sql.exec("ALTER TABLE mod_pipeline DROP COLUMN next_attempt_at");
      sql.exec("DELETE FROM market_schema WHERE version >= 14");
      sql.exec("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES ('501', 'linked', 'Linked One', 1)");
      sql.exec("INSERT INTO contributors (id, account_id, pending_xuid) VALUES (4, 'linked', NULL), (7, NULL, '502'), (9, 'unlinked', NULL)");
      const store = state.storage.transactionSync(() => new MarketplaceStore(sql, new Set()));
      expect(sql.exec("SELECT * FROM contributors ORDER BY id").toArray())
        .toEqual([{ id: 4, xuid: "501", gamertag: "Linked One" }, { id: 7, xuid: "502", gamertag: null }]);
      expect(sql.exec("SELECT target, owner_only FROM staff_audit").toArray()).toEqual([{ target: "unlinked", owner_only: 1 }]);
      store.nameContributor("501", "Guessed", true);
      store.nameContributor("502", "Guessed", true);
      store.nameContributor("502", "Signed");
      store.nameContributor("502", "Guessed", true);
      expect(sql.exec<{ gamertag: string }>("SELECT gamertag FROM contributors ORDER BY id").toArray().map(row => row.gamertag)).toEqual(["Linked One", "Signed"]);
      expect(["501", "502"].map(xuid => store.collections(xuid))).toEqual([["contributor"], ["contributor"]]);
    });
  });
});
