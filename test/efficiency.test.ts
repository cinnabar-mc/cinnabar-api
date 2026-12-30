import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { CATALOG_KEY, loadCatalog } from "../src/catalog-store";
import { assetResponse, catalog } from "../src/cosmetics";
import { identityUuid } from "../src/identity";
import { normalizeLinkCode, sha256Base64Url } from "../src/marketplace/auth";
import type { MarketCall, MarketResult } from "../src/marketplace/store";
import type { ProfileCall, ProfileResult } from "../src/profiles/store";
import { hub, installFakeIssuer, login, type Client } from "./helpers";

afterEach(() => vi.restoreAllMocks());

it("shares public responses across irrelevant parameters and authorization headers", async () => {
  const edge = await caches.open("cinnabar-api-v1");
  vi.spyOn(caches, "open").mockResolvedValue(edge);
  const get = vi.spyOn(env.HUB, "get");
  const origin = `https://${crypto.randomUUID()}.api.test`;
  for (const [suffix, headers] of [
    ["", undefined], ["?unused=one", undefined], ["?unused=two", undefined],
    ["", { Authorization: "Bearer arbitrary" }], ["", { Authorization: "Bearer another" }],
  ] as const) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(`${origin}/v1/presence/count${suffix}`, { headers }), env, ctx);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
  }
  expect(get).toHaveBeenCalledTimes(1);
});

it("bounds catalog refreshes across different unknown asset hashes", async () => {
  const get = vi.fn().mockResolvedValue({ size: 1, json: async () => catalog });
  const bucket = { get } as unknown as R2Bucket;
  await loadCatalog(bucket, 0);
  const clock = vi.spyOn(Date, "now");
  for (let second = 2; second < 30; second++) {
    clock.mockReturnValue(second * 1000);
    expect((await assetResponse(second.toString(16).padStart(64, "0"), bucket)).status).toBe(404);
  }
  expect(get.mock.calls.filter(([key]) => key === CATALOG_KEY).length).toBeLessThanOrEqual(2);
});

it("backs off persistently unavailable catalogs instead of restarting a retry burst", async () => {
  const get = vi.fn().mockRejectedValue(new Error("R2 unavailable"));
  const bucket = { get } as unknown as R2Bucket;
  for (let second = 0; second < 240; second++) await loadCatalog(bucket, second * 1000);
  expect(get.mock.calls.length).toBeLessThanOrEqual(10);
});

it("reuses paid ownership across recipients and revisions while applying revocation", async () => {
  installFakeIssuer();
  const clients: Client[] = [];
  const paid = { ...catalog.items[0]!, id: "fixture:cached-paid", free: false };
  const owner = "999900001", peers = ["999900002", "999900003"];
  await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify({ ...catalog, version: catalog.version + 1, items: [...catalog.items, paid] }));
  await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
  try {
    await hub().setCosmeticEntitlements(owner, [paid.id], true);
    for (const xuid of [owner, ...peers]) {
      const { client } = await login({ xuid });
      clients.push(client);
      client.send({ type: "emote_state", emote_id: null, elapsed_ms: 0, xuids: xuid === owner ? peers : [owner] });
      await client.lookup([]);
    }
    await runInDurableObject(hub(), async (instance, state) => {
      const socket = state.getWebSockets().find((ws) => ws.deserializeAttachment()?.xuid === owner)!;
      const exec = vi.spyOn(state.storage.sql, "exec");
      try {
        for (const revision of [1, 2]) {
          await instance.webSocketMessage(socket, JSON.stringify({ type: "loadout", revision, slots: { head: paid.id } }));
        }
        expect(exec.mock.calls.filter(([sql]) => sql.includes("FROM cosmetic_entitlements"))).toHaveLength(0);
      } finally {
        exec.mockRestore();
      }
      await instance.setCosmeticEntitlements(owner, [paid.id], false);
      await instance.webSocketMessage(socket, JSON.stringify({ type: "loadout", revision: 3, slots: { head: paid.id } }));
      expect(socket.deserializeAttachment().loadout.revision).toBe(2);
    });
  } finally {
    await Promise.all(clients.map((client) => (client.close(), client.closed)));
    await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
    await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
  }
});

