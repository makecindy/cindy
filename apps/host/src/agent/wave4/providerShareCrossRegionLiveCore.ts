import {
  DeviceLinkClient, DeviceLinkError, PROVIDER_SHARE_NEUTRAL_DEVICE_NAME, PROVIDER_SHARE_RELAY_CAPABILITY,
  normalizeAgentNetReportedName, parseProviderSharePeer, providerShareParsers,
  type DeviceLinkClientOptions, type Envelope, type InvokeResultPayload, type ProviderShareReceived, type WsLike,
} from '@cindy/device-link';
import { createPeerRestartClientObserver } from '../../../../desktop/src/main/device-link/peerRestartNotice.js';
import {
  applyCrossRegionListFailure, applyCrossRegionListSuccess, createCrossRegionViewAnchors,
  fullRegionConfirmedShareIds, hasUnconfirmedCrossRegionList, isAuthoritativeCrossRegionListDenial,
  loadedCrossRegions, membershipConfirmedCrossRegions, nodeCrossRegionMarkerFs, unavailableCrossRegionShareIds,
  type CrossRegion, type CrossRegionListState, type CrossRegionMarkerFs,
} from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import type { ProviderShareGuestCrossRegion, ProviderSharePeerRestartEvent } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareRegionBudget } from '../../../../desktop/src/shared/providerShare.js';
import {
  createSerializedCrossRegionMarkerStore,
  type HostCrossRegionMarkerWriteSerializer,
} from './providerShareCrossRegionHostCore.js';

export const HOST_CROSS_REGION_LIVE_NOTES = {
  dormant: '休眠核心：仅提供工厂，无生产导入者、不注册通道、不启动定时器和网络连接。',
  singleClient: '每个对端区在同一时刻最多保持一条来宾 DeviceLinkClient；换属主、hold、失去写权、退出、撤权或列表为空时立即停掉旧连接并清理定时器和内存凭据，旧回调不得进入新代。',
  credential: '对端区来宾凭据仅保存在当前运行时的内存中，绝不写入标记文件、绝不输出到日志，也不通过对外接口暴露原始凭据字符串。',
  timers: '所有刷新和退避定时器在停用或失效后立即清除且不会再次触发，默认节点定时器全部调用 unref，不阻塞进程退出。',
} as const;

type Region = CrossRegion;

const WS_PATH = '/api/device-link/ws';
const CREDENTIAL_REFRESH_MARGIN_MS = 60 * 60_000;
const SESSION_REFRESH_MS = 12 * 60 * 60_000;
const SESSION_RETRY_MIN_MS = 60_000;
const DIRECTORY_REFRESH_MARGIN_MS = 5 * 60_000;
const EMPTY_DISCOVERY_MIN_MS = 30 * 60_000;
const EMPTY_DISCOVERY_JITTER_MS = 30 * 60_000;
const FAILURE_BACKOFF_BASE_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 30 * 60_000;
const FAILURE_BACKOFF_JITTER_RATIO = 0.25;
const RATE_LIMIT_BACKOFF_BASE_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 60 * 60_000;
const RATE_LIMIT_JITTER_MIN_MS = 60_000;
const RATE_LIMIT_JITTER_MAX_MS = 5 * 60_000;
const GROUP_RECOVERY_INTERVAL_MS = 30_000;
const ONLINE_WAIT_MS = 8_000;
const PING_INTERVAL_MS = 15_000;

export interface HostCrossRegionLiveDevice { id: string; name: string; platform: string }
export interface HostCrossRegionLivePeerRequest {
  credential?: string;
  beforeDispatch: () => void;
  signal?: AbortSignal;
  expectedErrors?: readonly { status: number }[];
}
export interface HostCrossRegionLiveTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export interface HostCrossRegionLinkClient {
  start(): void;
  stop(): void;
  connectNow?(reason?: string, opts?: { overrideCongestionCooldown?: boolean; keepInFlightAttempt?: boolean }): void;
  getStatus(): string;
  getConnectionEpoch?(): number;
  getPeerLinkGeneration?(dst: string): number;
  isOutboundExplicitlyClosed?(dst: string): boolean;
  onStatusChange?(cb: (status: string) => void): () => void;
  onFrame(cb: (frame: Envelope) => void): () => void;
  onPeerStreamAccepted(cb: (peer: string, streamId: string) => void): () => void;
  isLinkReady(dst: string): boolean;
  needsLinkRecovery(dst: string): boolean;
  hasOfflineDirectPath(dst: string): boolean;
  waitUntilOnline(timeoutMs?: number, signal?: AbortSignal): Promise<void>;
  openLink(dst: string, payload: unknown, timeoutMs?: number, options?: { preSend?: () => void }): Promise<unknown>;
  invoke(
    dst: string,
    payload: { channel: string; args: unknown[] },
    timeoutMs?: number,
    options?: {
      preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void;
      assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true;
      cancelBeforeWrite?: AbortSignal; cancelWait?: AbortSignal;
    },
  ): Promise<InvokeResultPayload>;
}
export interface HostCrossRegionClientConfig {
  wsUrl: string;
  authorizationScheme: 'ProviderShareGuest';
  getToken: () => Promise<string | null>;
  getHello: () => { capabilities: string[]; deviceName: string; platform: string; appVersion: string; remoteControlEnabled: false; busy: false };
  pingIntervalMs: number;
  createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
}
export interface HostCrossRegionLiveTimings {
  credentialRefreshMarginMs?: number; sessionRefreshMs?: number; sessionRetryMinMs?: number; directoryRefreshMarginMs?: number;
  emptyDiscoveryMinMs?: number; emptyDiscoveryJitterMs?: number; failureBackoffBaseMs?: number; failureBackoffMaxMs?: number;
  rateLimitBackoffBaseMs?: number; rateLimitBackoffMaxMs?: number; groupRecoveryIntervalMs?: number; onlineWaitMs?: number;
}
export interface HostCrossRegionLivePorts {
  account(): string | null;
  epoch(): string | null;
  peerRegion(): Region;
  isWritable(): boolean;
  assertWritable(): void;
  onInvalidated?(listener: () => void): () => void;
  peerBase(region: Region): Promise<string>;
  peerRequest(base: string, path: string, body: unknown, init: HostCrossRegionLivePeerRequest): Promise<Record<string, unknown>>;
  identityCard(purpose: 'share-session', nonce: string, beforeDispatch: () => void): Promise<unknown>;
  device(): HostCrossRegionLiveDevice | null;
  appVersion(): string;
  sha256Hex(value: string): string;
  markerFile(userDataDir: string | null): string | null;
  markerFs?: CrossRegionMarkerFs;
  serializeMarkerWrite?: HostCrossRegionMarkerWriteSerializer;
  createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  createClient?(config: HostCrossRegionClientConfig): HostCrossRegionLinkClient;
  clock?: { wall(): number; mono(): number };
  timers?: HostCrossRegionLiveTimers;
  random?: () => number;
  timings?: HostCrossRegionLiveTimings;
  log?: { warn(message: string, detail?: Record<string, unknown>): void };
}
export interface HostCrossRegionLiveEvents {
  changed(): Promise<void> | void;
  catalogChanged?(agentDeviceId: string): void;
  peerRestart?(event: ProviderSharePeerRestartEvent): void;
}
export interface HostCrossRegionPeerHandle {
  readonly peerKey: string;
  readonly shareId: string;
  readonly hostDeviceId: string;
  readonly permissionEpoch: number;
  readonly credentialGeneration: number;
  readonly client: HostCrossRegionLinkClient;
  readonly deviceName: string;
  readonly appVersion: string;
  readonly onlineWaitMs: number;
  assertActive(): void;
  assertWaitable?(): void;
  noteOnline(online: boolean): void;
}

