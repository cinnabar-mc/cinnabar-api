import { normalizeLinkCode, sha256Base64Url } from "./marketplace/auth";
import { UniqueUsers } from "./unique-users";
import { catalog, admitLoadout } from "./cosmetics";
import { loadCatalog, type Catalog } from "./catalog-store";
import { ModReleases, type ModRelease, type ModUpdateQuery } from "./mod-releases";
import { announcementMessage, postAnnouncement } from "./marketplace/announcements";
import { readComponent } from "./marketplace/component";
import { sha256, storeComponentIcon } from "./marketplace/uploads";
import { modAssetKey, MAX_MOD_ASSET_BYTES } from "./mod-assets";
import { DurableObject } from "cloudflare:workers";
import { MarketplaceStore, handle, type Caller, type MarketCall, type MarketResult, type RoleRow } from "./marketplace/store";
import { findPlayer, gamertagOf, sameGamertag, type XboxPlayer } from "./xbox-profiles";
import { signText } from "./marketplace/signing";
import { MarketplaceSnapshots } from "./marketplace/snapshots";
import { Editorial, type EditorialCall } from "./editorial";
import { DAY_MS } from "./history-snapshot";
import type { Dwell } from "./servers/popular";
import { PresenceHistory } from "./presence-history";
import { LoginRewards, type LoginReward } from "./login-rewards";
import { admitSetup } from "./setups/policy";
import { SETUP_WRITE_WINDOW_MS, Setups, handleSetup, type PublicSetup, type SetupCall, type SetupError, type SetupSummary } from "./setups/store";
import { ProfileStore, handleProfile, type ProfileCall, type ProfileResult } from "./profiles/store";
import { clientSkin } from "./profiles/policy";
import { count } from "./metrics";
import { IssuerUnavailable, encodeBase64Url, identityUuid, issuerKeys, verifyProof, verifyReleaseProof } from "./identity";
import {
  Close,
  SERVER_PARAMETERS,
  CONNECTION_RETRY_AFTER_S,
  FLOOD_WINDOW_MS,
  FLOOD_FRAME_MAX,
  FLOOD_BYTE_MAX,
  HANDSHAKE_TIMEOUT_MS,
  SESSION_IDLE_TIMEOUT_MS,
  MAX_CONNECTIONS_PER_XUID,
  LOOKUP_BUDGET_TTL_MS,
  RATE_LIMITED_REPLY_MAX,
  PRESENCE_LINGER_MS,
  MAX_CONNECTIONS,
  MAX_CONNECTIONS_PER_IP,
  MAX_FRAME_BYTES,
  compareVersions,
  decodeClientMessage,
  type Channel,
  type ClientMessage,
  type Hello,
  type Lookup,
  type Proof,
  type ReleaseRecord,
  type ServerMessage,
  type EmoteState,
  type LoadoutState,
  EMOTE_TTL_MS,
} from "./protocol";

/** Per-socket state, persisted with serializeAttachment so it survives hibernation. */
type Session =
  | { stage: "hello"; deadline: number }
  | { stage: "verifying"; deadline: number }
  | {
      stage: "proof";
      deadline: number;
      nonce: string;
      xuid: string;
      displayName: string;
      cpk: string;
      clientVersion: string;
      clientBuild?: number;
      channel: Channel;
      visible: boolean;
    }
  | { stage: "ready"; xuid: string; displayName: string; uuid: string; channel: Channel; visible: boolean; lastSeen?: number;
      provenBuild?: number;
      linkAttempts?: number;
      play?: Dwell;
      loadout?: LoadoutState;
      profileLoadout?: LoadoutState;
      privateLoadoutSource?: boolean;
      watching?: string[]; emote?: { id: string; elapsed: number; updated: number }; lookupBudget?: LookupBudget };

interface LookupBudget {
  tokens: number;
  updatedAt: number;
}

interface Traffic {
  startedAt: number;
  frames: number;
  bytes: number;
  rateLimited: number;
}

type Attachment = Session & { traffic: Traffic; ipHash?: string };
type Ready = Extract<Attachment, { stage: "ready" }>;

/** Written over a forgotten socket's attachment so a wake before the close completes doesn't restore it. */
const CLOSED = { stage: "closed" } as const;

const releaseKey = (channel: Channel) => `release:${channel}`;

/**
 * Owns every WebSocket and the release records. Socket tags are fixed at accept time, before the client has
 * authenticated, so lookups and broadcasts go through in-memory indexes rebuilt from attachments on each wake.
 */
