/** The longest clip accepted: thirty recorded seconds at quarter speed. */
export const MAX_CLIP_SECONDS = 120;
const MAX_SIDE = 1920;
/** Maximum size of the optional free box before the media. */
const MAX_PADDING = 64;

export interface ClipVideo { seconds: number; width: number; height: number }

/** The upload is not a video this service publishes; the message is safe to show. */
export class ClipError extends Error {}

/** Stop parsing with a player-facing validation error. */
const refuse = (message: string): never => { throw new ClipError(message); };
const DAMAGED = "This video is damaged or isn't an MP4.";
const FORMAT = "Upload an MP4 with one H.264 video track and at most one AAC audio track.";
const METADATA = "This video carries extra metadata, which could be private. Upload the file Cinnabar exported.";

interface Box { type: string; start: number; end: number }

/** The boxes directly inside `[start, end)` of `data`; every one must fit. */
function boxes(data: DataView, start: number, end: number): Box[] {
  const found: Box[] = [];
  while (start < end) {
    // Exported containers have a handful of children. Sample counts live in flat tables.
    if (found.length >= 32 || end - start < 8) refuse(DAMAGED);
    const size = data.getUint32(start);
    if (size < 8 || size > end - start) refuse(DAMAGED);
    found.push({ type: name(data, start + 4), start: start + 8, end: start + size });
    start += size;
  }
  return found;
}

/** A four-character code, as Latin-1. */
function name(data: DataView, at: number): string {
  return String.fromCharCode(data.getUint8(at), data.getUint8(at + 1), data.getUint8(at + 2), data.getUint8(at + 3));
}

/** The only child of `type`; a missing or repeated one makes the file unusable. */
function only(children: Box[], type: string): Box {
  const [box, another] = children.filter(child => child.type === type);
  return box && !another ? box : refuse(DAMAGED);
}

/** Refuses any child outside `allowed`, which keeps places, names and unknown payloads out. */
function allow(children: Box[], allowed: string[]): Box[] {
  const seen = new Set<string>();
  for (const { type } of children) {
    if (!allowed.includes(type) || (type !== "trak" && seen.has(type))) refuse(METADATA);
    seen.add(type);
  }
  return children;
}

/** Reads a versioned movie or track clock without rounding a 64-bit duration. */
function clock(data: DataView, box: Box) {
  if (box.end - box.start < 20 || data.getUint8(box.start) > 1) refuse(DAMAGED);
  const wide = data.getUint8(box.start) === 1;
  const at = box.start + (wide ? 20 : 12);
  if (at + (wide ? 12 : 8) > box.end) refuse(DAMAGED);
  const scale = data.getUint32(at);
  const ticks = wide ? Number(data.getBigUint64(at + 4)) : data.getUint32(at + 4);
  if (!scale || !ticks || !Number.isSafeInteger(ticks)) refuse(DAMAGED);
  // AAC blocks can end a fraction of a second after the last frame.
  if (ticks / scale > MAX_CLIP_SECONDS + 0.1) refuse(`Upload a video of at most ${MAX_CLIP_SECONDS} seconds.`);
  return { ticks, seconds: ticks / scale };
}

/** Accepts only the encoder version tag written by the replay exporter. */
function checkUserData(data: DataView, box: Box): void {
  const meta = only(allow(boxes(data, box.start, box.end), ["meta"]), "meta");
  if (meta.end - meta.start < 4) refuse(DAMAGED);
  const fields = allow(boxes(data, meta.start + 4, meta.end), ["hdlr", "ilst"]);
  const handler = only(fields, "hdlr");
  if (handler.end - handler.start !== 25 || name(data, handler.start + 8) !== "mdir") refuse(METADATA);
  const list = only(fields, "ilst");
  const tool = only(allow(boxes(data, list.start, list.end), ["\u00a9too"]), "\u00a9too");
  const value = only(allow(boxes(data, tool.start, tool.end), ["data"]), "data");
  if (value.end - value.start < 9 || value.end - value.start > 40 || data.getUint32(value.start) !== 1) refuse(METADATA);
  const text = new Uint8Array(data.buffer, data.byteOffset + value.start + 8, value.end - value.start - 8);
  if (!/^Lavf\d+\.\d+\.\d+$/.test(new TextDecoder().decode(text))) refuse(METADATA);
}

