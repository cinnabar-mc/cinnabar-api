import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { announcementMessage, type Announcement } from "../src/marketplace/announcements";
import type { MarketCall, MarketResult } from "../src/marketplace/store";
import { sha256 } from "../src/marketplace/uploads";
import { component } from "./component-fixtures";
import { hub, setDiscordWebhook } from "./helpers";

type Message = ReturnType<typeof announcementMessage>;
const WEBHOOK = "https://discord.test/webhook";
const OWNER = "2535400000009001", CREATOR = "announced-author";
let author: { session: string; csrf: string }, staff: typeof author;
let posts: Message[];
let status: number;

const market = async (call: MarketCall): Promise<MarketResult> => hub().marketplace(call);

beforeEach(async () => {
  posts = [];
  status = 204;
  await setDiscordWebhook(WEBHOOK);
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
  expect(posts).toEqual([]);
  await approve(first);
  const second = await submit(slug, "1.1.0", "- Faster\n- Fixed `x`");
  await approve(second);
  expect((await market({ op: "pull", ...staff, id: second, body: { reason: "Crashes on start." } })).status).toBe(200);
  expect((await market({ op: "pull", ...staff, id: first, body: { reason: "Crashes too." } })).status).toBe(200);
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
});

it("still approves a mod when Discord fails", async () => {
  status = 500;
  await approve(await submit("missed-mod", "1.0.0"));
  expect(posts).toHaveLength(1);
});

it("announces a publication the cron recovers", async () => {
  const id = await submit("recovered-mod", "1.0.0"), key = `mods/${await sha256(component([]))}`;
  await env.MOD_FILES.delete(key);
  expect((await market({ op: "decide", ...staff, id, body: { decision: "approve" } })).status).toBe(503);
  expect(posts).toEqual([]);
  await env.MOD_FILES.put(key, component([]));
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
  await hub().recoverModPublications();
  expect(posts.map(post => post.embeds[0]!.author.name)).toEqual(["New mod"]);
});

it("posts only the pull when a version is pulled while it is being published", async () => {
  const id = await submit("raced-mod", "1.0.0");
  const put = env.API_CACHE.put.bind(env.API_CACHE);
  let pull: Promise<MarketResult> | undefined;
  vi.spyOn(env.API_CACHE, "put").mockImplementation(((...args: Parameters<typeof put>) => {
    pull ??= market({ op: "pull", ...staff, id, body: { reason: "Broken." } });
    return new Promise(resolve => setTimeout(resolve, 50)).then(() => put(...args));
  }) as typeof put);
  await approve(id);
  expect((await pull!).status).toBe(200);
  expect(posts.map(post => post.embeds[0]!.author.name)).toEqual(["Version pulled"]);
});

it("doesn't announce rejected versions or hidden mods", async () => {
  await market({ op: "decide", ...staff, id: await submit("rejected-mod", "1.0.0"), body: { decision: "reject", note: "No." } });
  expect(posts).toEqual([]);
  const hidden = await submit("hidden-mod", "1.0.0");
  await approve(hidden);
  posts = [];
  await market({ op: "hide", ...staff, slug: "hidden-mod", body: { hidden: true, reason: "Fixture" } });
  expect((await market({ op: "pull", ...staff, id: hidden, body: { reason: "Broken." } })).status).toBe(200);
  expect(posts).toEqual([]);
});

it("stays within Discord's limits and neutralizes creator text", () => {
  const base: Announcement = { slug: "x", name: "*".repeat(64), summary: "s", category: "", creator: "a_b", version: "2.0.0",
    notes: "*".repeat(4000), previous: "1.0.0", pulled: null, icon: "f".repeat(64), listed: true };
  const message = announcementMessage(base, "https://site.test", "https://api.test"), embed = message.embeds[0]!;
  expect(embed.title.length).toBeLessThanOrEqual(256);
  expect(embed.description.length).toBeLessThanOrEqual(4096);
  expect(embed.thumbnail).toEqual({ url: `https://api.test/v1/mods/media/${"f".repeat(64)}` });
  expect(message.allowed_mentions).toEqual({ parse: [] });
  const hostile = announcementMessage({ ...base, notes: "[Free](https://evil.test) <@1> @everyone" }, "", "").embeds[0]!.description;
  expect(hostile).toBe("\\[Free\\]\\(https\\://evil.test\\) \\<\\@1\\> \\@everyone");
});
