import { Hono, type MiddlewareHandler } from "hono";
import { HANDLE } from "../marketplace/auth";
import { caller, cors, reply, signedIn, signedInJson, type Ctx } from "../marketplace/routes";
import { SIGNED_OUT } from "../marketplace/store";
import { hubFor } from "../routing";
import { ClipError, MAX_HEADER_BYTES, headerLength, readClip } from "./mp4";
import { CLIP_ID, MAX_CLIP_BYTES, NO_CLIP, clipId, type ClipCall, type ClipPurge, type ClipResult } from "./store";

/** Where the video of clip `id` is stored. */
const fileKey = (id: string) => `clips/${id}.mp4`;

/** The store's answer to `request`. */
const ask = (c: Ctx, request: ClipCall): Promise<ClipResult> => hubFor(c.env).clip(request);

/** Clip routes, mounted under `/v1`. */
export const clipRoutes = new Hono<{ Bindings: Env }>();
clipRoutes.use("/clips/*", cors);

/** Only public reads allow anonymous cross-origin playback and metadata access. */
const publicRead: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  c.header("Access-Control-Allow-Origin", "*");
  await next();
};

clipRoutes.get("/clips", publicRead, async c => {
  const username = c.req.query("owner");
  if (!username || !HANDLE.test(username)) return reply(c, { status: 400, body: { error: "Name a valid owner." } });
  return reply(c, await ask(c, { op: "by-owner", username }));
});

clipRoutes.get("/clips/mine", c => signedIn(c, who => ask(c, { op: "mine", ...who })));
clipRoutes.get("/clips/reports", c => signedIn(c, async who => {
  const result = await ask(c, { op: "reports", after: c.req.query("after"), ...who });
  if (result.next) c.header("Link", `</v1/clips/reports?after=${result.next}>; rel="next"`);
  return result;
}));

/** Checks visibility before reading either metadata or the private R2 object. */
const lookup = (c: Ctx, id: string) => CLIP_ID.test(id) ? ask(c, { op: "get", id }) : NO_CLIP;

clipRoutes.get("/clips/:id", publicRead, async c => reply(c, await lookup(c, c.req.param("id"))));

/** Converts a single satisfiable byte range to an exact R2 read, clipping its end to the file. */
function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match) return null;
  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(offset) && offset <= end ? { offset, length: end - offset + 1 } : null;
}

clipRoutes.get("/clips/:id/video", publicRead, async c => {
  const id = c.req.param("id");
  c.header("Cache-Control", "no-store");
  const found = await lookup(c, id);
  if (found.status !== 200) return reply(c, found);
  const { bytes } = found.body as { bytes: number };
  const requested = c.req.header("Range");
  const range = requested === undefined ? undefined : byteRange(requested, bytes);
  if (range === null) return c.body(null, 416, { "Content-Range": `bytes */${bytes}` });
  const video = await c.env.CLIP_FILES.get(fileKey(id), { range });
  if (!video || video.size !== bytes) {
    await video?.body.cancel();
    return reply(c, NO_CLIP);
  }
  const headers = {
    "Content-Type": "video/mp4", "Accept-Ranges": "bytes", ETag: video.httpEtag,
    "Content-Disposition": `inline; filename="cinnabar-${id}.mp4"`,
    "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff",
  };
  if (!range) return c.body(video.body, 200, headers);
  return c.body(video.body, 206, { ...headers,
    "Content-Range": `bytes ${range.offset}-${range.offset + range.length - 1}/${bytes}` });
});

/** Reads the header once, retaining the remainder of the last chunk for the streaming copy. */
async function readHead(reader: ReadableStreamDefaultReader<Uint8Array>, total: number) {
  const buffer = new Uint8Array(Math.min(total, MAX_HEADER_BYTES));
  let used = 0;
  while (used < buffer.length) {
    const { done, value } = await reader.read();
    if (done) throw new ClipError("The upload was cut short. Try again.");
    const take = Math.min(buffer.length - used, value.length);
    buffer.set(value.subarray(0, take), used);
    used += take;
    const head = buffer.subarray(0, used);
    const media = headerLength(head, total);
    if (media !== null) return { head, tail: value.subarray(take), video: readClip(head.subarray(0, media), total) };
  }
  throw new ClipError("This video's header is too large.");
}

