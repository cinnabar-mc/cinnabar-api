import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Hub } from "../src/hub";
import { encodeBase64Url, identityUuid, verifyReleaseProof } from "../src/identity";
import { hub, installFakeIssuer, login, type Client, type Login } from "./helpers";

const SECRET = "test-release-proof-key"; // RELEASE_PROOF_KEY in vitest.config.ts
const BUILD = 42;
const ALEX = "2535400000000301";
const STEVE = "2535400000000302";
const NOBODY = "2535400000000399";

const open: Client[] = [];
async function player(o: Login = {}) {
  const { client } = await login(o);
  open.push(client);
  return client;
}

/** What release CI and the client compute, written out here so a change to either side's text fails. */
async function hmac(key: string, text: string): Promise<string> {
  const bytes = new TextEncoder();
  const imported = await crypto.subtle.importKey("raw", bytes.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return encodeBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", imported, bytes.encode(text))));
}
const official = (build = BUILD): Login => ({
  clientBuild: build,
  releaseProof: async (nonce) => hmac(await hmac(SECRET, `cinnabar-release-key/v1:${build}`), `cinnabar-api/v1/release:${nonce}`),
});

/** Sets the live Hub's trust threshold and key, as a deployment would. */
const configure = (minBuild: number, key: string | undefined = SECRET) => runInDurableObject(hub(), (instance: Hub) => {
  Object.assign((instance as unknown as { env: Env }).env, { RELEASE_PROOF_MIN_BUILD: minBuild, RELEASE_PROOF_KEY: key });
});

beforeAll(installFakeIssuer);
beforeEach(() => configure(BUILD));
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => (c.close(), c.closed)));
  await configure(0);
});

describe("release proofs", () => {
  // The client's Go and packaging tests pin the same key and proof.
  it("matches the value the client computes", async () => {
    expect(await verifyReleaseProof(SECRET, BUILD, "A".repeat(43), "heWZAMcPgxu3Pyx-DK4TUzSQihV71yfxrsSQkvczUSs")).toBe(true);
  });

  it("reports only visible players whose build proved nothing, by XUID and UUID", async () => {
    const me = await player();
    await player({ xuid: ALEX });
    await player({ xuid: STEVE, ...official() });
    const uuid = await identityUuid(ALEX);
    me.send({ type: "lookup", id: 3, xuids: [NOBODY, STEVE, ALEX], uuids: [uuid] });
    expect(await me.next()).toEqual({
      type: "lookup_result", id: 3, cinnabar: [STEVE, ALEX], cinnabar_uuids: [uuid], unverified: [ALEX, uuid],
    });
  });

  it("signs in with a wrong, borrowed or malformed proof, unverified", async () => {
    const me = await player();
    const proofs: Login[] = [
      { clientBuild: BUILD, releaseProof: () => "A".repeat(43) },
      { clientBuild: BUILD, releaseProof: () => "not base64url!" },
      { ...official(BUILD), clientBuild: BUILD + 1 },
      { ...official(BUILD), clientBuild: undefined },
      { ...official(BUILD), releaseProof: () => official().releaseProof!("B".repeat(43)) },
    ];
    for (const proof of proofs) {
      const alex = await player({ xuid: ALEX, ...proof });
      expect((await me.lookup([ALEX])).unverified).toEqual([ALEX]);
      alex.close();
      await alex.closed;
    }
  });

  it("reports nobody while the threshold or the key is unset", async () => {
    const me = await player();
    await player({ xuid: ALEX });
    for (const [minBuild, key] of [[0, SECRET], [BUILD, ""]] as const) {
      await configure(minBuild, key);
      expect(await me.lookup([ALEX])).toEqual({ type: "lookup_result", id: 1, cinnabar: [ALEX] });
    }
  });

  it("withdraws trust from connected builds older than the threshold", async () => {
    const me = await player();
    await player({ xuid: ALEX, ...official(BUILD) });
    expect((await me.lookup([ALEX])).unverified).toBeUndefined();
    await configure(BUILD + 1);
    expect((await me.lookup([ALEX])).unverified).toEqual([ALEX]);
  });

  it("isn't vouched for by an official client beside a modified one, and ignores hidden connections", async () => {
    const me = await player();
    await player({ xuid: ALEX, ...official() });
    const modified = await player({ xuid: ALEX, visible: false });
    expect((await me.lookup([ALEX])).unverified).toBeUndefined();
    modified.send({ type: "visibility", visible: true });
    expect((await me.lookup([ALEX])).unverified).toEqual([ALEX]);
  });

  it("keeps the last visible connection's answer after it closes", async () => {
    const me = await player();
    for (const [proof, unverified] of [[official(), undefined], [{}, [ALEX]]] as const) {
      const alex = await player({ xuid: ALEX, ...proof });
      const hidden = await player({ xuid: ALEX, visible: false });
      alex.close();
      await alex.closed;
      // The sign-in of a hidden connection cleared older retained presence; its close extends the one left now.
      hidden.close();
      await hidden.closed;
      const found = await me.lookup([ALEX]);
      expect([found.cinnabar, found.unverified]).toEqual([[ALEX], unverified]);
    }
  });
});
