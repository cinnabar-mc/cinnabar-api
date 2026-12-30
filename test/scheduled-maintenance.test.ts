import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { publishRevocations, revocationBody, REVOCATIONS_KEY } from "../src/marketplace/revocations";
import { signText } from "../src/marketplace/signing";

const maintenance = vi.hoisted(() => ({ clipGarbage: vi.fn(), clipsPurged: vi.fn(), maintainEditorial: vi.fn(), recordOnlineCount: vi.fn(), recoverModPublications: vi.fn() }));
vi.mock("../src/routing", () => ({ hubFor: () => maintenance }));
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  maintenance.maintainEditorial.mockReset().mockResolvedValue(undefined);
  maintenance.recordOnlineCount.mockReset().mockResolvedValue(undefined);
  maintenance.recoverModPublications.mockReset().mockResolvedValue(undefined);
  maintenance.clipsPurged.mockReset();
  maintenance.clipGarbage.mockReset().mockResolvedValue([]);
});

it("still recovers marketplace publications when the history cache fails", async () => {
  const failure = new Error("history storage unavailable");
  maintenance.recordOnlineCount.mockRejectedValue(failure);
  await expect(worker.scheduled(createScheduledController(), env)).rejects.toBe(failure);
  expect(maintenance.recoverModPublications).toHaveBeenCalledOnce();
  expect(maintenance.maintainEditorial).toHaveBeenCalledOnce();
  expect(maintenance.clipGarbage).toHaveBeenCalledOnce();
});

it("keeps other cron jobs running when the clip queue is unavailable", async () => {
  const failure = new Error("clip queue unavailable");
  maintenance.clipGarbage.mockRejectedValueOnce(failure);
  await expect(worker.scheduled(createScheduledController(), env)).rejects.toBe(failure);
  expect(maintenance.recordOnlineCount).toHaveBeenCalledOnce();
  expect(maintenance.recoverModPublications).toHaveBeenCalledOnce();
  expect(maintenance.maintainEditorial).toHaveBeenCalledOnce();
  expect(maintenance.clipsPurged).not.toHaveBeenCalled();
});

it("still publishes presence history when marketplace recovery fails", async () => {
  const failure = new Error("marketplace unavailable");
  maintenance.recoverModPublications.mockRejectedValue(failure);
  await expect(worker.scheduled(createScheduledController(), env)).rejects.toBe(failure);
  expect(maintenance.recordOnlineCount).toHaveBeenCalledOnce();
});

it("waits for marketplace recovery before reporting a history failure", async () => {
  const failure = new Error("history storage unavailable");
  maintenance.recordOnlineCount.mockRejectedValue(failure);
  let finish!: () => void;
  const recovery = new Promise<void>(resolve => { finish = resolve; });
  maintenance.recoverModPublications.mockReturnValue(recovery);
  let settled = false;
  const outcome = worker.scheduled(createScheduledController(), env).catch(error => { settled = true; return error; });
  await Promise.resolve();
  expect(maintenance.recoverModPublications).toHaveBeenCalledOnce();
  expect(settled).toBe(false);
  finish();
  expect(await outcome).toBe(failure);
});

const row = { id: 1, slug: "withdrawn", version: "1.0.0", sha256: "a".repeat(64), pull_reason: "Withdrawn" };
const key = env.MARKETPLACE_SIGNING_KEY!;

it("keeps revocations signed across sixteen minutes of failed Hub calls", async () => {
  const start = Date.now();
  await publishRevocations(env.API_CACHE, key, revocationBody(start, [row]), start);
  const clock = vi.spyOn(Date, "now");
  const failure = new Error("Hub unavailable");
  for (const rpc of Object.values(maintenance)) rpc.mockImplementation(() => { throw failure; });
  for (let minute = 1; minute <= 16; minute++) {
    clock.mockReturnValue(start + minute * 60_000);
    await expect(worker.scheduled(createScheduledController(), env)).rejects.toBe(failure);
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request("https://api.test/v1/mods/revocations"), env, ctx);
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);
  const body = revocationBody(Date.now(), [row]);
  expect(await response.text()).toBe(body);
  expect(response.headers.get("X-Cinnabar-Signature")).toBe(await signText(key, body));
});

it.each(["pull", "deletion"])("never overwrites a concurrent %s with the cron fallback", async change => {
  const now = Date.now();
  await publishRevocations(env.API_CACHE, key, revocationBody(now - 60_000, []), now - 60_000);
  const previous = await env.API_CACHE.get(REVOCATIONS_KEY);
  const pulled = revocationBody(now, [row]);
  if (change === "pull") await publishRevocations(env.API_CACHE, key, pulled, now);
  else await env.API_CACHE.delete(REVOCATIONS_KEY);
  vi.spyOn(env.API_CACHE, "get").mockResolvedValueOnce(previous);
  const put = vi.spyOn(env.API_CACHE, "put");
  maintenance.recoverModPublications.mockRejectedValue(new Error("Hub unavailable"));
  await expect(worker.scheduled(createScheduledController(), env)).rejects.toThrow("Hub unavailable");
  expect(put).toHaveBeenCalledWith(REVOCATIONS_KEY, expect.any(String),
    expect.objectContaining({ onlyIf: { etagMatches: previous!.etag } }));
  expect(await (await env.API_CACHE.get(REVOCATIONS_KEY))?.text()).toBe(change === "pull" ? pulled : undefined);
});

it("never renews expired or tampered revocations during a Hub outage", async () => {
  const now = Date.now();
  const expired = now - 16 * 60_000;
  const failure = new Error("Hub unavailable");
  maintenance.recoverModPublications.mockRejectedValue(failure);
  await publishRevocations(env.API_CACHE, key, revocationBody(expired, [row]), expired);
  const first = await env.API_CACHE.head(REVOCATIONS_KEY);
  await expect(worker.scheduled(createScheduledController(), env)).rejects.toBe(failure);
  expect((await env.API_CACHE.head(REVOCATIONS_KEY))!.version).toBe(first!.version);
  const issued = now - 60_000;
  const tampered = await env.API_CACHE.put(REVOCATIONS_KEY, revocationBody(issued, []), {
    customMetadata: { signature: await signText(key, revocationBody(issued, [row])), expires: String(issued + 15 * 60_000) },
  });
  await expect(worker.scheduled(createScheduledController(), env)).rejects.toBe(failure);
  expect((await env.API_CACHE.head(REVOCATIONS_KEY))!.version).toBe(tampered.version);
});