const market = async (call: MarketCall): Promise<MarketResult> => hub().marketplace(call);
/** Signs an account in with a raw session and answers its profile requests. */
async function person(subject: string) {
  const caller = { session: crypto.randomUUID(), csrf: "csrf" };
  await market({ op: "signin", identity: { provider: "google", subject, email: `${subject}@test.invalid`, email_verified: true },
    newSession: caller.session, newCsrf: caller.csrf });
  const { account: { id } } = (await market({ op: "me", ...caller })).body as { account: { id: string } };
  const profile = async (call: ProfileCall): Promise<ProfileResult> => hub().profile({ ...call, ...caller });
  return { id, caller, profile };
}
/** Watches every statement the Hub runs until restored. */
const statements = () => runInDurableObject(hub(), (_, state) => vi.spyOn(state.storage.sql, "exec"));

it("links profiles in player lists without storage reads until a profile or identity changes", async () => {
  installFakeIssuer();
  const xuid = "999900011", other = "999900012", uuid = await identityUuid(xuid);
  const owner = await person("2535400000009001"), player = await person("listed-player"), neighbour = await person("listed-neighbour");
  const { client } = await login({ xuid }), { client: beside } = await login({ xuid: other }), { client: watcher } = await login({ xuid: "999900013" });
  const edit = { published: true, bio: "", banner: "stars", color: "tide", showcase: [], visible: ["players_list"] };
  const link = async (who: typeof player, socket: Client, code: string) => {
    expect((await market({ op: "link-code", ...who.caller, codeHash: await sha256Base64Url(normalizeLinkCode(code)) })).status).toBe(200);
    socket.send({ type: "account_link", code });
    let message = await socket.next();
    // Earlier links and unlinks also push the account's library.
    while (message.type === "mod_library" || message.type === "cosmetic_ownership") message = await socket.next();
    expect(message).toMatchObject({ type: "account_link_result", ok: true });
  };
  for (const [who, handle] of [[player, "ListedPlayer"], [neighbour, "ListedNeighbour"]] as const) {
    expect((await who.profile({ op: "rename", body: { username: handle } })).status).toBe(200);
    expect((await who.profile({ op: "save", body: edit })).status).toBe(200);
  }
  await link(neighbour, beside, "ABCD-EFGH");
  const suspend = (suspended: boolean) => market({ op: "suspend", ...owner.caller, body: { account_id: player.id, suspended, reason: "Fixture" } });
  const hide = (hidden: boolean) => owner.profile({ op: "hide", body: { id: player.id, hidden, reason: "Fixture" } });
  const exec = await statements();
  const lookup = async () => {
    exec.mockClear();
    watcher.send({ type: "lookup", id: 1, xuids: [xuid, other], uuids: [uuid] });
    const { profiles = [] } = await watcher.next() as { profiles?: { id: string; handle: string }[] };
    return { handles: Object.fromEntries(profiles.map(({ id, handle }) => [id, handle])), reads: exec.mock.calls.length };
  };
  try {
    await lookup();
    const steps: [string, () => Promise<unknown>, string | null][] = [
      ["link", () => link(player, client, "JKLM-NPQR"), "ListedPlayer"],
      ["suspend", () => suspend(true), null], ["unsuspend", () => suspend(false), "ListedPlayer"],
      ["hide", () => hide(true), null], ["restore", () => hide(false), "ListedPlayer"],
      ["save", () => player.profile({ op: "save", body: { ...edit, visible: [] } }), null], ["save again", () => player.profile({ op: "save", body: edit }), "ListedPlayer"],
      ["rename", () => player.profile({ op: "rename", body: { username: "RenamedPlayer" } }), "RenamedPlayer"],
      ["unlink", () => market({ op: "unlink", ...player.caller }), null], ["relink", () => link(player, client, "STUV-WXYZ"), "RenamedPlayer"],
      ["remove", () => player.profile({ op: "remove" }), null],
    ];
    for (const [step, change, handle] of steps) {
      await change();
      const expected = { [other]: "ListedNeighbour", ...(handle ? { [xuid]: handle, [uuid]: handle } : {}) };
      const first = await lookup();
      expect(first.handles, step).toEqual(expected);
      // One statement rebuilds the whole list, however many players are asked about.
      expect(first.reads, step).toBeLessThanOrEqual(1);
      expect(await lookup(), step).toEqual({ handles: expected, reads: 0 });
    }
    // Unlinking an account that has no Xbox changes nothing.
    expect((await market({ op: "unlink", ...owner.caller })).status).toBe(204);
    expect((await lookup()).reads).toBe(0);
  } finally {
    exec.mockRestore();
    await Promise.all([client, beside, watcher].map(socket => (socket.close(), socket.closed)));
  }
});

