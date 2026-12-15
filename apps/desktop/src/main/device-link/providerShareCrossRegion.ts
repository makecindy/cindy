import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { app } from 'electron';

import { createPeerRestartClientObserver } from './peerRestartNotice.js';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  PROVIDER_METADATA_TRUST_MS,
  DeviceLinkClient,
  DeviceLinkError,
  isProviderAccessDeniedError,
  normalizeAgentNetReportedName,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  parseProviderSharePeer,
  providerShareLinkRegion,
  providerShareParsers,
  type InvokeResultPayload,
  type ProviderShareInvitationIntent,
  type ProviderShareLinkPreview,
  type ProviderShareReceived,
  type ProviderShareRequestState,
} from '@cindy/device-link';

import { getActiveAuthRealm, getAuthState, getCurrentUserId, getDeviceId } from '../authManager.js';
import { getClientEndpointForRealm, loadClientEndpointsForRealm } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import { openLinkWebSocket } from './linkWebSocket.desktop.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { deviceName } from './deviceName.js';
import { desktopDirectRuntime } from './directLink.js';
import { type ProviderMetadataReadOptions, invokeProviderMetadataContinuity } from './providerMetadataContinuity.js';
import { fetchIdentityCard, rethrowProviderShareError, sha256Hex } from './providerShareApi.js';
import type { ProviderShareRegionBudget } from '../../shared/providerShare.js';

const log = createLogger('provider-share:cross-region');

type Region = 'cn' | 'global';

const API_PREFIX = '/api/device-link/provider-shares/x';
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
const ONLINE_WAIT_MS = 8_000;
const MARKER_FILE = 'provider-share-regions.json';
const GROUP_RECOVERY_INTERVAL_MS = 30_000;

export interface CrossRegionPeerRestartEvent {
  type: 'restarting' | 'recovered' | 'terminally-closed';
  peer: string;
}

export interface CrossRegionEvents {
  changed(): void;
  catalogChanged?(agentDeviceId: string): void;
  peerRestart?(event: CrossRegionPeerRestartEvent): void;
}

interface RegionState {
  region: Region;
  apiBase: string;
  credential: string | null;
  expiresAt: number;
  directoryReadSupported: boolean;
  sessionRenewAt: { wall: number; mono: number };
  readingDirectory: boolean;
  shares: ProviderShareReceived[];
  client: DeviceLinkClient | null;
  refreshing: Promise<void> | null;
  refreshingRevision: number;
  timer: ReturnType<typeof setTimeout> | null;
  failures: number;
  rateLimitFailures: number;
  lastFailureWasNetwork: boolean;
  loaded: boolean;
  listConfirmed: boolean;
  viewAnchor: ViewAnchor | null;
  requestRevision: number;
}

interface RateLimitCooldown {
  wallUntil: number;
  monoUntil: number;
  failures: number;
}

interface RateLimitFailure {
  rateLimited: boolean;
  retryAt?: number;
}

interface Runtime {
  events: CrossRegionEvents;
  account: string;
  regions: Map<Region, RegionState>;
  stopped: boolean;
  groupRecovery: Promise<void> | null;
  nextGroupRecoveryAt: number;
}

interface ViewAnchor {
  id: string;
  order: number;
  region: Region;
  wall: number;
  mono: number;
}

let runtime: Runtime | null = null;
let userDataDir: string | null = null;
let markerWrites: Promise<void> = Promise.resolve();
let viewAnchorSequence = 0;
const rateLimitCooldowns = new Map<string, RateLimitCooldown>();

function randomJitterMs(spanMs: number): number {
  if (spanMs <= 0) return 0;
  const unit = Math.min(Math.max(Math.random(), 0), 1);
  return Math.floor(unit * spanMs);
}

function rateLimitKey(account: string, region: Region): string {
  return `${account}:${region}`;
}

function getActiveRateLimitCooldown(account: string, region: Region): { remainingMs: number; failures: number } | null {
  const key = rateLimitKey(account, region);
  const entry = rateLimitCooldowns.get(key);
  if (!entry) return null;
  const remainingMs = Math.max(0, Math.min(entry.wallUntil - Date.now(), entry.monoUntil - performance.now()));
  if (remainingMs <= 0) {
    rateLimitCooldowns.delete(key);
    return null;
  }
  return { remainingMs, failures: entry.failures };
}

function recordRateLimitCooldown(account: string, region: Region, delayMs: number, failures: number): void {
  const nowWall = Date.now();
  const nowMono = performance.now();
  for (const [key, entry] of rateLimitCooldowns) {
    if (Math.min(entry.wallUntil - nowWall, entry.monoUntil - nowMono) <= 0) {
      rateLimitCooldowns.delete(key);
    }
  }
  if (delayMs <= 0) return;
  const key = rateLimitKey(account, region);
  const existing = rateLimitCooldowns.get(key);
  const wallUntil = Math.max(existing?.wallUntil ?? 0, nowWall + delayMs);
  const monoUntil = Math.max(existing?.monoUntil ?? 0, nowMono + delayMs);
  rateLimitCooldowns.set(key, {
    wallUntil,
    monoUntil,
    failures: Math.max(existing?.failures ?? 0, failures),
  });
}

function clearRateLimitCooldown(account: string, region: Region): void {
  rateLimitCooldowns.delete(rateLimitKey(account, region));
}

function readRateLimitFailure(error: unknown): RateLimitFailure {
  if (!error || typeof error !== 'object') return { rateLimited: false };
  const row = error as { code?: unknown; statusCode?: unknown; status?: unknown; httpStatus?: unknown; retryAt?: unknown };
  const status = row.statusCode ?? row.status ?? row.httpStatus;
  const retryAt = typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) ? row.retryAt : undefined;
  const rateLimited = status === 429 || row.code === 'RATE_LIMITED' || (retryAt !== undefined && retryAt > Date.now());
  return { rateLimited, retryAt };
}