export interface HostCrossRegionCapturePeerOptions {
  readonly expectedHostDeviceId?: string;
  readonly requireCredential?: boolean;
  readonly allowPendingSocket?: boolean;
}

export interface HostCrossRegionPeerInspection {
  readonly peerKey: string;
  readonly shareId: string;
  readonly hostDeviceId: string;
  readonly permissionEpoch: number;
  readonly credentialGeneration: number;
  readonly credentialUsable: boolean;
  readonly client: HostCrossRegionLinkClient;
}

interface RegionState extends CrossRegionListState {
  apiBase: string;
  credential: string | null;
  activeSocketCredential: string | null;
  expiresAt: number;
  credentialGeneration: number;
  credentialRevocations: number;
  credentialRenewNotBeforeMono: number;
  directoryReadSupported: boolean;
  sessionRenewAt: { wall: number; mono: number };
  readingDirectory: boolean;
  client: HostCrossRegionLinkClient | null;
  clientCleanups: Array<() => void>;
  refreshing: Promise<void> | null;
  queuedRenewal: Promise<void> | null;
  refreshingRevision: number;
  timer: unknown;
  failures: number;
  rateLimitFailures: number;
  lastFailureWasNetwork: boolean;
  requestRevision: number;
}
interface Runtime {
  readonly id: number;
  readonly events: HostCrossRegionLiveEvents;
  readonly account: string;
  readonly epoch: string;
  readonly peerRegion: Region;
  readonly userDataDir: string;
  readonly abort: AbortController;
  readonly regions: Map<Region, RegionState>;
  stopped: boolean;
  unsubscribe: (() => void) | null;
  groupRecovery: Promise<void> | null;
  nextGroupRecoveryAt: number;
}
interface RateLimitCooldown { wallUntil: number; monoUntil: number; failures: number }
interface RateLimitFailure { rateLimited: boolean; retryAt?: number }

const NODE_TIMERS: HostCrossRegionLiveTimers = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const sharePermissionFingerprint = (share: ProviderShareReceived): string =>
  JSON.stringify([share.shareId, share.memberId, share.providerId, share.hostDeviceId, share.status]);

function safeErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const row = error as { code?: unknown; statusCode?: unknown; status?: unknown; name?: unknown };
  if (typeof row.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(row.code)) return row.code;
  const status = row.statusCode ?? row.status;
  if (typeof status === 'number' && Number.isInteger(status)) return `HTTP_${status}`;
  if (typeof row.name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(row.name)) return row.name;
  return 'ERROR';
}

function card(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 8192) throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card unavailable');
  return value;
}

function isClientStopped(client: HostCrossRegionLinkClient | null): boolean {
  if (!client) return true;
  try { return client.getStatus() === 'stopped'; } catch { return true; }
}

function validateWsBase(apiBase: string): string {
  const url = new URL(apiBase);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throwIpcError('REGION_MISMATCH', 'Invalid cross-region service endpoint');
  }
  return url.origin.replace(/^https:/, 'wss:') + WS_PATH;
}

function extractGuestCredential(headers: Record<string, string>): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') continue;
    const match = /^ProviderShareGuest\s+(\S+)$/i.exec(value.trim());
    return match?.[1] ?? null;
  }
  return null;
}

function isUpgrade401Error(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const row = error as { statusCode?: unknown; status?: unknown; httpStatus?: unknown; message?: unknown };
  const status = row.statusCode ?? row.status ?? row.httpStatus;
  if (typeof status === 'number') return status === 401;
  return typeof row.message === 'string' && /\b401\b|unauthorized/i.test(row.message);
}