it("reads a public page with the same few queries however much its owner made, wears and shows", async () => {
  const slots = ["head", "back", "face", "body", "pet", "aura"];
  const paid = slots.map(slot => ({ ...catalog.items.find(item => item.slot === slot)!, id: `fixture:paid-${slot}`, free: false }));
  try {
    await env.COSMETIC_ASSETS.put(CATALOG_KEY, JSON.stringify({ ...catalog, version: catalog.version + 1, items: [...catalog.items, ...paid] }));
    await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
    const xuid = "999900021", player = await person("prolific-player");
    await runInDurableObject(hub(), async (instance, state) => {
      const sql = state.storage.sql;
      await player.profile({ op: "rename", body: { username: "Prolific" } });
      sql.exec("INSERT INTO xbox_links (xuid, account_id, gamertag, linked_at) VALUES (?, ?, 'Tag', 0)", xuid, player.id);
      await player.profile({ op: "save", body: { published: true, bio: "", banner: "stars", color: "tide", showcase: [], visible: ["character", "showcase", "badges", "member_since"] } });
      await instance.setCosmeticEntitlements(xuid, paid.map(item => item.id), true);
      const exec = vi.spyOn(sql, "exec"), transaction = vi.spyOn(state.storage, "transactionSync");
      const read = async () => {
        exec.mockClear();
        const { body } = await instance.profile({ op: "read", handle: "Prolific" });
        return { body: body as { character: object; showcase: string[] }, queries: exec.mock.calls.length };
      };
      try {
        const small = await read();
        sql.exec("UPDATE profiles SET outfit = ?, outfit_xuid = ?, showcase = ? WHERE account_id = ?",
          JSON.stringify(Object.fromEntries(paid.map(item => [item.slot, item.id]))), xuid, JSON.stringify(paid.map(item => item.id)), player.id);
        for (let i = 0; i < 40; i++) sql.exec("INSERT INTO mod_listings VALUES (?, ?, '', '', '', '', 0, 0)", `prolific-${i}`, player.id);
        const large = await read();
        expect(large.body.showcase).toHaveLength(slots.length);
        expect(Object.keys(large.body.character)).toHaveLength(slots.length);
        expect(large.queries).toBe(small.queries);
        expect(large.queries).toBeLessThanOrEqual(8);
        expect(transaction).not.toHaveBeenCalled();
      } finally {
        exec.mockRestore();
        transaction.mockRestore();
      }
    });
  } finally {
    await env.COSMETIC_ASSETS.delete(CATALOG_KEY);
    await loadCatalog(env.COSMETIC_ASSETS, Date.now(), true);
  }
});

it("reads a full page of profile reports in one query", async () => {
  const owner = await person("2535400000009001");
  await runInDurableObject(hub(), (_, state) => {
    for (let i = 0; i < 250; i++) state.storage.sql.exec(`INSERT INTO profile_reports (account_id, reporter, reason, details, handle, bio, at)
      VALUES (?, 'r', 'spam', '', '', '', ?)`, `reported-${i}`, i);
  });
  const exec = await statements();
  try {
    const result = await owner.profile({ op: "reports" });
    expect(result.body).toHaveLength(200);
    expect(exec.mock.calls.filter(([query]) => query.includes("profile_reports"))).toHaveLength(1);
    // The rest resolve the session.
    expect(exec.mock.calls.length).toBeLessThanOrEqual(3);
  } finally {
    exec.mockRestore();
  }
});