function computeFailureBackoffMs(
  target: RegionState,
  rateLimit: RateLimitFailure,
  now: number,
  nextFailures: number,
  nextRateLimitFailures: number,
): number {
  if (rateLimit.rateLimited) {
    const confirmedEmpty = target.loaded && target.shares.length === 0;
    const expMs = confirmedEmpty
      ? Math.min(RATE_LIMIT_BACKOFF_MAX_MS, EMPTY_DISCOVERY_MIN_MS * 2 ** Math.min(nextRateLimitFailures - 1, 2))
      : Math.min(RATE_LIMIT_BACKOFF_MAX_MS, RATE_LIMIT_BACKOFF_BASE_MS * 2 ** Math.min(nextRateLimitFailures - 1, 4));
    const retryAfterMs = rateLimit.retryAt !== undefined
      ? Math.min(RATE_LIMIT_BACKOFF_MAX_MS, Math.max(0, rateLimit.retryAt - now))
      : 0;
    const baseMs = Math.max(expMs, retryAfterMs);
    const jitterSpan = Math.min(
      RATE_LIMIT_JITTER_MAX_MS,
      Math.max(RATE_LIMIT_JITTER_MIN_MS, Math.round(baseMs * FAILURE_BACKOFF_JITTER_RATIO)),
    );
    return baseMs + randomJitterMs(jitterSpan);
  }
  const baseMs = Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * 2 ** Math.min(nextFailures - 1, 5));
  return baseMs + randomJitterMs(Math.round(baseMs * FAILURE_BACKOFF_JITTER_RATIO));
}

function makeViewAnchor(region: Region, wall: number, mono: number): ViewAnchor {
  const order = ++viewAnchorSequence;
  return { id: 'cross:' + region + ':' + wall + ':' + mono + ':' + order, order, region, wall, mono };
}

function viewAnchorBudget(anchor: ViewAnchor): ProviderShareRegionBudget {
  const generatedAt = Date.now();
  const remainingMs = Math.max(0, Math.min(
    PROVIDER_METADATA_TRUST_MS - Math.max(0, generatedAt - anchor.wall),
    PROVIDER_METADATA_TRUST_MS - Math.max(0, performance.now() - anchor.mono),
  ));
  return { id: anchor.id, order: anchor.order, remainingMs, generatedAt };
}
let sharePermissionSequence = 0;
const sharePermissionEpochs = new WeakMap<ProviderShareReceived, number>();
let hostOnlineSequence = 0;
const shareHostOnline = new WeakMap<ProviderShareReceived, { sequence: number; online: boolean }>();

function sharePermissionFingerprint(share: ProviderShareReceived): string {
  return JSON.stringify([share.shareId, share.memberId, share.providerId, share.hostDeviceId, share.status]);
}

function preserveNewerHostOnline(previous: readonly ProviderShareReceived[], next: ProviderShareReceived[],
  requestedSequence: number): ProviderShareReceived[] {
  const before = new Map(previous.map(share => [share.shareId, share]));
  return next.map(share => {
    const previousShare = before.get(share.shareId);
    const live = previousShare ? shareHostOnline.get(previousShare) : undefined;
    if (!previousShare || !live || live.sequence <= requestedSequence
      || sharePermissionFingerprint(previousShare) !== sharePermissionFingerprint(share)) return share;
    const updated = { ...share, ...(share.standbyOnline !== undefined ? { hostDeviceOnline: live.online } : {}), hostOnline: live.online || share.standbyOnline === true, hostCapable: live.online || share.hostCapable };
    shareHostOnline.set(updated, live);
    return updated;
  });
}

function noteSharePermissions(previous: readonly ProviderShareReceived[], next: readonly ProviderShareReceived[]): void {
  const before = new Map(previous.map((share) => [share.shareId, share]));
  for (const share of next) {
    const previousShare = before.get(share.shareId);
    const previousEpoch = previousShare ? sharePermissionEpochs.get(previousShare) : undefined;
    if (previousEpoch !== undefined && previousShare
      && sharePermissionFingerprint(previousShare) === sharePermissionFingerprint(share)) {
      sharePermissionEpochs.set(share, previousEpoch);
    } else {
      sharePermissionEpochs.set(share, ++sharePermissionSequence);
    }
  }
}

function peerRegion(): Region {
  return getActiveAuthRealm() === 'cn' ? 'global' : 'cn';
}

function accountKey(): string | null {
  const id = getCurrentUserId();
  return id ? sha256Hex(`${getActiveAuthRealm()}:${id}`) : null;
}

function current(rt: Runtime): boolean {
  return runtime === rt && !rt.stopped && getAuthState().isAuthenticated && accountKey() === rt.account;
}

function isAuthoritativeShareListDenial(error: unknown): boolean {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown } : {};
  if (row.code === 'PROVIDER_SHARE_CROSS_REGION_DISABLED'
    || (typeof row.message === 'string' && row.message.startsWith('[PROVIDER_SHARE_CROSS_REGION_DISABLED]'))) {
    return false;
  }
  const status = row.statusCode ?? row.status;
  return isProviderAccessDeniedError(error) || status === 401 || status === 403;
}

function markerPath(): string | null {
  return userDataDir ? path.join(userDataDir, 'remote-agent', MARKER_FILE) : null;
}

