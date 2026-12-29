import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { Hub } from "../src/hub";
import { validatorFor } from "../src/protocol";
import { editor, published } from "./editorial";

const item = { id: "update", title: "New release", summary: "Release notes", url: "https://example.org/news",
  publishedAt: "2026-01-01T00:00:00Z", imageUrl: "https://example.org/image.png", tag: "release" };

it("checks authentication, role, suspension, CSRF and origin before publishing", async () => {
  expect((await exports.default.fetch("https://api.test/v1/staff/news")).status).toBe(401);
  for (const role of ["moderator", "suspended"] as const) {
    const staff = await editor(role);
    expect((await staff("news", item)).status).toBe(403);
  }
  const admin = await editor();
  expect((await admin("news", item, { "X-Cinnabar-CSRF": "wrong" })).status).toBe(403);
  expect((await admin("news", item, { Origin: "https://other.example" })).status).toBe(403);
  expect((await admin("news")).headers.get("Cache-Control")).toBe("no-store");
});

it("rejects invalid launcher metadata and unknown fields without writing a story", async () => {
  const admin = await editor();
  for (const change of [{ id: "Invalid" }, { title: "  " }, { summary: "x".repeat(501) }, { tag: "\ud800" },
    { imageUrl: "javascript:alert(1)" }, { url: "https://user@evil.test" }, { url: "https://?" },
    { publishedAt: "2024-02-31T00:00:00Z" }, { extra: true }]) {
    expect((await admin("news", { ...item, ...change })).status, JSON.stringify(change)).toBe(400);
  }
});

it("publishes, replaces and pulls the newest twenty news items and audits the edits", async () => {
  const admin = await editor();
  const stories = Array.from({ length: 21 }, (_, i) => ({ ...item, id: "item-" + i,
    publishedAt: new Date(Date.parse(item.publishedAt) + i * 1000).toISOString().replace(".000", "") }));
  for (const story of stories) expect((await admin("news", story)).status).toBe(200);
  const feed = await (await published("news")).json();
  expect(validatorFor("NewsResponse").validate(feed).valid).toBe(true);
  expect(feed).toEqual({ items: stories.slice(1).reverse() });
  const replacement = { ...stories[20], title: "Correction" };
  expect((await admin("news", replacement)).status).toBe(200);
  expect(await (await published("news")).json()).toMatchObject({ items: [replacement, ...stories.slice(1, 20).reverse()] });
  expect((await admin("news/item-20/delete", {})).status).toBe(200);
  expect(await (await published("news")).json()).toEqual({ items: stories.slice(0, 20).reverse() });
  expect((await admin("news/item-20/delete", {})).status).toBe(404);
  expect(JSON.stringify(await (await admin("audit")).json())).toContain("item-20");
});

/** Uses an isolated Hub to control when R2 completes each editorial write. */
async function withPublisher(test: (save: (title: string, changes?: Partial<typeof item>) => ReturnType<Hub["editorialRequest"]>, state: DurableObjectState) => Promise<void>) {
  const stub = env.HUB.get(env.HUB.newUniqueId());
  await runInDurableObject(stub, async (_, state) => {
    const publisher = new Hub(state, env);
    const session = crypto.randomUUID(), csrf = crypto.randomUUID();
    await publisher.marketplace({ op: "signin", newSession: session, newCsrf: csrf,
      identity: { provider: "google", email: env.OWNER_EMAILS!, email_verified: true, subject: "staff" } });
    const save = (title: string, changes?: Partial<typeof item>) =>
      publisher.editorialRequest({ action: "save", section: "news", session, csrf, body: { ...item, title, ...changes } });
    expect((await save("Original")).status).toBe(200);
    await test(save, state);
  });
}

it("publishes a revert even when the previous edit is still uploading", async () => {
  await withPublisher(async save => {
    const put = env.API_CACHE.put.bind(env.API_CACHE);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(env.API_CACHE, "put").mockImplementationOnce(async (...args) => {
      enter();
      await blocked;
      return put(...args);
    });
    try {
      const edit = save("Correction");
      await entered;
      const revert = save("Original");
      release();
      expect((await Promise.all([edit, revert])).map(result => result.status)).toEqual([200, 200]);
      expect(await (await published("news")).json()).toEqual({ items: [{ ...item, title: "Original" }] });
    } finally { release(); spy.mockRestore(); }
  });
});

it("recovers a saved edit on the first cron after a failed write and hibernation", async () => {
  await withPublisher(async (save, state) => {
    const spy = vi.spyOn(env.API_CACHE, "put").mockRejectedValueOnce(new Error("Cache unavailable"));
    try {
      expect((await save("Correction")).status).toBe(503);
      expect(await (await published("news")).json()).toEqual({ items: [{ ...item, title: "Original" }] });
      const restored = new Hub(state, env);
      await restored.maintainEditorial();
      expect(await (await published("news")).json()).toEqual({ items: [{ ...item, title: "Correction" }] });
      spy.mockClear();
      await restored.maintainEditorial();
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});

it("keeps future news out of R2 until its exact publication time, including after a restart", async () => {
  await withPublisher(async (save, state) => {
    const due = Math.ceil(Date.now() / 1000) * 1000 + 60_000;
    const scheduled = { ...item, id: "scheduled", title: "Upcoming", publishedAt: new Date(due).toISOString().replace(".000", "") };
    const original = { ...item, title: "Original" };
    expect((await save(scheduled.title, scheduled)).status).toBe(200);
    expect(await (await published("news")).json()).toEqual({ items: [original] });
    const clock = vi.spyOn(Date, "now").mockReturnValue(due - 1);
    try {
      const restored = new Hub(state, env);
      await restored.maintainEditorial();
      expect(await (await published("news")).json()).toEqual({ items: [original] });
      clock.mockReturnValue(due);
      await restored.maintainEditorial();
      expect(await (await published("news")).json()).toEqual({ items: [scheduled, original] });
    } finally { clock.mockRestore(); }
  });
});

it("lets staff edit and pull scheduled news while the public feed stays unchanged", async () => {
  const admin = await editor();
  const scheduled = { ...item, id: "scheduled-draft", publishedAt: "2099-01-01T00:00:00Z" };
  expect((await admin("news", scheduled)).status).toBe(200);
  expect(await (await admin("news")).json()).toMatchObject({ items: expect.arrayContaining([scheduled]) });
  expect(await (await published("news")).text()).not.toContain(scheduled.id);
  expect((await admin("news", { ...scheduled, publishedAt: "2026-01-02T00:00:00Z" })).status).toBe(200);
  expect(await (await published("news")).text()).toContain(scheduled.id);
  expect((await admin("news", scheduled)).status).toBe(200);
  expect(await (await published("news")).text()).not.toContain(scheduled.id);
  expect((await admin("news/scheduled-draft/delete", {})).status).toBe(200);
});

it("requires a fresh sign-in to publish or pull news but still allows reads", async () => {
  const stale = await editor("admin", 600_000);
  expect((await stale("news")).status).toBe(200);
  expect((await stale("news", item)).status).toBe(401);
  expect((await stale("news/update/delete", {})).status).toBe(401);
});
