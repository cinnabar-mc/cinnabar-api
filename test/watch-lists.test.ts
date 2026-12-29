import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import schema from "../schema/v1.json";
import { Hub, WATCH_SAVE_QUIET_MS } from "../src/hub";
import { identityUuid, issuerKeys } from "../src/identity";
import { ISSUER, clientKey, hub, installFakeIssuer, login, mintToken, type Client } from "./helpers";

const A = "2535400000000611", B = "2535400000000612";
const CLIP = "cinnabar:wave";
const open: Client[] = [];
beforeAll(async () => {
  installFakeIssuer();
  // Eviction waits for the Hub's pending timers, so fetch the issuer keys, and arm their 5 s timeout, outside it.
  await issuerKeys(ISSUER).verify(await mintToken({ cpk: (await clientKey()).cpk }), Date.now());
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((client) => (client.close(), client.closed)));
});

async function player(xuid: string) {
  const { client } = await login({ xuid });
  open.push(client);
  return client;
}

/** Orders a socket's earlier frames; fails if the Hub closed the socket or queued anything else. */
async function flush(client: Client) {
  const closed = client.closed.then(({ code, reason }) => { throw new Error(`closed ${code} ${reason}`); });
  client.send({ type: "lookup", id: 777, xuids: [] });
  expect(await Promise.race([client.next(), closed])).toMatchObject({ type: "lookup_result", id: 777 });
}

/** A crowded lobby: `known` plus strangers, filling the 128-player limit. */
const lobby = (known: string) =>
  [known, ...Array.from({ length: 127 }, (_, i) => `${i.toString(16).padStart(8, "0")}-0000-3000-8000-000000000000`)];

/** Saves as the quiet Hub does before the platform can hibernate it, then drops its memory. */
async function hibernate() {
  await runInDurableObject(hub(), (instance: Hub) => instance.saveWatches());
  await evictDurableObject(hub());
}

/** The runtime's own byte count for `value`, read from its refusal of a copy padded past the 16 KiB limit. */
function attachmentBytes(ws: WebSocket, value: object): number {
  const saved = ws.deserializeAttachment(), pad = 16 * 1024;
  let size = 0;
  try { ws.serializeAttachment({ ...value, pad: "x".repeat(pad) }); } catch (error) { size = Number(/was (\d+) bytes/.exec(String(error))![1]) - pad; }
  ws.serializeAttachment(saved);
  expect(size).toBeGreaterThan(0);
  return size;
}

const rows = () => runInDurableObject(hub(), (_, state) =>
  state.storage.sql.exec<{ id: string; ids: string }>("SELECT id, ids FROM socket_watches").toArray());

it("keeps a crowded lobby's sockets open with small attachments", async () => {
  const a = await player(A), b = await player(B);
  a.send({ type: "emote_state", uuids: lobby(await identityUuid(B)), emote_id: null, elapsed_ms: 0 });
  b.send({ type: "emote_state", uuids: lobby(await identityUuid(A)), emote_id: null, elapsed_ms: 0 });
  await flush(a);
  await flush(b);
  a.send({ type: "emote_state", emote_id: CLIP, elapsed_ms: 10 });
  expect(await b.next()).toMatchObject({ type: "emote", xuid: A, emote_id: CLIP });
  await runInDurableObject(hub(), (_, state) => {
    for (const ws of state.getWebSockets()) {
      expect(ws.deserializeAttachment()).not.toHaveProperty("watching");
      expect(attachmentBytes(ws, ws.deserializeAttachment())).toBeLessThan(1024);
    }
  });
});