function readMarkers(field: 'accounts' | 'emptyAccounts' = 'accounts', file = markerPath()): Record<string, Region[]> {
  if (!file) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; accounts?: unknown; emptyAccounts?: unknown };
    const records = parsed[field];
    if (parsed.version !== 1 || !records || typeof records !== 'object') return {};
    const out: Record<string, Region[]> = {};
    for (const [key, value] of Object.entries(records as Record<string, unknown>)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(value)) continue;
      out[key] = value.filter((item): item is Region => item === 'cn' || item === 'global');
    }
    return out;
  } catch {
    return {};
  }
}

function writeMarker(account: string, region: Region, present: boolean, confirmedEmpty = false, isCurrent = () => true): Promise<void> {
  const file = markerPath();
  if (!file) return Promise.resolve();
  const write = markerWrites.then(() => writeMarkerFile(file, account, region, present, confirmedEmpty, isCurrent));
  markerWrites = write.catch(() => undefined);
  return write;
}

async function writeMarkerFile(file: string, account: string, region: Region, present: boolean, confirmedEmpty: boolean, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return;
  const markers = readMarkers('accounts', file);
  const emptyAccounts = readMarkers('emptyAccounts', file);
  const emptyRegions = new Set(emptyAccounts[account] ?? []);
  if (confirmedEmpty && !present) emptyRegions.add(region);
  else emptyRegions.delete(region);
  if (emptyRegions.size > 0) emptyAccounts[account] = [...emptyRegions];
  else delete emptyAccounts[account];
  const regions = new Set(markers[account] ?? []);
  if (present) regions.add(region);
  else regions.delete(region);
  if (regions.size > 0) markers[account] = [...regions];
  else delete markers[account];
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  try {
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, accounts: markers, emptyAccounts }), { encoding: 'utf8', mode: 0o600 });
    if (isCurrent()) await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

async function peerApiBase(region: Region): Promise<string> {
  await loadClientEndpointsForRealm(region);
  return getClientEndpointForRealm(region, 'deviceLinkApiBaseUrl');
}

async function peerRequest(
  base: string,
  pathname: string,
  body: unknown,
  credential?: string,
  preSend?: () => void,
  expectedErrors?: readonly { status: number }[],
): Promise<Record<string, unknown>> {
  let observedRetryAt: number | undefined;
  try {
    const value = await serverApiFetch<unknown>(`${API_PREFIX}${pathname}`, {
      method: 'POST',
      body,
      baseUrl: preSend ? () => { preSend(); return base; } : base,
      token: null,
      skipAutoRefresh: true,
      skipSessionInvalidation: true,
      ...(credential ? { headers: { Authorization: `ProviderShareGuest ${credential}` } } : {}),
      timeoutMs: 15_000,
      cache: 'no-store',
      logLabel: API_PREFIX,
      redactErrorDetails: true,
      ...(expectedErrors ? { expectedErrors } : {}),
      onRetryAfter: (retryAt) => { observedRetryAt = retryAt; },
      allowedRedactedErrorCodes: [
        'NOT_FOUND', 'CONFLICT', 'PERMISSION_DENIED', 'INVALID_PARAMS', 'BAD_REQUEST', 'RATE_LIMITED',
        'PROVIDER_SHARE_LINK_USED', 'PROVIDER_SHARE_LINK_EXPIRED', 'PROVIDER_SHARE_SELF', 'PROVIDER_SHARE_ALREADY_MEMBER',
        'PROVIDER_SHARE_IDENTITY_INVALID', 'PROVIDER_SHARE_CROSS_REGION_DISABLED',
      ],
    });
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid provider share response');
    return value as Record<string, unknown>;
  } catch (error) {
    const rawStatus = error && typeof error === 'object'
      ? ((error as { statusCode?: unknown; status?: unknown }).statusCode ?? (error as { status?: unknown }).status)
      : undefined;
    const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    try {
      rethrowProviderShareError(error);
    } catch (mappedError) {
      if (mappedError && typeof mappedError === 'object') {
        const row = mappedError as { statusCode?: unknown; retryAt?: unknown };
        if (observedRetryAt !== undefined) {
          if (row.statusCode === undefined) row.statusCode = 429;
          if (row.retryAt === undefined) row.retryAt = observedRetryAt;
        } else if (pathname.startsWith('/availability/') && row.statusCode === undefined) {
          if (rawStatus === 400 || rawStatus === 404 || rawStatus === 409) row.statusCode = rawStatus;
          else if (rawCode === 'CONFLICT') row.statusCode = 409;
        }
      }
      throw mappedError;
    }
  }
}

export async function crossRegionOfIntent(intent: ProviderShareInvitationIntent, localBase: string): Promise<Region | null> {
  if (providerShareLinkRegion(intent, { local: localBase }) === 'local') return null;
  const region = peerRegion();
  let base: string;
  try {
    base = await peerApiBase(region);
  } catch {
    throwIpcError('REGION_MISMATCH', 'This link belongs to another Cindy service');
  }
  if (providerShareLinkRegion(intent, { peer: base }) !== 'peer') throwIpcError('INVALID_PARAMS', 'Unknown provider share service');
  return region;
}

async function recoverExistingMembership(rt: Runtime | null, region: Region, error: unknown): Promise<void> {
  if (!rt || !current(rt) || !error || typeof error !== 'object'
    || !('code' in error) || error.code !== 'PROVIDER_SHARE_ALREADY_MEMBER') return;
  const state = rt.regions.get(region);
  if (state) {
    state.requestRevision += 1;
    if (state.shares.length === 0) state.loaded = false;
  }
  await writeMarker(rt.account, region, true, false, () => current(rt)).catch((error) =>
    log.warn('cross-region marker write failed', { error: String(error) }));
  if (current(rt)) await refreshRegion(rt, region, { force: true });
}