export function createHostCrossRegionLiveCore(ports: HostCrossRegionLivePorts) {
  const clock = ports.clock ?? { wall: () => Date.now(), mono: () => performance.now() };
  const timers = ports.timers ?? NODE_TIMERS;
  const random = ports.random ?? Math.random;
  const viewAnchors = createCrossRegionViewAnchors(clock);
  const t = ports.timings ?? {};
  const credentialRefreshMarginMs = t.credentialRefreshMarginMs ?? CREDENTIAL_REFRESH_MARGIN_MS;
  const sessionRefreshMs = t.sessionRefreshMs ?? SESSION_REFRESH_MS;
  const sessionRetryMinMs = t.sessionRetryMinMs ?? SESSION_RETRY_MIN_MS;
  const directoryRefreshMarginMs = t.directoryRefreshMarginMs ?? DIRECTORY_REFRESH_MARGIN_MS;
  const emptyDiscoveryMinMs = t.emptyDiscoveryMinMs ?? EMPTY_DISCOVERY_MIN_MS;
  const emptyDiscoveryJitterMs = t.emptyDiscoveryJitterMs ?? EMPTY_DISCOVERY_JITTER_MS;
  const failureBackoffBaseMs = t.failureBackoffBaseMs ?? FAILURE_BACKOFF_BASE_MS;
  const failureBackoffMaxMs = t.failureBackoffMaxMs ?? FAILURE_BACKOFF_MAX_MS;
  const rateLimitBackoffBaseMs = t.rateLimitBackoffBaseMs ?? RATE_LIMIT_BACKOFF_BASE_MS;
  const rateLimitBackoffMaxMs = t.rateLimitBackoffMaxMs ?? RATE_LIMIT_BACKOFF_MAX_MS;
  const groupRecoveryIntervalMs = t.groupRecoveryIntervalMs ?? GROUP_RECOVERY_INTERVAL_MS;
  const onlineWaitMs = t.onlineWaitMs ?? ONLINE_WAIT_MS;

  let runtime: Runtime | null = null;
  let activeUserDataDir: string | null = null;
  let runtimeSequence = 0;
  let sharePermissionSequence = 0;
  let hostOnlineSequence = 0;
  const sharePermissionEpochs = new WeakMap<ProviderShareReceived, number>();
  const shareHostOnline = new WeakMap<ProviderShareReceived, { sequence: number; online: boolean }>();
  const rateLimitCooldowns = new Map<string, RateLimitCooldown>();
  const stateChangeListeners = new Set<() => void>();
  const peerClosedListeners = new Set<(wirePeer: string | null) => void>();

  function notifyStateChanged(): void {
    for (const listener of [...stateChangeListeners]) {
      try { listener(); } catch (error) {
        ports.log?.warn('cross-region state listener failed', { code: safeErrorCode(error) });
      }
    }
  }

  function notifyPeerClosed(wirePeer: string | null): void {
    for (const listener of [...peerClosedListeners]) {
      try { listener(wirePeer); } catch (error) {
        ports.log?.warn('cross-region peer-closed listener failed', { code: safeErrorCode(error) });
      }
    }
  }

  const markers = createSerializedCrossRegionMarkerStore({
    file: () => ports.markerFile(activeUserDataDir),
    fs: ports.markerFs ?? nodeCrossRegionMarkerFs,
    preserve: true,
    assertWritable: () => ports.assertWritable(),
  }, ports.serializeMarkerWrite);

  const randomJitterMs = (spanMs: number): number =>
    spanMs <= 0 ? 0 : Math.floor(Math.min(Math.max(random(), 0), 1) * spanMs);
  const rateLimitKey = (account: string, region: Region): string => `${account}:${region}`;

  function getActiveRateLimitCooldown(account: string, region: Region): { remainingMs: number; failures: number } | null {
    const key = rateLimitKey(account, region);
    const entry = rateLimitCooldowns.get(key);
    if (!entry) return null;
    const remainingMs = Math.min(entry.wallUntil - clock.wall(), entry.monoUntil - clock.mono());
    if (remainingMs <= 0) { rateLimitCooldowns.delete(key); return null; }
    return { remainingMs, failures: entry.failures };
  }

  function recordRateLimitCooldown(account: string, region: Region, delayMs: number, failures: number): void {
    const nowWall = clock.wall(), nowMono = clock.mono();
    for (const [key, entry] of rateLimitCooldowns) {
      if (Math.min(entry.wallUntil - nowWall, entry.monoUntil - nowMono) <= 0) rateLimitCooldowns.delete(key);
    }
    if (delayMs <= 0) return;
    const key = rateLimitKey(account, region);
    const existing = rateLimitCooldowns.get(key);
    rateLimitCooldowns.set(key, {
      wallUntil: Math.max(existing?.wallUntil ?? 0, nowWall + delayMs),
      monoUntil: Math.max(existing?.monoUntil ?? 0, nowMono + delayMs),
      failures: Math.max(existing?.failures ?? 0, failures),
    });
  }

  function readRateLimitFailure(error: unknown): RateLimitFailure {
    if (!error || typeof error !== 'object') return { rateLimited: false };
    const row = error as { code?: unknown; statusCode?: unknown; status?: unknown; httpStatus?: unknown; retryAt?: unknown };
    const status = row.statusCode ?? row.status ?? row.httpStatus;
    const retryAt = typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) ? row.retryAt : undefined;
    return { rateLimited: status === 429 || row.code === 'RATE_LIMITED' || (retryAt !== undefined && retryAt > clock.wall()), retryAt };
  }

  function computeFailureBackoffMs(target: RegionState, rateLimit: RateLimitFailure, now: number, nextFailures: number, nextRateLimitFailures: number): number {
    if (rateLimit.rateLimited) {
      const confirmedEmpty = target.loaded && target.shares.length === 0;
      const expMs = confirmedEmpty
        ? Math.min(rateLimitBackoffMaxMs, emptyDiscoveryMinMs * 2 ** Math.min(nextRateLimitFailures - 1, 2))
        : Math.min(rateLimitBackoffMaxMs, rateLimitBackoffBaseMs * 2 ** Math.min(nextRateLimitFailures - 1, 4));
      const retryAfterMs = rateLimit.retryAt !== undefined ? Math.min(rateLimitBackoffMaxMs, Math.max(0, rateLimit.retryAt - now)) : 0;
      const baseMs = Math.max(expMs, retryAfterMs);
      const jitterSpan = Math.min(RATE_LIMIT_JITTER_MAX_MS, Math.max(RATE_LIMIT_JITTER_MIN_MS, Math.round(baseMs * FAILURE_BACKOFF_JITTER_RATIO)));
      return baseMs + randomJitterMs(jitterSpan);
    }
    const baseMs = Math.min(failureBackoffMaxMs, failureBackoffBaseMs * 2 ** Math.min(nextFailures - 1, 5));
    return baseMs + randomJitterMs(Math.round(baseMs * FAILURE_BACKOFF_JITTER_RATIO));
  }

  function computeCredentialKickBackoffMs(streak: number): number {
    if (streak <= 1) return 0;
    const baseMs = Math.min(failureBackoffMaxMs, failureBackoffBaseMs * 2 ** Math.min(streak - 2, 5));
    return baseMs + randomJitterMs(Math.round(baseMs * FAILURE_BACKOFF_JITTER_RATIO));
  }

  function shareEpoch(share: ProviderShareReceived): number {
    const existing = sharePermissionEpochs.get(share);
    if (existing !== undefined) return existing;
    const next = ++sharePermissionSequence;
    sharePermissionEpochs.set(share, next);
    return next;
  }

  function noteSharePermissions(previous: readonly ProviderShareReceived[], next: readonly ProviderShareReceived[]): void {
    const before = new Map(previous.map(share => [share.shareId, share]));
    for (const share of next) {
      const prev = before.get(share.shareId);
      const prevEpoch = prev ? sharePermissionEpochs.get(prev) : undefined;
      sharePermissionEpochs.set(share, prevEpoch !== undefined && prev && sharePermissionFingerprint(prev) === sharePermissionFingerprint(share)
        ? prevEpoch : ++sharePermissionSequence);
    }
  }

  function preserveNewerHostOnline(previous: readonly ProviderShareReceived[], next: ProviderShareReceived[], requestedSequence: number): ProviderShareReceived[] {
    const before = new Map(previous.map(share => [share.shareId, share]));
    return next.map(share => {
      const prev = before.get(share.shareId);
      const live = prev ? shareHostOnline.get(prev) : undefined;
      if (!prev || !live || live.sequence <= requestedSequence || sharePermissionFingerprint(prev) !== sharePermissionFingerprint(share)) return share;
      const updated = {
        ...share,
        ...(share.standbyOnline !== undefined ? { hostDeviceOnline: live.online } : {}),
        hostOnline: live.online || share.standbyOnline === true,
        hostCapable: live.online || share.hostCapable,
      };
      shareHostOnline.set(updated, live);
      return updated;
    });
  }

  function clearRegionTimer(state: RegionState): void {
    if (state.timer !== null) { timers.clearTimeout(state.timer); state.timer = null; }
  }

  function stopRegionClient(state: RegionState): void {
    for (const cleanup of state.clientCleanups.splice(0)) { try { cleanup(); } catch {} }
    const client = state.client;
    state.client = null;
    state.activeSocketCredential = null;
    if (client) {
      try { client.stop(); } catch {}
      notifyStateChanged();
      notifyPeerClosed(null);
    }
  }

  function teardown(rt: Runtime): void {
    if (rt.stopped) return;
    rt.stopped = true;
    if (runtime === rt) runtime = null;
    const off = rt.unsubscribe;
    rt.unsubscribe = null;
    try { off?.(); } catch {}
    for (const state of rt.regions.values()) {
      clearRegionTimer(state);
      stopRegionClient(state);
      state.credential = null;
      state.activeSocketCredential = null;
      state.expiresAt = 0;
      state.credentialGeneration += 1;
      state.credentialRevocations = 0;
      state.credentialRenewNotBeforeMono = 0;
      state.queuedRenewal = null;
    }
    rt.abort.abort();
    notifyStateChanged();
    notifyPeerClosed(null);
  }

  function current(rt: Runtime | null): rt is Runtime {
    if (!rt || rt.stopped || runtime !== rt) return false;
    if (rt.abort.signal.aborted || ports.account() !== rt.account || ports.epoch() !== rt.epoch
      || ports.peerRegion() !== rt.peerRegion || !ports.isWritable()) {
      teardown(rt);
      return false;
    }
    return true;
  }

  const liveRuntime = (): Runtime | null => (current(runtime) ? runtime : null);

  function emitChanged(rt: Runtime): void {
    if (!current(rt)) return;
    notifyStateChanged();
    try {
      const pending = rt.events.changed();
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        void (pending as Promise<void>).catch(error => ports.log?.warn('cross-region change handler failed', { code: safeErrorCode(error) }));
      }
    } catch (error) {
      ports.log?.warn('cross-region change handler failed', { code: safeErrorCode(error) });
    }
  }

  function noteHostOnline(rt: Runtime, state: RegionState, client: HostCrossRegionLinkClient, peerKey: string, online: boolean, permissionEpoch?: number): void {
    if (!current(rt) || state.client !== client || isClientStopped(client)) return;
    const peer = parseProviderSharePeer(peerKey);
    if (peer?.role !== 'host') return;
    const share = state.shares.find(entry => entry.shareId === peer.shareId && entry.hostDeviceId === peer.deviceId && entry.status === 'active');
    if (!share || (permissionEpoch !== undefined && shareEpoch(share) !== permissionEpoch)) return;
    const observation = { sequence: ++hostOnlineSequence, online };
    shareHostOnline.set(share, observation);
    const hostCapable = online || share.hostCapable;
    if ((share.hostDeviceOnline ?? share.hostOnline) === online && share.hostCapable === hostCapable) return;
    const updated: ProviderShareReceived = {
      ...share,
      ...(share.standbyOnline !== undefined ? { hostDeviceOnline: online } : {}),
      hostOnline: online || share.standbyOnline === true,
      hostCapable,
    };
    shareHostOnline.set(updated, observation);
    const next = state.shares.map(entry => entry === share ? updated : entry);
    noteSharePermissions(state.shares, next);
    state.shares = next;
    emitChanged(rt);
  }

  function buildClient(config: HostCrossRegionClientConfig): HostCrossRegionLinkClient {
    if (ports.createClient) return ports.createClient(config);
    if (!config.createWebSocket) throwIpcError('PRECONDITION_FAILED', 'Cross-region WebSocket transport is unavailable');
    return new DeviceLinkClient({
      getWsUrl: () => config.wsUrl,
      authorizationScheme: config.authorizationScheme,
      getToken: config.getToken,
      getHello: config.getHello,
      createWebSocket: config.createWebSocket,
      timing: { pingIntervalMs: config.pingIntervalMs },
      logger: {
        debug() {},
        info() {},
        warn: (message: unknown) => ports.log?.warn(typeof message === 'string' ? message : 'cross-region link warning'),
        error: (message: unknown) => ports.log?.warn(typeof message === 'string' ? message : 'cross-region link error'),
      },
    });
  }

  function handleCredentialRejected(
    rt: Runtime,
    state: RegionState,
    client: HostCrossRegionLinkClient,
    socketCredential: string | null,
    openedAtMono: number | null,
    reason: 'ws_4401' | 'upgrade_401',
  ): void {
    if (!socketCredential || !current(rt) || rt.regions.get(state.region) !== state || state.client !== client || isClientStopped(client)) return;
    if (state.credential !== socketCredential) return;
    state.credential = null;
    state.activeSocketCredential = null;
    state.expiresAt = 0;
    state.credentialGeneration += 1;
    notifyStateChanged();
    notifyPeerClosed(null);
    const sessionInFlight = state.refreshing !== null && !state.readingDirectory && state.refreshingRevision === state.requestRevision;
    if (sessionInFlight) {
      ports.log?.warn('cross-region guest credential revoked', { region: state.region, reason, joinedInFlight: true });
      return;
    }
    const nowMono = clock.mono();
    const stable = openedAtMono !== null && nowMono - openedAtMono >= failureBackoffBaseMs;
    state.credentialRevocations = stable ? 1 : state.credentialRevocations + 1;
    const delayMs = computeCredentialKickBackoffMs(state.credentialRevocations);
    const cooldown = getActiveRateLimitCooldown(rt.account, state.region);
    const effectiveDelayMs = cooldown ? Math.max(delayMs, cooldown.remainingMs) : delayMs;
    ports.log?.warn('cross-region guest credential revoked', {
      region: state.region,
      reason,
      streak: state.credentialRevocations,
      retryInMs: effectiveDelayMs,
    });
    if (effectiveDelayMs > 0) {
      state.credentialRenewNotBeforeMono = Math.max(state.credentialRenewNotBeforeMono, nowMono + effectiveDelayMs);
      scheduleTimer(rt, state, effectiveDelayMs, true);
      return;
    }
    state.credentialRenewNotBeforeMono = 0;
    void refreshRegion(rt, state.region, { renewCredential: true });
  }

  function createRegionClient(rt: Runtime, state: RegionState): HostCrossRegionLinkClient {
    const wsUrl = validateWsBase(state.apiBase);
    let client!: HostCrossRegionLinkClient;
    let activeSocket: WsLike | null = null;
    const baseCreateWebSocket = ports.createWebSocket;
    const createWebSocket: DeviceLinkClientOptions['createWebSocket'] | undefined = baseCreateWebSocket
      ? async (url, headers) => {
          const socketCredential = extractGuestCredential(headers);
          let ws: WsLike;
          try {
            ws = await baseCreateWebSocket(url, headers);
          } catch (error) {
            if (isUpgrade401Error(error)) {
              handleCredentialRejected(rt, state, client, socketCredential, null, 'upgrade_401');
            }
            throw error;
          }
          let opened = false;
          let openedAtMono: number | null = null;
          let handled = false;
          ws.on('open', () => {
            opened = true;
            openedAtMono = clock.mono();
            if (!current(rt) || rt.regions.get(state.region) !== state || state.client !== client || isClientStopped(client)) return;
            if (state.credential !== null && socketCredential !== state.credential) {
              try {
                stopRegionClient(state);
                createRegionClient(rt, state);
              } catch (error) {
                ports.log?.warn('cross-region credential switch reconnect failed', { region: state.region, code: safeErrorCode(error) });
                const nextFailures = state.failures + 1;
                const delayMs = computeFailureBackoffMs(state, { rateLimited: false }, clock.wall(), nextFailures, state.rateLimitFailures);
                state.failures = nextFailures;
                applyCrossRegionListFailure(state, false);
                scheduleTimer(rt, state, delayMs, false);
                emitChanged(rt);
              }
              return;
            }
            activeSocket = ws;
            state.activeSocketCredential = socketCredential;
            notifyStateChanged();
          });
          ws.on('error', err => {
            if (handled || opened || !isUpgrade401Error(err)) return;
            handled = true;
            handleCredentialRejected(rt, state, client, socketCredential, openedAtMono, 'upgrade_401');
          });
          ws.on('close', code => {
            if (activeSocket === ws) {
              activeSocket = null;
              if (state.client === client) state.activeSocketCredential = null;
            }
            if (handled || code !== 4401) return;
            handled = true;
            handleCredentialRejected(rt, state, client, socketCredential, openedAtMono, 'ws_4401');
          });
          return ws;
        }
      : undefined;
    client = buildClient({
      wsUrl,
      authorizationScheme: 'ProviderShareGuest',
      getToken: async () => {
        if (!current(rt) || state.client !== client) return null;
        if (!state.credential) {
          if (clock.mono() < state.credentialRenewNotBeforeMono) return null;
          await refreshRegion(rt, state.region, { renewCredential: true });
        } else if (clock.wall() > state.expiresAt - credentialRefreshMarginMs) {
          await refreshRegion(rt, state.region, { renewCredential: true });
        }
        return current(rt) && state.client === client ? state.credential : null;
      },
      getHello: () => {
        const device = ports.device();
        return {
          capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          deviceName: normalizeAgentNetReportedName(device?.name, PROVIDER_SHARE_NEUTRAL_DEVICE_NAME),
          platform: device?.platform ?? process.platform,
          appVersion: ports.appVersion(),
          remoteControlEnabled: false,
          busy: false,
        };
      },
      pingIntervalMs: PING_INTERVAL_MS,
      ...(createWebSocket ? { createWebSocket } : {}),
    });
    const activeClient = () => current(rt) && state.client === client && !isClientStopped(client);
    const peerRestart = createPeerRestartClientObserver(event => {
      if (!current(rt)) return;
      try { rt.events.peerRestart?.(event); } catch (error) { ports.log?.warn('cross-region peer restart handler failed', { code: safeErrorCode(error) }); }
    }, activeClient);
    const offStream = client.onPeerStreamAccepted(peer => {
      peerRestart.onPeerStreamAccepted(peer);
      if (activeClient()) notifyStateChanged();
    });
    const offStatus = client.onStatusChange?.(status => {
      if (state.client === client) {
        notifyStateChanged();
        if (status !== 'online') notifyPeerClosed(null);
      }
    });
    const offFrame = client.onFrame(frame => {
      if (!activeClient()) return;
      if (frame.kind === 'link-close') {
        notifyStateChanged();
        notifyPeerClosed(typeof frame.src === 'string' && frame.src ? frame.src : null);
      }
      if (peerRestart.onFrame(frame)) return;
      if (frame.kind !== 'push') return;
      if (frame.src) noteHostOnline(rt, state, client, frame.src, true);
      const peer = parseProviderSharePeer(frame.src);
      const payload = frame.payload as { channel?: unknown } | undefined;
      if (!state.listConfirmed || peer?.role !== 'host' || payload?.channel !== 'maker:provider:changed') return;
      if (state.shares.some(share => share.shareId === peer.shareId && share.hostDeviceId === peer.deviceId && share.status === 'active')) {
        try { rt.events.catalogChanged?.(`share:${peer.shareId}`); }
        catch (error) { ports.log?.warn('cross-region catalog change handler failed', { code: safeErrorCode(error) }); }
      }
    });
    state.clientCleanups.push(offFrame, offStream, ...(offStatus ? [offStatus] : []));
    state.client = client;
    try {
      client.start();
    } catch (error) {
      stopRegionClient(state);
      throw error;
    }
    return client;
  }

  function sessionRefreshDelay(state: RegionState): number {
    const renewIn = Math.min(state.sessionRenewAt.wall - clock.wall(), state.sessionRenewAt.mono - clock.mono());
    return Math.max(0, state.credential ? Math.min(renewIn, state.expiresAt - credentialRefreshMarginMs - clock.wall()) : renewIn);
  }

  function scheduleTimer(rt: Runtime, state: RegionState, delayMs: number, renewCredential = false): void {
    clearRegionTimer(state);
    if (!current(rt)) return;
    state.timer = timers.setTimeout(() => {
      state.timer = null;
      if (current(rt)) void refreshRegion(rt, state.region, renewCredential ? { renewCredential: true } : undefined);
    }, Math.max(0, delayMs));
  }

  function scheduleRefresh(rt: Runtime, state: RegionState): void {
    const renewRemainingMs = state.credentialRenewNotBeforeMono - clock.mono();
    if (!state.credential && renewRemainingMs > 0) {
      scheduleTimer(rt, state, renewRemainingMs, true);
      return;
    }
    const sessionDelay = Math.max(sessionRefreshDelay(state), state.sessionRenewAt.mono - sessionRefreshMs + sessionRetryMinMs - clock.mono());
    const baseDelay = state.shares.length > 0
      ? state.directoryReadSupported && state.viewAnchor
        ? Math.min(sessionDelay, Math.max(60_000, viewAnchors.budget(state.viewAnchor).remainingMs - directoryRefreshMarginMs))
        : sessionDelay
      : emptyDiscoveryMinMs + randomJitterMs(emptyDiscoveryJitterMs);
    const cooldown = getActiveRateLimitCooldown(rt.account, state.region);
    scheduleTimer(rt, state, cooldown ? Math.max(baseDelay, cooldown.remainingMs) : baseDelay);
  }

  function initialRegionState(region: Region): RegionState {
    return {
      region, apiBase: '', credential: null, activeSocketCredential: null, expiresAt: 0, credentialGeneration: 0, credentialRevocations: 0,
      credentialRenewNotBeforeMono: 0, directoryReadSupported: false, sessionRenewAt: { wall: 0, mono: 0 },
      readingDirectory: false, shares: [], client: null, clientCleanups: [], refreshing: null, queuedRenewal: null,
      refreshingRevision: 0, timer: null, failures: 0, rateLimitFailures: 0, lastFailureWasNetwork: false, loaded: false,
      listConfirmed: false, viewAnchor: null, requestRevision: 0,
    };
  }

  function refreshRegion(rt: Runtime, region: Region, options?: { force?: boolean; renewCredential?: boolean }): Promise<void> {
    if (!current(rt)) return Promise.resolve();
    let state = rt.regions.get(region);
    if (state?.refreshing) {
      if (state.refreshingRevision === state.requestRevision && !(options?.renewCredential && state.readingDirectory)) {
        return state.refreshing;
      }
      if (options?.renewCredential && state.readingDirectory && state.refreshingRevision === state.requestRevision) {
        if (!state.queuedRenewal) {
          const target = state;
          const queued = state.refreshing.then(() => {
            if (target.queuedRenewal === queued) target.queuedRenewal = null;
            return current(rt) ? refreshRegion(rt, region, { force: options.force, renewCredential: true }) : undefined;
          });
          state.queuedRenewal = queued;
        }
        return state.queuedRenewal;
      }
      return state.refreshing.then(() => current(rt) ? refreshRegion(rt, region, options) : undefined);
    }
    if (!state) { state = initialRegionState(region); rt.regions.set(region, state); }
    const target = state;
    if (!options?.force) {
      const cooldown = getActiveRateLimitCooldown(rt.account, region);
      if (cooldown) {
        target.failures = Math.max(target.failures, cooldown.failures);
        target.rateLimitFailures = Math.max(target.rateLimitFailures, cooldown.failures);
        scheduleTimer(rt, target, cooldown.remainingMs, options?.renewCredential === true);
        return Promise.resolve();
      }
      const renewRemainingMs = !target.credential ? Math.max(0, target.credentialRenewNotBeforeMono - clock.mono()) : 0;
      if (renewRemainingMs > 0) {
        scheduleTimer(rt, target, renewRemainingMs, true);
        return Promise.resolve();
      }
    }
    clearRegionTimer(target);
    const revision = target.requestRevision;
    target.refreshingRevision = revision;
    const directoryCredential = !options?.renewCredential && target.directoryReadSupported && target.apiBase && sessionRefreshDelay(target) > 0
      ? target.credential : null;
    const startedCredentialGeneration = target.credentialGeneration;
    target.readingDirectory = directoryCredential !== null;
    const isCurrent = () => current(rt) && target.requestRevision === revision;
    const checkDispatch = () => {
      rt.abort.signal.throwIfAborted();
      if (!isCurrent()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
      ports.assertWritable();
    };

    const run = (async () => {
      const requestedWall = clock.wall(), requestedMono = clock.mono();
      let sessionPhase: 'pending' | 'received' | 'applied' = 'pending';
      try {
        const device = ports.device();
        if (!device) return;
        const base = directoryCredential ? target.apiBase : await ports.peerBase(region);
        if (!isCurrent()) return;
        const identityCard = directoryCredential ? null : card(await ports.identityCard('share-session', ports.sha256Hex(device.id), checkDispatch));
        if (!isCurrent()) return;
        const requestedHostOnlineSequence = hostOnlineSequence;
        const value = directoryCredential
          ? await ports.peerRequest(base, '/directory', {}, { credential: directoryCredential, beforeDispatch: checkDispatch, signal: rt.abort.signal })
          : await ports.peerRequest(base, '/session', {
              identityCard, deviceId: device.id,
              deviceName: normalizeAgentNetReportedName(device.name, PROVIDER_SHARE_NEUTRAL_DEVICE_NAME),
              platform: device.platform,
            }, { beforeDispatch: checkDispatch, signal: rt.abort.signal });
        if (!isCurrent()) return;
        if (!directoryCredential) sessionPhase = 'received';
        const shares = providerShareParsers.receivedList(value);
        if (shares.some(share => share.owner.region !== region)) {
          throwIpcError('INTERNAL', 'Cross-region share list contained mismatched owner region');
        }
        const keepDirectoryCredential = directoryCredential !== null
          && target.credentialGeneration === startedCredentialGeneration
          && target.credential === directoryCredential;
        const credential = directoryCredential
          ? (shares.length > 0 && keepDirectoryCredential ? directoryCredential : null)
          : value.credential === null || value.credential === undefined ? null : providerShareParsers.secret(value.credential);
        const expiresAt = directoryCredential
          ? (credential ? target.expiresAt : 0)
          : credential ? Date.parse(providerShareParsers.timestamp(value.expiresAt)) : 0;
        target.failures = 0;
        target.rateLimitFailures = 0;
        rateLimitCooldowns.delete(rateLimitKey(rt.account, region));
        if (target.client && target.apiBase && target.apiBase !== base) {
          stopRegionClient(target);
        }
        target.apiBase = base;
        const previousCredential = target.credential;
        if (!directoryCredential) {
          target.credential = credential;
          target.expiresAt = expiresAt;
          if (previousCredential !== credential) target.credentialGeneration += 1;
          target.credentialRenewNotBeforeMono = 0;
          target.directoryReadSupported = value.directoryReadSupported === true;
          target.sessionRenewAt = { wall: requestedWall + sessionRefreshMs, mono: requestedMono + sessionRefreshMs };
          sessionPhase = 'applied';
        }
        const previousShares = target.shares;
        applyCrossRegionListSuccess(target, preserveNewerHostOnline(previousShares, shares, requestedHostOnlineSequence));
        noteSharePermissions(previousShares, target.shares);
        if (shares.length === 0 || (!directoryCredential && !credential)) {
          stopRegionClient(target);
          target.credential = null;
          target.expiresAt = 0;
          target.credentialGeneration += 1;
        }
        if (!directoryCredential || shares.length === 0 || keepDirectoryCredential) {
          await markers.write(rt.account, region, shares.length > 0 && !!credential, shares.length === 0, isCurrent)
            .catch(error => ports.log?.warn('cross-region marker write failed', { code: safeErrorCode(error) }));
          if (!isCurrent()) return;
        }
        target.viewAnchor = viewAnchors.make(region, requestedWall, requestedMono);
        if (shares.length > 0 && credential) {
          if (!target.client) {
            createRegionClient(rt, target);
          } else if (!directoryCredential && previousCredential !== credential && !isClientStopped(target.client)) {
            if (ports.createWebSocket && target.activeSocketCredential !== credential
              && (target.activeSocketCredential !== null || target.client.getStatus() === 'online')) {
              stopRegionClient(target);
              createRegionClient(rt, target);
            } else if (target.client.getStatus() !== 'online') {
              target.client.connectNow?.('credential-renewed', { keepInFlightAttempt: true });
            }
          }
        }
        scheduleRefresh(rt, target);
        emitChanged(rt);
      } catch (error) {
        if (!isCurrent()) return;
        const rateLimit = readRateLimitFailure(error);
        const nextFailures = target.failures + 1;
        const nextRateLimitFailures = rateLimit.rateLimited ? target.rateLimitFailures + 1 : target.rateLimitFailures;
        const delayMs = computeFailureBackoffMs(target, rateLimit, clock.wall(), nextFailures, nextRateLimitFailures);
        if (rateLimit.rateLimited) recordRateLimitCooldown(rt.account, region, delayMs, nextRateLimitFailures);
        const authoritativeDenial = isAuthoritativeCrossRegionListDenial(error)
          && !(directoryCredential !== null && target.credentialGeneration !== startedCredentialGeneration);
        const { wasConfirmed } = applyCrossRegionListFailure(target, authoritativeDenial);
        const activeCooldown = getActiveRateLimitCooldown(rt.account, region);
        const effectiveDelayMs = activeCooldown ? Math.max(delayMs, activeCooldown.remainingMs) : delayMs;
        if (authoritativeDenial) {
          stopRegionClient(target);
          target.credential = null;
          target.expiresAt = 0;
          target.credentialGeneration += 1;
          emitChanged(rt);
        } else {
          if (sessionPhase === 'received' && target.credential !== null) {
            target.credential = null;
            target.expiresAt = 0;
            target.credentialGeneration += 1;
            notifyStateChanged();
            notifyPeerClosed(null);
          }
          if (wasConfirmed) emitChanged(rt);
        }
        const renewRemainingMs = !target.credential ? Math.max(0, target.credentialRenewNotBeforeMono - clock.mono()) : 0;
        const scheduledDelayMs = Math.max(effectiveDelayMs, renewRemainingMs);
        const renewCredential = !target.credential || (!directoryCredential && sessionPhase !== 'applied');
        if (!authoritativeDenial && renewCredential) {
          target.credentialRenewNotBeforeMono = Math.max(target.credentialRenewNotBeforeMono, clock.mono() + scheduledDelayMs);
        }
        ports.log?.warn('cross-region session refresh failed', { region, rateLimited: rateLimit.rateLimited, retryInMs: scheduledDelayMs, code: safeErrorCode(error) });
        target.lastFailureWasNetwork = !rateLimit.rateLimited && error instanceof Error && error.message.startsWith('[DEVICE_LINK_NOT_CONNECTED]');
        target.failures = nextFailures;
        target.rateLimitFailures = nextRateLimitFailures;
        scheduleTimer(rt, target, scheduledDelayMs, renewCredential);
      } finally {
        target.refreshing = null;
        if (current(rt) && target.requestRevision !== revision) scheduleRefresh(rt, target);
      }
    })();
    target.refreshing = run;
    return run;
  }

  function stateForShare(rt: Runtime | null, shareId: string): RegionState | null {
    if (!rt) return null;
    for (const state of rt.regions.values()) {
      if (state.shares.some(share => share.shareId === shareId)) return state;
    }
    return null;
  }

  function shareStateForPeer(rt: Runtime | null, peer: { shareId: string; deviceId: string; role?: string }): ProviderShareReceived | null {
    if (!rt || !current(rt) || peer.role !== 'host') return null;
    for (const state of rt.regions.values()) {
      const match = state.shares.find(share => share.shareId === peer.shareId);
      if (match) return match;
    }
    return null;
  }

  function start(events: HostCrossRegionLiveEvents, options: { userDataDir: string }): void {
    stop();
    activeUserDataDir = options.userDataDir;
    const account = ports.account(), epoch = ports.epoch();
    if (!account || epoch === null || !ports.isWritable()) return;
    const rt: Runtime = {
      id: ++runtimeSequence, events, account, epoch, peerRegion: ports.peerRegion(), userDataDir: options.userDataDir,
      abort: new AbortController(), regions: new Map(), stopped: false, unsubscribe: null, groupRecovery: null, nextGroupRecoveryAt: 0,
    };
    runtime = rt;
    rt.unsubscribe = ports.onInvalidated?.(() => { if (runtime === rt) teardown(rt); }) ?? null;
    if (current(rt)) void refreshRegion(rt, rt.peerRegion);
  }

  function stop(): void {
    if (runtime) teardown(runtime);
  }

  function invalidateRegion(region: Region): void {
    const state = liveRuntime()?.regions.get(region);
    if (!state) return;
    state.requestRevision += 1;
    if (state.shares.length === 0) state.loaded = false;
  }

  async function markPresentAndRefresh(region: Region): Promise<void> {
    const rt = liveRuntime();
    if (!rt) return;
    invalidateRegion(region);
    await markers.write(rt.account, region, true, false, () => current(rt))
      .catch(error => ports.log?.warn('cross-region marker write failed', { code: safeErrorCode(error) }));
    if (current(rt)) await refreshRegion(rt, region, { force: true });
  }

  function refresh(region: Region): Promise<void> {
    const rt = liveRuntime();
    return rt ? refreshRegion(rt, region, { force: true }) : Promise.resolve();
  }

  async function leave(memberId: string, onLeft: () => void, guard: () => void): Promise<boolean> {
    const rt = liveRuntime();
    if (!rt) return false;
    for (const state of rt.regions.values()) {
      if (!state.shares.some(share => share.memberId === memberId)) continue;
      if (!state.credential || !(state.expiresAt > clock.wall())) {
        await refreshRegion(rt, state.region, { force: true, renewCredential: true });
        if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
      }
      if (!state.credential || !(state.expiresAt > clock.wall())) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Cross-region share is not connected');
      const credential = state.credential;
      await ports.peerRequest(state.apiBase, `/received/${encodeURIComponent(memberId)}/leave`, {}, {
        credential,
        beforeDispatch: () => {
          rt.abort.signal.throwIfAborted();
          if (!current(rt) || state.credential !== credential) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
          ports.assertWritable();
          guard();
        },
        signal: rt.abort.signal,
      });
      if (!current(rt)) return true;
      state.requestRevision += 1;
      const next = state.shares.filter(share => share.memberId !== memberId);
      noteSharePermissions(state.shares, next);
      state.shares = next;
      if (next.length === 0) { stopRegionClient(state); state.credential = null; state.expiresAt = 0; state.credentialGeneration += 1; }
      onLeft();
      emitChanged(rt);
      await refreshRegion(rt, state.region, { force: true });
      return true;
    }
    return false;
  }

  const isReceivedReady = (): boolean => {
    const rt = liveRuntime();
    return !!rt && rt.regions.get(rt.peerRegion)?.loaded === true;
  };

  function restoreReceivedForRemoteGroup(shareIds: readonly string[]): Promise<void> {
    const rt = liveRuntime();
    if (!rt || shareIds.length === 0) return Promise.resolve();
    const region = rt.peerRegion, state = rt.regions.get(region);
    if (shareIds.every(id => state?.shares.some(share => share.shareId === id))) return Promise.resolve();
    if (rt.groupRecovery) return rt.groupRecovery;
    if (state?.refreshing) return state.refreshing;
    if ((state?.failures && state.timer !== null) || getActiveRateLimitCooldown(rt.account, region) || clock.mono() < rt.nextGroupRecoveryAt) {
      return Promise.resolve();
    }
    rt.nextGroupRecoveryAt = clock.mono() + groupRecoveryIntervalMs;
    if (state && state.shares.length === 0) state.loaded = false;
    const run = (async () => {
      await markers.write(rt.account, region, true, false, () => current(rt))
        .catch(error => ports.log?.warn('cross-region marker write failed', { code: safeErrorCode(error) }));
      if (current(rt)) await refreshRegion(rt, region);
    })().finally(() => { if (rt.groupRecovery === run) rt.groupRecovery = null; });
    rt.groupRecovery = run;
    return run;
  }

  function retryReceivedForShare(shareId: string): Promise<void> | undefined {
    const rt = liveRuntime();
    const state = stateForShare(rt, shareId);
    if (!rt || !state || state.listConfirmed || !state.shares.some(share => share.shareId === shareId && share.status === 'active')) return undefined;
    if (state.refreshing) return state.refreshing;
    if (state.lastFailureWasNetwork && state.failures === 1 && !getActiveRateLimitCooldown(rt.account, state.region)) {
      return refreshRegion(rt, state.region);
    }
    return undefined;
  }

  async function waitForReceived(): Promise<boolean> {
    const rt = liveRuntime();
    if (!rt) return false;
    await rt.groupRecovery;
    const state = rt.regions.get(rt.peerRegion);
    await state?.refreshing;
    return current(rt) && isReceivedReady() && !state?.failures;
  }

  function ensureReceivedForFavorites(regions: readonly Region[]): void {
    const rt = liveRuntime();
    if (!rt || !regions.includes(rt.peerRegion)) return;
    const state = rt.regions.get(rt.peerRegion);
    if (!state?.loaded && !state?.refreshing && state?.timer === null && !getActiveRateLimitCooldown(rt.account, rt.peerRegion)) {
      void refreshRegion(rt, rt.peerRegion);
    }
  }

  function hasValidCredential(state: RegionState): boolean {
    return state.credential !== null
      && state.expiresAt > clock.wall()
      && (!ports.createWebSocket || state.activeSocketCredential === null || state.activeSocketCredential === state.credential);
  }

  function isCredentialUsable(state: RegionState): boolean {
    return state.credential !== null
      && state.expiresAt > clock.wall()
      && (!ports.createWebSocket || state.activeSocketCredential === state.credential);
  }

  function inspectExecutorPeer(peerKey: string): HostCrossRegionPeerInspection | null {
    const rt = liveRuntime();
    const peer = parseProviderSharePeer(peerKey);
    const state = rt && peer?.role === 'host' ? stateForShare(rt, peer.shareId) : null;
    const client = state?.client ?? null;
    if (!rt || !peer || peer.role !== 'host' || !state || !client || isClientStopped(client)) return null;
    const share = shareStateForPeer(rt, peer);
    if (!share || share.status !== 'active') return null;
    return {
      peerKey,
      shareId: peer.shareId,
      hostDeviceId: share.hostDeviceId,
      permissionEpoch: shareEpoch(share),
      credentialGeneration: state.credentialGeneration,
      credentialUsable: isCredentialUsable(state),
      client,
    };
  }

  function capturePeerHandle(peerKey: string, options?: HostCrossRegionCapturePeerOptions): HostCrossRegionPeerHandle {
    const rt = liveRuntime();
    const peer = parseProviderSharePeer(peerKey);
    const state = rt && peer?.role === 'host' ? stateForShare(rt, peer.shareId) : null;
    const client = state?.client ?? null;
    if (!rt || !peer || peer.role !== 'host' || !state || !client) {
      throw new DeviceLinkError('NOT_CONNECTED', 'cross-region provider share is not connected');
    }
    const share = shareStateForPeer(rt, peer);
    const expectedHost = options?.expectedHostDeviceId ?? peer.deviceId;
    if (!share || share.status !== 'active' || share.hostDeviceId !== expectedHost) {
      throw new DeviceLinkError('ACCESS_REVOKED', 'cross-region provider share is not available');
    }
    const epoch = shareEpoch(share);
    const credentialGeneration = state.credentialGeneration;
    const apiBase = state.apiBase;
    const requireCredential = options?.requireCredential === true;
    const assertBase = (allowPendingSocket: boolean): void => {
      if (!current(rt) || stateForShare(rt, peer.shareId) !== state || state.apiBase !== apiBase
        || state.client !== client || isClientStopped(client)) {
        throw new DeviceLinkError('ACCESS_REVOKED', 'cross-region provider share is not available');
      }
      if (requireCredential && (
        state.credentialGeneration !== credentialGeneration
        || !(allowPendingSocket ? hasValidCredential(state) : isCredentialUsable(state))
      )) {
        throw new DeviceLinkError('ACCESS_REVOKED', 'cross-region guest credential changed');
      }
      const latest = shareStateForPeer(rt, peer);
      if (!latest || latest.status !== 'active' || latest.hostDeviceId !== expectedHost || shareEpoch(latest) !== epoch) {
        throw new DeviceLinkError('ACCESS_REVOKED', 'cross-region provider share is not available');
      }
      try { ports.assertWritable(); } catch { throw new DeviceLinkError('ACCESS_REVOKED', 'cross-region provider share is not available'); }
    };
    const assertWaitable = (): void => assertBase(true);
    const assertActive = (): void => assertBase(false);
    if (options?.allowPendingSocket === true) assertWaitable();
    else assertActive();
    const device = ports.device();
    return {
      peerKey, shareId: peer.shareId, hostDeviceId: share.hostDeviceId, permissionEpoch: epoch, credentialGeneration, client,
      deviceName: normalizeAgentNetReportedName(device?.name, PROVIDER_SHARE_NEUTRAL_DEVICE_NAME),
      appVersion: ports.appVersion(), onlineWaitMs, assertActive, assertWaitable,
      noteOnline: online => noteHostOnline(rt, state, client, peerKey, online, epoch),
    };
  }

  const guestCrossRegion: ProviderShareGuestCrossRegion = {
    received: () => { const rt = liveRuntime(); return rt ? [...rt.regions.values()].flatMap(state => state.shares) : []; },
    isShareListUnavailable: shareId => stateForShare(liveRuntime(), shareId)?.listConfirmed === false,
    hasUnconfirmedReceivedList: () => { const rt = liveRuntime(); return !rt || !rt.regions.has(rt.peerRegion) || hasUnconfirmedCrossRegionList(rt.regions.values()); },
    membershipConfirmedRegions: () => { const rt = liveRuntime(); return rt ? membershipConfirmedCrossRegions(rt.regions.values()) : []; },
    unavailableShareIds: () => { const rt = liveRuntime(); return rt ? unavailableCrossRegionShareIds(rt.regions.values()) : []; },
    confirmedRegionBudgets: () => {
      const rt = liveRuntime();
      if (!rt) return {};
      const budgets: Partial<Record<Region, ProviderShareRegionBudget>> = {};
      for (const state of rt.regions.values()) if (state.loaded && state.viewAnchor) budgets[state.region] = viewAnchors.budget(state.viewAnchor);
      return budgets;
    },
    confirmedRegions: () => { const rt = liveRuntime(); return rt ? loadedCrossRegions(rt.regions.values()) : []; },
    isReceivedComplete: isReceivedReady,
    isReceivedReady,
    ensureReceivedForFavorites,
    retryReceivedForShare,
    restoreReceivedForRemoteGroup,
    waitForReceived,
    start,
    stop,
  };

  return {
    guestCrossRegion,
    refresh,
    leave,
    invalidateRegion,
    markPresentAndRefresh,
    onStateChanged(listener: () => void): () => void {
      stateChangeListeners.add(listener);
      return () => { stateChangeListeners.delete(listener); };
    },
    onPeerClosed(listener: (wirePeer: string | null) => void): () => void {
      peerClosedListeners.add(listener);
      return () => { peerClosedListeners.delete(listener); };
    },
    inspectExecutorPeer,
    hasShare: (shareId: string) => stateForShare(liveRuntime(), shareId) !== null,
    hasReadyLink(peerKey: string): boolean {
      const rt = liveRuntime();
      const peer = parseProviderSharePeer(peerKey);
      const client = rt && peer?.role === 'host' ? stateForShare(rt, peer.shareId)?.client ?? null : null;
      return !!client && !isClientStopped(client) && client.isLinkReady(peerKey) && !client.needsLinkRecovery(peerKey);
    },
    capturePeerHandle,
    captureAvailabilityContext(shareId: string) {
      const rt = liveRuntime();
      const state = stateForShare(rt, shareId);
      if (!rt || !state?.credential || state.expiresAt <= clock.wall()) return null;
      const credential = state.credential, apiBase = state.apiBase;
      const assertSession = () => {
        rt.abort.signal.throwIfAborted();
        if (!current(rt) || stateForShare(rt, shareId) !== state || state.credential !== credential || state.expiresAt <= clock.wall()) {
          throw new Error('Provider share session changed');
        }
        ports.assertWritable();
      };
      return {
        signal: rt.abort.signal,
        assertSession,
        send: (requestPath: string, body: unknown, init: Omit<HostCrossRegionLivePeerRequest, 'credential'>) =>
          ports.peerRequest(apiBase, requestPath, body, { ...init, credential }),
      };
    },
    confirmedShareIds(local: { region: Region; confirmed: boolean; shareIds: Iterable<string> }): ReadonlySet<string> | null {
      const rt = liveRuntime();
      if (!rt) return null;
      const confirmed = [
        ...(local.confirmed ? [local.region] : []),
        ...membershipConfirmedCrossRegions(rt.regions.values()).filter(region => region !== local.region),
      ];
      const ids = (region: Region) => region === local.region ? local.shareIds : (rt.regions.get(region)?.shares ?? []).map(share => share.shareId);
      return fullRegionConfirmedShareIds(confirmed, { cn: ids('cn'), global: ids('global') });
    },
    activeClientCount: () => {
      const rt = liveRuntime();
      if (!rt) return 0;
      let count = 0;
      for (const state of rt.regions.values()) if (state.client && !isClientStopped(state.client)) count += 1;
      return count;
    },
  };
}

export type HostCrossRegionLiveCore = ReturnType<typeof createHostCrossRegionLiveCore>;
