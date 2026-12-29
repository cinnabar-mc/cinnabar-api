import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, expect, it, vi } from "vitest";
import { Hub } from "../src/hub";
import { pngIcon } from "./component-fixtures";
import { decodeClientMessage, validatorFor } from "../src/protocol";
import { sha256 } from "../src/marketplace/uploads";
import { editor, published } from "./editorial";
import { connect, hub, installFakeIssuer, login } from "./helpers";

const server = { id: "islands", name: "Islands", summary: "Explore", join_host: "play.example.org", join_port: 19132,
  match_hosts: ["play.example.org"], match_suffixes: ["example.org"], experience_ids: ["islands-1"],
  website_url: "https://example.org", enabled: true };
const play = { type: "server_play", server: server.id, placed: false };

beforeAll(installFakeIssuer);

it("admits only a directory identifier or null and an explicit placement flag", () => {
  for (const message of [play, { ...play, server: null }]) expect(decodeClientMessage(JSON.stringify(message)).kind).toBe("message");
  for (const change of [{ server: "ip.example.org" }, { address: "private" }, { server: 123 }, { placed: 1 }, { placed: undefined }]) {
    expect(decodeClientMessage(JSON.stringify({ ...play, ...change })).kind).toBe("invalid");
  }
});

it("validates hosts, ports, digests and staff authority before storing reviewed servers", async () => {
  const admin = await editor();
  for (const change of [{ join_host: "host:123" }, { match_suffixes: ["*"] }, { join_port: 65536 }, { join_port: 0 },
    { icon: "https://example.org/remote" }, { banner: "a".repeat(64) }, { website_url: "http://example.org" },
    { relationship: "paid" }, { enabled: 1 }]) {
    expect((await admin("servers", { ...server, ...change })).status, JSON.stringify(change)).toBe(400);
  }
  expect((await admin("placements", {})).status).toBe(403);
  expect((await admin("popular", { popular_public_enabled: true })).status).toBe(403);
  expect((await admin("placements")).status).toBe(403);
});

it("broadcasts the published revision to authenticated clients and withdraws disabled servers", async () => {
  const admin = await editor();
  const { client } = await login();
  try {
    expect((await admin("servers", server)).status).toBe(200);
    const first = await (await published("servers")).json() as { revision: number };
    expect(validatorFor("ServersResponse").validate(first).valid).toBe(true);
    const { enabled, ...entry } = server;
    expect(first).toEqual({ servers: [entry], revision: expect.any(Number), placements: [], popular: [] });
    expect(await client.next()).toEqual({ type: "servers_changed", revision: first.revision });
    expect((await admin("servers", { ...server, enabled: false })).status).toBe(200);
    expect(await (await published("servers")).json()).toMatchObject({ servers: [], placements: [], popular: [] });
    expect((await client.next()).revision).toBeGreaterThan(first.revision);
  } finally { client.close(); await client.closed; }
});

it("keeps future deals private and schedules only three active placements in order", async () => {
  const owner = await editor("owner");
  const now = Date.now();
  const deal = { server_id: "islands", relationship: "paid", position: 1, starts_at: now + 60_000, ends_at: now + 120_000, enabled: true };
  expect((await owner("servers", server)).status).toBe(200);
  for (const change of [{ relationship: "sponsor" }, { relationship: undefined }, { ends_at: now }, { server_id: "missing" }]) {
    expect((await owner("placements", { ...deal, ...change })).status).toBe(400);
  }
  expect((await owner("placements", deal)).status).toBe(200);
  const pending = await (await published("servers")).json();
  expect(pending).toMatchObject({ placements: [] });
  expect(JSON.stringify(pending)).not.toMatch(/paid|starts_at|ends_at/);
  for (const position of [4, 2, 3]) {
    const id = "s" + position;
    expect((await owner("servers", { ...server, id })).status).toBe(200);
    expect((await owner("placements", { ...deal, position, server_id: id, relationship: "pick", starts_at: now - 10 })).status).toBe(200);
  }
  await runInDurableObject(hub(), async (instance) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(deal.starts_at);
    try {
      await instance.maintainEditorial();
      expect(await (await published("servers")).json()).toMatchObject({ placements: [
        { server_id: "islands", relationship: "paid" }, { server_id: "s2", relationship: "pick" }, { server_id: "s3", relationship: "pick" },
      ] });
      clock.mockReturnValue(deal.ends_at);
      await instance.maintainEditorial();
    } finally { clock.mockRestore(); }
  });
  expect(await (await published("servers")).json()).toMatchObject({ placements: [] });
  expect(JSON.stringify(await (await owner("audit")).json())).toContain("islands");
  expect((await owner("placements/islands/delete", {})).status).toBe(200);
  expect((await owner("placements/islands/delete", {})).status).toBe(404);
});