function assertRequestCurrent(rt: Runtime | null, account: string | null): void {
  if (!account || accountKey() !== account || runtime !== rt || (rt && !current(rt))) {
    throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  }
}

export async function crossRegionPreview(region: Region, invitation: string): Promise<ProviderShareLinkPreview> {
  const account = accountKey();
  const rt = runtime;
  const base = await peerApiBase(region);
  assertRequestCurrent(rt, account);
  const identityCard = await fetchIdentityCard('share-request', sha256Hex(invitation));
  assertRequestCurrent(rt, account);
  const value = await peerRequest(base, '/preview', { invitation, identityCard }).catch(async (error: unknown) => {
    await recoverExistingMembership(rt, region, error);
    throw error;
  });
  return providerShareParsers.preview(value);
}

export interface CrossRegionRequest {
  state: ProviderShareRequestState;
  requestToken: string;
}

export async function crossRegionSendRequest(region: Region, invitation: string): Promise<CrossRegionRequest> {
  const account = accountKey();
  if (!account) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Not signed in');
  const rt = runtime;
  const base = await peerApiBase(region);
  assertRequestCurrent(rt, account);
  const identityCard = await fetchIdentityCard('share-request', sha256Hex(invitation));
  assertRequestCurrent(rt, account);
  const value = await peerRequest(base, '/requests', { invitation, identityCard }).catch(async (error: unknown) => {
    await recoverExistingMembership(rt, region, error);
    throw error;
  });
  const result = { state: providerShareParsers.requestState(value), requestToken: providerShareParsers.secret(value.requestToken) };
  if (rt && current(rt) && rt.account === account) {
    const state = rt.regions.get(region);
    if (state) {
      state.requestRevision += 1;
      if (state.shares.length === 0) state.loaded = false;
    }
  }
  await writeMarker(account, region, true).catch((error) => log.warn('cross-region marker write failed', { error: String(error) }));
  return result;
}

export async function crossRegionGetRequest(region: Region, requestId: string, requestToken: string): Promise<ProviderShareRequestState> {
  const base = await peerApiBase(region);
  return providerShareParsers.requestState(await peerRequest(base, `/requests/${encodeURIComponent(requestId)}`, { requestToken }));
}

export async function crossRegionWithdraw(region: Region, requestId: string, requestToken: string): Promise<void> {
  const base = await peerApiBase(region);
  await peerRequest(base, `/requests/${encodeURIComponent(requestId)}/withdraw`, { requestToken });
}

function noteHostOnline(rt: Runtime | null, state: RegionState, client: DeviceLinkClient,
  peerKey: string, online: boolean, permissionEpoch?: number): void {
  if (!rt || !current(rt) || state.client !== client || crossRegionClientStopped(client)) return;
  const peer = parseProviderSharePeer(peerKey);
  if (peer?.role !== 'host') return;
  const share = state.shares.find(entry => entry.shareId === peer.shareId
    && entry.hostDeviceId === peer.deviceId && entry.status === 'active');
  if (!share || (permissionEpoch !== undefined && crossRegionShareEpoch(share) !== permissionEpoch)) return;
  const live = { sequence: ++hostOnlineSequence, online };
  shareHostOnline.set(share, live);
  const hostCapable = online || share.hostCapable;
  if ((share.hostDeviceOnline ?? share.hostOnline) === online && share.hostCapable === hostCapable) return;
  const updated = { ...share, ...(share.standbyOnline !== undefined ? { hostDeviceOnline: online } : {}), hostOnline: online || share.standbyOnline === true, hostCapable };
  shareHostOnline.set(updated, live);
  const next = state.shares.map(entry => entry === share ? updated : entry);
  noteSharePermissions(state.shares, next);
  state.shares = next;
  rt.events.changed();
}

function createClient(rt: Runtime, state: RegionState): DeviceLinkClient {
  const wsUrl = state.apiBase.replace(/^http/, 'ws') + WS_PATH;
  const client = new DeviceLinkClient({
    directRuntime: { capacity: desktopDirectRuntime.capacity,
      create: (id, events, options) => desktopDirectRuntime.create(id, events, options) },
    getWsUrl: () => wsUrl,
    authorizationScheme: 'ProviderShareGuest',
    getToken: async () => {
      if (!current(rt)) return null;
      if (!state.credential || Date.now() > state.expiresAt - CREDENTIAL_REFRESH_MARGIN_MS) {
        await refreshRegion(rt, state.region, { renewCredential: true });
      }
      return state.credential;
    },
    getHello: () => ({
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
      deviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'),
      platform: process.platform,
      appVersion: app.getVersion(),
      remoteControlEnabled: false,
      busy: false,
    }),
    createWebSocket: (url, headers) => openLinkWebSocket('device-link', url, { headers }),
    logger: {
      debug: (...args) => log.debug(...args),
      info: (...args) => log.info(...args),
      warn: (...args) => log.warn(...args),
      error: (...args) => log.error(...args),
    },
    timing: { pingIntervalMs: 15_000 },
  });
  const restartObserver = createPeerRestartClientObserver(
    (event) => rt.events.peerRestart?.(event),
    () => current(rt) && state.client === client,
  );
  client.onPeerStreamAccepted?.((peer) => {
    restartObserver.onPeerStreamAccepted(peer);
  });
  client.onFrame?.(frame => {
    if (!current(rt) || state.client !== client || !frame.src) return;
    if (restartObserver.onFrame(frame)) return;
    if (frame.kind !== 'push') return;
    noteHostOnline(rt, state, client, frame.src, true);
    const peer = parseProviderSharePeer(frame.src);
    const payload = frame.payload as { channel?: unknown };
    if (!state.listConfirmed || peer?.role !== 'host' || payload?.channel !== 'maker:provider:changed') return;
    if (state.shares.some(share => share.shareId === peer.shareId && share.hostDeviceId === peer.deviceId && share.status === 'active')) {
      rt.events.catalogChanged?.(`share:${peer.shareId}`);
    }
  });
  client.start();
  return client;
}

