# cinnabar-api

The [Cinnabar](https://github.com/cinnabar-mc/cinnabar) client's API: release notifications and player presence, as a Cloudflare Worker
(Hono) with one Durable Object. [`schema/v1.json`](schema/v1.json) is the machine-readable
contract for core HTTP bodies and WebSocket messages. Benchmark uploads use the separate
[benchmark publication schema](schema/benchmark-run.json).

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /v1/downloads/count` | Public `{"downloads":0}` total of installer and update-package downloads from GitHub client releases. Serves the last good total when GitHub fails, and 503 only before the first one. Allows cross-origin reads. |
| `GET /v1/health` | `{"ok":true,"api":"v1"}` |
| `GET /v1/presence/count` | Public `{"online":0}` count of unique connected, authenticated accounts with visibility on. Allows cross-origin reads and caching for 30 seconds. No identifiers or retained offline presence. |
| `GET /v1/users/count` | Public `{"unique":0}` total of verified accounts since tracking was deployed. Deduplicates reconnects and devices, includes visibility-off accounts, and persists after disconnects and restarts. Allows cross-origin reads and caching for 60 seconds; no historical backfill. |
| `GET /v1/presence/players` | Private `{"names":[]}` list of verified names for those same online accounts. Requires a bearer token matching the `PRESENCE_READ_SECRET` Worker secret; never cached or exposed through CORS. |
| `GET /v1/presence/history?range=24h` | Public anonymous player-count history. Ranges: `24h` (one minute), `7d` (ten minutes), `30d` (one hour). Allows cross-origin reads and caching for 60 seconds. |
| `GET /v1/servers` | Reviewed destinations, up to three active placements, Popular IDs and a revision. |
| `GET /v1/servers/assets/:sha256` | Server icon or banner by lowercase SHA-256. |
| `GET /v1/benchmarks` | [Recent runs and verified comparisons](docs/benchmarks.md), grouped by hardware, profile, scene and clients. |
| `GET /v1/benchmarks/runs/:runId` | Immutable benchmark publication, including the full v1 manifest and frame intervals. |
| `POST /v1/benchmarks/runs` | Publish a benchmark with the dedicated `BENCHMARK_UPLOAD_TOKEN` bearer credential. Up to 8 MiB of JSON. |
| `GET /v1/news` | Launcher news as `{items}`, newest first, at most 20 stories. |
| `POST /v1/releases` | Release hook. `Authorization: Bearer <RELEASE_HOOK_SECRET>`, body `{"channel","version","build"}`; records and broadcasts only a newer (version, build) pair. Repeats and older records are no-ops. Omitted v1 builds mean zero. |
| `POST /v1/mod/host-revisions` | Requires `RELEASE_HOOK_SECRET`. Body `{"channel","mod_api_revisions"}`, sent after each published host build, replaces that channel's supported mod API revisions, even for a re-run of an older build. |
| `POST /v1/mod/releases` | Requires a dedicated `MOD_RELEASE_HOOK_SECRET` bearer credential; the native release-hook credential is rejected. Publishes `{manifest, download_url}` for an immutable stable mod version. Identical retries return 204; changed metadata for that package/version returns 409. |
| `PUT /v1/mod/assets/:sha256` | Dedicated mod-publisher bearer credential required. Verifies the component header, SHA-256 and 32 MiB limit before storing it under its content hash. Uploading alone does not publish it. |
| `GET /v1/mod/assets/:sha256` | Anonymous WASM download, available only after metadata publication and withdrawn on a marketplace pull. Responses are not cached. Never exposes the private source repository or an upload credential. |
| `GET /v1/mod/download` | Anonymous first-install download of the newest published mod compatible with the selected host channel for the configured package and host repository. Optional `channel=stable\|beta\|nightly`, default `beta`; invalid values return 400. No hash or installed version required. Streams the verified WASM with its download filename; returns 404 if unavailable. Responses are not cached. Older hosts should use the compatibility-aware update route. |
| `GET /v1/mod/update` | Requires full `host_revision` and comma-separated supported `api_revisions`, installed `current_version` and full `current_revision`; the official package and host repository are fixed server-side. Returns 200 with the newest newer compatible stable release or 204 with no body. Invalid or missing identities return 400. Responses are not cached. |
| `GET /v1/setups/:id` | Public published setup with its creator's gamertag. Allows cross-origin reads. See [creator setups](#creator-setups). |
| `GET /v1/setups?owner=<owner>` | Public summaries of one publisher's setups, newest first. Allows cross-origin reads. |
| `POST /v1/setups/:id/reports` | Signed-in website report about a setup. See [reports and moderation](#setup-reports-and-moderation). |
| `GET /v1/staff/setups/reports`, `POST /v1/staff/setups/reports/:id/resolve`, `POST /v1/staff/setups/hide` | Staff queue and decisions about setups. |
| `GET /v1/connect` | WebSocket. The client authenticates with a Minecraft multiplayer token plus an ES384 proof of its key, then can toggle visibility, look up which XUIDs or UUIDs recently used Cinnabar, and receives release pushes. |

Public GET responses use the Cloudflare Cache API with lifetimes declared beside each route:

| Route | Cache lifetime |
| --- | --- |
| `/v1/benchmarks` | 30 seconds per R2 snapshot version with ETag revalidation |
| `/v1/benchmarks/runs/:runId` | One year, immutable, with ETag revalidation |
| `/v1/servers`, `/v1/news` | 60 seconds with ETag revalidation |
| `/v1/servers/assets/:sha256` | One year, immutable |
| `/v1/health` | 60 seconds |
| `/v1/downloads/count` | 300 seconds |
| `/v1/presence/count` | 30 seconds |
| `/v1/users/count` | 60 seconds |
| `/v1/presence/history` | 60 seconds per supported range |
| `/v1/cosmetics/catalog` | 300 seconds, with `If-None-Match` revalidation on cache hits and misses |
| `/v1/cosmetics/assets/:hash` | One year, immutable; static files when mirrored |
| `/v1/mods`, `/v1/mods/:slug`, `/v1/mods/:slug/update` | 30 seconds per R2 snapshot version, with ETag revalidation |
| `/v1/mods/revocations` | 60 seconds per signed R2 snapshot version, with ETag revalidation |

The cache is local to each Cloudflare location. Public routes ignore unrelated query parameters and
reuse the same anonymous response when an Authorization header is present. Private routes, writes
and WebSocket connections never use this cache. Unknown asset digests have a ten-second negative
cache; missing files for known assets and other errors are not cached.

Close codes: `4401` failed or timed-out authentication, `1009` frame over 16 KiB, `1007` frame
that isn't a JSON object with a `type`, `1008` invalid messages, binary frames, flood control or
repeated lookup rate limiting, and `1011` issuer unreachable. `4429` means stay away: its reason
is `retry_after=<seconds>`. Clients wait at least that long plus jitter before reconnecting,
and honour HTTP 429 `Retry-After` on dial. Unknown fields are ignored; unknown message types
are ignored after authentication. During the handshake only the expected message is accepted.
The text frame `ping` gets `pong` without waking the Hub.
Authenticated sockets expire after three missed heartbeat intervals (90 seconds by default). The
online count excludes expired sessions even before their sockets close; alarm maintenance closes
them with `1001`. Automatic heartbeat timestamps survive hibernation.
Reconnects reclaim expired account slots before the per-account connection limit is checked.
The public online count retains its 30-second cache.
Deploying verified-name retention closes older authenticated sockets once with `1012`
so reconnecting clients supply their signed identity again.

- Connections: at most 20,000 per Hub, including closing sockets; at most 8 pending handshakes
  per IPv4 address or IPv6 /64, and at most 4 ready sockets per XUID. Ready sockets do not count
  toward the IP cap. Excess upgrades receive HTTP 429 with `Retry-After: 10`; excess account
  sockets close with `4429` and `retry_after=10`.
- Flood control: at most 30 non-ping frames and 64 KiB of text in each 10-second socket window,
  including hello and proof. After 3 refused lookups, the socket closes with `1008`.
- Lookups: optional `xuids` and `uuids` arrays hold at most 128 identifiers combined; an empty
  lookup gets an empty result. UUIDs use lowercase hyphenated form. Batches
  share an account bucket of 1,024 tokens, refilling 512 per minute. Each unique requested
  identifier in each array costs one token, including negative answers.
  Reconnecting or opening another socket does not reset the bucket.
  Results contain `cinnabar` XUID matches and, when UUIDs were requested, `cinnabar_uuids` UUID
  matches. Each result array contains only identifiers from its corresponding request array.
  `contributors` and `partners` repeat matching identifiers from both arrays for Contributor and Media Partner
  badges. A reported player can appear in both lists. Empty lists are omitted.
  `unverified` does the same for players connected with a build that did not prove it came from release CI
  (see [Release proofs](#release-proofs)); it is absent while the check is off.
  `profiles` names the public profiles among those matches, and is absent when there are none.
- Welcome advertises `lookup_batch_max`, `lookup_bucket_capacity`, `lookup_refill_per_min`,
  `cache_ttl_ms` (120,000), `ping_interval_ms` (30,000), and `reconnect_max_ms` (300,000).
  These fields and `hello.client_build` are optional in v1. Catch-up compares version, then build.
  Release messages are hints; clients still verify the signed update manifest.
- Issuer keys: cached for an hour, with at most one refresh attempt per 60 s, including unknown `kid`s
  and failures. Sessions remain authenticated after the original token expires.

## Release proofs

Packages built by the client's release CI prove it when they sign in, so clients can draw a grey badge for players
using another build. CI derives one key per build from `RELEASE_PROOF_KEY` and stamps it into the package:

```
build key     = base64url(HMAC-SHA256(RELEASE_PROOF_KEY, "cinnabar-release-key/v1:" + client_build))
release_proof = base64url(HMAC-SHA256(build key, "cinnabar-api/v1/release:" + nonce))
```

The Worker derives the same key from `hello.client_build`, so releases need no registration. A missing or wrong proof
never fails the sign-in. The key ships inside the client and can be extracted, so a proof says which build is probably
running. It is not an anticheat, and `unverified` does not mean cheating: builds from source are unverified too.

`RELEASE_PROOF_MIN_BUILD` in `wrangler.jsonc` is the oldest build trusted. At 0, or without `RELEASE_PROOF_KEY`, nobody
is reported. Raising it withdraws trust from older builds, including any whose key leaked; Beta and nightly builds share
one numbering. One visible unverified connection marks the account, even beside a verified one. Retained presence keeps
the answer of the last visible connection. The `release_proven` and `release_unproven` metrics show how many sign-ins
send a valid proof. Builds released before proofs existed send none, so they are unverified at any value above 0.

## Server directory and launcher news

Public reads use the edge cache and `API_CACHE` R2, without calling the Hub.
Both feeds start empty. Staff edits commit to Hub SQLite with a `staff_audit` entry
and publish immediately. A 503 reporting a saved edit means the minute job will retry.
It also publishes schedule changes. No Worker deployment is needed.

These routes use the marketplace website session, origin and CSRF checks. All writes,
including image uploads, require a sign-in within the last ten minutes. GET lists
records, including scheduled news. POST replaces the record with the supplied ID.

| Staff route | Permission and body |
| --- | --- |
| `/v1/staff/news` | Admin. Send a `NewsItem` with `id`, `title`, `summary`, HTTPS `url`, UTC `publishedAt` to the second, optional HTTPS `imageUrl` and `tag`. |
| `/v1/staff/servers` | Admin. Send a `ServerEntry` plus boolean `enabled`. Disable a listing to withdraw it. `created_at` and `updated_at` are read-only. |
| `/v1/staff/placements` | Owner. Send a `PlacementEdit` with `server_id`, `relationship` (paid, partner or pick), `position`, `starts_at`, `ends_at` and `enabled`. One slot per server. |
| `/v1/staff/popular` | Owner. GET includes a private preview and `shadow_until`. POST takes `{popular_public_enabled: boolean}`. |

POST to `/v1/staff/news/:id/delete` or `/v1/staff/placements/:server_id/delete` to
remove a record. Admins upload raw PNG, JPEG or WebP bytes (up to 1 MiB) to
`POST /v1/staff/servers/assets`. Use the returned `sha256` for `icon` or `banner`.
Uploaded art is public by digest. Never upload confidential material.

The minute job adds scheduled news to the public feed once `publishedAt` arrives.
Other times are Unix milliseconds. Placements include their start, exclude their
end and sort by ascending position then server ID. Only owners see placement audit
records. Only active relationships reach the public snapshot. Clients receive `{type:"servers_changed",revision}`
after publication. If a cached response has an older revision, retry after 60 seconds.
Allow about two minutes for the schedule job and edge caches.

Popular stays private for at least 14 days and until an owner opts in. The last
seven complete UTC days count, including zero days. A server needs ten distinct
accounts on at least four days. Each day's contribution is capped at three times
the seven-day median and weighted by 0.8 for each day back from yesterday.
With fewer than five qualifying enabled servers, `popular` is empty. Otherwise
it contains up to eight IDs in score order. Counts and scores stay private.

## Mod marketplace

Players browse, send and report Cinnabar mods; creators submit them; staff review them. The website at
`MARKETPLACE_ORIGIN` is the only browser origin allowed to call these routes with credentials. The catalogue,
mod pages, files and revocations are public.

**Cinnabar accounts use Google sign-in.**
- `GET /v1/auth/google/start?return_to=` starts authorization code sign-in with PKCE and scopes
  `openid email`. Return URLs must belong to `MARKETPLACE_ORIGIN`.
- The state, provider, verifier and return address travel in an encrypted ten-minute
  `__Host-cinnabar_oauth` cookie, so starting sign-in writes nothing to the Hub.
- `GET /v1/auth/google/callback` exchanges the code server-side and reads identity claims from
  Google's HTTPS OpenID userinfo endpoint. Tokens are discarded. Accounts have random opaque IDs;
  provider identities are keyed by `(provider, subject)` for future providers.
- A new identity joins an existing account only when the provider's email is verified and matches
  one unambiguous verified account email (trimmed and case-insensitive). Unverified emails never
  merge accounts; returning identities keep their original account regardless of email changes.
- Sign-in sets a `__Host-cinnabar_session` cookie (HttpOnly, Secure, SameSite=Lax); only its SHA-256
  is stored. Failed callbacks redirect with `signin_error=failed|cancelled` and never write to the Hub.
- Writes need the website `Origin` and the session's `X-Cinnabar-CSRF` from `GET /v1/me`.
  Anonymous session routes are answered by the Worker without reaching the Hub.
- Sessions last 30 days. Changing a role, approving or pulling a version and suspending an account need a sign-in
  from the last 10 minutes, or return 401.
- `GET /v1/me` returns `{account: {id, username: string | null, email, role, suspended, xbox: {xuid, gamertag} | null} | null,
  library, csrf, game_online}`. Marketplace roles, submissions and libraries belong to account IDs.
- `POST /v1/me/username` (session + CSRF) chooses the first username and returns the updated `/v1/me` body;
  `POST /v1/me/profile/username` can also change it once every 30 days.
  Handles use 3–16 ASCII letters, digits or underscores, preserve case and are unique case-insensitively.
  Staff, brand and website route names, and spellings that read like them, are reserved; attempts are limited to five per account per ten minutes. Google names are never stored.
- Link Xbox through the game: `POST /v1/me/xbox/link-code` (session + CSRF) returns `{code, expires_in: 600}`.
  Enter the code in Cinnabar; its authenticated game socket sends `{type: "account_link", code}`.
  The API uses the socket's signed Xbox identity, replies with `account_link_result` and pushes the library.
  Codes are single-use, stored hashed, replace the previous code and expire after ten minutes. Issuance is limited
  to five per account per ten minutes; redemption to ten attempts per connection.
- `POST /v1/me/xbox/unlink` (session + CSRF) returns 204, clears pending codes and clears delivery to that Xbox.
  A suspended account gets 403, so its suspension keeps covering what that Xbox account publishes.
  An Xbox and a Cinnabar account each have at most one link. Unlink on the website before relinking.
  Library selections stay on the Cinnabar account across unlink/relink.

**Roles.**
- Players can submit, send and report.
- Moderators review and resolve reports. They see staff without their emails and can't hide the Official Mod.
- Admins also approve Acts and Network mods, pull versions, suspend accounts and manage moderators.
- Owners come only from verified account emails in `OWNER_EMAILS` and manage admins.
- Only owners can review their own mods. Nobody changes their own staff role.
- Contributor and Media Partner are independent Xbox memberships. Neither requires a website account or grants staff
  permissions. Admins and owners manage them by gamertag on the dashboard, with the same session, CSRF, recent
  sign-in and reason checks as staff changes. Only they see the roster and its audit notes.
- A gamertag is matched to a connected player's signed name first, then through GeyserMC's public Xbox lookup,
  which knows only some players and can be days old. The membership is stored against the XUID, so a renamed player keeps it.
- Every staff action is written to `staff_audit`.

**Reach.** Each upload's `cinnabar:grants` section is read without compiling the component and filed on the
highest reach it touches. Reach sets the review rule:

| Reach | Capabilities | Approval |
| --- | --- | --- |
| Looks, Reads, Watches | drawing, reading the session and local worlds, other players | one staff member |
| Acts | camera, controls, keys, item use, movement, attack reach, inventory, commands, chat, local chunk simulation | an admin |
| Network | session packets, WASI, files outside the client, any capability not yet grouped | two staff, one an admin |

A source link is optional for every listing.

**Files and review.**
- Components (at most 16 MiB, of which at most the pinned client's 4 MiB may be executable code) and up to four still images (1 MiB and 4096 pixels a side each) enter private
  `MOD_FILES` storage under server-computed SHA-256 keys. An authenticated,
  byte-bounded multipart request creates an immutable metadata snapshot.
- Listing summaries and details include `icon: string | null`, a hash-addressed
  `/v1/mods/media/<sha256>` URL extracted from the approved component's optional
  `cinnabar:extension/icon@1` PNG section. Creators do not upload a separate icon;
  screenshots remain optional gallery images. Icons must be unique, at most 256 KiB,
  and 1–256 pixels per side. Invalid icons use the placeholder without rejecting the
  upload; creator/staff version views include a private preview `icon` URL and an
  `icon_error` diagnostic. Pending versions never replace the public icon.
  The Worker checks PNG structure and CRCs; the client also decodes pixels. See
  [icon validation and media](docs/marketplace.md#upload-and-release-contract).
- No automated scan runs. Staff download each submitted file and review it by hand before approving;
  every creator release, including an update, waits for the approvals its reach needs. The upload-time
  reader checks only component framing, declarations, grants and size. See [the pipeline contract](docs/marketplace.md).
- An approved version is signed with the Ed25519 `MARKETPLACE_SIGNING_KEY` over a canonical statement
  `{approved_at, approvers, bytes, grants, sha256, slug, version, metadata, media, policy, client_revision, publication, api_revision}`,
  returned as `release` on `GET /v1/mods/:slug`. `metadata` is the immutable listing snapshot, `media` the gallery
  and component icon descriptors (icons carry `role: "icon"`), `policy` and `client_revision` the review policy and pinned client revision,
  and `publication` `manual` or `automatic`. Clients accept only those two, so Official Mod statements carry `automatic`, as do
  releases the retired scanner published; API responses still report the Official Mod as `official`. Statements signed before the
  scanner's removal also carry `scan_job` and keep their original bytes. Official statements retain the manifest’s host and API
  revisions and identify their separate authenticated-hook validation policy. For creator uploads, `api_revision`
  is the last (newest) stable API revision in the pinned
  client's `crates/mod-api/compatibility-revisions.json`, derived by `pnpm source:fetch` and recorded per version
  at submission. Older versions without this stored revision retain their original statements
  and are excluded from automatic update selection.
- `GET /v1/mods` returns up to 50 summaries. Follow the `Link` header with `rel="next"` until absent.
  Restart on 409 if the catalogue changed. Fetch `/v1/mods/:slug` for full details.
- `GET /v1/mods/:slug/update?api_revisions=<comma-separated revisions>&host_revision=<40-hex>&current_version=<version>&current_sha256=<64-hex>`
  anonymously returns `{release: {statement, signature}}` for the highest published version strictly newer than
  the installed stable version, with a different digest and a stored `api_revision` in the supplied list (1–256
  full lowercase 40-hex revisions). The host revision is required identity, not an equality constraint on the API's
  client pin. No match returns 204, malformed queries 400, unknown/hidden listings or suspended creators 404.
  A missing listing and catalogue together return 503 with `Retry-After`.
  Pulled or unsigned releases never match. The Worker checks the current R2 version before using cached
  metadata so pulls and visibility changes apply on the next check. There is no compatibility fallback. The Official Mod is the
  reserved `cinnabar-mod` listing owned by `system:official`. Its existing mod release hook now signs marketplace
  versions; shipped clients keep their existing `/v1/mod/update`, `/v1/mod/download` and digest URLs with their
  original response formats. Legacy catalogue releases remain available for older API generations.
  See [official publication](docs/marketplace.md#official-mod-publication-and-shipped-clients).
- Pulled versions appear in `GET /v1/mods/revocations`, signed in `X-Cinnabar-Signature`.
  The minute cron retries interrupted publication and renews valid signed [snapshots](docs/marketplace.md#public-snapshots)
  from R2 during Hub outages.

**Send to game.**
- `POST /v1/mods/:slug/send` adds the current version to the account's library. Without a linked Xbox it returns
  409 `{ "error": "Link your Xbox account in Cinnabar first." }`.
- It resolves the linked XUID and pushes `mod_library` to that Xbox's live sockets; `welcome` carries the linked account's library on every game login.
- Pulling a version pushes it again with `pulled: true` and staff's `pull_reason`.

| Route | Who |
| --- | --- |
| `GET /v1/me`, `POST /v1/auth/signout` | anyone; returns `{account, library, csrf, game_online}` |
| `GET /v1/mods`, `GET /v1/mods/:slug`, `GET /v1/mods/:slug/update`, `GET /v1/mods/assets/:sha256`, `GET /v1/mods/revocations` | public |
| `POST /v1/mods/:slug/send`, `POST /v1/mods/:slug/reports`, `GET /v1/me/mods` | signed in |
| `POST /v1/submissions` (multipart `listing` JSON and `file`) | signed in; five pending versions at most |
| `GET /v1/staff/queue`, `/reports`, `/people`, `/audit`, `/versions/:id`, `/versions/:id/file` | staff |
| `POST /v1/staff/versions/:id/decision` `{decision: approve, changes or reject, note}` | staff |
| `POST /v1/staff/reports/:id/resolve`, `POST /v1/staff/mods/:slug/hide` `{hidden, reason}` | staff, never for their own mod; restoring (`hidden: false`) needs an admin |
| `POST /v1/staff/versions/:id/pull`, `POST /v1/staff/people/suspend` | admin |
| `GET /v1/staff/roles`, `GET /v1/staff/roles/audit` and `POST /v1/staff/roles` with `{action: "grant", gamertag, reason}` or `{action: "revoke", id, reason}`. Both accept `kind` set to `contributor` (default) or `partner`. Use the matching `contributor_id` or `partner_id` from the roster for revocation. | admin |
| `POST /v1/staff/people/role` `{account_id, role, reason}` | admin (moderators) or owner (admins) |

Before enabling it in production:

```sh
pnpm exec wrangler r2 bucket create cinnabar-mods
pnpm exec wrangler secret put MARKETPLACE_SIGNING_KEY   # base64 PKCS#8 Ed25519 private key
pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET      # Google web OAuth client secret
```

Then set the `MARKETPLACE_ORIGIN`, `GOOGLE_CLIENT_ID` and `OWNER_EMAILS` variables.
- Replace the checked-in `REPLACE_WITH_GOOGLE_CLIENT_ID` placeholder before enabling sign-in.
- Create a Google OAuth web application with authorized redirect URI
  `https://api.cinnabar.gg/v1/auth/google/callback`.
- Sign-in answers 503 until the origin, real client ID, `GOOGLE_CLIENT_SECRET` and `MARKETPLACE_SIGNING_KEY` are set; the pending
  sign-in cookie's encryption key is derived from that secret.
- The session cookie only reaches the API when the website shares its registrable domain (for example
  `cinnabar.gg`), so the site must leave `*.workers.dev` before sign-in works there.
- Keep the marketplace R2 bucket private with no public domains. Provisioning and website HTTP enablement
  are separate from merging the API code.
  See [deployment and recovery](docs/marketplace.md#deployment-and-recovery).

## Creator setups

A player can share their cosmetics, packs, mods, HUD, video settings and controls. The public link
shows their signed gamertag and points to a list of their other setups. Publishing is independent of
presence and public profile visibility. There are no setup-specific usernames, descriptions or tags.

- Send `setup_save` with a `document` and an optional `setup_id` to replace a setup, `setup_delete` with a
  `setup_id`, or `setup_list` on the authenticated game socket. The reply is a `setup_result` with the same
  request `id`. Website cookies can't publish, change or delete a setup.
- The Hub checks the signed Xbox identity on each change. `setup_result.error` says why it refused one: `invalid`,
  `unowned`, `suspended`, `not_found`, `limit` or `rate_limited`. No error closes the socket.
- `SetupDocument` defines the fields and limits. Unknown fields are dropped. Public text must fit on
  one visible line; the name and summary lines are trimmed. A repeated pack keeps its first entry.
- Settings use the client's own names, such as `field_of_view` under `video` and `keyboard_mouse_sensitivity` under
  `controls`. `hud.gui_scale_percent` is the client's GUI scale from 1 to 200. Clients that still store an older scale
  offset convert it before publishing, as a settings export does.
- Controls use `key.*` and `gamepad:key.*` bindings. A touch share code is checked for its characters only; the
  receiving client decodes it, so a code from a newer client can still be published.
- Each Xbox account can keep 20 setups and make 20 saves per ten-minute window. A refused save doesn't count.
  The stored JSON is limited to 12 KiB of UTF-8. The socket frame and flood limits also apply.
- The Hub checks cosmetics against the publisher's current grants and drops missing catalog items. A setup left
  without cosmetics doesn't list them as a part. Sharing a setup grants no items and transfers no pack or mod files.
- Public reads are never cached, so an edit, deletion, staff hide or suspension applies to the next one.

### Setup reports and moderation

Writes need the session cookie, the website `Origin` and `X-Cinnabar-CSRF`. The rules follow
[profile moderation](docs/profiles.md#moderation).

- A signed-in player reports a setup with `{reason, details}`, using the profile report reasons, and can have ten
  unresolved reports from the last day. The report keeps the setup as it was. Staff read the 50 newest open reports.
- Moderators hide with `{id, hidden, reason}` for one setup, or `{owner, hidden, reason}` for everything a publisher shares
  now or later. A hidden setup answers like an unused ID, even after edits; its publisher still sees it, marked `hidden`.
- Hiding by `owner` belongs to the publisher's Xbox account. Deleting every setup, unlinking or waiting for cleanup
  doesn't lift it. Only admins restore, and only owners touch an admin's or owner's setups.
- Suspending the linked website account hides its setups and refuses new ones. A suspended account can't unlink Xbox.
  The player can still list and delete their own setups.
- Resolving a report needs a `{note}` for the audit log and erases the report. Staff can't act on their own setups, and
  see neither who reported them nor the notes about them. This covers every account linked while the
  publisher had a record, even after it unlinks or the setups are gone.

## Public profiles

A profile belongs to a Cinnabar account. The account ID is its stable public ID and the username is its handle.
[docs/profiles.md](docs/profiles.md) describes visibility choices, the rollout default, badges and moderation.

## Privacy

- Setups persist until deleted. Public responses use a random `owner` ID and the signed gamertag, without
  Xbox or website account IDs, and staff see no more than that. Deleting the last setup clears the stored gamertag
  immediately. The Hub removes the remaining owner mapping and write counter on alarm cleanup after the write window
  ends, unless staff blocked the publisher or a report about them is still open.
- A setup report stores its reporter, reason and details with the setup's gamertag and document as they were. Resolving
  it erases them; the staff audit log keeps the public owner ID and the staff note.
- A publisher's record lists the IDs of the Cinnabar accounts linked to it, so staff can't moderate themselves after
  unlinking. The list goes with the record, or stays without the XUID when the audit log names that publisher.
- Unique-user tracking retains one salted account digest per successfully authenticated and admitted
  account, indefinitely, separately from online presence. It stores no display names, raw XUIDs,
  activity timestamps or IP addresses. Visibility controls presence; it does not opt out of this
  aggregate. Only the total is public. Existing sessions count on their next successful login;
  accounts that have not authenticated since deployment cannot be inferred from past online samples.
- A release proof describes the client build, not the player or device. Its build number is kept only with the
  connection and the presence retained after it. Lookups tell other clients whether a visible player's build is
  unverified, never the build number.
Mod release metadata is public and retained across deployments. The schema version 1
manifest declares `package`, stable `version`, mod source `revision`,
`host: {repository, revision, api_revision}`, and `artifact: {filename, size, sha256}`.
The hook also supplies an HTTPS `download_url` without embedded credentials. The API
does not fetch the publisher's URL or execute the artifact. The hook body is bounded
to 16 KiB; manifests describe one stable mod API generation and at most a 32 MiB artifact.
Only stable mod versions are currently supported; prereleases are rejected.

Selection matches the server-configured host repository and the native build's supported
mod API compatibility revisions, then numeric semantic version precedence. The native
build's source commit is required but does not have to equal the mod's build pin.
New native commits retaining support for the mod's API revision receive compatible
updates without a build-pin change. Unsupported API revisions receive no update. The manifest records both
the native commit used for the mod build and its stable API generation.

The host lists supported API revisions. Unrelated releases keep the same list; new
capabilities append a revision while retaining older entries; breaking changes remove
revisions that are no longer supported. A mod using a new capability requires its new
API revision, so older hosts keep their last compatible release.
No Git ancestry or commit ordering is assumed. Selection never repeats the installed
mod revision or downgrades the installed version. The native updater must verify the
selected API revision is supported, identity, size and digest before atomic installation.

Deploy this API support before configuring publishers to call the hook. A publisher
must upload its release artifact before registering the matching metadata. Changing
bytes or compatibility metadata requires a new package version. Keep downloads for
previously published versions available. `GET /v1/mod/download?channel=beta` serves the newest version
supported by that channel's latest report. The optional `channel` accepts `stable`, `beta` or
`nightly` and defaults to `beta`; any other value returns 400. A channel that has never reported
falls back to the union of all channels' reported revisions. If no channel has reported, no API
revision is excluded. Once the selected channel has reported, only its revisions are eligible;
an empty report excludes all versions, returning 404. A host build whose report fails stays
unknown until its publication job is re-run. Configure publisher credentials through its
secret store, using the same value as this Worker's `MOD_RELEASE_HOOK_SECRET`.
The configured `MOD_RELEASE_REPOSITORY` and `MOD_RELEASE_PACKAGE`
restrict that credential to its repository and package and immutable versioned GitHub
asset URLs. Deployments install the dedicated secret from the protected production
environment; missing secrets disable publication. The publishing repository should
keep its matching credential in a release environment restricted to release refs.

- The public online count includes each visible connected account once, even with several sockets.
  Visibility off excludes that socket; an account counts while any of its fresh open sockets is visible.
- Lookups answer “uses Cinnabar,” rather than providing an exact online status. Visible accounts
  linger in Hub memory for `PRESENCE_LINGER_MS` (30 minutes) after their last socket closes.
  Visibility off clears retained presence immediately; another visible socket can still make
  the account visible. Linger is best effort and is lost when the Hub hibernates or restarts.
- Presence UUIDs are derived from the verified XUID, never supplied by the client at login.
- Connection attachments survive hibernation and hold the XUID, UUID, visibility, channel, and socket
  flood counters and latest client-message time. Handshakes (at most 10 s) temporarily hold the
  nonce, public key, client version and build. Verified display names stay with active
  connection attachments for administrative queries; tokens are never stored. Neither
  display names nor tokens are sent in welcome.
- Account lookup budgets survive reconnects and hibernation in Durable Object storage. Each
  record holds only an XUID, remaining token count and refill timestamp; an alarm removes records
  unused for five minutes. Requested rosters and lookup results are not retained.
- Durable storage also holds release records (channel, version, build, published_at) and a random
  admission-hash salt. Pending handshake attachments contain a salted hash of their IPv4 address
  or IPv6 /64, removed on authentication or close. In-memory counters rebuild from these hashes
  on wake. Raw IP addresses are used only to compute the hash during admission.
- Clients match destinations locally and may send `{type:"server_play",server:"directory-id",placed:false}`
  after authentication. Send `server:null` when leaving or playing elsewhere. Only a reviewed
  ID and dwell timing live on the open socket. Hiding, leaving or disconnecting clears the
  signal. Hidden, stale and placement-driven sessions (`placed:true`) earn no credit.
- After ten continuous minutes on a visible socket within the UTC day, the Hub counts
  at most one credit per account and server, across up to three servers per day.
  It stores the directory ID with a daily salted account digest for deduplication.
  Day rollover deletes the salt and digests. Only daily server totals survive for
  35 completed days. No raw player addresses or account IDs enter this ledger.
- Clients never report server addresses, but submitted roster XUIDs can reveal who shares a server.
  Player data is not logged. Analytics Engine receives only fixed event labels and counts for
  admission refusals, authentication failures, overload closes, lookups, history storage work,
  publication failures and cache failures, with no identifiers
  or payloads. Counts are aggregated per invocation; failed metric writes are dropped without
  affecting admission or cleanup. Workers observability remains off so invocation logs do not
  record request metadata.
- Signing in to the marketplace stores an opaque account ID, display name, email and verification status,
  role, suspension flag and creation time, plus provider subjects and email verification claims. Linking stores
  the XUID, signed gamertag and link time separately. Sessions store only a SHA-256 cookie hash, account ID,
  CSRF token and creation time. Google tokens are never stored or logged. A pending sign-in's random state, PKCE verifier and return address
  are kept only in the browser's encrypted cookie, for at most ten minutes.
- A saved profile stores its bio, banner, colour, showcased items, visible sections and, while the character section
  is on, the last outfit worn on the linked Xbox account with presence visible. Unpublishing hides the page on the next
  read. Deleting erases the saved profile, removes resolved reports and keeps the page private. Staff blocks survive
  deletion. Open reports keep the reported handle, bio and text until staff resolve them, and lose them then. Deleting
  while suspended leaves every report in place.
  Profiles with an uploaded or synced skin store a reference to a shared image in R2. Removing the skin or deleting the
  profile removes the account's reference. Image bytes can remain in R2 after removal or after an upload is superseded.
  The API serves those bytes publicly only while a visible public character uses them.
  A changed username is held from everyone for 30 days, without recording whose it was.
  Public profiles never contain an XUID, gamertag, email, server or online status.
- The marketplace also keeps:
  - each player's sent mods
  - the reports they file, with their account ID and text
  - creators' listings and uploaded components
  - the staff audit log, which names the acting account ID
  - each contributor's and partner's XUID and current gamertag. Offline grants send the typed gamertag to GeyserMC

## Shared emotes

Authenticated clients send `emote_state` with a clip identifier (or `null` to stop), elapsed
playback time, and up to 128 nearby XUIDs/UUIDs combined. Phase refreshes can omit both
identifier arrays to retain existing watches; an explicit empty array clears them. The hub forwards `emote` updates only
when both clients report each other nearby. It derives sender identities from authentication;
clients cannot supply another account's identity. Clients ignore unknown clip identifiers.

The existing visibility option controls publishing. Stops, visibility opt-out, disconnects and
removed peers withdraw playback. Active updates carry a remaining lease of at most 15 seconds;
clients renew at five-second intervals and expire silence locally. Newly subscribed clients
receive only a still-live dance. Socket attachments retain watches and phases across hibernation;
no emote history is written to durable storage or logs. No server addresses are sent.

## Development

```sh
pnpm install
pnpm source:fetch # derive capabilities/imports from the immutable client revision in source.json
pnpm test          # vitest in the Workers runtime
pnpm typecheck
cp .dev.vars.example .dev.vars && pnpm dev
```

`ISSUER` (in `wrangler.jsonc`) is the multiplayer-token OIDC issuer; its JWKS is found through
`<issuer>/.well-known/openid-configuration`.

The `Review record` check stays red until a maintainer reviews your latest commit. That is expected,
and you don't need to do anything about it.

## Deploy

The Worker is configured for the `api.cinnabar.gg` custom domain and keeps
`cinnabar-api.cinnabar-api.workers.dev` available during migration. Deploying the domain requires
a Cloudflare token that can manage the zone. After the domain is live, update the Cinnabar client's
`CINNABAR_API_BASE_URL` and the website's API origin in their own repositories.

Create the private `cinnabar-api-cache` R2 bucket before the first deployment that binds `API_CACHE`:

```sh
pnpm exec wrangler r2 bucket create cinnabar-api-cache
```

CI deploys every push to `main` after the tests pass. The private cosmetics repository publishes its
own assets and catalog. The job runs in the `production` environment, whose `CLOUDFLARE_API_TOKEN` secret only
`main` can read. CI also copies the repository's `PRESENCE_READ_SECRET` Actions secret
into the Worker before deployment; configure the same value in the administrative consumer.
It likewise copies the `production` environment's `RELEASE_HOOK_SECRET`; keep the same value in the
`cinnabar-mc/cinnabar` `release` environment's `CINNABAR_API_RELEASE_HOOK_SECRET`.
`RELEASE_PROOF_KEY` is copied the same way when it is configured; keep the same value in `cinnabar-mc/cinnabar`'s
`CINNABAR_RELEASE_PROOF_KEY`. Replacing it makes every build released before unverified.
`MARKETPLACE_DISCORD_WEBHOOK` is optional too; see [Discord announcements](docs/marketplace.md#discord-announcements).
A manual deploy runs the Worker deployment after configuring secrets:

```sh
pnpm exec wrangler secret put RELEASE_HOOK_SECRET   # same value as the native release publisher
pnpm exec wrangler secret put PRESENCE_READ_SECRET  # same value as the consumer
pnpm exec wrangler secret put RELEASE_PROOF_KEY     # same value as the client's release CI
pnpm exec wrangler deploy
```

The release hook rejects every request until `RELEASE_HOOK_SECRET` is set.

## License

Worker code: MIT. Original cosmetic artwork retains the license listed in the catalog
and [LICENSES/cosmetics.md](LICENSES/cosmetics.md).

## Cosmetics

`GET /v1/cosmetics/catalog` returns a versioned catalog with an ETag and a five-minute
public cache lifetime. Each item declares a namespaced ID, a slot, a display name,
free ownership, tags, a geometry identifier, an attachment bone, an offset in blocks
and render flags. Geometry, PNG texture and optional animation assets each declare a
URL, SHA-256 digest and byte count. The catalog includes original bunny ears, the crown, red devil horns, animated dragon wings and a shoulder parrot.
Catalog version 5 adds ten original items that fill every slot: studio headphones and a halo (`head`),
pixel shades and a kitsune mask (`face`), morpho wings and an ember jetpack (`back`), a fox tail and
a knit scarf (`body`), a bee buddy (`pet`) and an amethyst orbit (`aura`).
The shoulder parrot occupies the `pet` slot and appears in the wardrobe’s Pets category.
Dragon wings occupy the `back` slot and can be worn alongside a `head` cosmetic.
Their animation asset includes a looping rotation clip and a continuous `tip_flex` profile;
clients must support both before displaying this item.
The original artwork retains Cinnabar's [PolyForm Noncommercial 1.0.0 license](LICENSES/cosmetics.md).
The Worker code remains MIT-licensed.

Runtime assets and `cosmetics/catalog.json` live in the `COSMETIC_ASSETS` R2
bucket. The private cosmetics repository publishes hash-addressed objects first,
verifies their bytes, then promotes the catalog atomically. This Worker reads the
catalog with a one-minute isolate cache and serves the existing same-origin
`/v1/cosmetics/assets/:hash` URLs. Each deploy mirrors the live catalog's same-origin
assets, verified against their digests, into Workers static assets, which Cloudflare serves
without invoking the Worker; the bytes are not committed. Generated `_redirects` and `_headers`
keep the Worker route's content type, license `Link` and caching. Assets published after a
deploy, or beyond Cloudflare's rule limits, fall through to the Worker route. The bundled metadata fallback preserves the
original free catalog when no valid R2 release is available. Authoring files and
production asset bytes are not bundled in this public repository.

Authenticated clients send `{type:"loadout", revision, slots:{head:"cinnabar:bunny_ears"}}`.
This replaces the account's connected-session loadout. Strictly newer revisions win
across its sockets; welcome advertises the current `loadout_revision`. Omitted slots
are empty and explicit `null` unequips a slot. The supported slots are defined in the
schema. Unknown slots and items are ignored; a known item in the wrong slot or
without ownership rejects the whole update with `invalid_loadout`.

Nearby watchers receive `{type:"loadout",xuid,uuid,revision,slots}` under the existing
mutual subscriptions. Loadouts survive hibernation without an emote lease. Visibility
opt-out, departure and the final socket closing withdraw them with empty slots.
A hidden connection announces nothing: opting out sends that one withdrawal to peers who
could already see the player, and later changes stay private until visibility returns.
A visibility or nearby change may repeat the same revision. Emotes keep their own
lease and no longer carry cosmetic state; `hat_id` and `cosmetic` are removed.

Free catalog items are owned by everyone. The Hub SQL `cosmetic_entitlements`
table holds direct `(xuid,item_id)` grants. Each grant in `cosmetic_entitlement_sources`
names its kind and reference, such as a login window's start time or an order ID.
Insert and delete sources to update ownership. A grant lasts until its last source
is removed. Historical rows retain a legacy source with unknown grant time because
old claims cannot distinguish overlapping grants. During a rollback, direct inserts
create legacy sources and direct deletes remove all sources for that grant.

On the currently linked Xbox identity, admins and owners
also get restricted items tagged `founder`; unlinking or losing the role drops them. Contributor and Media Partner memberships grant
restricted items tagged `contributor` and `partner` respectively, linked or not. Restricted emotes use the same tags, and the
Hub does not relay one its player does not own. Direct grants are never affected.
The same authenticated workflow can convert an existing complete Contributor grant once with
`{operation: "import-contributor", xuid}`. Import never changes staff permissions.

The authenticated welcome sends
`owned_cosmetics`; grants and revocations send `cosmetic_ownership` to connected
account sockets. Loadout admission and replay check the database again, including
after hibernation. Display names never authorize ownership.

`POST /v1/cosmetics/entitlements` accepts `{xuid,item_ids,owned}` for explicit,
idempotent grants or revocations. Only a signed GitHub Actions OIDC identity from
the configured private repository ID, exact administration workflow, main branch
and manual dispatch is accepted. Ordinary client authentication cannot call it.
Use the private repository entitlement workflow; it writes database rows rather
than changing an account allowlist. No payment processing is implemented.

Optional animation JSON currently describes `wind` motion: an axis (`x`, `y` or `z`),
`max_degrees`, forward `speed` in blocks/second, `rise` and `fall` response rates,
and a `joints` map from authored bone names to weights in `[0,1]`. Clients validate
budgets and ignore unsupported items. `render_flags.double_sided` requests a reverse
face for each triangle.
`render_flags.emissive` draws every opaque texel fullbright in the world; wardrobe galleries and previews
are unchanged, and older clients draw the item normally lit.

An animation asset may also list up to eight `particles` emitters: a geometry `bone`, an `offset` in model
pixels from that bone's pivot, and a complete Bedrock particle `effect`. Clients follow the posed bone in
the world only, rename each effect to a client-owned identifier, and ignore the field when unsupported.
Effects may use the installed particle atlas or a 16x16 sprite region from the item's own texture (`atlas.cosmetic`).

## Cosmetic ownership

[The private cosmetics repository](https://github.com/cinnabar-mc/cinnabar-cosmetics)
owns editable Blockbench projects, textures, geometry, animation, emote sources,
exports, production catalog metadata and publication checks. Preserve artwork
license notices. This public Worker owns delivery and durable SQL entitlements;
its tests use shared synthetic fixtures and need no private repository access.

The private main-branch administration workflow can POST `{ "item_id": "namespace:item" }`
to `/v1/cosmetics/login-rewards` using the same GitHub OIDC identity as entitlement
updates. The item must already be published and restricted. First activation stores
a server-time start and a deadline exactly seven days later, returned as UTC ISO
timestamps. Retrying the request, including after expiry, returns the original dates.

Accounts that complete authenticated sign-in during `[starts_at, ends_at)` receive
permanent database ownership in their welcome message. Fresh accounts already
connected at activation also receive the item, including those hiding their presence.
Anonymous, unverified and stale connections do not qualify. Expiry is checked on
the server for each claim; no scheduled job or deployment is needed to stop grants.
Claims survive hibernation and reconnects, and manual revocations are not undone
by another sign-in. No window is started by deploying the API alone.

The same administrative identity can DELETE `{ "item_id": "namespace:item" }`
at `/v1/cosmetics/login-rewards` to remove only that campaign's grants and claims
atomically. Manual, purchase, legacy and collection ownership survives. Connected
clients receive updated ownership. A later POST starts a fresh seven-day window.

Cinnabar owns downloading, validation, caching, rendering and focused regression
fixtures. Full catalog compatibility runs against the private checkout with
`CINNABAR_COSMETICS_CHECKOUT` and the client test
`api_catalog_assets_admit_through_client_validation`.

## Catalog emote clips

The optional catalog `emotes` array lists each clip's ID, display name, free
ownership, license and hash-addressed `clip` asset. Assets use the existing
cosmetics R2 route and immutable cache policy. Free clips are owned by everyone.
The catalog includes the original Breakdance sequence; authoring, sampling and
export checks live in the private cosmetics repository.

`schema/v1.json` owns the version 1 clip format and limits: duration and loop
metadata, fixed articulated joints, quaternion XYZW rotations and local offsets
in leg-height units. Clients reject unsupported versions, malformed channels and
oversized clips. Shared synthetic conformance cases in `schema/fixtures` exercise
the server validator and client parser. Publish the API assets before the client
that consumes them; older clients ignore the additional catalog field.

### Player-count history

A cron trigger records the authoritative online count once per minute, even when nobody visits the
website. Each minute keeps its first observation; delayed runs use their actual execution time.
Samples survive hub hibernation and are retained for 90 days. No account identifiers are stored.
History begins when collection is deployed; it cannot reconstruct earlier counts.

The cron publisher reads only new SQL samples after a checkpoint and updates chart buckets with
exact sums and observed peaks. The checkpoint and all chart ranges live in `API_CACHE` R2 storage.
Public history requests never call the Hub or read SQL. The first publication rebuilds the supported
windows from retained samples once; later publications and hibernation recovery read only new minutes.
An upload failure retains the previous snapshot and backs off across hibernation, then catches up
from SQL without inventing or duplicating observations. An empty history before the first publication
contains no points; a temporary R2 read failure returns 503 with a retry delay.

The history response includes `from`, `to`, and `interval_ms` in milliseconds. Each point contains
its bucket start (`at`), the average observed count (`online`), the highest observation (`peak`),
and the number of observations (`samples`). `to` identifies the published observation window, so it
can lag while publication is unavailable. The current bucket can be incomplete. Missing buckets
are omitted and must be shown as gaps, not zero. Averages and peaks cover observed minutes only;
a minute sample is not a record of every join and departure.

Mod release binaries use the `MOD_ASSETS` R2 binding and the isolated
`mod-releases/` prefix. The binding currently shares the existing asset bucket;
cosmetics keys and catalogue behavior are unchanged. Uploads require the dedicated
publisher credential, validate the actual bytes, and remain unavailable to public
GET requests until a release record commits. Metadata publication refuses absent
or size-mismatched objects and replaces the archive URL with the canonical API asset
URL. This permits anonymous native downloads while the source repository stays
private. Keep the GitHub URL in the publication request as publisher-scope evidence.

### Release download count

The download aggregate counts APK, DMG, EXE, MSI and AppImage assets, including
automatic update packages, on published `v`-numbered releases and the current
`nightly` release in the client repository. It excludes update manifests, checksums,
install scripts, debug archives and assets on unrelated releases. Repeat downloads
count; this is not a count of users or successful installations. Replaced or deleted
assets, including previous nightly packages, cannot be reconstructed.

Requests share a fifteen-minute snapshot in the existing `API_CACHE` R2 bucket,
plus a five-minute edge cache. A refresh reads all GitHub release pages before
replacing the snapshot. When a refresh fails, the last good snapshot is served
however old it is, and a partial count is never published. Only a failure before the
first snapshot returns 503. No GitHub credential is required.

Those 503 responses include a bounded `code`: `source_rate_limited` for
GitHub 403/429, `source_unavailable` for other upstream HTTP failures, or
`count_unavailable` for other failures. Upstream HTTP failures also include
`source_status`. Responses never include upstream bodies or raw error details.