export class Hub extends DurableObject<Env> {
  private readonly mods: ModReleases;
  private readonly history: PresenceHistory;
  private readonly sessions = new Map<WebSocket, Attachment>();
  private readonly byXuid = new Map<string, Set<WebSocket>>();
  private readonly byUuid = new Map<string, Set<WebSocket>>();
  /** Retained presence of accounts that left while visible, under both their XUID and their UUID. */
  private readonly linger = new Map<string, { until: number; xuid: string; provenBuild?: number }>();
  private readonly byChannel = new Map<Channel, Set<WebSocket>>();
  private readonly emoteWatchers = new Map<string, Set<WebSocket>>();
  private readonly sockets = new Set<WebSocket>();
  private readonly pendingByIp = new Map<string, number>();
  private readonly ipBySocket = new Map<WebSocket, string>();
  private readonly ipSalt: string;
  private readonly uniqueUsers: UniqueUsers;
  private alarmDeadline = Infinity;
  /**
   * Per-account lookup buckets. Socket attachments carry them across hibernation; a SQL row is written only when
   * the account's last socket leaves with a spent bucket, since a row per lookup exhausts the daily write quota.
   * A shutdown that skips close handlers, such as a deploy, refills the buckets of connected accounts.
   */
  private readonly lookupBudgets = new Map<string, LookupBudget>();
  private cosmeticCatalog: Catalog = catalog;
  private readonly market: MarketplaceStore;
  private readonly profiles: ProfileStore;
  private readonly editorial: Editorial;
  private readonly marketSnapshots: MarketplaceSnapshots;
  private readonly entitlements = new Map<string, { catalog: Catalog; items: Set<string> }>();
  private readonly loginRewards: LoginRewards;
  private readonly setups: Setups;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.history = new PresenceHistory(ctx.storage.sql, env.API_CACHE, env.METRICS);
    this.market = ctx.storage.transactionSync(() => new MarketplaceStore(ctx.storage.sql,
      new Set((env.OWNER_EMAILS ?? "").split(",").map(email => email.trim().toLowerCase()).filter(Boolean))));
    // Only a real boolean opts everyone in; the string "false" is truthy.
    const publicByDefault = env.PUBLIC_PROFILES_BY_DEFAULT === true;
    this.profiles = new ProfileStore(ctx.storage, this.market, {
      owned: xuid => xuid ? this.ownedCosmeticIds(xuid) : new Set(),
      // Slot by slot, so losing one item doesn't undress the rest.
      admit: (owned, slots) => Object.assign({}, ...Object.entries(slots).map(([slot, item]) =>
        admitLoadout({ [slot]: item }, id => owned.has(id), this.cosmeticCatalog.items))) as typeof slots,
      wearable: owned => this.cosmeticCatalog.items.filter(item => item.free || owned.has(item.id)).map(item => item.id),
      wearing: xuid => this.visibleOutfit(xuid),
    }, publicByDefault);
    this.marketSnapshots = new MarketplaceSnapshots(this.market, ctx.storage.sql, env.API_CACHE, env.MARKETPLACE_SIGNING_KEY);
    this.editorial = new Editorial(ctx.storage, env.API_CACHE, this.market, revision => {
      for (const sockets of this.byXuid.values()) {
        for (const ws of sockets) send(ws, { type: "servers_changed", revision });
      }
    });
    this.mods = new ModReleases(ctx.storage.sql);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS lookup_budgets (
      xuid TEXT PRIMARY KEY, tokens REAL NOT NULL, updated_at INTEGER NOT NULL
    )`);
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS lookup_budgets_expiry ON lookup_budgets (updated_at)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS cosmetic_entitlements (xuid TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (xuid, item_id))");
    this.loginRewards = new LoginRewards(ctx.storage);
    this.setups = ctx.storage.transactionSync(() => new Setups(ctx.storage.sql, this.market));
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hub_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    ctx.storage.sql.exec("INSERT OR IGNORE INTO hub_config (key, value) VALUES ('ip_salt', ?)", crypto.randomUUID());
    this.ipSalt = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM hub_config WHERE key = 'ip_salt'").one().value;
    this.uniqueUsers = new UniqueUsers(ctx.storage.sql, this.ipSalt);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    for (const ws of ctx.getWebSockets()) {
      this.sockets.add(ws);
      const attachment = ws.deserializeAttachment() as Attachment | typeof CLOSED | null;
      // Handshaking sockets are restored too, so the alarm still closes them at their deadline.
      if (attachment && attachment.stage !== "closed" && ws.readyState === WebSocket.OPEN) {
        if ((attachment.stage === "ready" || attachment.stage === "proof") && !attachment.displayName) {
          this.close(ws, 1012, "identity refresh required");
          continue;
        }
        this.save(ws, attachment, false);
      }
    }
  }

  /** Counts unique visible accounts with a fresh authenticated socket, excluding retained presence. */
  onlineCount(): number {
    return this.onlineAccounts().length;
  }

  /** Returns the total verified accounts observed since unique-user tracking was deployed. */
  uniqueUserCount(): number {
    return this.uniqueUsers.count();
  }

  /** Returns only verified names for the authenticated administrative directory. */
  onlineNames(): string[] {
    return this.onlineAccounts().map((session) => session.displayName).sort();
  }

  /** Selects one fresh, visible authenticated session per account, without retained presence. */
  private onlineAccounts(): Ready[] {
    const now = Date.now();
    const accounts: Ready[] = [];
    for (const sockets of this.byXuid.values()) {
      for (const ws of sockets) {
        const session = this.sessions.get(ws);
        if (ws.readyState === WebSocket.OPEN && session?.stage === "ready" && session.visible
          && this.idleDeadline(ws, session) > now) {
          accounts.push(session);
          break;
        }
      }
    }
    return accounts;
  }

  /** Records the current authoritative count independently of website visitors. */
  async recordOnlineCount(): Promise<void> {
    const now = Date.now();
    this.history.record(now, this.onlineCount());
    await this.history.publish(now);
  }

  /** Applies website edits through the same account and session store as the marketplace. */
  editorialRequest(call: EditorialCall): Promise<MarketResult> {
    return this.editorial.handle(call);
  }

  /** Samples live sockets and publishes scheduled changes independently of anonymous requests. */
  async maintainEditorial(): Promise<void> {
    const now = Date.now();
    this.editorial.directory.popular.rollover(now);
    const work = [this.editorial.publish("servers"), this.editorial.publish("news")];
    for (const [ws, state] of this.sessions) {
      if (state.stage !== "ready" || !state.play || ws.readyState !== WebSocket.OPEN) continue;
      if (this.idleDeadline(ws, state) <= now || !state.visible) {
        this.save(ws, { ...state, play: undefined });
        continue;
      }
      const pending = this.creditPlay(ws, state, now);
      if (pending) work.push(pending);
    }
    const results = await Promise.allSettled(work);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  /** Stops sampling a credited socket until tomorrow, even across hibernation. */
  private creditPlay(ws: WebSocket, state: Ready, now: number): Promise<void> | undefined {
    const { popular } = this.editorial.directory, play = state.play;
    if (!play || !popular.due(play, now)) return;
    if (!this.editorial.directory.enabled(play.id)) {
      this.save(ws, { ...state, play: undefined });
      return;
    }
    return popular.credit(state.xuid, play.id, now).then(() => {
      const current = this.sessions.get(ws);
      if (ws.readyState === WebSocket.OPEN && current?.stage === "ready" && current.play === play) {
        this.save(ws, { ...current, play: { ...play, creditedDay: Math.floor(now / DAY_MS) } });
      }
    });
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 426, headers: { Upgrade: "websocket" } });
    }
    const ipHash = await this.hashIp(request.headers.get("CF-Connecting-IP") ?? "");
    // Include closing sockets until the platform drops them, independently of authentication and presence.
    // No await between checking the counters and recording the accepted socket.
    if (
      this.sockets.size >= MAX_CONNECTIONS ||
      (this.pendingByIp.get(ipHash) ?? 0) >= MAX_CONNECTIONS_PER_IP
    ) {
      this.count("admission_refused");
      return new Response(null, { status: 429, headers: { "Retry-After": String(CONNECTION_RETRY_AFTER_S) } });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
    this.sockets.add(server);
    try {
      this.save(server, { stage: "hello", deadline, ipHash });
      await this.scheduleAlarm(deadline);
    } catch {
      this.close(server, 1011, "session unavailable");
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Hashes the admission bucket with a hub-specific salt; raw addresses are never retained. */
  private async hashIp(ip: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${this.ipSalt}:${admissionIpBucket(ip)}`));
    return encodeBase64Url(new Uint8Array(digest));
  }

  /** Stores and broadcasts only a newer (version, build) identity; omitted v1 builds mean zero. */
  async recordRelease(channel: Channel, version: string, build = 0): Promise<ReleaseRecord> {
    const { record, newer } = await this.ctx.storage.transaction(async (txn) => {
      const previous = await txn.get<ReleaseRecord>(releaseKey(channel));
      if (previous && compareReleases(version, build, previous.version, previous.build) <= 0) {
        return { record: previous, newer: false };
      }
      const record: ReleaseRecord = { channel, version, build, published_at: new Date(Date.now()).toISOString() };
      await txn.put(releaseKey(channel), record);
      return { record, newer: true };
    });
    if (newer) {
      for (const ws of this.byChannel.get(channel) ?? []) send(ws, { type: "release", ...record });
    }
    return record;
  }

  /** Replaces the mod API revisions supported by the host build published on this channel. */
  recordReleasedModApis(channel: Channel, revisions: string[]): void {
    this.ctx.storage.transactionSync(() => this.mods.setReleasedApis(channel, revisions));
  }

  /** Publishes all release metadata and compatibility indexes atomically. */
  publishModRelease(release: ModRelease): boolean {
    return this.ctx.storage.transactionSync(() => this.mods.publish(release));
  }

  /** Validates official bytes and records CI approval before using the marketplace signer and durable outbox. */
  async publishOfficialModRelease(release: ModRelease): Promise<boolean> {
    const artifact = release.manifest.artifact;
    const object = await this.env.MOD_ASSETS.get(modAssetKey(artifact.sha256));
    if (!object) return false;
    if (object.size !== artifact.size || object.size > MAX_MOD_ASSET_BYTES || object.customMetadata?.sha256 !== artifact.sha256) {
      await object.body.cancel(); return false;
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
    if (hash !== artifact.sha256) return false;
    // A retry was validated when it was committed; the client may have retired one of its permissions since.
    const id = this.market.committedOfficial(release) ?? await this.commitOfficial(release, bytes);
    if (id === null) return false;
    const published = !this.market.officialSigned(id) && await this.publishMod(id);
    if (!published && !this.market.officialSigned(id)) return false;
    await this.marketSnapshots.publish("refresh");
    if (published) this.announce(id, "published");
    return true;
  }

  /** Validates a new official component's declarations and commits its approval; null when they or its metadata are refused. */
  private async commitOfficial(release: ModRelease, bytes: Uint8Array): Promise<number | null> {
    let declarations: ReturnType<typeof readComponent>;
    try { declarations = readComponent(bytes, MAX_MOD_ASSET_BYTES); } catch { return null; }
    if (declarations.version && declarations.version !== release.manifest.version) return null;
    const icon = await storeComponentIcon(this.env.MOD_FILES, declarations.icon);
    return this.ctx.storage.transactionSync(() => this.mods.matches(release)
      ? this.market.officialRelease(release, declarations.grants ?? {}, declarations.licenses, Date.now(),
        { media: icon ? [icon] : [], iconError: declarations.iconError }) : null);
  }

  /** Public original official manifests plus unshadowed legacy rows, excluding revoked bytes. */
  private officialCandidates(hash?: string): ModRelease[] {
    return [...this.mods.all(hash).filter(r => !this.market.officialManaged(r.manifest.version)), ...this.market.officialReleases(hash)]
      .filter(r => r.manifest.package === this.env.MOD_RELEASE_PACKAGE && r.manifest.host.repository === this.env.MOD_HOST_REPOSITORY
        && !this.market.officialDigestPulled(r.manifest.artifact.sha256));
  }

  /** Resolves only a newer mod compatible with the installed native commit. */
  modUpdate(query: ModUpdateQuery): ModRelease | null {
    return this.mods.update({ ...query, package: this.env.MOD_RELEASE_PACKAGE ?? "", host_repository: this.env.MOD_HOST_REPOSITORY ?? "" },
      this.officialCandidates());
  }

  /** Resolves the newest official mod compatible with a channel's report, defaulting to beta. */
  latestModRelease(channel: Channel = "beta"): ModRelease | null {
    return this.mods.latest(this.env.MOD_RELEASE_PACKAGE ?? "", this.env.MOD_HOST_REPOSITORY ?? "",
      channel, this.officialCandidates());
  }

  /** Returns the expected byte count only for an artifact belonging to a published release. */
  modAssetSize(hash: string): number | null {
    return this.officialCandidates(hash)[0]?.manifest.artifact.size ?? null;
  }

  /** Authorizes the marketplace's alternate URL for an official artifact stored once in MOD_ASSETS. */
  officialModAssetSize(hash: string): number | null {
    if (this.market.officialDigestPulled(hash)) return null;
    return this.market.officialReleases(hash)[0]?.manifest.artifact.size ?? null;
  }

  async latestRelease(channel: Channel): Promise<ReleaseRecord | null> {
    return (await this.ctx.storage.get<ReleaseRecord>(releaseKey(channel))) ?? null;
  }

  override async alarm(): Promise<void> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS);
    this.alarmDeadline = Infinity;
    const now = Date.now();
    let next = this.expireHandshakes(now);
    const setupExpiry = this.setups.expire(now);
    if (setupExpiry !== null) next = next === null ? setupExpiry : Math.min(next, setupExpiry);
    const idle = this.expireIdleSessions(now);
    if (idle !== null) next = next === null ? idle : Math.min(next, idle);
    let oldest: number | null = null;
    for (const [xuid, budget] of this.lookupBudgets) {
      if (budget.updatedAt <= now - LOOKUP_BUDGET_TTL_MS) this.lookupBudgets.delete(xuid);
      else oldest = oldest === null ? budget.updatedAt : Math.min(oldest, budget.updatedAt);
    }
    this.ctx.storage.sql.exec("DELETE FROM lookup_budgets WHERE updated_at <= ?", now - LOOKUP_BUDGET_TTL_MS);
    const stored = this.ctx.storage.sql.exec<{ oldest: number | null }>(
      "SELECT MIN(updated_at) AS oldest FROM lookup_budgets",
    ).one().oldest;
    if (stored !== null) oldest = oldest === null ? stored : Math.min(oldest, stored);
    const expiry = oldest === null ? null : oldest + LOOKUP_BUDGET_TTL_MS;
    for (const [identifier, { until }] of this.linger) {
      if (until <= now) this.linger.delete(identifier);
      else next = next === null ? until : Math.min(next, until);
    }
    if (expiry !== null) next = next === null ? expiry : Math.min(next, expiry);
    if (next !== null) await this.scheduleAlarm(next);
  }

  /** Closes sockets still handshaking at `now` past their deadline; returns the earliest remaining deadline. */
  expireHandshakes(now: number): number | null {
    let next: number | null = null;
    let expired = 0;
    for (const [ws, attachment] of this.sessions) {
      if (attachment.stage === "ready") continue;
      if (attachment.deadline <= now) {
        this.close(ws, Close.unauthorized, "handshake timeout");
        expired++;
      } else next = next === null ? attachment.deadline : Math.min(next, attachment.deadline);
    }
    this.count("authentication_failed", expired);
    return next;
  }

  /** Uses runtime heartbeat timestamps even while hibernating; older attachments retain their original age. */
  private idleDeadline(ws: WebSocket, session: Ready): number {
    const heartbeat = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return Math.max(session.lastSeen ?? session.traffic.startedAt, heartbeat) + SESSION_IDLE_TIMEOUT_MS;
  }

  /** Closes silent authenticated sockets and returns the next deadline, optionally restricted to one account. */
  private expireIdleSessions(now: number, sockets: Iterable<WebSocket> = this.sessions.keys()): number | null {
    let next: number | null = null;
    for (const ws of sockets) {
      const session = this.sessions.get(ws);
      if (session?.stage !== "ready") continue;
      const deadline = this.idleDeadline(ws, session);
      if (deadline <= now) this.close(ws, 1001, "heartbeat timeout");
      else next = next === null ? deadline : Math.min(next, deadline);
    }
    return next;
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS);
    try {
      await this.handleMessage(ws, message);
    } catch {
      this.close(ws, 1011, "session unavailable");
    }
  }

  /** Processes a frame; the entry point closes the socket if a required state update fails. */
  private async handleMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let attachment = this.sessions.get(ws);
    if (!attachment) return;
    if (message === "ping") {
      if (attachment.stage === "ready") this.save(ws, { ...attachment, lastSeen: Date.now() });
      try {
        ws.send("pong");
      } catch {
        // The peer is closing.
      }
      return;
    }
    if (typeof message !== "string") {
      if (message.byteLength > MAX_FRAME_BYTES) this.close(ws, Close.tooBig, "frame too large");
      else this.close(ws, Close.policyViolation, "text frames only");
      return;
    }
    if (exceedsFrameLimit(message)) return this.close(ws, Close.tooBig, "frame too large");
    const now = Date.now();
    const previous = attachment.traffic;
    const traffic: Traffic = now - previous.startedAt >= FLOOD_WINDOW_MS
      ? { startedAt: now, frames: 0, bytes: 0, rateLimited: previous.rateLimited }
      : { ...previous };
    traffic.frames++;
    traffic.bytes += new TextEncoder().encode(message).byteLength;
    if (traffic.frames > FLOOD_FRAME_MAX || traffic.bytes > FLOOD_BYTE_MAX) {
      this.count("overload_closed");
      return this.close(ws, Close.policyViolation, "message budget exceeded");
    }
    if (attachment.stage === "ready" && attachment.play && this.idleDeadline(ws, attachment) <= now) {
      attachment = { ...attachment, play: undefined };
    }
    attachment = attachment.stage === "ready" ? { ...attachment, traffic, lastSeen: now } : { ...attachment, traffic };
    this.save(ws, attachment);
    const decoded = decodeClientMessage(message);
    switch (decoded.kind) {
      case "unknown":
        return attachment.stage === "ready" ? undefined : this.reject(ws);
      case "malformed":
        return this.close(ws, Close.invalidPayload, "malformed message");
      case "invalid":
        if (decoded.skin && attachment.stage === "ready") return this.onProfileSkin(ws, attachment, null);
        return this.close(ws, Close.policyViolation, "invalid message");
    }
    const msg: ClientMessage = decoded.message;
    switch (attachment.stage) {
      case "hello":
        return msg.type === "hello" ? this.onHello(ws, msg, attachment.deadline, now) : this.reject(ws);
      case "verifying":
        return this.reject(ws);
      case "proof":
        return msg.type === "proof" ? this.onProof(ws, attachment, msg) : this.reject(ws);
      case "ready":
        if (msg.type === "account_link") return this.onAccountLink(ws, attachment, msg.code, now);
        if (msg.type === "mod_library_remove") {
          if (this.market.removeXboxLibrary(attachment.xuid, msg.slug, msg.sha256, msg.sent_at)) this.notifyModLibrary(attachment.xuid);
          else send(ws, { type: "mod_library", mods: this.market.libraryForXbox(attachment.xuid) });
          return;
        }
        if (msg.type === "server_play") {
          const id = attachment.visible && !msg.placed && msg.server && this.editorial.directory.enabled(msg.server) ? msg.server : null;
          if ((attachment.play?.id ?? null) === id) return;
          if (!msg.placed && attachment.visible && ws.readyState === WebSocket.OPEN) {
            const credit = this.creditPlay(ws, attachment, now);
            if (credit) this.ctx.waitUntil(credit);
          }
          this.save(ws, { ...attachment, play: id ? { id, since: now } : undefined });
          return;
        }
        if (msg.type === "visibility") return this.onVisibility(ws, attachment, msg.visible);
        if (msg.type === "lookup") return this.onLookup(ws, attachment, msg, now);
        if (msg.type === "loadout") return this.onLoadout(ws, attachment, msg);
        if (msg.type === "profile_skin") return this.onProfileSkin(ws, attachment, msg);
        if (msg.type === "emote_state") return this.onEmoteState(ws, attachment, msg, now);
        if (msg.type === "setup_save" || msg.type === "setup_delete" || msg.type === "setup_list") {
          return this.onSetup(ws, attachment, msg, now);
        }
        return this.close(ws, Close.policyViolation, "already authenticated");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS);
    this.sockets.delete(ws);
    try {
      this.forget(ws);
    } finally {
      try { ws.close(code, reason); } catch { /* Already closed, or a reserved close code. */ }
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS);
    this.sockets.delete(ws);
    this.forget(ws);
  }

  private async onHello(ws: WebSocket, hello: Hello, deadline: number, now: number): Promise<void> {
    this.save(ws, { stage: "verifying", deadline });
    let identity;
    try {
      identity = await issuerKeys(this.env.ISSUER).verify(hello.token, now);
    } catch (err) {
      if (!(err instanceof IssuerUnavailable)) throw err;
      return this.close(ws, 1011, "issuer unavailable");
    }
    if (!this.sessions.has(ws)) return;
    if (!identity) return this.reject(ws);
    if (deadline <= Date.now()) {
      this.count("authentication_failed");
      return this.close(ws, Close.unauthorized, "handshake timeout");
    }
    const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    this.save(ws, {
      stage: "proof",
      deadline,
      nonce,
      xuid: identity.xuid,
      displayName: identity.displayName,
      cpk: identity.cpk,
      clientVersion: hello.client_version,
      clientBuild: hello.client_build,
      channel: hello.channel,
      visible: hello.visible,
    });
    send(ws, { type: "challenge", nonce });
  }

  private async onProof(ws: WebSocket, pending: Extract<Attachment, { stage: "proof" }>, proof: Proof) {
    this.save(ws, { stage: "verifying", deadline: pending.deadline });
    const valid = await verifyProof(pending.cpk, pending.nonce, proof.signature);
    if (!this.sessions.has(ws)) return;
    if (!valid) return this.reject(ws);
    const provenBuild = await this.provenBuild(pending, proof.release_proof);
    const { xuid, displayName, channel, visible } = pending;
    const uuid = await identityUuid(xuid);
    const userDigest = await this.uniqueUsers.digest(xuid);
    await this.scheduleAlarm(Date.now() + SESSION_IDLE_TIMEOUT_MS);
    // Read before indexing so a concurrent recordRelease reaches this socket exactly once, via one path or the other.
    const latest = await this.latestRelease(channel);
    if (!this.sessions.has(ws)) return;
    // The alarm skips sockets it can't see as handshaking, so a proof that outlived its deadline is refused here.
    const now = Date.now();
    if (pending.deadline <= now) {
      this.count("authentication_failed");
      return this.close(ws, Close.unauthorized, "handshake timeout");
    }
    this.expireIdleSessions(now, this.byXuid.get(xuid) ?? []);
    if ((this.byXuid.get(xuid)?.size ?? 0) >= MAX_CONNECTIONS_PER_XUID) {
      this.count("admission_refused");
      return this.close(ws, Close.stayAway, `retry_after=${CONNECTION_RETRY_AFTER_S}`);
    }
    if (!visible) {
      this.linger.delete(xuid);
      this.linger.delete(uuid);
    }
    const latestOutfit = [...(this.byXuid.get(xuid) ?? [])].map((socket) => this.sessions.get(socket))
      .filter((session): session is Ready => session?.stage === "ready")
      .sort((a, b) => (b.loadout?.revision ?? -1) - (a.loadout?.revision ?? -1))[0];
    const { loadout, profileLoadout } = latestOutfit ?? {};
    this.uniqueUsers.record(userDigest);
    this.save(ws, { stage: "ready", xuid, displayName, uuid, channel, visible, loadout, profileLoadout, lastSeen: now, provenBuild });
    this.count(provenBuild === undefined ? "release_unproven" : "release_proven");
    this.claimLoginRewards(xuid, now, ws);
    this.market.nameContributor(xuid, displayName);
    this.setups.rename(xuid, displayName);
    // The newest signed name reaches every socket of the account, so an older one can't publish under the previous name.
    for (const peer of this.byXuid.get(xuid) ?? []) {
      const session = this.sessions.get(peer);
      if (session?.stage === "ready" && session.displayName !== displayName) this.save(peer, { ...session, displayName });
    }
    const modLibrary = this.market.libraryForXbox(xuid);
    send(ws, { type: "welcome", xuid, loadout_revision: loadout?.revision ?? 0, owned_cosmetics: this.ownedCosmetics(xuid),
      ...(modLibrary.length ? { mod_library: modLibrary } : {}), ...SERVER_PARAMETERS });

    if (latest && compareReleases(latest.version, latest.build, pending.clientVersion, pending.clientBuild) > 0) {
      send(ws, { type: "release", ...latest });
    }
  }

  /** Syncs a visible socket's own skin. Invalid content is recoverable, including an oversized base64 field. */
  private async onProfileSkin(ws: WebSocket, state: Ready, msg: Extract<ClientMessage, { type: "profile_skin" }> | null): Promise<void> {
    if (!state.visible) return;
    const target = this.profiles.skinTarget(state.xuid);
    if (!target) return;
    const bytes = msg && await clientSkin(msg.png_base64);
    if (!bytes) return send(ws, { type: "error", code: "invalid_skin" });
    const hash = await sha256(bytes);
    const visible = () => {
      const current = this.sessions.get(ws);
      return ws.readyState === WebSocket.OPEN && current?.stage === "ready" && current.xuid === state.xuid && current.visible;
    };
    await this.profiles.syncSkin(target.id, state.xuid, hash, msg.slim, Date.now(), { socket: ws, visible }, async () => {
      try {
        await this.env.MOD_FILES.put(`skins/${hash}`, bytes, { httpMetadata: { contentType: "image/png" } });
      } catch {
        return false;
      }
      return true;
    });
  }

  /** Uses only the signed game identity for setup changes and the private list returned on success. */
  private onSetup(ws: WebSocket, state: Ready, message: Extract<ClientMessage, { type: "setup_save" | "setup_delete" | "setup_list" }>, now: number): void {
    const { xuid, displayName } = state;
    const reply = { type: "setup_result", id: message.id } as const;
    const refuse = (error: SetupError) => send(ws, { ...reply, ok: false, error });
    let saved: string | undefined;
    if (message.type === "setup_save") {
      const document = admitSetup(message.document);
      if (!document) return refuse("invalid");
      if (document.cosmetics) {
        const worn = this.ownedLoadout(xuid, document.cosmetics);
        if (!worn) return refuse(admitLoadout(document.cosmetics, () => true, this.cosmeticCatalog.items) ? "unowned" : "invalid");
        if (Object.keys(worn).length) document.cosmetics = worn as Record<string, string>;
        else delete document.cosmetics;
      }
      const result = this.ctx.storage.transactionSync(() => this.setups.save(xuid, displayName, document, now, message.setup_id));
      if ("error" in result) return refuse(result.error);
      saved = result.saved;
    } else if (message.type === "setup_delete") {
      const error = this.ctx.storage.transactionSync(() => this.setups.remove(xuid, message.setup_id));
      if (error) return refuse(error);
      this.expireSetupsAfter(now);
    }
    send(ws, { ...reply, ok: true, saved, setups: this.setups.byXuid(xuid) });
  }

  /** A published setup by its public id, with the current catalog names of its cosmetics. */
  async setup(id: string): Promise<PublicSetup | null> {
    const setup = this.setups.find(id);
    if (!setup?.document.cosmetics) return setup;
    const { items } = await loadCatalog(this.env.COSMETIC_ASSETS);
    const worn = new Set(Object.values(setup.document.cosmetics));
    return { ...setup, cosmetic_names: Object.fromEntries(items.filter((item) => worn.has(item.id)).map((item) => [item.id, item.display_name])) };
  }

  /** The setups published under one opaque owner id. */
  ownerSetups(owner: string): SetupSummary[] { return this.setups.byOwner(owner); }

  /** Answers one setup report or staff request. */
  setupRequest(call: SetupCall): MarketResult {
    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => handleSetup(this.setups, call, now));
    // Resolving a report or lifting a block can leave a publisher's record unused.
    if (result.status === 200 && (call.op === "resolve" || call.op === "hide")) this.expireSetupsAfter(now);
    return result;
  }

  /** Makes sure an alarm drops the publisher records left unused at `now` once their write window ends. */
  private expireSetupsAfter(now: number): void {
    this.ctx.waitUntil(this.scheduleAlarm(now + SETUP_WRITE_WINDOW_MS));
  }

  /** The build number a release proof vouches for, or undefined without a valid one. Never fails the sign-in. */
  private async provenBuild(pending: Extract<Attachment, { stage: "proof" }>, proof?: string): Promise<number | undefined> {
    const { clientBuild, nonce } = pending;
    if (!this.env.RELEASE_PROOF_KEY || clientBuild === undefined || proof === undefined) return undefined;
    return await verifyReleaseProof(this.env.RELEASE_PROOF_KEY, clientBuild, nonce, proof) ? clientBuild : undefined;
  }

  /**
   * Whether a visible player runs a build that did not prove it came from release CI, or one too old to trust.
   * One such visible connection is enough, so an official client running alongside cannot vouch for a modified one.
   */
  private unverified(xuid: string): boolean {
    const oldest = this.env.RELEASE_PROOF_KEY ? this.env.RELEASE_PROOF_MIN_BUILD : 0;
    if (!oldest) return false;
    const connected = [...(this.byXuid.get(xuid) ?? [])].map((ws) => this.sessions.get(ws))
      .filter((state): state is Ready => state?.stage === "ready" && state.visible);
    return (connected.length ? connected : [this.linger.get(xuid)]).some((state) => (state?.provenBuild ?? 0) < oldest);
  }

  /** Changes this socket's visibility and immediately clears any retained presence on opt-out. */
  private onVisibility(ws: WebSocket, state: Ready, visible: boolean): void {
    if (!visible) {
      this.linger.delete(state.xuid);
      this.linger.delete(state.uuid);
    }
    if (state.visible !== visible) {
      const next = { ...state, visible, play: undefined, emote: visible ? state.emote : undefined };
      this.save(ws, next);
      if (visible && state.privateLoadoutSource && state.loadout) this.shareLoadout(ws, next, state.loadout);
      this.profiles.recordOutfit(state.xuid);
      if (!visible && state.emote) this.broadcastEmote(next, Date.now());
      // Hiding withdraws from peers who could see the player until now, so it is sent as the visible state.
      if (state.loadout) this.broadcastLoadout(visible ? next : state);
    }
  }

  /** Refuses only catalog emotes that are restricted and not owned; identifiers outside the catalog pass through. */
  private mayPlay(xuid: string, id: string): boolean {
    const emote = this.cosmeticCatalog.emotes.find(item => item.id === id);
    return !emote || emote.free || this.ownedCosmeticIds(xuid).has(id);
  }

  /** Replaces bounded nearby subscriptions and publishes only the authenticated account's emote. */
  private onEmoteState(ws: WebSocket, state: Ready, message: EmoteState, now: number): void {
    const watching = message.xuids === undefined && message.uuids === undefined
      ? state.watching ?? [] : [...new Set([...(message.xuids ?? []), ...(message.uuids ?? [])])];
    const previous = new Set(state.watching ?? []);
    const emote = state.visible && message.emote_id !== null && this.mayPlay(state.xuid, message.emote_id)
      ? { id: message.emote_id, elapsed: message.elapsed_ms, updated: now } : undefined;
    const next = { ...state, watching, emote };
    this.save(ws, next);
    // A newly visible player can already be dancing when its watcher arrives.
    const sources = new Set<WebSocket>();
    for (const id of watching) {
      if (previous.has(id)) continue;
      for (const source of this.byXuid.get(id) ?? this.byUuid.get(id) ?? []) sources.add(source);
    }
    const replayedLoadouts = new Set<string>();
    for (const source of sources) {
      const sender = this.sessions.get(source);
      if (source !== ws && sender?.stage === "ready" && sender.visible && this.watches(sender, next)) {
        if (sender.emote) {
          const current = this.emoteMessage(sender, now);
          if (current.emote_id !== null) send(ws, current);
        }
        if (sender.loadout && !replayedLoadouts.has(sender.xuid)) {
          send(ws, this.loadoutMessage(sender, next));
          replayedLoadouts.add(sender.xuid);
        }
      }
    }
    if (state.emote) {
      const departed = (state.watching ?? []).filter((id) => !watching.includes(id));
      this.broadcastEmote({ ...state, watching: departed, emote: undefined }, now);
    }
    if (state.loadout && (state.watching ?? []).join() !== watching.join()) this.broadcastLoadout(state);
    if (emote || state.emote) this.broadcastEmote(next, now);
  }

  /** Sends an account's live state once to each subscribed connection, across both identity namespaces. */
  private broadcastEmote(state: Ready, now: number): void {
    const recipients = new Set([
      ...(this.emoteWatchers.get(state.xuid) ?? []), ...(this.emoteWatchers.get(state.uuid) ?? []),
    ]);
    const message = this.emoteMessage(state, now);
    for (const recipient of recipients) {
      const receiver = this.sessions.get(recipient);
      if (receiver?.stage === "ready" && receiver.xuid !== state.xuid && this.watches(state, receiver)) {
        send(recipient, message.emote_id === null ? this.remainingEmote(state, receiver, now) : message);
      }
    }
  }

  /** Re-announces the newest live source still nearby to this peer before stopping an account's emote. */
  private remainingEmote(state: Ready, peer: Ready, now: number): Extract<ServerMessage, { type: "emote" }> {
    let message = this.emoteMessage({ ...state, emote: undefined }, now);
    let updated = -Infinity;
    for (const source of this.byXuid.get(state.xuid) ?? []) {
      const sender = this.sessions.get(source);
      if (source.readyState !== WebSocket.OPEN || sender?.stage !== "ready" || !sender.visible || !sender.emote ||
          !this.watches(sender, peer) || sender.emote.updated < updated) continue;
      const current = this.emoteMessage(sender, now);
      if (current.emote_id === null) continue;
      message = current;
      updated = sender.emote.updated;
    }
    return message;
  }

  /** Requires both clients to report each other nearby, without collecting a server address. */
  private watches(sender: Ready, peer: Ready): boolean {
    return sender.watching?.some((id) => id === peer.xuid || id === peer.uuid) ?? false;
  }

  /** Computes a remaining lease, so hibernation and late subscriptions never restart an expired dance. */
  private emoteMessage(state: Ready, now: number): Extract<ServerMessage, { type: "emote" }> {
    const age = state.emote ? Math.max(0, now - state.emote.updated) : EMOTE_TTL_MS;
    const active = state.visible && age < EMOTE_TTL_MS ? state.emote : undefined;
    return { type: "emote", xuid: state.xuid, uuid: state.uuid, emote_id: active?.id ?? null,
      elapsed_ms: active ? Math.min(0xffffffff, active.elapsed + age) : 0,
      valid_for_ms: active ? EMOTE_TTL_MS - age : 0 };
  }

  /**
   * Answers one marketplace request. Completed approvals are signed when a signing key is configured, and players
   * whose library changed get it pushed to every live client.
   */
  async marketplace(call: MarketCall): Promise<MarketResult> {
    // Load before mutating so no socket can replay a revoked grant between commit and cache invalidation.
    if (this.byXuid.size && ["contributor", "partner", "role", "signin", "unlink"].includes(call.op)) {
      this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS);
    }
    if (call.op === "contributor" || call.op === "partner") {
      const gamertag = this.market.gamertagToFind(call, call.op, call.body, Date.now());
      if (gamertag) call = { ...call, player: this.connectedPlayer(ready => sameGamertag(ready.displayName, gamertag)) ?? await findPlayer(gamertag) };
    }
    const result = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const handled = handle(this.market, call, now);
      if (call.op === "unlink" && handled.cosmetics) {
        const session = this.market.session(call, now);
        if (session) this.profiles.clearOutfit(session.account.id);
      }
      return handled;
    });
    if (call.op === "audit" && result.status === 200) {
      result.body = this.setups.visibleAudit(call, this.editorial.visibleAudit(call, result.body, Date.now()), Date.now());
    }
    if (call.op === "roles" && result.status === 200) await this.nameContributors(result.body as RoleRow[]);
    if ((call.op === "me" || call.op === "username") && result.status === 200) {
      const account = (result.body as { account: { xbox: { xuid: string } | null } | null }).account;
      (result.body as { game_online: boolean }).game_online = !!account?.xbox && [...(this.byXuid.get(account.xbox.xuid) ?? [])]
        .some((ws) => this.sessions.get(ws)?.stage === "ready");
    }
    if (result.cosmetics && this.byXuid.has(result.cosmetics)) this.refreshOwnership(result.cosmetics);
    if (result.approved !== undefined) {
      const published = await this.publishMod(result.approved);
      if (!published) return { status: 503, body: { error: "Publication is pending. The release remains private; retry after configuration or storage recovers." } };
      // Return the committed view, including status and signature, rather than the pre-signing candidate.
      if (call.op === "decide") result.body = this.market.version(call, result.approved, Date.now()).body;
    }
    for (const xuid of new Set(result.notify ?? [])) {
      this.notifyModLibrary(xuid);
    }
    if (result.status === 200 && ["submit", "decide", "pull", "hide", "suspend", "username"].includes(call.op)) {
      const reason = call.op === "pull" ? "pull" : result.approved !== undefined ? "refresh" : "edit";
      try { await this.marketSnapshots.publish(reason); }
      catch { return { status: 503, body: { error: "Saved. Publication is pending and will retry automatically." } }; }
      if (result.approved !== undefined) this.announce(result.approved, "published");
      else if (call.op === "pull") this.announce(call.id, "pulled");
    }
    return { status: result.status, body: result.body };
  }

  /** A connected player's signed identity, which is fresher than any public lookup. */
  private connectedPlayer(matches: (session: Ready) => boolean): XboxPlayer | null {
    for (const session of this.sessions.values()) {
      if (session.stage === "ready" && matches(session)) return { xuid: session.xuid, gamertag: session.displayName };
    }
    return null;
  }

  /** Fills in and remembers the missing Xbox membership names; a failed lookup leaves the name empty. */
  private async nameContributors(rows: RoleRow[]): Promise<void> {
    await Promise.all(rows.filter(row => row.xuid && !row.gamertag).slice(0, 10).map(async (row) => {
      const xuid = row.xuid!;
      row.gamertag = this.connectedPlayer(ready => ready.xuid === xuid)?.gamertag ?? await gamertagOf(xuid);
      if (row.gamertag) this.market.nameContributor(xuid, row.gamertag, true);
    }));
  }

  /** Links only the authenticated socket's signed XUID/name, with ten attempts per connection across hibernation. */
  private async onAccountLink(ws: WebSocket, state: Ready, code: string, now: number): Promise<void> {
    const attempts = (state.linkAttempts ?? 0) + 1;
    this.save(ws, { ...state, linkAttempts: attempts });
    if (attempts > 10) {
      send(ws, { type: "account_link_result", ok: false, error: "rate_limited" });
      return;
    }
    const hash = await sha256Base64Url(normalizeLinkCode(code));
    const result = this.ctx.storage.transactionSync(() => {
      const linked = this.market.linkXbox(hash, state.xuid, state.displayName, now);
      if (linked.ok) this.profiles.recordOutfit(state.xuid, true);
      return linked;
    });
    send(ws, { type: "account_link_result", ...result });
    if (result.ok) {
      this.notifyModLibrary(state.xuid);
      this.refreshOwnership(state.xuid);
    }
  }

  /** Broadcasts one account's current selections to its own authenticated clients only. */
  private notifyModLibrary(xuid: string): void {
    const mods = this.market.libraryForXbox(xuid);
    for (const ws of this.byXuid.get(xuid) ?? []) if (this.sessions.get(ws)?.stage === "ready") send(ws, { type: "mod_library", mods });
  }

  /** Confirm stored artifacts, sign, then recheck live database gates before exposing anything. */
  private async publishMod(id: number): Promise<boolean> {
    this.market.publicationAttempt(id, Date.now());
    const key = this.env.MARKETPLACE_SIGNING_KEY;
    const candidate = key ? this.market.publicationReady(id) : null;
    if (!key || !candidate) return false;
    try {
      if (this.market.isOfficialVersion(id)) {
        const object = await this.env.MOD_ASSETS.head(modAssetKey(candidate.sha256));
        if (!object || object.size !== candidate.bytes || object.customMetadata?.sha256 !== candidate.sha256) return false;
      } else {
        for (const objectKey of [`mods/${candidate.sha256}`, ...candidate.media.map(m => `media/${m.sha256}`)]) {
          if (!await this.env.MOD_FILES.head(objectKey)) return false;
        }
      }
      const signature = await signText(key, candidate.statement);
      return this.market.publish(id, candidate.statement, signature, Date.now());
    } catch {
      // Pending publications survive in SQLite. Cron retries; unsigned bytes never become public.
      return false;
    }
  }

  /** Recover committed decisions and renew signed revocations even on an idle marketplace. */
  async recoverModPublications(): Promise<void> {
    const published: number[] = [];
    for (const id of this.market.pendingPublications(Date.now())) if (await this.publishMod(id)) published.push(id);
    await this.marketSnapshots.publish("refresh");
    for (const id of published) this.announce(id, "published");
  }

  /** Tells Discord about a version just published or pulled. Sent once; a failed post is simply missed. */
  private announce(id: number, event: "published" | "pulled"): void {
    const { MARKETPLACE_DISCORD_WEBHOOK: webhook, MARKETPLACE_ORIGIN: site, MOD_DOWNLOAD_BASE_URL: api } = this.env;
    const announcement = webhook && site ? this.market.announcement(id, event) : null;
    if (announcement) this.ctx.waitUntil(postAnnouncement(webhook!, announcementMessage(announcement, site!, api)));
  }

  /** Reads paid ownership from the durable database, including after hibernation. */
  private ownedCosmetics(xuid: string): string[] {
    return [...this.ownedCosmeticIds(xuid)];
  }

  /** Caches grants only while an account has connected sockets; administrative changes invalidate them. */
  private ownedCosmeticIds(xuid: string): Set<string> {
    const cached = this.entitlements.get(xuid);
    if (cached?.catalog === this.cosmeticCatalog) return cached.items;
    const items = new Set(this.ctx.storage.sql.exec<{ item_id: string }>(
      "SELECT item_id FROM cosmetic_entitlements WHERE xuid = ? ORDER BY item_id", xuid,
    ).toArray().map((row) => row.item_id));
    const tags = this.market.collections(xuid);
    if (tags.length) for (const item of [...this.cosmeticCatalog.items, ...this.cosmeticCatalog.emotes]) {
      if (!item.free && item.tags?.some(tag => tags.includes(tag))) items.add(item.id);
    }
    if (this.byXuid.has(xuid)) this.entitlements.set(xuid, { catalog: this.cosmeticCatalog, items });
    return items;
  }

  /** Activates a published restricted item once, also including fresh accounts already connected at activation. */
  async startLoginReward(itemId: string): Promise<LoginReward | null> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS, Date.now(), true);
    if (!this.cosmeticCatalog.items.some((item) => item.id === itemId && !item.free)) return null;
    const now = Date.now();
    const reward = this.loginRewards.start(itemId, now);
    for (const [xuid, sockets] of this.byXuid) {
      if ([...sockets].some((ws) => {
        const session = this.sessions.get(ws);
        return ws.readyState === WebSocket.OPEN && session?.stage === "ready" && this.idleDeadline(ws, session) > now;
      })) this.claimLoginRewards(xuid, now);
    }
    return reward;
  }

  /** Refreshes accounts that lost their last direct grant when a reward stopped. */
  async stopLoginReward(itemId: string): Promise<{ item_id: string; revoked_accounts: number } | null> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS, Date.now(), true);
    if (!this.cosmeticCatalog.items.some((item) => item.id === itemId && !item.free)) return null;
    const revoked = this.loginRewards.stop(itemId);
    for (const xuid of revoked) if (this.byXuid.has(xuid)) this.refreshOwnership(xuid, true);
    return { item_id: itemId, revoked_accounts: revoked.length };
  }

  /** Grants once within the server-time window and informs existing sockets without preceding a new socket's welcome. */
  private claimLoginRewards(xuid: string, now: number, welcoming?: WebSocket): void {
    const changed = this.ctx.storage.transactionSync(() => this.loginRewards.claim(xuid, now));
    if (!changed) return;
    this.entitlements.delete(xuid);
    const owned = this.ownedCosmetics(xuid);
    for (const ws of this.byXuid.get(xuid) ?? []) {
      if (ws !== welcoming) send(ws, { type: "cosmetic_ownership", owned_cosmetics: owned });
    }
  }

  /** Applies a validated administrative grant or revocation atomically and updates connected accounts. */
  async setCosmeticEntitlements(xuid: string, ids: string[], owned: boolean): Promise<string[] | null> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS, Date.now(), true);
    if (!/^[0-9]{1,20}$/.test(xuid) || ids.length < 1 || ids.length > 256
      || ids.some((id) => !this.cosmeticCatalog.items.some((item) => item.id === id && !item.free))) return null;
    this.ctx.storage.transactionSync(() => {
      for (const id of new Set(ids)) {
        if (owned) this.ctx.storage.sql.exec("INSERT OR IGNORE INTO cosmetic_entitlement_sources VALUES (?, ?, 'manual', '', ?)", xuid, id, Date.now());
        else this.ctx.storage.sql.exec(`DELETE FROM cosmetic_entitlement_sources WHERE xuid = ? AND item_id = ?
          AND source_kind IN ('manual', 'legacy', 'login_reward')`, xuid, id);
      }
    });
    return this.refreshOwnership(xuid, true);
  }

  /** Migrate a complete direct grant atomically. The publisher cannot assign marketplace staff. */
  async importContributor(xuid: string): Promise<{ linked: boolean; founder: boolean } | null> {
    if (!/^[0-9]{1,20}$/.test(xuid)) return null;
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS, Date.now(), true);
    const collection = this.cosmeticCatalog.items.filter(item => !item.free && item.tags.includes("contributor"));
    if (!collection.length) return null;
    const linked = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const direct = new Set(sql.exec<{ item_id: string }>(`SELECT item_id FROM cosmetic_entitlement_sources
        WHERE xuid = ? AND source_kind IN ('manual', 'legacy')`, xuid)
        .toArray().map(row => row.item_id));
      if (!collection.every(item => direct.has(item.id))) return null;
      for (const item of collection) sql.exec(`DELETE FROM cosmetic_entitlement_sources
        WHERE xuid = ? AND item_id = ? AND source_kind IN ('manual', 'legacy')`, xuid, item.id);
      return this.market.importContributor(xuid, Date.now());
    });
    if (linked === null) return null;
    this.refreshOwnership(xuid);
    return { linked, founder: this.market.collections(xuid).includes("founder") };
  }

  /** Refresh connected sockets after a grant, link or role change, including any visible loadout. */
  private refreshOwnership(xuid: string, force = false): string[] {
    const previous = this.entitlements.get(xuid)?.items;
    this.entitlements.delete(xuid);
    const items = this.ownedCosmetics(xuid);
    if (!force && previous?.size === items.length && items.every(id => previous.has(id))) return items;
    const now = Date.now();
    const stopped: Ready[] = [];
    for (const ws of this.byXuid.get(xuid) ?? []) {
      const state = this.sessions.get(ws);
      if (state?.stage !== "ready") continue;
      send(ws, { type: "cosmetic_ownership", owned_cosmetics: items });
      if (state.emote && !this.mayPlay(xuid, state.emote.id)) {
        const next = { ...state, emote: undefined };
        this.save(ws, next);
        stopped.push(next);
      }
    }
    // A stop falls back to the account's other sockets, so every revoked emote must be cleared first.
    for (const state of stopped) this.broadcastEmote(state, now);
    for (const ws of this.byXuid.get(xuid) ?? []) {
      const current = this.sessions.get(ws);
      if (current?.stage === "ready") this.broadcastLoadout(current);
    }
    return items;
  }

  /** Validates ownership atomically before replacing every socket's account snapshot. */
  private onLoadout(ws: WebSocket, state: Ready, message: LoadoutState): void {
    if ([...(this.byXuid.get(state.xuid) ?? [])].some((source) => {
      const current = this.sessions.get(source);
      return current?.stage === "ready" && (current.loadout?.revision ?? -1) >= message.revision;
    })) return;
    const slots = this.ownedLoadout(state.xuid, message.slots);
    if (slots === null) { send(ws, { type: "error", code: "invalid_loadout" }); return; }
    this.shareLoadout(ws, state, { type: "loadout", revision: message.revision, slots });
    if (state.visible) this.profiles.recordOutfit(state.xuid);
    this.broadcastLoadout(state);
  }

  /** Syncs the game loadout across sockets. A hidden update can reach the profile only when its source becomes visible. */
  private shareLoadout(ws: WebSocket, state: Ready, loadout: LoadoutState): void {
    for (const source of this.byXuid.get(state.xuid) ?? []) {
      const current = this.sessions.get(source);
      if (current?.stage === "ready") this.save(source, {
        ...current, loadout,
        profileLoadout: state.visible ? loadout : current.profileLoadout,
        privateLoadoutSource: !state.visible && source === ws,
      });
    }
  }

  /** Returns the last publicly eligible outfit while the account has a visible connection. */
  private visibleOutfit(xuid: string): Record<string, string | null> | null {
    for (const ws of this.byXuid.get(xuid) ?? []) {
      const session = this.sessions.get(ws);
      if (session?.stage === "ready" && session.visible && session.profileLoadout) return session.profileLoadout.slots;
    }
    return null;
  }

  /** Checks the live public page before the Worker streams a skin. */
  skinPublic(hash: string): boolean { return this.profiles.skinPublic(hash); }

  /** Checks the editor's session and current digest without loading the cosmetics catalog. */
  ownsSkin(caller: Caller, hash: string): boolean { return this.profiles.ownsSkin(caller, hash, Date.now()); }

  /** Answers one profile request against the current catalog. */
  async profile(call: ProfileCall): Promise<ProfileResult> {
    this.cosmeticCatalog = await loadCatalog(this.env.COSMETIC_ASSETS);
    const answer = () => handleProfile(this.profiles, call, Date.now());
    const { renamed, ...result } = call.op === "read" ? answer() : this.ctx.storage.transactionSync(answer);
    // The new name is saved and its snapshots are queued, so a failed publication waits for cron instead of failing the rename.
    if (renamed) await this.marketSnapshots.publish("edit").catch(() => {});
    return result;
  }

  /** Rechecks grants for new state and replay so a revoked grant cannot survive hibernation. */
  private ownedLoadout(xuid: string, slots: Record<string, string | null>): Record<string, string | null> | null {
    return admitLoadout(slots, (id) => this.ownedCosmeticIds(xuid).has(id), this.cosmeticCatalog.items);
  }

  /**
   * Recomputes the newest session snapshot for each watcher near one of the account's visible sockets. `state` is the
   * session before the change, so peers it leaves behind are told; a hidden session announces nothing by itself.
   */
  private broadcastLoadout(state: Ready): void {
    const visible = [state, ...[...(this.byXuid.get(state.xuid) ?? [])].map((ws) => this.sessions.get(ws))]
      .filter((sender): sender is Ready => sender?.stage === "ready" && sender.visible);
    if (!visible.length) return;
    const recipients = new Set([
      ...(this.emoteWatchers.get(state.xuid) ?? []), ...(this.emoteWatchers.get(state.uuid) ?? []),
    ]);
    for (const recipient of recipients) {
      const receiver = this.sessions.get(recipient);
      if (receiver?.stage === "ready" && receiver.xuid !== state.xuid && visible.some((sender) => this.watches(sender, receiver))) {
        send(recipient, this.loadoutMessage(state, receiver));
      }
    }
  }

  /** Session loadouts survive hibernation and have no emote-style expiration. */
  private loadoutMessage(state: Ready, peer: Ready): Extract<ServerMessage, { type: "loadout" }> {
    let loadout = state.loadout;
    let nearby = false;
    for (const source of this.byXuid.get(state.xuid) ?? []) {
      const sender = this.sessions.get(source);
      if (source.readyState !== WebSocket.OPEN || sender?.stage !== "ready") continue;
      if (sender.loadout && sender.loadout.revision >= (loadout?.revision ?? -1)) loadout = sender.loadout;
      nearby ||= sender.visible && this.watches(sender, peer);
    }
    return { type: "loadout", xuid: state.xuid, uuid: state.uuid, revision: loadout?.revision ?? 0, slots: nearby && loadout ? this.ownedLoadout(state.xuid, loadout.slots) ?? {} : {} };
  }

  /** Charges unique identifiers from both arrays to the account's durable token bucket before answering. */
  private onLookup(ws: WebSocket, state: Ready, lookup: Lookup, now: number): void {
    this.count("lookup");
    const xuids = [...new Set(lookup.xuids)];
    const uuids = [...new Set(lookup.uuids)];
    const cost = xuids.length + uuids.length;
    if (cost === 0) {
      send(ws, { type: "lookup_result", id: lookup.id, cinnabar: [], ...(lookup.uuids !== undefined ? { cinnabar_uuids: [] } : {}) });
      return;
    }
    const tokens = this.lookupTokens(state.xuid, now);
    const admitted = tokens >= cost;
    const lookupBudget = { tokens: admitted ? tokens - cost : tokens, updatedAt: now };
    this.lookupBudgets.set(state.xuid, lookupBudget);
    this.ctx.waitUntil(this.scheduleAlarm(now + LOOKUP_BUDGET_TTL_MS));
    // Every socket of the account carries the latest bucket, so closing any one of them keeps it.
    for (const peer of this.byXuid.get(state.xuid) ?? []) {
      const session = this.sessions.get(peer);
      if (peer !== ws && session?.stage === "ready") this.save(peer, { ...session, lookupBudget });
    }
    if (admitted) this.save(ws, { ...state, lookupBudget });
    if (!admitted) {
      const traffic = { ...state.traffic, rateLimited: state.traffic.rateLimited + 1 };
      this.save(ws, { ...state, lookupBudget, traffic });
      send(ws, { type: "error", code: "rate_limited", id: lookup.id });
      if (traffic.rateLimited >= RATE_LIMITED_REPLY_MAX) {
        this.count("overload_closed");
        this.close(ws, Close.policyViolation, "repeated rate limiting");
      }
      return;
    }
    const cinnabar = xuids.filter((xuid) => this.visibleXuid(xuid, now) !== null);
    const byUuid = uuids.flatMap((id) => {
      const xuid = this.visibleXuid(id, now);
      return xuid === null ? [] : [{ id, xuid }];
    });
    const matches = [...cinnabar.map((xuid) => ({ id: xuid, xuid })), ...byUuid];
    const partners = matches.filter(({ xuid }) => this.market.isPartner(xuid)).map(({ id }) => id);
    const contributors = matches.filter(({ xuid }) => this.market.isContributor(xuid)).map(({ id }) => id);
    const unverified = matches.filter(({ xuid }) => this.unverified(xuid)).map(({ id }) => id);
    // Only players this result already reports, so a missing profile says nothing about anyone else.
    const profiles = matches.flatMap(({ id, xuid }) => {
      const handle = this.profiles.listedHandle(xuid);
      return handle ? [{ id, handle }] : [];
    });
    send(ws, {
      type: "lookup_result", id: lookup.id, cinnabar,
      ...(lookup.uuids !== undefined ? { cinnabar_uuids: byUuid.map(({ id }) => id) } : {}),
      ...(contributors.length ? { contributors } : {}),
      ...(partners.length ? { partners } : {}),
      ...(unverified.length ? { unverified } : {}),
      ...(profiles.length ? { profiles } : {}),
    });
  }

  /** Emits one point per counter per invocation; callers aggregate loops, and analytics failures are dropped. */
  private count(event: "admission_refused" | "authentication_failed" | "overload_closed" | "lookup"
    | "release_proven" | "release_unproven", value = 1): void {
    count(this.env.METRICS, event, value);
  }

  /** Keeps the earliest alarm so handshake deadlines and budget expiry share one timer. */
  private async scheduleAlarm(deadline: number): Promise<void> {
    if (deadline >= this.alarmDeadline) return;
    this.alarmDeadline = deadline;
    try {
      const current = await this.ctx.storage.getAlarm();
      if (current !== null) this.alarmDeadline = Math.min(this.alarmDeadline, current);
      if (current === null || this.alarmDeadline < current) await this.ctx.storage.setAlarm(this.alarmDeadline);
    } catch (error) {
      this.alarmDeadline = Infinity;
      throw error;
    }
  }

  /** Resolves a lookup identifier to its XUID only while it has active or retained visible presence. */
  private visibleXuid(identifier: string, now: number): string | null {
    for (const ws of this.byXuid.get(identifier) ?? this.byUuid.get(identifier) ?? []) {
      const state = this.sessions.get(ws);
      if (state?.stage === "ready" && state.visible) return state.xuid;
    }
    const retained = this.linger.get(identifier);
    if (retained && retained.until > now) return retained.xuid;
    this.linger.delete(identifier);
    return null;
  }

  private reject(ws: WebSocket): void {
    this.count("authentication_failed");
    send(ws, { type: "error", code: "unauthorized" });
    this.close(ws, Close.unauthorized, "unauthorized");
  }

  private close(ws: WebSocket, code: number, reason: string): void {
    try {
      this.forget(ws);
    } finally {
      try { ws.close(code, reason); } catch { /* Already closing. */ }
    }
  }

  /** Returns the account's refilled lookup tokens, from memory or the row its last departure stored. */
  private lookupTokens(xuid: string, now: number): number {
    const capacity = SERVER_PARAMETERS.lookup_bucket_capacity;
    const bucket = this.lookupBudgets.get(xuid) ?? this.ctx.storage.sql.exec<{ tokens: number; updatedAt: number }>(
      "SELECT tokens, updated_at AS updatedAt FROM lookup_budgets WHERE xuid = ?", xuid,
    ).toArray()[0];
    if (!bucket) return capacity;
    return Math.min(capacity, bucket.tokens + Math.max(0, now - bucket.updatedAt) * SERVER_PARAMETERS.lookup_refill_per_min / 60_000);
  }

  /** Updates socket state and retains its flood budget across handshake transitions and wakes. */
  private save(ws: WebSocket, session: Session & { traffic?: Traffic; ipHash?: string }, persist = true): void {
    const previous = this.sessions.get(ws);
    const attachment: Attachment = {
      ...session,
      traffic: session.traffic ?? this.sessions.get(ws)?.traffic ?? {
        startedAt: Date.now(), frames: 0, bytes: 0, rateLimited: 0,
      },
    };
    if (attachment.stage === "ready") {
      delete attachment.ipHash;
      // A socket joining a spent account carries its bucket too, so rotating sockets can't shed it.
      attachment.lookupBudget ??= this.lookupBudgets.get(attachment.xuid);
    } else attachment.ipHash ??= this.sessions.get(ws)?.ipHash;
    if (persist) ws.serializeAttachment(attachment);
    if (attachment.stage === "ready") {
      this.releasePendingIp(ws);
    } else if (attachment.ipHash && !this.ipBySocket.has(ws)) {
      this.ipBySocket.set(ws, attachment.ipHash);
      this.pendingByIp.set(attachment.ipHash, (this.pendingByIp.get(attachment.ipHash) ?? 0) + 1);
    }
    this.sessions.set(ws, attachment);
    if (attachment.stage === "ready") {
      if (previous?.stage !== "ready") {
        index(this.byXuid, attachment.xuid, ws);
        index(this.byUuid, attachment.uuid, ws);
        index(this.byChannel, attachment.channel, ws);
      }
      const before = previous?.stage === "ready" ? previous.watching : undefined;
      if (before !== attachment.watching) {
        const watching = new Set(attachment.watching);
        for (const id of before ?? []) if (!watching.delete(id)) unindex(this.emoteWatchers, id, ws);
        for (const id of watching) index(this.emoteWatchers, id, ws);
      }
      const budget = attachment.lookupBudget;
      const current = this.lookupBudgets.get(attachment.xuid);
      if (budget && (!current || budget.updatedAt > current.updatedAt
        || (budget.updatedAt === current.updatedAt && budget.tokens < current.tokens))) {
        this.lookupBudgets.set(attachment.xuid, budget);
      }
    }
  }

  /** Releases a pending IP slot exactly once on authentication, refusal, close, or error. */
  private releasePendingIp(ws: WebSocket): void {
    const hash = this.ipBySocket.get(ws);
    if (!hash) return;
    this.ipBySocket.delete(ws);
    const remaining = (this.pendingByIp.get(hash) ?? 1) - 1;
    if (remaining === 0) this.pendingByIp.delete(hash);
    else this.pendingByIp.set(hash, remaining);
  }

  /** Removes session indexes, recovering departure state from the socket after hibernation. */
  private forget(ws: WebSocket): void {
    this.releasePendingIp(ws);
    const attachment = this.sessions.get(ws)
      ?? (ws.deserializeAttachment() as Attachment | typeof CLOSED | null);
    this.sessions.delete(ws);
    try {
      ws.serializeAttachment(CLOSED);
    } catch {
      // The socket is already gone, and with it the attachment.
    }
    if (attachment?.stage === "ready") {
      for (const id of attachment.watching ?? []) unindex(this.emoteWatchers, id, ws);
      unindex(this.byXuid, attachment.xuid, ws);
      unindex(this.byUuid, attachment.uuid, ws);
      unindex(this.byChannel, attachment.channel, ws);
      if (!this.byXuid.has(attachment.xuid)) this.entitlements.delete(attachment.xuid);
      if (attachment.visible || (!this.byXuid.has(attachment.xuid) && this.linger.has(attachment.xuid))) {
        const deadline = Date.now() + PRESENCE_LINGER_MS;
        // A hidden connection only extends what a visible one left, including the build it proved.
        const provenBuild = attachment.visible ? attachment.provenBuild : this.linger.get(attachment.xuid)?.provenBuild;
        const retained = { until: deadline, xuid: attachment.xuid, provenBuild };
        this.linger.set(attachment.xuid, retained);
        this.linger.set(attachment.uuid, retained);
        this.ctx.waitUntil(this.scheduleAlarm(deadline));
      }
      if (attachment.emote) this.broadcastEmote({ ...attachment, emote: undefined }, Date.now());
      if (attachment.loadout) this.broadcastLoadout(attachment);
      const budget = this.lookupBudgets.get(attachment.xuid);
      if (!this.byXuid.has(attachment.xuid) && budget
        && this.lookupTokens(attachment.xuid, Date.now()) < SERVER_PARAMETERS.lookup_bucket_capacity) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO lookup_budgets (xuid, tokens, updated_at) VALUES (?, ?, ?)",
          attachment.xuid, budget.tokens, budget.updatedAt,
        );
      }
    }
  }
}