it("keeps an attachment under 2 KiB with every field at its protocol limit", async () => {
  const a = await player(A);
  await flush(a);
  await runInDurableObject(hub(), (_, state) => {
    const ws = state.getWebSockets()[0]!, attachment = ws.deserializeAttachment();
    const slots = Object.fromEntries(schema.$defs.CosmeticSlot["x-known-slots"].map(slot => [slot, "i".repeat(schema.$defs.CosmeticItemId.maxLength)]));
    const largest = { ...attachment, xuid: "9".repeat(20), displayName: "\u6f22".repeat(64), linkAttempts: 1e9, watchKey: crypto.randomUUID(),
      loadout: { type: "loadout", revision: Number.MAX_SAFE_INTEGER, slots },
      emote: { id: "e".repeat(schema.$defs.EmoteId.maxLength), elapsed: 0xffffffff, updated: Date.now() },
      lookupBudget: { tokens: 0.5, updatedAt: Date.now() } };
    expect(attachmentBytes(ws, largest)).toBeLessThan(2048);
  });
});

it("restores watch lists after hibernation and drops them when the socket closes", async () => {
  const a = await player(A), b = await player(B);
  a.send({ type: "emote_state", uuids: lobby(await identityUuid(B)), emote_id: null, elapsed_ms: 0 });
  b.send({ type: "emote_state", xuids: [A], emote_id: null, elapsed_ms: 0 });
  await flush(a);
  await flush(b);
  await hibernate();
  expect(await rows()).toHaveLength(2);

  a.send({ type: "emote_state", emote_id: CLIP, elapsed_ms: 10 });
  expect(await b.next()).toMatchObject({ type: "emote", xuid: A, emote_id: CLIP });
  a.close();
  await a.closed;
  expect(await b.next()).toMatchObject({ type: "emote", xuid: A, emote_id: null });
  expect((await rows()).map(row => row.ids)).toEqual([JSON.stringify([A])]);
  b.close();
  await b.closed;
  await vi.waitFor(async () => expect(await rows()).toEqual([]));
});

it("writes nothing while frames keep arriving, then saves once they stop", async () => {
  const a = await player(A);
  // Cancels a real timer an earlier test left behind.
  await runInDurableObject(hub(), (instance: Hub) => instance.saveWatches());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.now() });
  /** Runs the Hub's timers inside its own context. */
  const pass = (ms: number) => runInDurableObject(hub(), () => vi.advanceTimersByTimeAsync(ms));
  for (let i = 0; i < 6; i++) {
    a.send({ type: "emote_state", xuids: [String(i + 1)], emote_id: null, elapsed_ms: 0 });
    await flush(a);
    await pass(WATCH_SAVE_QUIET_MS * 0.6);
    expect(await rows()).toEqual([]);
  }
  await pass(2 * WATCH_SAVE_QUIET_MS);
  expect((await rows()).map(row => row.ids)).toEqual([JSON.stringify(["6"])]);
});

it("moves a list an older release kept in the attachment, and drops rows whose sockets are gone", async () => {
  const a = await player(A), b = await player(B);
  b.send({ type: "emote_state", xuids: [A], emote_id: null, elapsed_ms: 0 });
  await flush(a);
  await flush(b);
  await runInDurableObject(hub(), (live: Hub, state) => {
    live.saveWatches();
    const ws = state.getWebSockets().find(socket => socket.deserializeAttachment()?.xuid === A)!;
    // A rolled-back release would leave both an inline list and a key; the inline one is newer.
    state.storage.sql.exec("INSERT INTO socket_watches (id, ids) VALUES ('older-list', '[]')");
    ws.serializeAttachment({ ...ws.deserializeAttachment(), watching: [B], watchKey: "older-list" });
    state.storage.sql.exec("INSERT INTO socket_watches (id, ids) VALUES ('lost-socket', '[]')");
  });
  await evictDurableObject(hub());
  a.send({ type: "emote_state", emote_id: CLIP, elapsed_ms: 10 });
  expect(await b.next()).toMatchObject({ type: "emote", xuid: A, emote_id: CLIP });
  await hibernate();
  const saved = await rows();
  expect(saved.map(row => JSON.parse(row.ids)).sort()).toEqual([[A], [B]]);
  expect(saved.some(row => row.id === "lost-socket")).toBe(false);
  await runInDurableObject(hub(), (_, state) => {
    for (const ws of state.getWebSockets()) expect(ws.deserializeAttachment()).not.toHaveProperty("watching");
  });
});