it("stores only bounded signature-checked images and serves the digest with inert headers", async () => {
  const admin = await editor();
  const oversized = new Uint8Array(1_048_577);
  oversized.set(pngIcon());
  expect((await admin("servers/assets", oversized)).status).toBe(413);
  for (const bad of [new TextEncoder().encode("<svg onload='foo'/>"), new Uint8Array([255, 216, 255])]) {
    expect((await admin("servers/assets", bad)).ok).toBe(false);
  }
  // Synthetic one-pixel images keep this independent of private catalogs.
  const jpeg = Uint8Array.from(atob("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q=="), c => c.charCodeAt(0));
  const webp = Uint8Array.from(atob("UklGRhoAAABXRUJQVlA4TA4AAAAvAAAAAAcQEf0PRET/Aw=="), c => c.charCodeAt(0));
  for (const [type, bytes] of [["png", pngIcon()], ["jpeg", jpeg], ["webp", webp]] as const) {
    const response = await admin("servers/assets", bytes);
    expect(response.status).toBe(200);
    const hash = await sha256(bytes);
    expect(await response.json()).toEqual({ sha256: hash });
    expect((await admin("servers", { ...server, icon: hash, banner: hash })).status).toBe(200);
    const asset = await published("servers/assets/" + hash);
    expect(asset.headers.get("Content-Type")).toBe("image/" + type);
    expect(asset.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await asset.arrayBuffer()).toEqual(bytes.buffer);
  }
});

it("credits only a visible, fresh open socket after ten minutes and drops hidden, placed and cleared dwell", async () => {
  const admin = await editor();
  expect((await admin("servers", server)).status).toBe(200);
  const { client } = await login({ xuid: "831145" });
  try {
    for (const change of [{ placed: true }, { server: null }, { server: "unknown" }]) {
      client.send({ ...play, ...change });
      await client.lookup([]);
      await runInDurableObject(hub(), (_, state) => {
        expect(state.getWebSockets()[0]!.deserializeAttachment().play).toBeUndefined();
      });
    }
    client.send(play);
    client.send({ type: "visibility", visible: false });
    client.send(play);
    await client.lookup([]);
    await runInDurableObject(hub(), (_, state) => {
      expect(state.getWebSockets()[0]!.deserializeAttachment().play).toBeUndefined();
    });
    client.send({ type: "visibility", visible: true });
    client.send(play);
    await client.lookup([]);
    await runInDurableObject(hub(), async (_, state) => {
      const ws = state.getWebSockets()[0]!, attachment = ws.deserializeAttachment();
      const now = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 43_200_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const totals = () => state.storage.sql.exec("SELECT total FROM server_daily WHERE server_id = ?", server.id).toArray();
        attachment.play.since = now - 600_000;
        attachment.lastSeen = now - 200_000;
        ws.serializeAttachment(attachment);
        await new Hub(state, env).maintainEditorial();
        expect(totals()).toEqual([]);
        attachment.lastSeen = now;
        attachment.play.since++;
        ws.serializeAttachment(attachment);
        const restored = new Hub(state, env);
        await restored.maintainEditorial();
        expect(totals()).toEqual([]);
        clock.mockReturnValue(now + 1);
        state.storage.sql.exec(`CREATE TRIGGER reject_total BEFORE INSERT ON server_daily
          BEGIN SELECT RAISE(ABORT, 'reject count'); END`);
        try {
          await expect(restored.maintainEditorial()).rejects.toThrow();
          expect(state.storage.sql.exec("SELECT 1 FROM server_credits").toArray()).toEqual([]);
        } finally { state.storage.sql.exec("DROP TRIGGER reject_total"); }
        await restored.maintainEditorial();
        await restored.maintainEditorial();
        expect(totals()).toEqual([{ total: 1 }]);
        expect(JSON.stringify(state.storage.sql.exec("SELECT * FROM server_credits").toArray())).not.toContain("831145");
      } finally { clock.mockRestore(); }
    });
  } finally { client.close(); await client.closed; }
});

