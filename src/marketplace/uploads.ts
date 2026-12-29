import { isPng, pngError } from "./icon";
import type { MediaFile } from "./store";

export const MAX_IMAGE_BYTES = 1024 * 1024;
/** Bounds a decoded screenshot to 16 Mi pixels. */
const MAX_IMAGE_SIDE = 4096;
/** Progressive encoders use about ten; each extra scan makes a decoder walk the whole image again. */
const MAX_JPEG_SCANS = 100;
export const MAX_IMAGES = 4;
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024 + MAX_IMAGES * MAX_IMAGE_BYTES + 256 * 1024;

export class BodyLimitError extends Error {}

/** Bound actual streamed bytes, regardless of absent, invalid or deliberately false Content-Length. */
export async function readLimited(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > limit) throw new BodyLimitError("Request body is too large.");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new BodyLimitError("Request body is too large.");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

/** Hash server-read bytes; user-supplied digests never address uploaded objects. */
export async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** Stores a structurally validated component icon as hash-addressed PNG media; null means no usable icon. */
export async function storeComponentIcon(bucket: R2Bucket, bytes: Uint8Array | null): Promise<MediaFile | null> {
  if (bytes === null) return null;
  const hash = await sha256(bytes);
  await bucket.put(`media/${hash}`, bytes, { httpMetadata: { contentType: "image/png" } });
  return { sha256: hash, bytes: bytes.length, type: "image/png", caption: "", role: "icon" };
}

const ascii = (bytes: Uint8Array, offset: number): string => String.fromCharCode(...bytes.subarray(offset, offset + 4));
const validSides = (width: number, height: number): boolean =>
  width > 0 && height > 0 && width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE;

/** Whether `bytes` are one framed JPEG within the size limit, ending exactly at its end marker. */
function validJpeg(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2, scans = 0, framed = false;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 255) return false;
    const marker = bytes[offset + 1]!;
    if (marker === 255) { offset++; continue; }
    if (marker === 217) return scans > 0 && offset + 2 === bytes.length;
    if (marker < 192 || (marker >= 208 && marker <= 216) || offset + 4 > bytes.length) return false;
    const length = view.getUint16(offset + 2), end = offset + 2 + length;
    if (length < 2 || end > bytes.length) return false;
    // Start-of-frame markers, which share their range with DHT, JPG and DAC.
    if (marker <= 207 && ![196, 200, 204].includes(marker)) {
      if (framed || length < 8 || !validSides(view.getUint16(offset + 7), view.getUint16(offset + 5))) return false;
      framed = true;
    }
    offset = end;
    if (marker !== 218) continue;
    if (!framed || ++scans > MAX_JPEG_SCANS) return false;
    // Coded data runs to the next marker other than a stuffed zero or a restart.
    for (offset = bytes.indexOf(255, offset); offset >= 0; offset = bytes.indexOf(255, offset + 2)) {
      const next = bytes[offset + 1];
      if (next !== 0 && !(next !== undefined && next >= 208 && next <= 215)) break;
    }
    if (offset < 0) return false;
  }
  return false;
}

/** Whether `bytes` are one still WebP within the size limit, whose RIFF length covers the whole file. */
function validWebp(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) !== bytes.length - 8) return false;
  const u24 = (at: number) => view.getUint16(at, true) | (bytes[at + 2]! << 16);
  let canvas: [number, number] | null = null, image: [number, number] | null = null;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return false;
    const type = ascii(bytes, offset), size = view.getUint32(offset + 4, true), data = offset + 8, end = data + size + (size & 1);
    if (end > bytes.length) return false;
    if (type === "VP8X") {
      // Bit 1 of the flags marks an animation.
      if (offset !== 12 || size !== 10 || bytes[data]! & 2) return false;
      canvas = [u24(data + 4) + 1, u24(data + 7) + 1];
    } else if (type === "VP8 " || type === "VP8L") {
      if (image) return false;
      if (type === "VP8L") {
        if (size < 5 || bytes[data] !== 47) return false;
        const bits = view.getUint32(data + 1, true);
        image = [(bits & 16383) + 1, ((bits >>> 14) & 16383) + 1];
      } else {
        if (size < 10 || bytes[data + 3] !== 157 || bytes[data + 4] !== 1 || bytes[data + 5] !== 42) return false;
        image = [view.getUint16(data + 6, true) & 16383, view.getUint16(data + 8, true) & 16383];
      }
    } else if (type === "ANIM" || type === "ANMF" || !canvas) return false;
    offset = end;
  }
  return !!image && validSides(...image) && (!canvas || (canvas[0] === image[0] && canvas[1] === image[1]));
}

/**
 * Accepts one still PNG, JPEG or WebP, checking its framing and declared size without decoding pixels. Trailing data,
 * animations and oversized dimensions are refused, so neither a second file nor a huge bitmap hides behind a signature.
 */
export function imageType(bytes: Uint8Array): MediaFile["type"] {
  if (bytes.length > MAX_IMAGE_BYTES || bytes.length < 12) throw new Error("Each image must be at most 1 MiB.");
  if (isPng(bytes)) {
    const error = pngError(bytes, "The image", MAX_IMAGE_SIDE, false);
    if (error) throw new Error(error);
    return "image/png";
  }
  const type = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? "image/jpeg"
    : ascii(bytes, 0) === "RIFF" && ascii(bytes, 8) === "WEBP" ? "image/webp" : null;
  if (!type) throw new Error("Upload PNG, JPEG or WebP images. SVG and active content are not accepted.");
  if (!(type === "image/jpeg" ? validJpeg(bytes) : validWebp(bytes))) {
    throw new Error(`Upload complete still images, at most ${MAX_IMAGE_SIDE} pixels a side with no extra data. Try exporting it again.`);
  }
  return type;
}