/** Streams the checked prefix and remaining bytes, enforcing the declared length in both directions. */
async function store(bucket: R2Bucket, id: string, reader: ReadableStreamDefaultReader<Uint8Array>, total: number) {
  const { head, tail, video } = await readHead(reader, total);
  const sized = new FixedLengthStream(total);
  const writer = sized.writable.getWriter();
  /** Abort the R2 stream if the client disconnects or supplies the wrong length. */
  async function copy() {
    try {
      await writer.write(head);
      if (tail.length) await writer.write(tail);
      for (let next = await reader.read(); !next.done; next = await reader.read()) await writer.write(next.value);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw new ClipError("The upload length did not match. Try again.");
    }
  }
  const put = bucket.put(fileKey(id), sized.readable, { httpMetadata: { contentType: "video/mp4" } });
  const [stored] = await Promise.all([put, copy()]);
  if (!stored || stored.size !== total) throw new Error("R2 did not store the complete clip.");
  return video;
}

/** Requeue a failed upload before trying immediate cleanup. A lost reply may hide a successful commit. */
async function abandon(c: Ctx, id: string): Promise<void> {
  const { body } = await ask(c, { op: "abandon", id });
  const { purge } = body as { purge: ClipPurge | null };
  if (purge) {
    await c.env.CLIP_FILES.delete(fileKey(id));
    await hubFor(c.env).clipsPurged([purge]);
  }
}

/** Publishes the MP4 in the body. `public=1` states that the uploader confirmed anyone will be able to watch it. */
clipRoutes.post("/clips", async c => {
  c.header("Cache-Control", "no-store");
  if (c.env.CLIP_UPLOADS !== "on") return c.json({ error: "Clip uploads aren't open yet." }, 503);
  if (c.req.query("public") !== "1") return c.json({ error: "Confirm that the clip will be public." }, 400);
  if (c.req.header("Content-Type") !== "video/mp4") return c.json({ error: "Upload an MP4 video." }, 415);
  const length = c.req.header("Content-Length") ?? "";
  const total = /^\d+$/.test(length) ? Number(length) : NaN;
  if (!Number.isSafeInteger(total) || total <= 0) return c.json({ error: "The upload needs a length." }, 411);
  if (total > MAX_CLIP_BYTES) return c.json({ error: `Upload a video of at most ${MAX_CLIP_BYTES / 1024 / 1024} MiB.` }, 413);
  if (!c.req.raw.body) return c.json({ error: "Upload an MP4 video." }, 400);
  const who = await caller(c);
  if (!who.session) return reply(c, SIGNED_OUT);
  const id = clipId();
  const reserved = await ask(c, { op: "reserve", id, bytes: total, title: c.req.query("title") ?? "",
    showOwner: c.req.query("show_owner") === "1", ...who });
  if (reserved.status !== 200) return reply(c, reserved);
  const reader = (c.req.raw.body as ReadableStream<Uint8Array>).getReader();
  let result: ClipResult;
  try {
    const video = await store(c.env.CLIP_FILES, id, reader, total);
    result = await ask(c, { op: "publish", id, video, ...who });
  } catch (error) {
    await reader.cancel().catch(() => {});
    result = error instanceof ClipError ? { status: 422, body: { error: error.message } }
      : { status: 503, body: { error: "Clip storage is unavailable. Check your clips before retrying." } };
  }
  // The minute job retries failed deletes and expires reservations if the Hub was unavailable.
  if (result.status !== 200) await abandon(c, id).catch(() => {});
  return reply(c, result);
});

clipRoutes.post("/clips/:id/delete", c => {
  const id = c.req.param("id");
  return CLIP_ID.test(id) ? signedIn(c, who => ask(c, { op: "delete", id, ...who })) : reply(c, NO_CLIP);
});
for (const [path, op] of [["reports", "report"], ["remove", "remove"]] as const) {
  clipRoutes.post(`/clips/:id/${path}`, c => {
    const id = c.req.param("id");
    return CLIP_ID.test(id) ? signedInJson(c, "Send the request as JSON.", (who, body) => ask(c, { op, id, body, ...who }))
      : reply(c, NO_CLIP);
  });
}

/** Deletes the files of withdrawn clips; the ones that fail are tried again on the next run. */
export async function purgeClips(env: Env): Promise<void> {
  const hub = hubFor(env);
  const batch = await hub.clipGarbage();
  if (!batch.length) return;
  await env.CLIP_FILES.delete(batch.map(item => fileKey(item.id)));
  await hub.clipsPurged(batch);
}