/** Checks the exported AVC configuration and its length-prefixed sequence and picture parameter sets. */
function checkAvc(data: DataView, box: Box): void {
  const at = box.start;
  if (box.end - at < 11 || data.getUint8(at) !== 1 || data.getUint8(at + 5) !== 0xe1) refuse(DAMAGED);
  const pps = at + 8 + data.getUint16(at + 6);
  if (pps <= at + 8 || pps + 4 > box.end || (data.getUint8(at + 8) & 31) !== 7 || data.getUint8(pps) !== 1) refuse(DAMAGED);
  const size = data.getUint16(pps + 1);
  if (!size || pps + 3 + size > box.end || (data.getUint8(pps + 3) & 31) !== 8) refuse(DAMAGED);
}

/** Bounds an MPEG-4 descriptor's variable-length size to its enclosing descriptor. */
function descriptor(data: DataView, at: number, end: number, tag: number) {
  if (at >= end || data.getUint8(at++) !== tag) return refuse(DAMAGED);
  let size = 0;
  for (let i = 0; i < 4 && at < end; i++) {
    const byte = data.getUint8(at++);
    size = size * 128 + (byte & 127);
    if (byte < 128) return size <= end - at ? { start: at, end: at + size } : refuse(DAMAGED);
  }
  return refuse(DAMAGED);
}

/** mp4a alone does not imply AAC. Require the exporter's MPEG-4 audio and AAC-LC declarations. */
function checkAac(data: DataView, box: Box): void {
  const es = descriptor(data, box.start + 4, box.end, 3);
  if (es.end - es.start < 3 || data.getUint8(es.start + 2) !== 0) refuse(DAMAGED);
  const decoder = descriptor(data, es.start + 3, es.end, 4);
  if (decoder.end - decoder.start < 13 || data.getUint8(decoder.start) !== 0x40 || data.getUint8(decoder.start + 1) !== 0x15) refuse(DAMAGED);
  const config = descriptor(data, decoder.start + 13, decoder.end, 5);
  if (config.end - config.start < 2 || data.getUint8(config.start) >> 3 !== 2) refuse(DAMAGED);
}

/** An exported track references only the current file and uses no external data source. */
function checkSource(data: DataView, box: Box): void {
  const refs = only(allow(boxes(data, box.start, box.end), ["dref"]), "dref");
  if (refs.end - refs.start !== 20 || data.getUint32(refs.start + 4) !== 1) refuse(DAMAGED);
  const url = only(boxes(data, refs.start + 8, refs.end), "url ");
  if (url.end - url.start !== 4 || data.getUint32(url.start) !== 1) refuse(DAMAGED);
}

/** Cross-checks declared duration and byte totals with bounded, fixed-width sample tables. */
function sampleBytes(data: DataView, tables: Box[], ticks: number): number {
  const timing = only(tables, "stts"), sizes = only(tables, "stsz");
  if (timing.end - timing.start < 8 || sizes.end - sizes.start < 12 ||
    timing.end - timing.start !== 8 + data.getUint32(timing.start + 4) * 8) refuse(DAMAGED);
  let samples = 0;
  for (let at = timing.start + 8; at < timing.end; at += 8) {
    const count = data.getUint32(at), delta = data.getUint32(at + 4);
    if (!count || !delta || count * delta > ticks) refuse(DAMAGED);
    ticks -= count * delta;
    samples += count;
  }
  if (ticks || samples !== data.getUint32(sizes.start + 8)) refuse(DAMAGED);
  const fixed = data.getUint32(sizes.start + 4);
  if (sizes.end - sizes.start !== 12 + (fixed ? 0 : samples * 4)) refuse(DAMAGED);
  let bytes = fixed * samples;
  for (let at = sizes.start + 12; at < sizes.end; at += 4) bytes += data.getUint32(at);
  if (!bytes || !Number.isSafeInteger(bytes)) refuse(DAMAGED);
  return bytes;
}

/** How many leading bytes `headerLength` needs to see before it can answer. */
export const MAX_HEADER_BYTES = 1024 * 1024;

/**
 * Where the media of a web-optimised MP4 of `total` bytes begins, given its first bytes, or null while `head` is too
 * short to tell. The file must be exactly `ftyp`, `moov`, optional padding and one `mdat` that ends it, so nothing
 * can be appended.
 */