function scheduleRetry(rt: Runtime, state: RegionState, delayMs: number): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  if (!current(rt)) return;
  state.timer = setTimeout(() => { void refreshRegion(rt, state.region); }, Math.max(0, delayMs));
  (state.timer as { unref?: () => void }).unref?.();
}

function scheduleRefresh(rt: Runtime, state: RegionState): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  if (!current(rt)) return;
  const sessionDelay = Math.max(sessionRefreshDelay(state),
    state.sessionRenewAt.mono - SESSION_REFRESH_MS + SESSION_RETRY_MIN_MS - performance.now());
  const baseDelay = state.shares.length > 0
    ? state.directoryReadSupported && state.viewAnchor
      ? Math.min(sessionDelay, Math.max(60_000, viewAnchorBudget(state.viewAnchor).remainingMs - DIRECTORY_REFRESH_MARGIN_MS))
      : sessionDelay
    : EMPTY_DISCOVERY_MIN_MS + randomJitterMs(EMPTY_DISCOVERY_JITTER_MS);
  const cooldown = getActiveRateLimitCooldown(rt.account, state.region);
  const delay = cooldown ? Math.max(baseDelay, cooldown.remainingMs) : baseDelay;
  state.timer = setTimeout(() => { void refreshRegion(rt, state.region); }, delay);
  (state.timer as { unref?: () => void }).unref?.();
}

function sessionRefreshDelay(state: RegionState): number {
  const renewIn = Math.min(state.sessionRenewAt.wall - Date.now(), state.sessionRenewAt.mono - performance.now());
  return Math.max(0, state.credential ? Math.min(renewIn, state.expiresAt - CREDENTIAL_REFRESH_MARGIN_MS - Date.now()) : renewIn);
}

function initialRegionState(region: Region, loaded = false): RegionState {
  return { region, apiBase: '', credential: null, expiresAt: 0, shares: [], client: null, refreshing: null, refreshingRevision: 0, timer: null, failures: 0, rateLimitFailures: 0, lastFailureWasNetwork: false, loaded, viewAnchor: null, requestRevision: 0,
    listConfirmed: false, directoryReadSupported: false, sessionRenewAt: { wall: 0, mono: 0 }, readingDirectory: false };
}

function refreshRegion(rt: Runtime, region: Region, options?: { force?: boolean; renewCredential?: boolean }): Promise<void> {
  let state = rt.regions.get(region);
  if (state?.refreshing) {
    return state.refreshingRevision === state.requestRevision && !(options?.renewCredential && state.readingDirectory) ? state.refreshing
      : state.refreshing.then(() => current(rt) ? refreshRegion(rt, region, options) : undefined);
  }
  if (!state) {
    state = initialRegionState(region);
    rt.regions.set(region, state);
  }
  const target = state;
  if (!options?.force) {
    const cooldown = getActiveRateLimitCooldown(rt.account, region);
    if (cooldown) {
      target.failures = Math.max(target.failures, cooldown.failures);
      target.rateLimitFailures = Math.max(target.rateLimitFailures, cooldown.failures);
      scheduleRetry(rt, target, cooldown.remainingMs);
      return Promise.resolve();
    }
  }
  if (target.timer) clearTimeout(target.timer);
  target.timer = null;
  const revision = target.requestRevision;
  target.refreshingRevision = revision;
  const directoryCredential = !options?.renewCredential && target.directoryReadSupported && sessionRefreshDelay(target) > 0
    ? target.credential : null;
  target.readingDirectory = directoryCredential !== null;
  const isCurrent = () => current(rt) && target.requestRevision === revision;
  const run = (async () => {
    const requestedWall = Date.now();
    const requestedMono = performance.now();
    try {
      const deviceId = getDeviceId();
      if (!deviceId) return;
      const base = directoryCredential ? target.apiBase : await peerApiBase(region);
      if (!isCurrent()) return;
      const identityCard = directoryCredential ? null : await fetchIdentityCard('share-session', sha256Hex(deviceId));
      if (!isCurrent()) return;
      const requestedHostOnlineSequence = hostOnlineSequence;
      const value = directoryCredential ? await peerRequest(base, '/directory', {}, directoryCredential) : await peerRequest(base, '/session', {
        identityCard,
        deviceId,
        deviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'),
        platform: process.platform,
      });
      if (!isCurrent()) return;
      const shares = providerShareParsers.receivedList(value);
      const credential = directoryCredential ? (shares.length > 0 ? directoryCredential : null)
        : value.credential === null || value.credential === undefined ? null : providerShareParsers.secret(value.credential);
      const expiresAt = directoryCredential ? (credential ? target.expiresAt : 0)
        : credential ? Date.parse(providerShareParsers.timestamp(value.expiresAt)) : 0;
      state = target;
      state.failures = 0;
      state.rateLimitFailures = 0;
      clearRateLimitCooldown(rt.account, region);
      state.apiBase = base;
      state.credential = credential;
      state.expiresAt = expiresAt;
      if (!directoryCredential) {
        state.directoryReadSupported = value.directoryReadSupported === true;
        state.sessionRenewAt = { wall: requestedWall + SESSION_REFRESH_MS, mono: requestedMono + SESSION_REFRESH_MS };
      }
      const previousShares = state.shares;
      state.shares = preserveNewerHostOnline(previousShares, shares, requestedHostOnlineSequence);
      state.listConfirmed = true;
      noteSharePermissions(previousShares, state.shares);
      state.loaded = true;
      if (shares.length === 0 || !credential) {
        state.client?.stop();
        state.client = null;
      }
      await writeMarker(rt.account, region, shares.length > 0 && !!credential, shares.length === 0, isCurrent).catch((error) =>
        log.warn('cross-region marker write failed', { error: String(error) }));
      if (!isCurrent()) return;
      state.viewAnchor = makeViewAnchor(region, requestedWall, requestedMono);
      if (shares.length > 0 && credential && !state.client) {
        state.client = createClient(rt, state);
      }
      scheduleRefresh(rt, state);
      rt.events.changed();
    } catch (error) {
      const rateLimit = readRateLimitFailure(error);
      const nextFailures = target.failures + 1;
      const nextRateLimitFailures = rateLimit.rateLimited ? target.rateLimitFailures + 1 : target.rateLimitFailures;
      const delayMs = computeFailureBackoffMs(target, rateLimit, Date.now(), nextFailures, nextRateLimitFailures);
      if (rateLimit.rateLimited) {
        recordRateLimitCooldown(rt.account, region, delayMs, nextRateLimitFailures);
      }
      if (isCurrent()) {
        const wasConfirmed = target.listConfirmed;
        target.listConfirmed = false;
        const activeCooldown = getActiveRateLimitCooldown(rt.account, region);
        const effectiveDelayMs = activeCooldown ? Math.max(delayMs, activeCooldown.remainingMs) : delayMs;
        log.warn('cross-region session refresh failed', {
          region,
          rateLimited: rateLimit.rateLimited,
          retryInMs: effectiveDelayMs,
          error: error instanceof Error ? error.message : String(error),
        });
        if (isAuthoritativeShareListDenial(error)) {
          target.shares = [];
          target.loaded = true;
          target.client?.stop();
          target.client = null;
          target.credential = null;
          target.expiresAt = 0;
          rt.events.changed();
        } else if (wasConfirmed) {
          rt.events.changed();
        }
        target.lastFailureWasNetwork = !rateLimit.rateLimited && error instanceof Error
          && error.message.startsWith('[DEVICE_LINK_NOT_CONNECTED]');
        target.failures = nextFailures;
        target.rateLimitFailures = nextRateLimitFailures;
        scheduleRetry(rt, target, effectiveDelayMs);
      }
    } finally {
      target.refreshing = null;
      if (current(rt) && target.requestRevision !== revision) scheduleRefresh(rt, target);
    }
  })();
  target.refreshing = run;
  return run;
}

