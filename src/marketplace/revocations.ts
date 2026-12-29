import { signText } from "./signing";

export const REVOCATIONS_KEY = "marketplace/revocations-v1.json";
/** How long one signed revocation list stays valid for clients. */
const REVOCATION_LIFETIME_MS = 15 * 60_000;
/**
 * Largest signed revocation body a pull may produce. Clients refuse bodies over 1 MiB and would then hold every
 * managed mod, so this leaves headroom for timestamps and encoding.
 */
export const REVOCATION_BUDGET_BYTES = 768 * 1024;

/** A pulled version as stored, with the reason staff gave. */
export type RevokedRow = { id: number; slug: string; version: string; sha256: string; pull_reason: string };

/** The exact revocation body clients receive for `rows`, which must be in id order; reasons are made well-formed. */
export function revocationBody(now: number, rows: readonly RevokedRow[]): string {
  const revoked = rows.map((v) => ({ slug: v.slug, version: v.version, sha256: v.sha256, reason: v.pull_reason.toWellFormed() }));
  return encodeRevocations(now, revoked);
}

/** Keeps the signed envelope identical on Hub publication and Worker renewal. */
function encodeRevocations(now: number, revoked: readonly unknown[]): string {
  return JSON.stringify({ issued_at: now, expires_at: now + REVOCATION_LIFETIME_MS, revoked });
}

/** Whether `body` fits the byte budget measured as the UTF-8 bytes clients download. */
export function withinRevocationBudget(body: string): boolean {
  return new TextEncoder().encode(body).byteLength <= REVOCATION_BUDGET_BYTES;
}

/** Publishes the exact signed bytes and their verification metadata in one R2 write. */
export async function publishRevocations(bucket: R2Bucket, key: string, body: string, now: number, etag?: string): Promise<void> {
  const signature = await signText(key, body);
  await bucket.put(REVOCATIONS_KEY, body, { httpMetadata: { contentType: "application/json" },
    customMetadata: { signature, expires: String(now + REVOCATION_LIFETIME_MS) },
    ...(etag !== undefined ? { onlyIf: { etagMatches: etag } } : {}) });
}

/** Renew only authentic, unexpired evidence. A concurrent pull or deletion invalidates the conditional write. */
export async function renewRevocations(bucket: R2Bucket, key: string, now: number): Promise<void> {
  const object = await bucket.get(REVOCATIONS_KEY);
  if (!object) return;
  if (object.size > REVOCATION_BUDGET_BYTES || !object.customMetadata?.signature) {
    await object.body.cancel();
    return;
  }
  const body = await object.text();
  // Ed25519 signatures are deterministic, so the configured signing key can authenticate these exact bytes.
  if (await signText(key, body) !== object.customMetadata.signature) return;
  const { issued_at, expires_at, revoked } = JSON.parse(body);
  if (!Number.isSafeInteger(issued_at) || issued_at >= now || expires_at <= now ||
      String(expires_at) !== object.customMetadata.expires || !Array.isArray(revoked) ||
      body !== encodeRevocations(issued_at, revoked)) return;
  const renewed = encodeRevocations(now, revoked);
  if (withinRevocationBudget(renewed)) await publishRevocations(bucket, key, renewed, now, object.etag);
}
