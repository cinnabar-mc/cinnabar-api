import { Hono, type Context } from "hono";
import { caller, cors, readJson, reply } from "../marketplace/routes";
import type { MarketResult } from "../marketplace/store";
import { publicCache } from "../public-cache";
import { hubFor } from "../routing";
import { ClipError, MAX_HEADER_BYTES, headerLength, readClip } from "./mp4";
import { CLIP_ID, MAX_CLIP_BYTES, clipId, type ClipCall } from "./store";

type Ctx = Context<{ Bindings: Env }>;

const NO_CLIP = { error: "This clip doesn't exist or was deleted." };
const PUBLIC_CACHE = "public, max-age=30";
const MISSING_CACHE = "public, max-age=10";
/** Kept out of shared caches, so a deleted clip stops playing once its file is gone. */
const VIDEO_CACHE = "private, max-age=300";
const ONE_RANGE = /^bytes=(?:(\d+)-\d*|-\d+)$/;

/** Where the video of clip `id` is stored. */
const fileKey = (id: string) => `clips/${id}.mp4`;

/** The store's answer to `request`. */
const ask = async (c: Ctx, request: ClipCall): Promise<MarketResult> => hubFor(c.env).clip(request);

/** Answers with the store's result for `request` made as the signed-in caller. */
async function forward(c: Ctx, request: ClipCall): Promise<Response> {
  return reply(c, await ask(c, { ...request, ...(await caller(c)) }));
}

/** Runs `action` with the bounded JSON body, or answers 400. */
async function withJson(c: Ctx, action: (body: unknown) => Promise<Response>): Promise<Response> {
  const body = await readJson(c);
  return body === null ? c.json({ error: "Send a small JSON body." }, 400) : action(body);
}

/** Clip routes, mounted under `/v1`. */
export const clipRoutes = new Hono<{ Bindings: Env }>();
for (const path of ["/clips", "/clips/*"]) clipRoutes.use(path, cors);

/** Clips a player published under their name, newest first, so a profile can feature them. */
clipRoutes.get("/clips", publicCache(PUBLIC_CACHE, { owner: "" }), async c => {
  const username = c.req.query("owner");
  if (!username || username.length > 32) return c.json({ error: "Name an owner." }, 400);
  return c.json((await ask(c, { op: "by-owner", username })).body as object);
});

clipRoutes.get("/clips/mine", c => forward(c, { op: "mine" }));
clipRoutes.get("/clips/reports", c => forward(c, { op: "reports" }));

clipRoutes.get("/clips/:id", publicCache(PUBLIC_CACHE), async c => {
  const id = c.req.param("id");
  const result = CLIP_ID.test(id) ? await ask(c, { op: "get", id }) : { status: 404, body: NO_CLIP };
  return reply(c, result, result.status === 404 ? MISSING_CACHE : PUBLIC_CACHE);
});

clipRoutes.get("/clips/:id/video", async c => {
  const id = c.req.param("id");
  c.header("Cache-Control", "no-store");
  if (!CLIP_ID.test(id)) return c.json(NO_CLIP, 404);
  const partial = ONE_RANGE.exec(c.req.header("Range") ?? "");
  let video: R2ObjectBody | null;
  try {
    video = await c.env.CLIP_FILES.get(fileKey(id), partial ? { range: new Headers({ Range: partial[0] }) } : undefined);
  } catch (error) {
    if (!partial) throw error;
    return c.body(null, 416);
  }
  if (!video) return c.json(NO_CLIP, 404);
  // R2 answers a range that starts past the end with either an error or the whole file.
  if (Number(partial?.[1] ?? 0) >= video.size) {
    await video.body.cancel();
    return c.body(null, 416, { "Content-Range": `bytes */${video.size}` });
  }
  const headers: Record<string, string> = {
    "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": VIDEO_CACHE, ETag: video.httpEtag,
    "Content-Disposition": `inline; filename="cinnabar-${id}.mp4"`,
    "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff",
  };
  if (!partial || !video.range) return c.body(video.body, 200, headers);
  const range = video.range as { offset?: number; length?: number; suffix?: number };
  const start = range.suffix === undefined ? range.offset ?? 0 : Math.max(0, video.size - range.suffix);
  const length = Math.min(range.length ?? video.size - start, video.size - start);
  return c.body(video.body, 206, { ...headers, "Content-Range": `bytes ${start}-${start + length - 1}/${video.size}` });
});