export function startProviderShareCrossRegion(events: CrossRegionEvents, options: { userDataDir: string }): void {
  stopProviderShareCrossRegion();
  userDataDir = options.userDataDir;
  const account = accountKey();
  if (!account || !getAuthState().isAuthenticated) return;
  const rt: Runtime = { events, account, regions: new Map(), stopped: false, groupRecovery: null, nextGroupRecoveryAt: 0 };
  runtime = rt;
  void refreshRegion(rt, peerRegion());
}

export function stopProviderShareCrossRegion(): void {
  const rt = runtime;
  if (!rt) return;
  rt.stopped = true;
  for (const state of rt.regions.values()) {
    if (state.timer) clearTimeout(state.timer);
    state.client?.stop();
    state.client = null;
    state.credential = null;
  }
  runtime = null;
}

export function refreshProviderShareCrossRegion(region: Region): Promise<void> {
  const rt = runtime;
  return rt && current(rt) ? refreshRegion(rt, region, { force: true }) : Promise.resolve();
}

export function restoreCrossRegionReceivedForRemoteGroup(shareIds: readonly string[]): Promise<void> {
  const rt = runtime;
  if (!rt || !current(rt) || shareIds.length === 0) return Promise.resolve();
  const region = peerRegion();
  const state = rt.regions.get(region);
  if (shareIds.every((id) => state?.shares.some((share) => share.shareId === id))) return Promise.resolve();
  if (rt.groupRecovery) return rt.groupRecovery;
  if (state?.refreshing) return state.refreshing;
  if ((state?.failures && state.timer) || getActiveRateLimitCooldown(rt.account, region) || Date.now() < rt.nextGroupRecoveryAt) return Promise.resolve();
  rt.nextGroupRecoveryAt = Date.now() + GROUP_RECOVERY_INTERVAL_MS;
  if (state && state.shares.length === 0) state.loaded = false;
  const run = (async () => {
    await writeMarker(rt.account, region, true, false, () => current(rt)).catch((error) =>
      log.warn('cross-region marker write failed', { error: String(error) }));
    if (current(rt)) await refreshRegion(rt, region);
  })().finally(() => { rt.groupRecovery = null; });
  rt.groupRecovery = run;
  return run;
}

export function retryCrossRegionReceivedForShare(shareId: string): Promise<void> | undefined {
  const rt = runtime;
  if (!rt || !current(rt)) return;
  const state = stateForShare(shareId);
  if (!state || state.listConfirmed || !state.shares.some(share => share.shareId === shareId && share.status === 'active')) return;
  if (state.refreshing) return state.refreshing;
  if (state.lastFailureWasNetwork && state.failures === 1 && !getActiveRateLimitCooldown(rt.account, state.region)) {
    return refreshRegion(rt, state.region);
  }
}

export async function waitForCrossRegionReceived(): Promise<boolean> {
  const rt = runtime;
  if (!rt) return true;
  if (!current(rt)) return false;
  await rt.groupRecovery;
  const state = rt.regions.get(peerRegion());
  await state?.refreshing;
  return current(rt) && isCrossRegionReceivedReady() && !state?.failures;
}

