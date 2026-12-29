# Benchmark publications

The API accepts the [v1 client-benchmarks manifest](https://github.com/cinnabar-mc/client-benchmarks/tree/1ecd5c0eaae0c75869df6f27b996cd89cfb24603/crates/bench-schema)
inside a [publication envelope](../schema/benchmark-run.json). A trusted publisher adds the capture time, build,
driver, public IDs and verification decision. **Every accepted publication is public**, including withheld and
failed runs. Use opaque IDs. Keep machine names, accounts, logs, screenshots and diagnostics out of the upload.

## Publish a run

Set the dedicated Worker secret with `wrangler secret put BENCHMARK_UPLOAD_TOKEN` and give it only to the
publisher. An unset or blank secret disables uploads (503). A missing or incorrect bearer token receives 401.
GET requests work independently of this configuration.

Send `POST /v1/benchmarks/runs` with `Content-Type: application/json` and `Authorization: Bearer <token>`.
The body is limited to 8 MiB of UTF-8 JSON. Plan smaller sets of scenes if a manifest would exceed that size.
The following example wraps a reviewed bundle for publication with comparisons withheld.

```sh
unzip -p capture.cbench.zip manifest.json |
  jq -c --arg commit "$CLIENT_COMMIT" --arg driver "$DRIVER_VERSION" \
    --arg recordedAt "$CAPTURE_UTC" --arg runId "$RUN_ID" --arg rigId "$RIG_ID" \
    '{runId: $runId, rigId: $rigId, commit: $commit, driver: $driver,
      recordedAt: $recordedAt, status: "withheld", manifest: .}' |
  curl --fail-with-body -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $BENCHMARK_UPLOAD_TOKEN" \
    --data-binary @- https://api.cinnabar.gg/v1/benchmarks/runs
```

- `runId` and `rigId` are 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit.
  Keep the rig ID stable across commits. The hardware profile also participates in grouping.
- `commit` is the tested client commit, 40 lowercase hexadecimal characters. The suite separately pins
  the server revision. `driver` is a version token starting with a digit, for example `24.1.1`.
- `recordedAt` is UTC to seconds or milliseconds, for example `2026-01-02T03:04:05Z`.
  The Worker rejects timestamps more than five minutes ahead of its clock with 400.
- `status` is the publisher's decision. Only `verified` contributes to comparisons. `withheld` and `failed`
  retain evidence and appear in recent history. A decision is immutable, so a revised publication needs a new ID.
- `manifest` is the bundle's `manifest.json` object. Leave local provenance as `custom`. Submit every scheduled
  visit and its external intervals. Supplied scores, extra fields and fabricated provenance tiers are rejected.

The Worker checks the suite pin, hardware and collector, the ABBA or three-client schedule, trace uniqueness
and timing against the independent 60-second clock. Verified runs must be nonsynthetic and pass the settings,
optical census, frame flag, join and flight checks. It recomputes metrics from the intervals, including paired
verdicts, LOD summaries and flight ladders. The publisher remains responsible for authenticating machines,
builds and observations. A plausible trace alone cannot establish authenticity.

A new object returns 201 with `{"runId":"…"}`. An identical retry returns 200. Reusing the ID with changed
content returns 409. Invalid data returns 400, oversized bodies 413 and other media types 415. Retry a 503
with the same body after the indicated delay once the publisher is configured.

## Read the index and evidence

`GET /v1/benchmarks` starts with `{"updatedAt":null,"runs":[],"rigs":[]}`. Once populated, `updatedAt` is
the UTC publication time. Capture times order results newest first, breaking ties by descending run ID.

- `runs` lists the 100 most recent publications with commit, hardware, driver, profile, clients, scenes,
  verification status and SHA-256 of the stored JSON.
- Each entry in `rigs` has `rigId`, `hardware` and a `series` array. A series covers one scene, profile and
  client set. Its `latest` contains the most recent verified run reference and the reducer's `pooled`,
  `pairs`, `lod` and `flights` arrays. Joins, LOD and flight never contribute FPS verdicts.
- Each series' `history` contains up to 30 verified captures including the latest. Points carry run ID, capture
  time, commit, driver, digest and `samples` by client. Plot `avg_fps`, `low_1_fps` and `p99_ms` for ordinary
  scenes or `max_sustainable_bps` and `visible_columns_per_sec` for flight.

`GET /v1/benchmarks/runs/:runId` returns the full envelope, including older runs outside the index windows.
The digest covers the response body with object keys sorted recursively, array order preserved and compact
JSON encoding. Unknown or malformed IDs return 404.

The Worker creates `benchmarks/runs/<runId>.json` conditionally in `API_CACHE`, then replaces
`benchmarks/index.json` using the previous ETag as a precondition. Concurrent writers reload and retry.
A run can be downloaded as soon as it is stored. Retrying an interrupted upload repairs the index.
Both GETs support CORS and `If-None-Match` (304). The index checks the R2 version before reusing a cached
snapshot. Immutable downloads cache for one year. Neither path contacts the Hub.