/** Reads just enough of an upload to find its header, returning every byte read. */
async function readHead(reader: ReadableStreamDefaultReader<Uint8Array>, total: number): Promise<{ head: Uint8Array; media: number }> {
  let head = new Uint8Array();
  while (true) {
    const media = headerLength(head, total);
    if (media !== null) return { head, media };
    if (head.length > MAX_HEADER_BYTES) throw new ClipError("This video's header is too large.");
    const { done, value } = await reader.read();
    if (done) throw new ClipError("The upload was cut short. Try again.");
    const joined = new Uint8Array(head.length + value.length);
    joined.set(head);
    joined.set(value, head.length);
    head = joined;
  }
}

/** Stores exactly `total` bytes, `head` first; a body of any other length stores nothing. */
async function store(bucket: R2Bucket, id: string, head: Uint8Array, reader: ReadableStreamDefaultReader<Uint8Array>, total: number): Promise<void> {
  const sized = new FixedLengthStream(total);
  const copy = async () => {
    const writer = sized.writable.getWriter();
    try {
      await writer.write(head);
      for (let next = await reader.read(); !next.done; next = await reader.read()) await writer.write(next.value);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw error;
    }
  };
  const results = await Promise.allSettled([bucket.put(fileKey(id), sized.readable, { httpMetadata: { contentType: "video/mp4" } }), copy()]);
  if (results.some(result => result.status === "rejected")) throw new ClipError("The upload was cut short. Try again.");
}

/** Publishes the MP4 in the body. `public=1` states that the uploader confirmed anyone will be able to watch it. */
clipRoutes.post("/clips", async c => {
  c.header("Cache-Control", "no-store");
  if (c.env.CLIP_UPLOADS !== "on") return c.json({ error: "Clip uploads aren't open yet." }, 503);
  if (c.req.query("public") !== "1") return c.json({ error: "Confirm that the clip will be public." }, 400);
  if (c.req.header("Content-Type") !== "video/mp4") return c.json({ error: "Upload an MP4 video." }, 415);
  const total = Number(c.req.header("Content-Length") ?? NaN);
  if (!Number.isSafeInteger(total) || total <= 0) return c.json({ error: "The upload needs a length." }, 411);
  if (total > MAX_CLIP_BYTES) return c.json({ error: `Upload a video of at most ${MAX_CLIP_BYTES / 1024 / 1024} MB.` }, 413);
  if (!c.req.raw.body) return c.json({ error: "Upload an MP4 video." }, 400);
  const id = clipId();
  const reserved = await ask(c, { op: "reserve", id, bytes: total, title: c.req.query("title") ?? "",
    showOwner: c.req.query("show_owner") === "1", ...(await caller(c)) });
  if (reserved.status !== 200) return reply(c, reserved);
  const reader = (c.req.raw.body as ReadableStream<Uint8Array>).getReader();
  try {
    const { head, media } = await readHead(reader, total);
    const video = readClip(head.subarray(0, media));
    await store(c.env.CLIP_FILES, id, head, reader, total);
    const published = await ask(c, { op: "publish", id, video });
    // The reservation expired while the file was being stored, so its cleanup may already have run.
    if (published.status !== 200) await c.env.CLIP_FILES.delete(fileKey(id));
    return reply(c, published);
  } catch (error) {
    await reader.cancel().catch(() => {});
    await ask(c, { op: "abandon", id });
    if (error instanceof ClipError) return c.json({ error: error.message }, 422);
    throw error;
  }
});

/** Runs `action` with the clip ID in the path, or answers 404 for anything that can't be one. */
const withId = async (c: Ctx, action: (id: string) => Promise<Response>): Promise<Response> => {
  const id = c.req.param("id") ?? "";
  return CLIP_ID.test(id) ? action(id) : c.json(NO_CLIP, 404);
};
clipRoutes.post("/clips/:id/delete", c => withId(c, id => forward(c, { op: "delete", id })));
clipRoutes.post("/clips/:id/reports", c => withId(c, id => withJson(c, body => forward(c, { op: "report", id, body }))));
clipRoutes.post("/clips/:id/remove", c => withId(c, id => withJson(c, body => forward(c, { op: "remove", id, body }))));

/** Deletes the files of withdrawn clips; the ones that fail are tried again on the next run. */
export async function purgeClips(env: Env): Promise<void> {
  const hub = hubFor(env);
  const ids = await hub.clipGarbage();
  if (!ids.length) return;
  await env.CLIP_FILES.delete(ids.map(fileKey));
  await hub.clipsPurged(ids);
}