export function getCrossRegionReceived(): ProviderShareReceived[] {
  return runtime && current(runtime) ? [...runtime.regions.values()].flatMap((state) => state.shares) : [];
}

export function ensureCrossRegionReceivedForFavorites(regions: readonly Region[]): void {
  const rt = runtime;
  const region = peerRegion();
  if (!rt || !current(rt) || !regions.includes(region)) return;
  const state = rt.regions.get(region);
  if (!state?.loaded && !state?.refreshing && !state?.timer && !getActiveRateLimitCooldown(rt.account, region)) {
    void refreshRegion(rt, region);
  }
}

export function isCrossRegionReceivedComplete(): boolean {
  const rt = runtime;
  if (!rt || !current(rt)) return false;
  return rt.regions.get(peerRegion())?.loaded === true;
}

export function getConfirmedCrossRegionReceivedRegions(): Region[] {
  const rt = runtime;
  return rt && current(rt) ? [...rt.regions.values()].filter((state) => state.loaded).map((state) => state.region) : [];
}

export function getMembershipConfirmedCrossRegionReceivedRegions(): Region[] {
  const rt = runtime;
  return rt && current(rt) ? [...rt.regions.values()].filter(state => state.loaded && state.listConfirmed).map(state => state.region) : [];
}

export function isCrossRegionShareListUnavailable(shareId: string): boolean {
  return stateForShare(shareId)?.listConfirmed === false;
}

export function hasUnconfirmedCrossRegionReceivedList(): boolean {
  const rt = runtime;
  return !!rt && current(rt) && [...rt.regions.values()].some(state => !state.listConfirmed);
}

export function getUnavailableCrossRegionShareIds(): string[] {
  const rt = runtime;
  if (!rt || !current(rt)) return [];
  return [...rt.regions.values()].flatMap(state => state.listConfirmed ? [] : state.shares.map(share => share.shareId));
}

export function getConfirmedCrossRegionRegionBudgets(): Partial<Record<Region, ProviderShareRegionBudget>> {
  const rt = runtime;
  if (!rt || !current(rt)) return {};
  const budgets: Partial<Record<Region, ProviderShareRegionBudget>> = {};
  for (const state of rt.regions.values()) {
    if (state.loaded && state.viewAnchor) budgets[state.region] = viewAnchorBudget(state.viewAnchor);
  }
  return budgets;
}

export function isCrossRegionReceivedReady(): boolean {
  const rt = runtime;
  if (!rt) return true;
  if (!current(rt)) return false;
  return isCrossRegionReceivedComplete();
}

function stateForShare(shareId: string): RegionState | null {
  for (const state of runtime?.regions.values() ?? []) {
    if (state.shares.some((share) => share.shareId === shareId)) return state;
  }
  return null;
}

export function isCrossRegionShare(shareId: string): boolean {
  return stateForShare(shareId) !== null;
}

export function isCrossRegionProviderShareTarget(peerKey: string): boolean {
  const peer = parseProviderSharePeer(peerKey);
  return peer?.role === 'host' && isCrossRegionShare(peer.shareId);
}

export function retainGuardedCrossRegionInvoke(peerKey: string): (() => void) | undefined {
  const peer = parseProviderSharePeer(peerKey);
  const client = peer?.role === 'host' ? stateForShare(peer.shareId)?.client : null;
  if (!client?.isLinkReady(peerKey) || client.needsLinkRecovery(peerKey)) return undefined;
  return client.retainPendingRequestTo(peerKey);
}

export async function renewCrossRegionProviderShareLink(peerKey: string): Promise<void> {
  const rt = runtime;
  const peer = parseProviderSharePeer(peerKey);
  const state = peer ? stateForShare(peer.shareId) : null;
  const client = state?.client ?? null;
  if (!client) throw new DeviceLinkError('NOT_CONNECTED', 'cross-region provider share is not connected');
  const share = peer ? crossRegionShareState(rt, peer) : null;
  const epoch = share ? crossRegionShareEpoch(share) : 0;
  const assertActive = () => {
    if (!peer || peer.role !== 'host' || !state || stateForShare(peer.shareId) !== state
      || state.client !== client || crossRegionClientStopped(client) || !crossRegionShareActive(rt, peer, epoch)) {
      throw new DeviceLinkError('ACCESS_REVOKED', 'cross-region provider share is not available');
    }
  };
  assertActive();
  await client.waitUntilOnline(ONLINE_WAIT_MS);
  assertActive();
  await client.openLink(peerKey, {
    controllerName: deviceName(), protocolVersion: 1, appVersion: app.getVersion(),
    capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
  });
  assertActive();
}

function crossRegionShareState(rt: Runtime | null, peer: { shareId: string; deviceId: string; role?: string }) {
  if (!rt || !current(rt) || peer.role !== 'host') return null;
  return [...rt.regions.values()].flatMap((state) => state.shares)
    .find((share) => share.shareId === peer.shareId) ?? null;
}

function crossRegionShareEpoch(share: ProviderShareReceived): number {
  const existing = sharePermissionEpochs.get(share);
  if (existing !== undefined) return existing;
  const epoch = ++sharePermissionSequence;
  sharePermissionEpochs.set(share, epoch);
  return epoch;
}

function crossRegionShareActive(rt: Runtime | null, peer: { shareId: string; deviceId: string; role?: string }, epoch?: number): boolean {
  const share = crossRegionShareState(rt, peer);
  return !!share && share.status === 'active' && (epoch === undefined || crossRegionShareEpoch(share) === epoch);
}

function crossRegionClientStopped(client: DeviceLinkClient | null): boolean {
  const status = typeof (client as { getStatus?: () => string } | null)?.getStatus === 'function'
    ? (client as { getStatus: () => string }).getStatus() : undefined;
  return status === 'stopped';
}

