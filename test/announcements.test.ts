import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { announcementMessage, type Announcement } from "../src/marketplace/announcements";
import type { MarketCall, MarketResult } from "../src/marketplace/store";
import { sha256 } from "../src/marketplace/uploads";
import { component } from "./component-fixtures";
import { hub } from "./helpers";

type Message = ReturnType<typeof announcementMessage>;
const WEBHOOK = "https://discord.test/webhook";
const OWNER = "2535400000009001", CREATOR = "announced-author";
let author: { session: string; csrf: string }, staff: typeof author;
let posts: Message[];
let status: number;

const market = async (call: MarketCall): Promise<MarketResult> => hub().marketplace(call);
const cron = () => hub().recoverModPublications();
const queued = () => runInDurableObject(hub(), (_, state) =>
  state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mod_announcements").one().n);

beforeEach(async () => {
  posts = [];
  status = 204;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toBe(WEBHOOK);
    posts.push(JSON.parse(String(init!.body)) as Message);
    return new Response(null, { status });
  });
  author = { session: crypto.randomUUID(), csrf: "csrf" };
  staff = { session: crypto.randomUUID(), csrf: "csrf" };
  for (const [subject, { session }] of [[OWNER, staff], [CREATOR, author]] as const) {
    await market({ op: "signin", identity: { provider: "google", subject, email: `${subject}@test.invalid`, email_verified: true },
      newSession: session, newCsrf: "csrf" });
  }
  await runInDurableObject(hub(), (_, state) => { state.storage.sql.exec("DELETE FROM mod_announcements"); });
});
afterEach(() => vi.restoreAllMocks());

async function submit(slug: string, version: string, notes = ""): Promise<number> {
  const bytes = component([]), hash = await sha256(bytes);
  await env.MOD_FILES.put(`mods/${hash}`, bytes);
  const result = await market({ op: "submit", ...author, body: { slug, name: slug, version, notes, summary: "Shows a *compass* bar." },
    file: { sha256: hash, bytes: bytes.length, grants: {}, media: [] } });
  expect(result.status).toBe(200);
  return Number((result.body as { id: string }).id);
}
const approve = async (id: number) =>
  expect((await market({ op: "decide", ...staff, id, body: { decision: "approve" } })).status).toBe(200);

it("announces a new mod, its next version and a pull, once each", async () => {
  const slug = "announced-mod";
  const first = await submit(slug, "1.0.0");
  await cron();
  expect(posts).toEqual([]);
  await approve(first);
  await cron();
  const second = await submit(slug, "1.1.0", "- Faster\n- Fixed `x`");
  await approve(second);
  await cron();
  expect((await market({ op: "pull", ...staff, id: second, body: { reason: "Crashes on start." } })).status).toBe(200);
  await cron();
  expect((await market({ op: "pull", ...staff, id: first, body: { reason: "Crashes too." } })).status).toBe(200);
  await cron();
  await cron();
  const embeds = posts.map(post => post.embeds[0]!);
  expect(embeds.map(embed => [embed.author.name, embed.title, embed.description])).toEqual([
    ["New mod", slug, "Shows a \\*compass\\* bar."],
    ["Mod update", `${slug} 1.1.0`, "- Faster\n- Fixed \\`x\\`"],
    ["Version pulled", `${slug} 1.1.0`, "Crashes on start."],
    ["Version pulled", `${slug} 1.0.0`, "Crashes too."],
  ]);
  expect(embeds[1]!.fields).toContainEqual({ name: "Previous", value: "1.0.0", inline: true });
  // The page is gone once no version is left, so the last post has nothing to link to.
  expect(embeds.map(embed => embed.url)).toEqual([...Array(3).fill(`https://site.test/mods/#/mod/${slug}`), undefined]);
  expect(await queued()).toBe(0);
});

it("keeps an announcement while Discord refuses it, then sends it", async () => {
  await approve(await submit("retried-mod", "1.0.0"));
  for (status of [500, 429, 404]) await cron();
  expect(await queued()).toBe(1);
  status = 204;
  await cron();
  await cron();
  expect(posts).toHaveLength(4);
  expect(await queued()).toBe(0);
});

it("sends one post when crons overlap", async () => {
  await approve(await submit("overlapping-mod", "1.0.0"));
  await Promise.all([cron(), cron()]);
  expect(posts).toHaveLength(1);
});

it("never announces rejected, hidden, stale or already pulled versions", async () => {
  await market({ op: "decide", ...staff, id: await submit("rejected-mod", "1.0.0"), body: { decision: "reject", note: "No." } });
  await approve(await submit("hidden-mod", "1.0.0"));
  await market({ op: "hide", ...staff, slug: "hidden-mod", body: { hidden: true, reason: "Fixture" } });
  await approve(await submit("stale-mod", "1.0.0"));
  await runInDurableObject(hub(), (_, state) => { state.storage.sql.exec("UPDATE mod_announcements SET at = at - 90000000"); });
  const pulled = await submit("pulled-mod", "1.0.0");
  await approve(pulled);
  await market({ op: "pull", ...staff, id: pulled, body: { reason: "Broken." } });
  await cron();
  expect(posts.map(post => post.embeds[0]!.author.name)).toEqual(["Version pulled"]);
});

it("stays within Discord's limits and neutralizes creator text", () => {
  const base: Announcement = { id: 1, at: 0, slug: "x", name: "*".repeat(64), summary: "s", category: "", creator: "a_b", version: "2.0.0",
    notes: "*".repeat(4000), previous: "1.0.0", pulled: null, icon: "f".repeat(64), listed: true };
  const message = announcementMessage(base, "https://site.test", "https://api.test"), embed = message.embeds[0]!;
  expect(embed.title.length).toBeLessThanOrEqual(256);
  expect(embed.description.length).toBeLessThanOrEqual(4096);
  expect(embed.thumbnail).toEqual({ url: `https://api.test/v1/mods/media/${"f".repeat(64)}` });
  expect(message.allowed_mentions).toEqual({ parse: [] });
  const hostile = announcementMessage({ ...base, notes: "[Free](https://evil.test) <@1> @everyone" }, "", "").embeds[0]!.description;
  expect(hostile).toBe("\\[Free\\]\\(https\\://evil.test\\) \\<\\@1\\> \\@everyone");
});