export function headerLength(head: Uint8Array, total: number): number | null {
  const data = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (!Number.isSafeInteger(total) || total < head.length) refuse(DAMAGED);
  let at = 0;
  for (const expected of [["ftyp"], ["moov"], ["free", "mdat"], ["mdat"]]) {
    if (at + 8 > MAX_HEADER_BYTES) refuse("This video's header is too large.");
    if (at + 8 > head.length) return at + 8 > total ? refuse(DAMAGED) : null;
    const type = name(data, at + 4);
    const size = data.getUint32(at);
    if (!expected.includes(type)) refuse(type === "mdat" ? "Export this video for the web first." : DAMAGED);
    if (type === "mdat") return size > 8 && size === total - at ? at : refuse(DAMAGED);
    if (size < 8 || at + size > total || (type === "free" && size > MAX_PADDING)) refuse(DAMAGED);
    at += size;
  }
  return refuse(DAMAGED);
}

/** Checks the exported container declarations. Encoded media samples are not decoded. */
export function readClip(header: Uint8Array, total?: number): ClipVideo {
  if (header.length + 8 > MAX_HEADER_BYTES) refuse(DAMAGED);
  const data = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const top = boxes(data, 0, header.length);
  const brand = top[0];
  if (!brand || brand.type !== "ftyp" || brand.end - brand.start < 8 || name(data, brand.start) !== "isom" ||
    top[1]?.type !== "moov" || top.length > 3 || (top[2] && top[2].type !== "free")) refuse(DAMAGED);
  const moov = allow(boxes(data, top[1]!.start, top[1]!.end), ["mvhd", "trak", "udta"]);
  for (const box of moov) if (box.type === "udta") checkUserData(data, box);
  let length = clock(data, only(moov, "mvhd")).seconds;
  let bytes = 0;
  let picture: { width: number; height: number } | undefined;
  let hasAudio = false;
  for (const track of moov.filter(box => box.type === "trak")) {
    const parts = allow(boxes(data, track.start, track.end), ["tkhd", "edts", "mdia"]);
    const media = only(parts, "mdia");
    const mdia = allow(boxes(data, media.start, media.end), ["mdhd", "hdlr", "minf"]);
    const duration = clock(data, only(mdia, "mdhd"));
    length = Math.max(length, duration.seconds);
    const minf = only(mdia, "minf");
    const info = allow(boxes(data, minf.start, minf.end), ["vmhd", "smhd", "dinf", "stbl"]);
    checkSource(data, only(info, "dinf"));
    const stbl = only(info, "stbl");
    const tables = allow(boxes(data, stbl.start, stbl.end),
      ["stsd", "stts", "stss", "ctts", "stsc", "stsz", "stco", "sgpd", "sbgp"]);
    bytes += sampleBytes(data, tables, duration.ticks);
    const stsd = only(tables, "stsd");
    if (stsd.end - stsd.start < 8 || data.getUint32(stsd.start + 4) !== 1) refuse(DAMAGED);
    const formats = boxes(data, stsd.start + 8, stsd.end);
    const handler = only(mdia, "hdlr");
    if (handler.end - handler.start < 12) refuse(DAMAGED);
    const kind = name(data, handler.start + 8);
    const entry = formats.length === 1 ? formats[0]! : refuse(DAMAGED);
    if (entry.end - entry.start < 8 || data.getUint16(entry.start + 6) !== 1) refuse(DAMAGED);
    const format = entry.type;
    if (kind === "vide" && format === "avc1" && !picture) {
      if (entry.end - entry.start < 78) refuse(DAMAGED);
      const extensions = allow(boxes(data, entry.start + 78, entry.end), ["avcC", "pasp", "btrt", "colr"]);
      checkAvc(data, only(extensions, "avcC"));
      picture = { width: data.getUint16(entry.start + 24), height: data.getUint16(entry.start + 26) };
      const tkhd = only(parts, "tkhd");
      if (tkhd.end - tkhd.start < 84 || data.getUint32(tkhd.end - 8) !== picture.width * 65536 ||
        data.getUint32(tkhd.end - 4) !== picture.height * 65536) refuse(DAMAGED);
    } else if (kind === "soun" && format === "mp4a" && !hasAudio) {
      if (entry.end - entry.start < 28) refuse(DAMAGED);
      const extensions = allow(boxes(data, entry.start + 28, entry.end), ["esds", "btrt"]);
      checkAac(data, only(extensions, "esds"));
      hasAudio = true;
    } else refuse(FORMAT);
  }
  if (!picture) return refuse(FORMAT);
  const { width, height } = picture;
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) refuse(`Upload a video of at most ${MAX_SIDE} pixels a side.`);
  if (total !== undefined && bytes !== total - header.length - 8) refuse(DAMAGED);
  return { seconds: length, width, height };
}