export async function crossRegionInvoke(peerKey: string, channel: string, args: unknown[], timeoutMs?: number,
  options?: ProviderMetadataReadOptions & { preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal; liveProviderMetadata?: true }): Promise<InvokeResultPayload> {
  const rt = runtime;
  const peer = parseProviderSharePeer(peerKey);
  const state = peer ? stateForShare(peer.shareId) : null;
  const client = state?.client ?? null;
  const share = peer ? crossRegionShareState(rt, peer) : null;
  const epoch = share ? crossRegionShareEpoch(share) : 0;
  const assertActive = () => {
    if (!peer || peer.role !== 'host' || !state || stateForShare(peer.shareId) !== state
      || state.client !== client || crossRegionClientStopped(client) || !crossRegionShareActive(rt, peer, epoch)) {
      throw new DeviceLinkError('ACCESS_REVOKED', 'cross-region provider share is not available');
    }
  };
  const preSend = () => { assertActive(); options?.preSend?.(); };
  const sendOptions = { ...options, preSend };
  if (options?.liveProviderMetadata) return crossRegionInvokeLive(peerKey, channel, args, timeoutMs, sendOptions);
  return invokeProviderMetadataContinuity(peerKey, channel, args,
    () => crossRegionInvokeLive(peerKey, channel, args, timeoutMs, sendOptions),
    () => { try { preSend(); return true; } catch { return false; } },
    options);
}

async function crossRegionInvokeLive(peerKey: string, channel: string, args: unknown[], timeoutMs?: number,
  options?: { preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal }): Promise<InvokeResultPayload> {
  const rt = runtime;
  const peer = parseProviderSharePeer(peerKey);
  const state = peer ? stateForShare(peer.shareId) : null;
  const client = state?.client;
  if (!state || !client) throw new DeviceLinkError('NOT_CONNECTED', 'cross-region provider share is not connected');
  const share = peer ? crossRegionShareState(rt, peer) : null;
  const epoch = share ? crossRegionShareEpoch(share) : undefined;
  const noteOnline = (online: boolean) => noteHostOnline(rt, state, client, peerKey, online, epoch);
  const preSend = () => options?.preSend?.();
  try {
    preSend();
    if (options?.cancelBeforeWrite) {
      options.cancelBeforeWrite.throwIfAborted();
      if (!client.isLinkReady(peerKey) || client.needsLinkRecovery(peerKey)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready share link');
      }
      return client.invoke(peerKey, { channel, args }, timeoutMs,
        { ...options, preSend });
    }
    if (!client.hasOfflineDirectPath(peerKey)) await client.waitUntilOnline(ONLINE_WAIT_MS);
    preSend();
    const open = async () => {
      preSend();
      await client.openLink(peerKey, {
        controllerName: deviceName(),
        protocolVersion: 1,
        appVersion: app.getVersion(),
        capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      }, undefined, { preSend });
      preSend();
    };
    if (!client.isLinkReady(peerKey)) await open();
    let response: InvokeResultPayload;
    try {
      response = await client.invoke(peerKey, { channel, args }, timeoutMs, { ...options, preSend });
    } catch (error) {
      if (!(error instanceof DeviceLinkError) || error.code !== 'LINK_NOT_OPEN') throw error;
      await open();
      response = await client.invoke(peerKey, { channel, args }, timeoutMs, { ...options, preSend });
    }
    if (response.ok) noteOnline(true);
    else if (response.error.code === 'DEVICE_OFFLINE') noteOnline(false);
    return response;
  } catch (error) {
    if (error instanceof DeviceLinkError && error.code === 'DEVICE_OFFLINE') noteOnline(false);
    throw error;
  }
}

export async function crossRegionLeave(memberId: string, onLeft?: () => void): Promise<boolean> {
  const rt = runtime;
  if (!rt) return false;
  if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  for (const state of rt.regions.values()) {
    if (!state.shares.some((share) => share.memberId === memberId)) continue;
    if (!state.credential) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Cross-region share is not connected');
    await peerRequest(state.apiBase, `/received/${encodeURIComponent(memberId)}/leave`, {}, state.credential);
    if (!current(rt)) return true;
    state.requestRevision++;
    const next = state.shares.filter((share) => share.memberId !== memberId);
    noteSharePermissions(state.shares, next);
    state.shares = next;
    if (next.length === 0) {
      state.client?.stop();
      state.client = null;
      state.credential = null;
      state.expiresAt = 0;
    }
    onLeft?.();
    rt.events.changed();
    await refreshRegion(rt, state.region, { force: true });
    return true;
  }
  return false;
}

export const __testing = {
  peerRegion,
  readMarkers,
  writeMarker,
  setUserDataDir(dir: string | null) {
    userDataDir = dir;
  },
  clearRateLimitCooldowns() {
    rateLimitCooldowns.clear();
  },
};

export async function crossRegionAvailabilityRequest(
  shareId: string,
  action: string,
  body: unknown,
  preSend?: () => void,
  expectedErrors?: readonly { status: number }[],
): Promise<unknown> {
  preSend?.();
  const rt = runtime;
  const state = stateForShare(shareId);
  if (!rt || !current(rt) || !state?.credential || state.expiresAt <= Date.now()) throw new Error('Provider share session unavailable');
  const credential = state.credential;
  const value = await peerRequest(state.apiBase, `/availability/${encodeURIComponent(shareId)}/${action}`, body, credential, preSend, expectedErrors);
  preSend?.();
  if (!current(rt) || stateForShare(shareId) !== state || state.credential !== credential) throw new Error('Provider share session changed');
  return value;
}
