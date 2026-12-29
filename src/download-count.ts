const RELEASES_URL = "https://api.github.com/repos/cinnabar-mc/cinnabar/releases";
export const DOWNLOAD_COUNT_KEY = "downloads/count-v1.json";
const REFRESH_MS = 15 * 60_000;
const pending = new WeakMap<R2Bucket, Promise<number>>();

/** Identifies upstream failures without exposing response bodies or cache diagnostics. */
export class DownloadSourceError extends Error {
  constructor(readonly code: "source_unavailable" | "source_rate_limited", readonly status: number) {
    super(code);
  }
}

/** Coalesces concurrent reads and shares a fifteen-minute GitHub aggregate through R2. */
export function downloadCount(bucket: R2Bucket): Promise<number> {
  const existing = pending.get(bucket);
  if (existing) return existing;
  const operation = readOrRefresh(bucket).finally(() => pending.delete(bucket));
  pending.set(bucket, operation);
  return operation;
}

/** Reuses a recent snapshot, replacing it only after every GitHub page succeeds and serving an old one until then. */
async function readOrRefresh(bucket: R2Bucket): Promise<number> {
  let stale: number | null = null;
  const object = await bucket.get(DOWNLOAD_COUNT_KEY);
  if (object) {
    if (object.size > 1024) await object.body.cancel();
    else {
      let snapshot: { downloads?: number; at?: number } | null = null;
      try { snapshot = await object.json(); } catch { /* Rebuild invalid snapshots. */ }
      if (snapshot && Number.isSafeInteger(snapshot.downloads) && snapshot.downloads! >= 0
        && Number.isSafeInteger(snapshot.at) && snapshot.at! <= Date.now()) {
        if (Date.now() - snapshot.at! < REFRESH_MS) return snapshot.downloads!;
        stale = snapshot.downloads!;
      }
    }
  }
  let downloads: number;
  try {
    downloads = await githubDownloads();
  } catch (error) {
    if (stale === null) throw error;
    return stale;
  }
  await bucket.put(DOWNLOAD_COUNT_KEY, JSON.stringify({ downloads, at: Date.now() }), {
    httpMetadata: { contentType: "application/json" },
  });
  return downloads;
}

/** Sums installable packages on published versioned and rolling-nightly releases, excluding metadata. */
async function githubDownloads(): Promise<number> {
  const signal = AbortSignal.timeout(4500);
  let total = 0;
  for (let page = 1; page <= 10; page++) {
    const response = await fetch(`${RELEASES_URL}?per_page=100&page=${page}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Cinnabar-API", "X-GitHub-Api-Version": "2022-11-28" },
      redirect: "manual", signal,
    });
    if (!response.ok) throw new DownloadSourceError(
      response.status === 403 || response.status === 429 ? "source_rate_limited" : "source_unavailable", response.status,
    );
    const releases: unknown = await response.json();
    if (!Array.isArray(releases) || releases.length > 100) throw new Error("Invalid releases");
    for (const release of releases) {
      if (!release || typeof release.tag_name !== "string" || typeof release.draft !== "boolean") throw new Error("Invalid release");
      if (release.draft || !(release.tag_name === "nightly" || /^v\d/.test(release.tag_name))) continue;
      if (!Array.isArray(release.assets)) throw new Error("Invalid assets");
      for (const asset of release.assets) {
        if (!asset || typeof asset.name !== "string") throw new Error("Invalid asset");
        if (!/\.(apk|dmg|exe|msi|AppImage)$/i.test(asset.name)) continue;
        if (!Number.isSafeInteger(asset.download_count) || asset.download_count < 0) throw new Error("Invalid downloads");
        total += asset.download_count;
        if (!Number.isSafeInteger(total)) throw new Error("Download count overflow");
      }
    }
    if (releases.length < 100) return total;
  }
  throw new Error("Too many release pages");
}
