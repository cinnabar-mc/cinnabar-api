import { compareVersions } from "../protocol";
import { Validator, type Schema } from "@cfworker/json-schema";
import schema from "../../schema/v1.json";

export interface MarketplaceUpdateQuery {
  api_revisions: string;
  host_revision: string;
  current_version: string;
  current_sha256: string;
}

const queryValidator = new Validator({ $ref: `${schema.$id}#/$defs/MarketplaceUpdateQuery` }, "2020-12");
queryValidator.addSchema(schema as unknown as Schema);

/** Requires full host/digest identities, a stable installed version and a bounded list of full supported API revisions. */
export function isMarketplaceUpdateQuery(value: unknown): value is MarketplaceUpdateQuery {
  return value !== undefined && queryValidator.validate(value).valid;
}

type Candidate = { version: string; sha256: string; api_revision: string | null; statement: string | null; signature: string | null };

/** One installed digest can exclude only one of the two newest distinct digests per API revision. */
export function updateCandidates(newestFirst: Candidate[]) {
  const seen = new Map<string, Set<string>>();
  const updates = [];
  for (const { api_revision, version, sha256, statement, signature } of newestFirst) {
    if (!api_revision || !statement || !signature) continue;
    const digests = seen.get(api_revision) ?? new Set<string>();
    if (digests.size === 2 || digests.has(sha256)) continue;
    seen.set(api_revision, digests.add(sha256));
    updates.push({ api_revision, version, sha256, release: { statement, signature } });
  }
  return updates;
}

/** Selects from the public snapshot in descending version order, preserving the original signed bytes. */
export function selectUpdate(updates: ReturnType<typeof updateCandidates>, query: MarketplaceUpdateQuery) {
  const supported = new Set(query.api_revisions.split(","));
  return updates.find(v => supported.has(v.api_revision) && v.sha256 !== query.current_sha256
    && compareVersions(v.version, query.current_version) > 0)?.release;
}