it("rejects play before authentication and forgets dwell when a socket closes", async () => {
  const anonymous = await connect();
  anonymous.send(play);
  expect((await anonymous.closed).code).toBe(4401);
  const admin = await editor();
  expect((await admin("servers", server)).status).toBe(200);
  const { client } = await login({ xuid: "801652" });
  client.send(play);
  await client.lookup([]);
  client.close(); await client.closed;
  const next = await login({ xuid: "801652" });
  try {
    await runInDurableObject(hub(), (_, state) => {
      const ws = state.getWebSockets().find(ws => ws.deserializeAttachment()?.xuid === "801652")!;
      expect(ws.deserializeAttachment().play).toBeUndefined();
    });
  } finally { next.client.close(); await next.client.closed; }
});

it("lets only an owner configure Popular, without skipping the shadow period", async () => {
  const owner = await editor("owner");
  const settings = await (await owner("popular")).json() as { shadow_until: number };
  expect(settings).toMatchObject({ popular_public_enabled: false, preview: [] });
  expect(settings.shadow_until).toBeGreaterThan(Date.now() + 13 * 86_400_000);
  expect((await owner("popular", { popular_public_enabled: true, shadow_until: 1 })).status).toBe(400);
  expect((await owner("popular", { popular_public_enabled: true })).status).toBe(200);
  expect(await (await owner("popular")).json()).toMatchObject({ popular_public_enabled: true });
  expect(await (await published("servers")).json()).toMatchObject({ popular: [] });
  expect((await owner("popular", { popular_public_enabled: false })).status).toBe(200);
});

it("rejects stale editorial writes for both admins and owners while keeping their reads", async () => {
  const admin = await editor("admin", 600_000), owner = await editor("owner", 600_000);
  expect((await admin("servers")).status).toBe(200);
  expect((await owner("placements")).status).toBe(200);
  expect((await admin("servers", server)).status).toBe(401);
  expect((await owner("placements", {})).status).toBe(401);
  expect((await owner("placements/islands/delete", {})).status).toBe(401);
  expect((await owner("popular", { popular_public_enabled: true })).status).toBe(401);
});

it("checks session, role, CSRF and sign-in age before reading an oversized image", async () => {
  const oversized = new Uint8Array(1_048_577);
  const path = "servers/assets";
  const admin = await editor(), moderator = await editor("moderator"), stale = await editor("admin", 600_000);
  expect((await exports.default.fetch("https://api.test/v1/staff/" + path, { method: "POST", body: oversized })).status).toBe(401);
  expect((await admin(path, oversized, { Cookie: "__Host-cinnabar_session=unrecognized" })).status).toBe(401);
  expect((await moderator(path, oversized)).status).toBe(403);
  expect((await admin(path, oversized, { "X-Cinnabar-CSRF": "wrong" })).status).toBe(403);
  expect((await stale(path, oversized)).status).toBe(401);
  expect((await admin(path, oversized)).status).toBe(413);
});

it("shows placement audit records only to owners while retaining ordinary directory audit records for admins", async () => {
  const owner = await editor("owner"), admin = await editor();
  const id = "scheduled-partner";
  expect((await admin("servers", { ...server, id })).status).toBe(200);
  expect((await owner("placements", { server_id: id, relationship: "partner", position: 0,
    starts_at: Date.now() + 60_000, ends_at: Date.now() + 120_000, enabled: true })).status).toBe(200);
  expect((await owner("placements/" + id + "/delete", {})).status).toBe(200);
  const actions = async (user: typeof owner) => {
    const entries = await (await user("audit")).json() as { action: string; target: string }[];
    return entries.filter(row => row.target === id).map(row => row.action);
  };
  expect(await actions(owner)).toEqual(["delete placements", "save placements", "save servers"]);
  expect(await actions(admin)).toEqual(["save servers"]);
});