function index<K>(map: Map<K, Set<WebSocket>>, key: K, ws: WebSocket): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(ws);
}

function unindex<K>(map: Map<K, Set<WebSocket>>, key: K, ws: WebSocket): void {
  const set = map.get(key);
  if (set?.delete(ws) && set.size === 0) map.delete(key);
}

function send(ws: WebSocket, message: ServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // The peer went away; webSocketClose cleans up.
  }
}

/** Whether the frame's UTF-8 size exceeds the limit; UTF-8 takes 1-3 bytes per UTF-16 unit, so most frames skip encoding. */
function exceedsFrameLimit(text: string): boolean {
  if (text.length > MAX_FRAME_BYTES) return true;
  if (text.length * 3 <= MAX_FRAME_BYTES) return false;
  return new TextEncoder().encode(text).byteLength > MAX_FRAME_BYTES;
}

/** Orders release identities by version first and then build, with zero for old v1 records. */
function compareReleases(a: string, aBuild = 0, b: string, bBuild = 0): number {
  return compareVersions(a, b) || Math.sign(aBuild - bBuild);
}

/** Canonicalizes IPv6 addresses into /64 admission buckets, including compressed spellings. */
function admissionIpBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  try {
    const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    const [left, right] = canonical.split("::");
    const start = left ? left.split(":") : [];
    const end = right ? right.split(":") : [];
    const parts = right === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill("0"), ...end];
    return `${parts.slice(0, 4).join(":")}/64`;
  } catch {
    return "unknown";
  }
}
