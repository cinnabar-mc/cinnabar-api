/** The longest clip accepted: thirty recorded seconds at quarter speed. */
export const MAX_CLIP_SECONDS = 120;
const MAX_SIDE = 1920;
/** FFmpeg pads eight bytes between the header and the media; anything longer could hide other content. */
const MAX_PADDING = 64;

export interface ClipVideo { seconds: number; width: number; height: number }

/** The upload is not a video this service publishes; the message is safe to show. */
export class ClipError extends Error {}

const refuse = (message: string): never => { throw new ClipError(message); };
const DAMAGED = "This video is damaged or isn't an MP4.";
const METADATA = "This video carries extra metadata, which could be private. Upload the file Cinnabar exported.";

interface Box { type: string; start: number; end: number }

/** The boxes directly inside `[start, end)` of `data`; every one must fit. */
function boxes(data: DataView, start: number, end: number): Box[] {
  const found: Box[] = [];
  while (start < end) {
    if (end - start < 8) refuse(DAMAGED);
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
function allow(children: Box[], allowed: string[], message: string): Box[] {
  return children.every(child => allowed.includes(child.type)) ? children : refuse(message);
}

/** Seconds from the timescale and duration of an `mvhd` or `mdhd` box. */
function seconds(data: DataView, box: Box): number {
  const wide = data.getUint8(box.start) === 1;
  const at = box.start + (wide ? 20 : 12);
  if (at + (wide ? 12 : 8) > box.end) refuse(DAMAGED);
  const scale = data.getUint32(at);
  const length = wide ? Number(data.getBigUint64(at + 4)) : data.getUint32(at + 4);
  return scale && length ? length / scale : refuse(DAMAGED);
}

/** Refuses user data other than the encoder's own name. */
function checkUserData(data: DataView, box: Box): void {
  for (const meta of allow(boxes(data, box.start, box.end), ["meta"], METADATA)) {
    if (meta.end - meta.start < 4) refuse(DAMAGED);
    for (const child of allow(boxes(data, meta.start + 4, meta.end), ["hdlr", "ilst"], METADATA)) {
      if (child.type === "ilst") allow(boxes(data, child.start, child.end), ["\u00a9too"], METADATA);
    }
  }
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
  let at = 0;
  for (const expected of [["ftyp"], ["moov"], ["free", "mdat"], ["mdat"]]) {
    if (at + 8 > head.length) return at + 8 > total ? refuse(DAMAGED) : null;
    const type = name(data, at + 4);
    const size = data.getUint32(at);
    if (!expected.includes(type)) refuse(type === "mdat" ? "Export this video for the web first." : DAMAGED);
    if (type === "mdat") return size === total - at ? at : refuse(DAMAGED);
    if (size < 8 || at + size > total || (type === "free" && size > MAX_PADDING)) refuse(DAMAGED);
    at += size;
  }
  return refuse(DAMAGED);
}

/** Reads and checks a header found by `headerLength`: one H.264 picture, at most one AAC sound, and no personal metadata. */
export function readClip(header: Uint8Array): ClipVideo {
  const data = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const top = boxes(data, 0, header.length);
  if (top[1]?.type !== "moov") refuse(DAMAGED);
  const moov = allow(boxes(data, top[1]!.start, top[1]!.end), ["mvhd", "trak", "udta", "iods"], METADATA);
  for (const box of moov) if (box.type === "udta") checkUserData(data, box);
  const lengths = [seconds(data, only(moov, "mvhd"))];
  let picture: { width: number; height: number } | undefined;
  let sounds = 0;
  for (const track of moov.filter(box => box.type === "trak")) {
    const parts = allow(boxes(data, track.start, track.end), ["tkhd", "edts", "mdia", "tref"], METADATA);
    const media = only(parts, "mdia");
    const mdia = boxes(data, media.start, media.end);
    lengths.push(seconds(data, only(mdia, "mdhd")));
    const minf = only(mdia, "minf");
    const stbl = only(boxes(data, minf.start, minf.end), "stbl");
    const stsd = only(boxes(data, stbl.start, stbl.end), "stsd");
    if (stsd.end - stsd.start < 8) refuse(DAMAGED);
    const formats = boxes(data, stsd.start + 8, stsd.end);
    const handler = only(mdia, "hdlr");
    if (handler.end - handler.start < 12) refuse(DAMAGED);
    const kind = name(data, handler.start + 8);
    const format = formats.length === 1 ? formats[0]!.type : refuse(DAMAGED);
    if (kind === "vide" && format === "avc1" && !picture) {
      const entry = formats[0]!;
      if (entry.end - entry.start < 28) refuse(DAMAGED);
      picture = { width: data.getUint16(entry.start + 24), height: data.getUint16(entry.start + 26) };
    } else if (kind === "soun" && format === "mp4a" && sounds === 0) sounds++;
    else refuse("Upload an MP4 with one H.264 picture and at most one AAC sound.");
  }
  if (!picture) return refuse("Upload an MP4 with one H.264 picture and at most one AAC sound.");
  const { width, height } = picture;
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) refuse(`Upload a video of at most ${MAX_SIDE} pixels a side.`);
  const length = Math.max(...lengths);
  // A frame of slack, because sound is encoded in whole blocks that reach past the last picture.
  if (length > MAX_CLIP_SECONDS + 0.1) refuse(`Upload a video of at most ${MAX_CLIP_SECONDS} seconds.`);
  return { seconds: length, width, height };
}
