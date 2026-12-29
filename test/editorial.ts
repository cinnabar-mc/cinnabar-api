import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { sha256Base64Url } from "../src/marketplace/auth";
import { hub } from "./helpers";

/** Exercises the real website session, CSRF and role checks without calling an external identity provider. */
export async function editor(role: "owner" | "admin" | "moderator" | "suspended" = "admin", ageMs = 0) {
  const token = crypto.randomUUID(), session = await sha256Base64Url(token), csrf = crypto.randomUUID();
  const email = role === "owner" ? env.OWNER_EMAILS! : token + "@test.invalid";
  await hub().marketplace({ op: "signin", newSession: session, newCsrf: csrf,
    identity: { provider: "google", email_verified: true, email, subject: token } });
  await runInDurableObject(hub(), (_, state) => {
    if (ageMs) state.storage.sql.exec("UPDATE web_sessions SET created_at = ? WHERE id_hash = ?", Date.now() - ageMs, session);
    if (role !== "owner") state.storage.sql.exec("UPDATE accounts SET role = ?, suspended = ? WHERE email = ?",
      role === "moderator" ? role : "admin", Number(role === "suspended"), email);
  });
  return (path: string, body?: unknown, overrides?: Record<string, string>) =>
    exports.default.fetch("https://api.test/v1/staff/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Cookie: "__Host-cinnabar_session=" + token, Origin: env.MARKETPLACE_ORIGIN!, "X-Cinnabar-CSRF": csrf, ...overrides },
      body: body instanceof Uint8Array ? body : JSON.stringify(body),
    });
}

/** A new edge location for reads immediately following publication. */
export function published(feed: string) {
  return exports.default.fetch(`https://${crypto.randomUUID()}.api.test/v1/${feed}`);
}
