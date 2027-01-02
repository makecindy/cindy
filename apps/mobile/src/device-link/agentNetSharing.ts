import AsyncStorage from '@react-native-async-storage/async-storage';
import { getRandomBytes } from 'expo-crypto';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { DeviceLinkClient, SERVER_RETRY_MAX_WAIT_MS, parseSharedTaskPeer, sharedTaskDeviceId, sharedTaskHostPeer, type DeviceLinkClientOptions, type RoutedDeviceLinkClient, type SharedTaskApi, type SharedTaskIdentity } from '@cindy/device-link';
import { AgentNetSharingClient, AgentNetSharingTransport, AgentNetSocket, NativeTransport, PortableAgentNetClient,
  encodeAgentNetSharingInvitation, isAgentNetDelegationExpired, isAgentNetGuestAuthRejection,
  parseAgentNetSharingInvitation, syncAgentNetSharingOrigins, toBase64Url, utf8,
  type AgentNetSharingInvitation, type BinarySocket, type SessionConfig, type SessionHandle, type SharingRequestOptions } from '@cindy/agent-net/portable';
import { agentNetMediaBinding, agentNetSharingSubject, sharingOriginValid, type DeviceCertificate, type SharingOrigin, type Delegation } from '@cindy/agent-net-protocol';
import type { ApiFetchOptions } from '@/api/client';
import { AgentNetSharingError, fromBase64Url } from '@cindy/agent-net/portable';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getSecureItem, setSecureItem } from '@/auth/secureStorage';
import { AUTH_API_BASE_URL, getActiveMobileSessionRealm } from '@/config/env';
import { currentMobileAgentNetIdentity } from './agentNetIdentity';
import { mobileAgentNetMediaRoute } from './agentNetMediaRouteStore';
import { MobileAgentNetEngine, type NativeAgentNetOptions } from './agentNetNative';
import { getMobileAgentNetPreferences, mobileAgentNetAllowsLegacy, subscribeMobileAgentNetPreferences } from './agentNetPreferences';
import { verifyMobileAgentNetCertificate, verifyMobileAgentNetDelegation, verifyMobileAgentNetSignature } from './agentNetProtocol';
import { getActiveSelfHostedRelay, isAgentNetOnlyRoute } from './selfHostedRelayRouting';
import { isNativeBackgroundUploadSupported, uploadBytesInBackground } from '@/session/nativeBackgroundUpload';

export interface MobileSharingContext {
  deviceId: string;
  apiFetch<T>(path: string, options: Omit<ApiFetchOptions, 'token'>): Promise<T>;
}
interface Route extends Omit<AgentNetSharingInvitation, 'invitation'> { server: string; memberId: string; seedId: string; retired?: boolean; }
type RouteVersion = Route['v'];
interface SharingRoutes { routes: Route[]; origins?: SharingOrigin[]; }
interface Book extends SharingRoutes { version: RouteVersion; }
type SharingSource = SharingOrigin & { v?: RouteVersion; privateMember?: true };
interface OwnedPrivateTask { origin: SharingSource; subject: string; hostDeviceId: string; }
type OrdinaryOwnedTaskSource = Pick<SharedTaskIdentity, 'ownerAccountId' | 'hostDeviceId' | 'sessionId'> & { origin: SharingSource };
interface ClosedOrdinaryOwnedTaskSource extends Pick<SharedTaskIdentity, 'ownerAccountId' | 'hostDeviceId' | 'sessionId'> {
  origin?: SharingSource;
  sequence: number;
}
interface ListLifetime { release?: () => void; }
interface StoredOfficialRecord {
  version: 2;
  seed: string;
  rootPublicKey?: string;
  certificate?: DeviceCertificate;
}
interface Live {
  api: PortableAgentNetClient; native: NativeAgentNetOptions; signer: MobileAgentNetEngine;
  lease: AgentNetSharingTransport; socket?: AgentNetSocket;
}
interface MobileTransportServerRetry {
  readonly wallUntil: number;
  readonly monotonicUntil?: number;
}
interface MobileTransportBackoff {
  failures: number;
  authRejectStreak?: number;
  hostUnavailableStreak?: number;
  retryAt: number;
  serverRetry?: MobileTransportServerRetry;
  parked?: boolean;
  omittedFromList?: true;
  waitingForHost?: boolean;
  userRetryResumeAt?: number;
}
interface MobileParkedTransportSnapshot {
  signature: string;
  revivals: number;
  nextProbeAt: number;
  probes: number;
}
interface State {
  key: string; context: MobileSharingContext; book: SharingRoutes; storage: Record<RouteVersion, string>; seed: string; guard(): void;
  business: Map<string, { api: AgentNetSharingClient; signer: MobileAgentNetEngine }>;
  ownedPrivateTasks: Map<string, OwnedPrivateTask>;
  ordinaryOwnedTaskSources: { sequence: number; tasks: Map<string, OrdinaryOwnedTaskSource> };
  closedOrdinaryOwnedTaskSources: Map<string, ClosedOrdinaryOwnedTaskSource>;
  activeListSequences: Set<number>;
  ordinaryCloses: Set<{ origin: SharingSource; resource: string }>;
  listSequence: number;
  live: Map<string, Live>; pins: Map<string, () => void>; connections: Map<string, DeviceLinkClient>;
  transportBackoff: Map<string, MobileTransportBackoff>;
  parkedTransportSnapshots: Map<string, MobileParkedTransportSnapshot>;
  lastParkedListSequence: Map<string, number>;
  admissionEpoch: Map<string, number>;
  unlistedGuestRoutes: Set<string>;
  listedGuestTasks: Map<string, unknown>;
  listedGuestTaskSequence: Map<string, number>;
  binding?: { client: RoutedDeviceLinkClient; options: Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'> };
  writes: Promise<void>;
  livePending: Map<string, Promise<Live>>;
  userRetryHosts: Map<string, { key: string; at: number }>;
  originSync?: Promise<void>; originDigest?: string; originSyncedAt?: number;
}
let pending: { key: string; value: Promise<State> } | null = null;
let current: State | null = null;
let lifecycle = 0;
let privateSharingRelay: { base: string; root: string } | null = null;
const MOBILE_SHARING_4XX_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const MOBILE_HOST_UNAVAILABLE_BACKOFF_MS = [15_000, 60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const MOBILE_DEFAULT_SCOPED_RECONNECT_MAX_MS = 5 * 60_000;
const MOBILE_RENEW_TRANSIENT_BACKOFF_MS = [5_000, 10_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000] as const;
const MOBILE_AUTH_REJECT_FIRST_RETRY_MS = 5_000;
const MOBILE_PARKED_HALF_OPEN_COOLDOWN_MS = [30 * 60_000, 60 * 60_000] as const;
const MOBILE_USER_RETRY_HOST_FLOOR_MS = 60_000;
const MOBILE_USER_RETRY_ONLINE_WAIT_MS = 5_000;
const MOBILE_MAX_UNCHANGED_REVIVALS = 3;
const MOBILE_STABLE_GUEST_CONNECTION_MS = 60_000;
const MOBILE_MAX_PARKED_LIST_SEQUENCE_ENTRIES = 1024;
const routeAdmission = (state: State, r: Pick<Route, 'kind' | 'resourceId' | 'memberId' | 'seedId' | 'retired'>) =>
  JSON.stringify([r.memberId ?? null, r.seedId ?? null, r.retired === true, state.admissionEpoch.get(routeKey(r)) ?? 0]);
const mobileParkedCooldownMs = (probes: number) =>
  MOBILE_PARKED_HALF_OPEN_COOLDOWN_MS[Math.min(probes, MOBILE_PARKED_HALF_OPEN_COOLDOWN_MS.length - 1)];
function recordMobileParkedListSequence(state: State, key: string, listSeq: number): void {
  const prev = state.lastParkedListSequence.get(key) ?? 0;
  const next = Math.max(prev, listSeq);
  state.lastParkedListSequence.delete(key);
  while (state.lastParkedListSequence.size >= MOBILE_MAX_PARKED_LIST_SEQUENCE_ENTRIES) {
    const oldest = state.lastParkedListSequence.keys().next().value;
    if (oldest === undefined) break;
    state.lastParkedListSequence.delete(oldest);
  }
  state.lastParkedListSequence.set(key, next);
}
function recordMobileGuestAuthRejection(state: State, key: string, kind: Route['kind'], error: unknown): number {
  const now = Date.now();
  const currentBackoff = state.transportBackoff.get(key);
  const serverRetry = recordMobileServerRetry(currentBackoff?.serverRetry, kind, error, now);
  const serverRetryAt = mobileServerRetryAt(serverRetry, now);
  const authRejectStreak = (currentBackoff?.authRejectStreak ?? 0) + 1;
  const delayMs = authRejectStreak === 1
    ? MOBILE_AUTH_REJECT_FIRST_RETRY_MS
    : MOBILE_SHARING_4XX_BACKOFF_MS[Math.min(authRejectStreak - 2, MOBILE_SHARING_4XX_BACKOFF_MS.length - 1)];
  const parked = authRejectStreak >= 3 && !state.unlistedGuestRoutes.has(key);
  const localRetryAt = now + delayMs;
  const retryAt = Math.max(serverRetryAt, localRetryAt);
  state.transportBackoff.set(key, {
    failures: currentBackoff?.failures ?? 0,
    authRejectStreak,
    retryAt: kind === 'provider-share' ? retryAt : localRetryAt,
    ...(serverRetry ? { serverRetry } : {}),
    ...(parked ? { parked: true } : {}),
  });
  return retryAt;
}
function mobileSharingStatusOf(error: unknown): number | undefined {
  const row = error as { status?: unknown; statusCode?: unknown; httpStatus?: unknown } | null | undefined;
  const value = typeof row?.status === 'number' ? row.status
    : typeof row?.statusCode === 'number' ? row.statusCode
    : typeof row?.httpStatus === 'number' ? row.httpStatus
    : undefined;
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}
function mobileSharingResponseOf(error: unknown): { status?: number; retryAt?: number } {
  const row = error as { responseStatus?: unknown; responseRetryAt?: unknown } | null | undefined;
  return {
    status: mobileSharingStatusOf(error) ?? (typeof row?.responseStatus === 'number' ? row.responseStatus : undefined),
    retryAt: mobileSharingRetryAtOf(error) ?? (typeof row?.responseRetryAt === 'number' ? row.responseRetryAt : undefined),
  };
}
function isMobileConnectivityError(error: unknown): boolean {
  const { status } = mobileSharingResponseOf(error);
  if (status !== undefined) return status === 0 || status >= 500;
  return error instanceof Error && (['TypeError', 'AbortError', 'TimeoutError'].includes(error.name) || error.message === 'AGENT_NET_SHARING_ABORTED');
}
function mobileSharingRetryAtOf(error: unknown): number | undefined {
  const value = (error as { retryAt?: unknown } | null | undefined)?.retryAt;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function mobileServerRetryAt(retry: MobileTransportServerRetry | undefined, now: number): number {
  if (!retry || retry.wallUntil <= now) return 0;
  if (retry.monotonicUntil === undefined) return retry.wallUntil;
  const remaining = Math.ceil(retry.monotonicUntil - performance.now());
  return remaining > 0 ? Math.min(retry.wallUntil, now + remaining) : 0;
}
function recordMobileServerRetry(current: MobileTransportServerRetry | undefined, kind: Route['kind'], error: unknown, now: number): MobileTransportServerRetry | undefined {
  const retryAt = mobileSharingRetryAtOf(error);
  if (!retryAt || retryAt <= now) return current;
  const wallUntil = kind === 'shared-task' ? Math.min(retryAt, now + SERVER_RETRY_MAX_WAIT_MS) : retryAt;
  if (wallUntil <= mobileServerRetryAt(current, now)) return current;
  return kind === 'shared-task'
    ? { wallUntil, monotonicUntil: performance.now() + (wallUntil - now) }
    : { wallUntil };
}
const hash = (text: string) => bytesToHex(sha256(utf8(text)));
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const routeKey = (r: Pick<Route, 'kind' | 'resourceId'>) => r.kind + ':' + r.resourceId;
const originKey = (r: Pick<Route, 'server' | 'networkId' | 'rootPublicKey'> & { v?: 2 | 3 }) => JSON.stringify([r.v ?? 2, r.server, r.networkId, r.rootPublicKey]);
const sameOrdinaryOwnedTaskSource = (a: OrdinaryOwnedTaskSource | undefined, b: OrdinaryOwnedTaskSource) =>
  !!a && originKey(a.origin) === originKey(b.origin) && a.ownerAccountId === b.ownerAccountId
  && a.hostDeviceId === b.hostDeviceId && a.sessionId === b.sessionId;
const sameClosedOrdinaryOwnedTaskSource = (a: OrdinaryOwnedTaskSource | undefined, b: ClosedOrdinaryOwnedTaskSource) =>
  !!a && (!b.origin || originKey(a.origin) === originKey(b.origin))
  && a.ownerAccountId === b.ownerAccountId
  && a.hostDeviceId === b.hostDeviceId
  && a.sessionId === b.sessionId;
function recordOrdinaryOwnedTaskClosed(
  state: State,
  resourceId: string,
  closed: Omit<ClosedOrdinaryOwnedTaskSource, 'sequence'>,
): void {
  const closedSequence = ++state.listSequence;
  const entry: ClosedOrdinaryOwnedTaskSource = { ...closed, sequence: closedSequence };
  state.closedOrdinaryOwnedTaskSources.delete(resourceId);
  state.closedOrdinaryOwnedTaskSources.set(resourceId, entry);
  for (const key of state.closedOrdinaryOwnedTaskSources.keys()) {
    if (state.closedOrdinaryOwnedTaskSources.size <= 10_000) break;
    state.closedOrdinaryOwnedTaskSources.delete(key);
  }
  const latest = state.ordinaryOwnedTaskSources.tasks.get(resourceId);
  if (sameClosedOrdinaryOwnedTaskSource(latest, entry)) state.ordinaryOwnedTaskSources.tasks.delete(resourceId);
}
export function markMobileAgentNetOrdinaryOwnedTaskClosed(
  task: Pick<SharedTaskIdentity, 'sharedTaskId' | 'hostDeviceId' | 'sessionId'>,
): void {
  const state = current;
  if (!state) return;
  try { state.guard(); } catch { return; }
  const accountId = getMobileAuthOwner().accountId;
  if (!accountId || !id(task.sharedTaskId) || !id(task.sessionId) || state.ownedPrivateTasks.has(task.sharedTaskId)) return;
  const hostDeviceId = sharedTaskDeviceId(task.hostDeviceId);
  const ordinary = state.ordinaryOwnedTaskSources.tasks.get(task.sharedTaskId);
  if (ordinary && ordinary.ownerAccountId === accountId && ordinary.hostDeviceId === hostDeviceId && ordinary.sessionId === task.sessionId) {
    recordOrdinaryOwnedTaskClosed(state, task.sharedTaskId, ordinary);
    return;
  }
  recordOrdinaryOwnedTaskClosed(state, task.sharedTaskId, { ownerAccountId: accountId, hostDeviceId, sessionId: task.sessionId });
}
export function setMobileAgentNetPrivateSharingSupport(base: string, root: string, supported: boolean): void {
  privateSharingRelay = supported ? { base, root } : null;
}
export function isMobileAgentNetPrivateOwnedTask(sharedTaskId: string): boolean {
  try { current?.guard(); return current?.ownedPrivateTasks.has(sharedTaskId) ?? false; }
  catch { return false; }
}
export type MobileAgentNetSharedTaskTransportBlocker =
  | 'agent-net-disabled'
  | 'agent-net-update-required'
  | 'only-encrypted-blocks-legacy'
  | 'relay-blocks-legacy';

export function mobileAgentNetSharedTaskTransportPolicy(): { relayEnforcesAgentNet: boolean; onlyEncrypted: boolean } {
  const preferences = getMobileAgentNetPreferences();
  return {
    relayEnforcesAgentNet: isAgentNetOnlyRoute(getActiveSelfHostedRelay()),
    onlyEncrypted: preferences.ready && preferences.enabled && preferences.onlyEncrypted,
  };
}

export function mobileAgentNetSharingEnabled(): boolean {
  const p = getMobileAgentNetPreferences(); return p.ready && p.enabled && MobileAgentNetEngine.available();
}
export function mobileAgentNetSharedTaskTransportBlocker(
  sharedTaskId: string,
  options?: { isOwner?: boolean },
): MobileAgentNetSharedTaskTransportBlocker | null {
  const preferences = getMobileAgentNetPreferences();
  let hasAgentNetRoute = false;
  try {
    current?.guard();
    hasAgentNetRoute = !!current?.book.routes.some(
      route => route.kind === 'shared-task' && route.resourceId === sharedTaskId && !route.retired,
    );
  } catch {
    hasAgentNetRoute = false;
  }
  if (hasAgentNetRoute) {
    if (!MobileAgentNetEngine.available()) return 'agent-net-update-required';
    if (!preferences.ready || !preferences.enabled) return 'agent-net-disabled';
    return null;
  }
  if (!options?.isOwner) {
    const policy = mobileAgentNetSharedTaskTransportPolicy();
    if (policy.relayEnforcesAgentNet) return 'relay-blocks-legacy';
    if (policy.onlyEncrypted) return 'only-encrypted-blocks-legacy';
  }
  return null;
}
let sharingSessions: SessionConfig | null = null;
export function useMobileAgentNetSharingSessions(config: SessionConfig | null): void {
  sharingSessions = config;
  if (config) for (const live of current?.live.values() ?? []) live.socket?.useSessions(config);
}
function sharingSocket(peer: string): AgentNetSocket | null {
  const task = parseSharedTaskPeer(peer), state = current;
  if (!task || !state || !mobileAgentNetSharingEnabled()) return null;
  try { state.guard(); } catch { return null; }
  const route = state.book.routes.find(r => r.kind === 'shared-task' && r.resourceId === task.sharedTaskId && !r.retired);
  return route ? state.live.get(routeKey(route))?.socket ?? null : null;
}
export function mobileAgentNetSharingSession(peer: string): SessionHandle | null { return sharingSocket(peer)?.session(peer) ?? null; }
export function mobileAgentNetSharingReachable(peer: string): boolean { return !!sharingSocket(peer); }
export function connectMobileAgentNetSharingSession(peer: string): Promise<boolean> {
  return sharingSocket(peer)?.connectSession(peer) ?? Promise.resolve(false);
}
function valid(route: Route): boolean {
  try {
    encodeAgentNetSharingInvitation({ v: route.v, kind: route.kind, resourceId: route.resourceId, networkId: route.networkId,
      rootPublicKey: route.rootPublicKey, hostDeviceId: route.hostDeviceId, region: route.region, invitation: 'A'.repeat(43) });
    const url = new URL(route.server);
    return (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      && !url.username && !url.password && !url.hash && !url.search && route.server === route.server.replace(/\/+$/, '')
      && id(route.memberId) && /^[A-Za-z0-9_-]{24}$/.test(route.seedId) && (route.retired === undefined || typeof route.retired === 'boolean');
  } catch { return false; }
}
function closeState(state: State): void {
  state.activeListSequences.clear(); state.closedOrdinaryOwnedTaskSources.clear();
  if (current === state) { current = null; lifecycle++; }
  state.binding = undefined;
  for (const off of state.pins.values()) off();
  for (const connection of state.connections.values()) connection.stop();
  for (const { api, signer } of state.business.values()) { api.close(); void signer.destroy(); }
  for (const live of state.live.values()) { live.lease.close(); live.socket?.close(); void live.signer.destroy(); }
  state.pins.clear(); state.connections.clear(); state.business.clear(); state.live.clear(); state.livePending.clear(); state.transportBackoff.clear(); state.userRetryHosts.clear(); state.parkedTransportSnapshots.clear(); state.lastParkedListSequence.clear(); state.admissionEpoch.clear();
}
function dropLive(state: State, key: string): void {
  state.livePending.delete(key);
  const live = state.live.get(key);
  if (!live) return;
  state.live.delete(key);
  live.lease.close();
  live.socket?.close();
  void live.signer.destroy();
}
function resetScopedConnection(state: State, route: Route, initialBackoff?: MobileTransportBackoff | 'single-probe'): void {
  const key = routeKey(route);
  if (initialBackoff === 'single-probe') state.transportBackoff.set(key, { failures: 2, authRejectStreak: 2, retryAt: 0 });
  else if (initialBackoff) state.transportBackoff.set(key, initialBackoff);
  else state.transportBackoff.delete(key);
  state.connections.get(key)?.stop();
  state.connections.delete(key);
  state.pins.get(key)?.();
  state.pins.delete(key);
  dropLive(state, key);
  install(state, route);
}
function clearLocalMobileTransportPark(state: State, route: Route): void {
  if (route.retired) return;
  const key = routeKey(route);
  state.parkedTransportSnapshots.delete(key);
  const backoff = state.transportBackoff.get(key);
  const hasConnection = state.connections.has(key);
  const deviceRemoved = state.connections.get(key)?.getConnectionIssue()?.kind === 'device-removed';
  const now = Date.now();
  const serverRetry = backoff?.serverRetry;
  const serverRetryAt = mobileServerRetryAt(serverRetry, now);
  if (serverRetry && serverRetryAt > 0) {
    const needsReinstall = !hasConnection || deviceRemoved || Boolean(backoff?.parked)
      || (backoff !== undefined && backoff.retryAt > serverRetryAt);
    const preserved: MobileTransportBackoff = { failures: 0, retryAt: route.kind === 'provider-share' ? serverRetryAt : 0, serverRetry };
    if (needsReinstall) {
      resetScopedConnection(state, route, preserved);
    } else {
      state.transportBackoff.set(key, preserved);
    }
    return;
  }
  if (backoff || deviceRemoved || !hasConnection) {
    resetScopedConnection(state, route);
  }
}
export function stopMobileAgentNetSharing(): void { lifecycle++; const old = current; current = null; pending = null; if (old) closeState(old); }
subscribeMobileAuthOwner(stopMobileAgentNetSharing);
subscribeMobileAgentNetPreferences(stopMobileAgentNetSharing);
async function stateFor(context: MobileSharingContext): Promise<State> {
  const owner = getMobileAuthOwner(), auth = AUTH_API_BASE_URL;
  const key = JSON.stringify([owner.accountKey, owner.generation, context.deviceId, auth]);
  if (!owner.accountId || !context.deviceId) throw new Error('AGENT_NET_OWNER_CHANGED');
  if (current?.key === key) { current.guard(); return current; }
  if (pending?.key === key) return pending.value;
  if (current) closeState(current); current = null;
  const epoch = lifecycle;
  const guard = () => { if (epoch !== lifecycle || !isMobileAuthOwnerCurrent(owner) || AUTH_API_BASE_URL !== auth) throw new Error('AGENT_NET_OWNER_CHANGED'); };
  const value = (async () => {
    const suffix = hash(JSON.stringify([owner.accountKey, context.deviceId]));
    const storage = { 2: 'cindy.agent-net.sharing.v2.' + suffix, 3: 'cindy.agent-net.sharing.v3.' + suffix };
    const read = async (version: RouteVersion): Promise<Book> => {
      const raw = await AsyncStorage.getItem(storage[version]); guard();
      const saved = (raw ? JSON.parse(raw) : { version, routes: [] }) as Book;
      if (saved?.version !== version || !Array.isArray(saved.routes) || saved.routes.length > 1024
        || saved.routes.some(r => r?.v !== version || !valid(r))
        || saved.origins !== undefined && (version !== 2 || !Array.isArray(saved.origins)
          || saved.origins.length > 1024 || saved.origins.some(o => !sharingOriginValid(o)))) throw new Error('AGENT_NET_SHARING_BOOK_UNREADABLE');
      return saved;
    };
    const [legacy, local] = await Promise.all([read(2), read(3)]);
    const book = { routes: [...legacy.routes, ...local.routes], origins: legacy.origins };
    if (new Set(book.routes.map(routeKey)).size !== book.routes.length) throw new Error('AGENT_NET_SHARING_BOOK_UNREADABLE');
    const identityKey = storage[2] + '.business';
    let seed = await getSecureItem(identityKey); guard();
    if (!seed) { seed = toBase64Url(getRandomBytes(32)); await setSecureItem(identityKey, seed, { thisDeviceOnly: true }); guard(); }
    if (!/^[A-Za-z0-9_-]{43}$/.test(seed)) throw new Error('AGENT_NET_SHARING_SEED_UNREADABLE');
    const state: State = { key, context, book, storage, seed, guard, business: new Map(), ownedPrivateTasks: new Map(), closedOrdinaryOwnedTaskSources: new Map(), activeListSequences: new Set(), ordinaryCloses: new Set(),
      ordinaryOwnedTaskSources: { sequence: 0, tasks: new Map() }, listSequence: 0,
      live: new Map(), pins: new Map(), connections: new Map(), transportBackoff: new Map(), parkedTransportSnapshots: new Map(), lastParkedListSequence: new Map(), admissionEpoch: new Map(), unlistedGuestRoutes: new Set(), listedGuestTasks: new Map(), listedGuestTaskSequence: new Map(), livePending: new Map(), userRetryHosts: new Map(), writes: Promise.resolve() };
    guard(); current = state; return state;
  })();
  pending = { key, value }; try { return await value; } finally { if (pending?.value === value) pending = null; }
}
function activeMemberAuthority(
  route: Pick<SharingSource, 'server' | 'networkId' | 'rootPublicKey' | 'v' | 'privateMember'>,
): PortableAgentNetClient | null {
  const member = currentMobileAgentNetIdentity()?.api;
  return member && !member.delegation && member.base === route.server && member.certificate.networkId === route.networkId
    && member.rootPublicKey === route.rootPublicKey && (route.v !== 3 || route.privateMember) ? member : null;
}
function ordinaryCloseAuthorityAllowed(origin: Pick<SharingSource, 'server' | 'networkId' | 'rootPublicKey'>): boolean {
  const preferences = getMobileAgentNetPreferences();
  if (!preferences.ready) return false;
  if (preferences.enabled) return true;
  const relay = getActiveSelfHostedRelay(), membership = relay?.signing?.agentNet;
  return !!relay && isAgentNetOnlyRoute(relay) && relay.baseUrl === origin.server
    && !!membership?.certificate && origin.networkId === 'private:' + relay.relayId && membership.networkId === origin.networkId
    && membership.rootPublicKey === origin.rootPublicKey && relay.signing?.ownerPublicKey === origin.rootPublicKey;
}
function assertOrdinaryCloseAuthority(origin: Pick<SharingSource, 'server' | 'networkId' | 'rootPublicKey'>): void {
  if (!ordinaryCloseAuthorityAllowed(origin)) throw new Error('AGENT_NET_SHARING_HOST_REQUIRED');
}
async function openStoredMemberAuthority(
  state: State,
  route: Pick<SharingSource, 'server' | 'networkId' | 'rootPublicKey' | 'v'>,
): Promise<{ api: PortableAgentNetClient; destroy(): Promise<void> } | null> {
  state.guard();
  if (route.v === 3 || !MobileAgentNetEngine.available()) return null;
  const owner = getMobileAuthOwner();
  if (!owner.accountId || !owner.accountKey) return null;
  let certificate: DeviceCertificate | undefined;
  let native: NativeAgentNetOptions | undefined;
  if (route.networkId.startsWith('account:')) {
    const slot = hash(JSON.stringify(['cindy-agent-net/mobile-official-vault/2', owner.accountKey, route.server]));
    let raw: string | null = null;
    try { raw = await getSecureItem('cindy.agent-net.official.v2.' + slot); }
    catch { state.guard(); return null; }
    state.guard();
    if (!raw) return null;
    let record: StoredOfficialRecord;
    try { record = JSON.parse(raw) as StoredOfficialRecord; } catch { return null; }
    if (record?.version !== 2 || typeof record.seed !== 'string' || !record.rootPublicKey || !record.certificate) return null;
    try { if (fromBase64Url(record.seed).length !== 32) return null; } catch { return null; }
    if (record.rootPublicKey !== route.rootPublicKey || record.certificate.networkId !== route.networkId
      || record.certificate.deviceId !== state.context.deviceId || record.certificate.subject !== owner.accountId
      || !verifyMobileAgentNetCertificate(record.rootPublicKey, record.certificate)) return null;
    certificate = record.certificate;
    native = { seed: record.seed, context: slot, deviceId: state.context.deviceId, udp: false };
  } else if (route.networkId.startsWith('private:')) {
    const relay = getActiveSelfHostedRelay();
    const signing = relay?.signing, membership = signing?.agentNet;
    if (!relay || relay.baseUrl !== route.server || !signing || !membership?.certificate) return null;
    if (membership.networkId !== route.networkId || membership.networkId !== 'private:' + relay.relayId
      || membership.rootPublicKey !== route.rootPublicKey || membership.rootPublicKey !== signing.ownerPublicKey
      || membership.certificate.deviceId !== state.context.deviceId || membership.certificate.subject !== owner.accountId
      || !verifyMobileAgentNetCertificate(membership.rootPublicKey, membership.certificate)) return null;
    certificate = membership.certificate;
    native = { seed: signing.seed, context: relay.relayId, deviceId: state.context.deviceId, legacySigning: true, udp: false };
  } else {
    return null;
  }
  if (certificate.expiresAt <= Date.now()) return null;
  const signer = await MobileAgentNetEngine.create(native, state.guard);
  let returned = false;
  try {
    state.guard();
    if (signer.identity.signingKey !== certificate.signingKey || signer.identity.transportKey !== certificate.transportKey) return null;
    const api = new PortableAgentNetClient(route.server, signer, certificate, route.rootPublicKey, {
      assertCurrent: () => { state.guard(); assertOrdinaryCloseAuthority(route); },
      verifyCertificate: verifyMobileAgentNetCertificate,
      verifyDelegation: verifyMobileAgentNetDelegation,
      sha256: bytes => toBase64Url(sha256(bytes)),
      createWebSocket: binarySocket,
    });
    returned = true;
    return { api, destroy: () => signer.destroy().catch(() => undefined) };
  } catch (error) {
    state.guard();
    if (error instanceof Error && error.message === 'AGENT_NET_OWNER_CHANGED') throw error;
    return null;
  } finally {
    if (!returned) await signer.destroy().catch(() => undefined);
  }
}
function createBusinessClient(
  state: State,
  route: Pick<SharingSource, 'server' | 'networkId' | 'rootPublicKey' | 'v' | 'privateMember'>,
  signer: MobileAgentNetEngine,
  authority: PortableAgentNetClient | null,
): AgentNetSharingClient {
  return new AgentNetSharingClient({ privateSharing: route.v === 3, base: route.server, networkId: route.networkId,
    rootPublicKey: route.rootPublicKey, signer, hash: sha256, assertCurrent: state.guard,
    fetch: (input, init) => {
      for (const close of state.ordinaryCloses) {
        if (init?.method !== 'POST' || originKey(close.origin) !== originKey(route) || !String(input).endsWith(close.resource)) continue;
        state.guard();
        assertOrdinaryCloseAuthority(close.origin);
      }
      return fetch(input, init);
    },
    ...(authority ? { memberAuthorization: (method: string, path: string, body: string) => authority.header(method, path, body) } : {}),
    getIdentityCard: nonce => state.context.apiFetch<{ card: string; expiresAt: string }>('/api/me/identity-card', {
      method: 'POST', baseUrl: AUTH_API_BASE_URL, body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce },
      cache: 'no-store', timeoutMs: 12_000, assertCurrent: state.guard,
    }) });
}
async function business(
  state: State,
  route: Pick<SharingSource, 'server' | 'networkId' | 'rootPublicKey' | 'v' | 'privateMember'>,
  resolvedAuthority?: PortableAgentNetClient | null,
): Promise<AgentNetSharingClient> {
  state.guard();
  const authority = resolvedAuthority !== undefined ? resolvedAuthority : activeMemberAuthority(route);
  if (route.privateMember && !authority) throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
  const key = JSON.stringify([originKey(route), authority?.certificate.signature ?? null]);
  const old = state.business.get(key); if (old) return old.api;
  const signer = await MobileAgentNetEngine.create({ seed: state.seed, context: 'cindy-agent-net/sharing-business/2', deviceId: state.context.deviceId }, state.guard);
  state.guard(); const existing = state.business.get(key); if (existing) { await signer.destroy(); return existing.api; }
  const api = createBusinessClient(state, route, signer, authority);
  state.business.set(key, { api, signer }); return api;
}
function checkPin(state: State, route: Pick<Route, 'v' | 'kind' | 'resourceId' | 'server' | 'networkId' | 'rootPublicKey' | 'hostDeviceId' | 'region'>): Route | undefined {
  const old = state.book.routes.find(r => routeKey(r) === routeKey(route));
  if (old && (originKey(old) !== originKey(route) || old.hostDeviceId !== route.hostDeviceId || old.region !== route.region)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
  return old;
}
async function saveBook(state: State, routes: SharingRoutes, version: RouteVersion): Promise<void> {
  const book: Book = { version, routes: routes.routes.filter(r => r.v === version),
    ...(version === 2 && routes.origins ? { origins: routes.origins } : {}) };
  await AsyncStorage.setItem(state.storage[version], JSON.stringify(book)); state.guard(); state.book = routes;
}
async function remember(
  state: State,
  route: Route,
  seed?: string,
  expectedAdmission?: string,
  options?: { clearLocalPark?: boolean },
): Promise<void> {
  const work = state.writes.then(async () => {
    state.guard(); if (!valid(route)) throw new Error('INVALID_AGENT_NET_SHARING_ROUTE');
    const old = checkPin(state, route), key = routeKey(route);
    if (expectedAdmission !== undefined && (!old || routeAdmission(state, old) !== expectedAdmission)) return;
    if (!old && state.book.routes.filter(r => r.v === route.v).length >= 1024) throw new Error('AGENT_NET_SHARING_ROUTE_LIMIT');
    if (seed) { await setSecureItem(state.storage[route.v] + '.' + route.seedId, seed, { thisDeviceOnly: true }); state.guard(); }
    await saveBook(state, { ...state.book, routes: [...state.book.routes.filter(r => routeKey(r) !== key), route] }, route.v);
    const admissionChanged = !old || old.memberId !== route.memberId || old.seedId !== route.seedId || old.retired !== route.retired;
    if (admissionChanged) {
      const now = Date.now();
      const serverRetry = state.transportBackoff.get(key)?.serverRetry;
      state.listedGuestTasks.delete(route.resourceId);
      state.listedGuestTaskSequence.delete(route.resourceId);
      if (serverRetry && mobileServerRetryAt(serverRetry, now) > now) {
        state.transportBackoff.set(key, { failures: 0, retryAt: route.kind === 'provider-share' ? serverRetry.wallUntil : 0, serverRetry });
      } else {
        state.transportBackoff.delete(key);
      }
      state.parkedTransportSnapshots.delete(key);
      state.admissionEpoch.set(key, (state.admissionEpoch.get(key) ?? 0) + 1);
      state.connections.get(key)?.stop(); state.connections.delete(key); state.pins.get(key)?.(); state.pins.delete(key);
      state.livePending.delete(key);
      const live = state.live.get(key); live?.lease.close(); live?.socket?.close(); if (live) await live.signer.destroy(); state.live.delete(key);
      install(state, route);
      return;
    }
    if (options?.clearLocalPark) {
      state.admissionEpoch.set(key, (state.admissionEpoch.get(key) ?? 0) + 1);
      clearLocalMobileTransportPark(state, route);
    }
    install(state, route);
  }); state.writes = work.catch(() => undefined); return work;
}
export async function joinMobileAgentNetSharedTask(input: string, displayName: string, context: MobileSharingContext): Promise<Awaited<ReturnType<SharedTaskApi['join']>> | null> {
  const parsed = parseAgentNetSharingInvitation(input, 'shared-task'); if (!parsed) return null;
  const { invitation, ...receipt } = parsed.receipt, route = { ...receipt, server: parsed.server };
  const member = currentMobileAgentNetIdentity()?.api;
  if (route.v === 3 && member && !member.delegation && member.certificate.networkId === route.networkId && member.rootPublicKey === route.rootPublicKey)
    throw Object.assign(new Error('Use existing same-account device control'), { code: 'SHARED_TASK_SELF_JOIN' });
  const state = await stateFor(context);
  checkPin(state, route);
  const api = await business(state, route);
  const result = await api.request<Awaited<ReturnType<SharedTaskApi['join']>>>('/api/device-link/shared-tasks/join', { method: 'POST', body: { invitation, displayName } });
  state.guard(); if (result.sharedTaskId !== route.resourceId || result.status !== 'joined' || !id(result.memberId) || typeof result.created !== 'boolean') throw new Error('INVALID_AGENT_NET_SHARING_ADMISSION');
  const latestOld = checkPin(state, route);
  const reuse = latestOld?.memberId === result.memberId && !latestOld.retired;
  await remember(
    state,
    { ...route, memberId: result.memberId, seedId: reuse ? latestOld.seedId : toBase64Url(getRandomBytes(18)), retired: false },
    reuse ? undefined : toBase64Url(getRandomBytes(32)),
    undefined,
    { clearLocalPark: true },
  );
  return result;
}
async function reconcileMobileParkedSharedTask(
  state: State,
  origin: SharingSource,
  subject: string | undefined,
  existing: Route,
  listed: unknown,
  listSeq: number,
  requestedAdmissions: Map<string, string>,
): Promise<void> {
  const existingKey = routeKey(existing);
  if (listSeq < (state.lastParkedListSequence.get(existingKey) ?? 0)) return;
  const backoff = state.transportBackoff.get(existingKey);
  const deviceRemoved = state.connections.get(existingKey)?.getConnectionIssue()?.kind === 'device-removed';
  const now = Date.now();
  if (backoff?.parked && backoff.omittedFromList) {
    if (mobileServerRetryAt(backoff.serverRetry, now) <= now) {
      recordMobileParkedListSequence(state, existingKey, listSeq);
      state.parkedTransportSnapshots.delete(existingKey);
      resetScopedConnection(state, existing);
    }
    return;
  }
  if ((!backoff?.parked && !deviceRemoved) || mobileServerRetryAt(backoff?.serverRetry, now) > now) return;
  const row = listed as { revision?: unknown; status?: unknown } | null;
  const signature = JSON.stringify([existing.memberId, row?.revision ?? null, row?.status ?? null]);
  const prev = state.parkedTransportSnapshots.get(existingKey);
  if (deviceRemoved && !backoff?.parked) {
    if (!prev || prev.signature !== signature) {
      recordMobileParkedListSequence(state, existingKey, listSeq);
      state.parkedTransportSnapshots.set(existingKey, { signature, revivals: 1, nextProbeAt: 0, probes: 0 });
      resetScopedConnection(state, existing);
      return;
    }
    if (prev.revivals < MOBILE_MAX_UNCHANGED_REVIVALS) {
      const nextRevivals = prev.revivals + 1;
      recordMobileParkedListSequence(state, existingKey, listSeq);
      state.parkedTransportSnapshots.set(existingKey, {
        signature,
        revivals: nextRevivals,
        nextProbeAt: nextRevivals >= MOBILE_MAX_UNCHANGED_REVIVALS ? now + mobileParkedCooldownMs(0) : 0,
        probes: 0,
      });
      resetScopedConnection(state, existing);
      return;
    }
    if (prev.nextProbeAt > 0 && now < prev.nextProbeAt) return;
  } else if (prev && prev.signature === signature && prev.nextProbeAt > 0 && now < prev.nextProbeAt) {
    return;
  }
  const capturedAdmission = routeAdmission(state, existing);
  let detailRemoved = false;
  let detailHealed = false;
  try {
    const detail = await (await business(state, origin)).request<{ status?: unknown; guests?: { accountId?: unknown; memberId?: unknown }[] }>(
      '/api/device-link/shared-tasks/' + encodeURIComponent(existing.resourceId), { method: 'GET', signal: AbortSignal.timeout(3000) });
    state.guard();
    const currentRoute = state.book.routes.find(r => routeKey(r) === existingKey);
    if (!currentRoute || routeAdmission(state, currentRoute) !== capturedAdmission) return;
    if (detail && typeof detail.status === 'string' && Array.isArray(detail.guests)) {
      const member = detail.status === 'active' ? detail.guests.find(g => g.accountId === subject) : undefined;
      if (!member || !id(member.memberId)) {
        detailRemoved = true;
      } else if (member.memberId !== existing.memberId) {
        const updated: Route = { ...existing, memberId: member.memberId, seedId: toBase64Url(getRandomBytes(18)), retired: false };
        await remember(state, updated, toBase64Url(getRandomBytes(32)), capturedAdmission);
        const committed = state.book.routes.find(r => routeKey(r) === existingKey);
        if (committed && committed.memberId === updated.memberId && !committed.retired) {
          recordMobileParkedListSequence(state, existingKey, listSeq);
          requestedAdmissions.set(existingKey, routeAdmission(state, committed));
        }
        detailHealed = true;
      }
    }
  } catch (error) {
    state.guard();
    const status = mobileSharingStatusOf(error);
    if (status === 404 || status === 403) detailRemoved = true;
    else return;
  }
  if (detailHealed) return;
  if (detailRemoved) {
    const applyRemoval = state.writes.then(async () => {
      state.guard();
      const currentRoute = state.book.routes.find(r => routeKey(r) === existingKey);
      if (!currentRoute || routeAdmission(state, currentRoute) !== capturedAdmission) return;
      if (listSeq < (state.lastParkedListSequence.get(existingKey) ?? 0)) return;
      const removedAt = Date.now();
      const latestPrev = state.parkedTransportSnapshots.get(existingKey);
      const nextProbes = latestPrev && latestPrev.signature === signature && latestPrev.nextProbeAt > 0 ? latestPrev.probes + 1 : 0;
      recordMobileParkedListSequence(state, existingKey, listSeq);
      state.listedGuestTasks.delete(existing.resourceId);
      state.parkedTransportSnapshots.set(existingKey, {
        signature,
        revivals: MOBILE_MAX_UNCHANGED_REVIVALS,
        nextProbeAt: removedAt + mobileParkedCooldownMs(nextProbes),
        probes: nextProbes,
      });
      const previousServerRetry = state.transportBackoff.get(existingKey)?.serverRetry;
      state.transportBackoff.set(existingKey, {
        failures: MOBILE_SHARING_4XX_BACKOFF_MS.length,
        retryAt: Number.MAX_SAFE_INTEGER,
        ...(previousServerRetry && mobileServerRetryAt(previousServerRetry, removedAt) > removedAt ? { serverRetry: previousServerRetry } : {}),
        parked: true,
      });
      state.connections.get(existingKey)?.stop();
      state.connections.delete(existingKey);
      dropLive(state, existingKey);
    });
    state.writes = applyRemoval.catch(() => undefined);
    await applyRemoval;
    return;
  }
  const currentRoute = state.book.routes.find(r => routeKey(r) === existingKey);
  if (!currentRoute || routeAdmission(state, currentRoute) !== capturedAdmission) return;
  const currentBackoff = state.transportBackoff.get(existingKey);
  const currentDeviceRemoved = state.connections.get(existingKey)?.getConnectionIssue()?.kind === 'device-removed';
  const latestNow = Date.now();
  if ((!currentBackoff?.parked && !currentDeviceRemoved) || mobileServerRetryAt(currentBackoff?.serverRetry, latestNow) > latestNow) return;
  if (listSeq < (state.lastParkedListSequence.get(existingKey) ?? 0)) return;
  const latestPrev = state.parkedTransportSnapshots.get(existingKey);
  if (latestPrev && latestPrev.signature === signature && latestPrev.nextProbeAt > 0 && latestNow < latestPrev.nextProbeAt) {
    return;
  }
  if (currentDeviceRemoved && !currentBackoff?.parked) {
    if (latestPrev && latestPrev.signature !== signature) {
      recordMobileParkedListSequence(state, existingKey, listSeq);
      state.parkedTransportSnapshots.delete(existingKey);
      resetScopedConnection(state, currentRoute);
      return;
    }
    const nextProbes = (latestPrev?.probes ?? 0) + 1;
    recordMobileParkedListSequence(state, existingKey, listSeq);
    state.parkedTransportSnapshots.set(existingKey, { signature, revivals: MOBILE_MAX_UNCHANGED_REVIVALS, nextProbeAt: latestNow + mobileParkedCooldownMs(nextProbes), probes: nextProbes });
    resetScopedConnection(state, currentRoute, 'single-probe');
    return;
  }
  if (!latestPrev || latestPrev.nextProbeAt === 0) {
    recordMobileParkedListSequence(state, existingKey, listSeq);
    state.parkedTransportSnapshots.set(existingKey, { signature, revivals: MOBILE_MAX_UNCHANGED_REVIVALS, nextProbeAt: latestNow + mobileParkedCooldownMs(0), probes: 0 });
    return;
  }
  if (latestPrev.signature !== signature) {
    recordMobileParkedListSequence(state, existingKey, listSeq);
    state.parkedTransportSnapshots.delete(existingKey);
    resetScopedConnection(state, currentRoute);
    return;
  }
  const nextProbes = latestPrev.probes + 1;
  recordMobileParkedListSequence(state, existingKey, listSeq);
  state.parkedTransportSnapshots.set(existingKey, { signature, revivals: MOBILE_MAX_UNCHANGED_REVIVALS, nextProbeAt: latestNow + mobileParkedCooldownMs(nextProbes), probes: nextProbes });
  resetScopedConnection(state, currentRoute, 'single-probe');
}
export async function requestMobileAgentNetSharedTask(path: string, options: SharingRequestOptions, context: MobileSharingContext,
  legacy: () => Promise<unknown>): Promise<unknown | null> {
  const lifetime: ListLifetime = {};
  try { return await requestSharedTask(path, options, context, legacy, lifetime); }
  finally { lifetime.release?.(); }
}
async function requestSharedTask(path: string, options: SharingRequestOptions, context: MobileSharingContext,
  legacy: () => Promise<unknown>, lifetime: ListLifetime): Promise<unknown | null> {
  const state = await stateFor(context);
  if (path === '/api/device-link/shared-tasks' && options.method === 'GET') {
    const sequence = ++state.listSequence;
    state.activeListSequences.add(sequence);
    lifetime.release = () => { state.activeListSequences.delete(sequence); };
    const ordinaryOwnedTaskSources = new Map<string, OrdinaryOwnedTaskSource>();
    const closedListRows = new Set<string>();
    const hasOlderActiveList = (watermark: number) => {
      for (const active of state.activeListSequences) if (active <= watermark) return true;
      return false;
    };
    const publishOrdinaryOwnedTaskSources = () => {
      state.guard();
      for (const [closedId, closed] of state.closedOrdinaryOwnedTaskSources) {
        if (sequence > closed.sequence) {
          if (!hasOlderActiveList(closed.sequence)) state.closedOrdinaryOwnedTaskSources.delete(closedId);
          continue;
        }
        if (sameClosedOrdinaryOwnedTaskSource(ordinaryOwnedTaskSources.get(closedId), closed)) {
          ordinaryOwnedTaskSources.delete(closedId);
          closedListRows.add(closedId);
        }
      }
      if (sequence > state.ordinaryOwnedTaskSources.sequence) state.ordinaryOwnedTaskSources = { sequence, tasks: ordinaryOwnedTaskSources };
    };
    await syncOrigins(state);
    const member = currentMobileAgentNetIdentity()?.api;
    const privateMember = mobileAgentNetSharingEnabled() && member && !member.delegation && member.certificate.networkId.startsWith('private:')
      && privateSharingRelay?.base === member.base && privateSharingRelay.root === member.rootPublicKey ? member : null;
    const origins = new Map<string, SharingSource>();
    const unlistedGuestRoutes = new Set<string>();
    for (const route of state.book.routes) {
      if (route.v === 3 && privateMember && privateMember.certificate.networkId === route.networkId
        && privateMember.rootPublicKey === route.rootPublicKey) {
        const unlistedKey = routeKey(route), backoff = state.transportBackoff.get(unlistedKey);
        unlistedGuestRoutes.add(unlistedKey);
        const now = Date.now();
        if (!route.retired && backoff?.parked && backoff.retryAt !== Number.MAX_SAFE_INTEGER
          && mobileServerRetryAt(backoff.serverRetry, now) <= now) {
          resetScopedConnection(state, route);
        }
        continue;
      }
      origins.set(originKey(route), route);
    }
    state.unlistedGuestRoutes = unlistedGuestRoutes;
    for (const origin of state.book.origins ?? []) origins.set(originKey(origin), origin);
    if (member) {
      const route: SharingOrigin = { server: member.base, networkId: member.certificate.networkId,
        rootPublicKey: member.rootPublicKey, region: getActiveMobileSessionRealm() === 'cn' ? 'cn' : 'global' };
      origins.set(originKey(route), route);
      if (privateMember) origins.set(originKey({ ...route, v: 3 }), { ...route, v: 3, privateMember: true });
    }
    if (!origins.size) {
      if (!mobileAgentNetAllowsLegacy()) throw new Error('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
      publishOrdinaryOwnedTaskSources();
      return null;
    }
    const sources: Array<{ route?: SharingSource; read(signal: AbortSignal): Promise<unknown> }> =
      [...origins.values()].map(route => ({ route, read: async signal => (await business(state, route)).request(path, { ...options, signal }) }));
    if (mobileAgentNetAllowsLegacy()) sources.push({ read: legacy });
    const admission = (r: Route) => routeAdmission(state, r);
    const requestedAdmissions = new Map(state.book.routes.map(r => [routeKey(r), admission(r)]));
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12_000);
    const results: PromiseSettledResult<unknown>[] = new Array(sources.length); let cursor = 0;
    try {
      await Promise.all(Array.from({ length: Math.min(4, sources.length) }, async () => {
        for (;;) {
          const i = cursor++; if (i >= sources.length) break;
          try { state.guard(); if (controller.signal.aborted) throw new Error('AGENT_NET_DIRECTORY_DEADLINE');
            results[i] = { status: 'fulfilled', value: await sources[i].read(controller.signal) }; }
          catch (reason) { results[i] = { status: 'rejected', reason }; }
        }
      }));
    } finally { clearTimeout(timer); controller.abort(); }
    state.guard();
    if (results.every(r => r.status === 'rejected')) throw new Error('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    const rows = new Map<string, unknown>(), unavailable = new Set<string>();
    const ownedPrivateTasks = new Map<string, OwnedPrivateTask>();
    const retainedRows = new Map<string, unknown>();
    const pendingGuestPeers = new Set<string>();
    let incomplete = results.some(r => r.status === 'rejected');
    for (let i = 0; i < results.length; i++) {
      const result = results[i], route = sources[i].route;
      if (result.status === 'rejected') {
        if (route) {
          for (const r of state.book.routes) if (originKey(r) === originKey(route)) unavailable.add(r.resourceId);
          if (!route.privateMember) {
            for (const snapshot of [...state.book.routes]) {
              if (snapshot.kind !== 'shared-task' || snapshot.retired || originKey(snapshot) !== originKey(route)) continue;
              const existingKey = routeKey(snapshot);
              const existing = state.book.routes.find(r => routeKey(r) === existingKey);
              if (!existing || existing.retired || requestedAdmissions.get(existingKey) !== admission(existing)) continue;
              const retained = state.listedGuestTasks.get(existing.resourceId);
              if (retained !== undefined) retainedRows.set(existing.resourceId, retained);
              else if (!state.transportBackoff.get(existingKey)?.parked) pendingGuestPeers.add(sharedTaskHostPeer(existing.resourceId, existing.hostDeviceId));
            }
          }
        }
        continue;
      }
      const page = result.value as { sharedTasks?: unknown; unavailableSharedTaskIds?: unknown; authorityIncomplete?: unknown } | null;
      const items = page?.sharedTasks;
      if (!Array.isArray(items) || items.length > 10_000) throw new Error('INVALID_AGENT_NET_SHARED_TASK_LIST');
      const pageUnavailable = page?.unavailableSharedTaskIds;
      if (pageUnavailable !== undefined && (!Array.isArray(pageUnavailable) || pageUnavailable.length > 10_000
        || pageUnavailable.some(value => typeof value !== 'string'))) throw new Error('INVALID_AGENT_NET_SHARED_TASK_LIST');
      const unavailableHere = new Set<string>(pageUnavailable ?? []);
      for (const id of unavailableHere) unavailable.add(id);
      const pageIncomplete = page?.authorityIncomplete === true;
      incomplete ||= pageIncomplete;
      const accountId = getMobileAuthOwner().accountId;
      const subject = route?.privateMember ? privateMember?.certificate.subject
        : route?.v === 3 ? 'guest:' + (await business(state, route)).options.signer.identity.signingKey
        : route ? agentNetSharingSubject(accountId, getActiveMobileSessionRealm() === 'cn' ? 'cn' : 'global', route.region) : accountId;
      const originRows = new Map<string, unknown>();
      for (const item of items) {
        const row = item as { sharedTaskId?: unknown; hostDeviceId?: unknown; ownerAccountId?: unknown; sessionId?: unknown }, rid = row?.sharedTaskId;
        if (!id(rid) || rows.has(rid)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        originRows.set(rid, item);
        if (route?.privateMember && typeof subject === 'string' && row.ownerAccountId === subject && id(row.hostDeviceId)) {
          ownedPrivateTasks.set(rid, { origin: route, subject, hostDeviceId: row.hostDeviceId });
          rows.set(rid, { ...row, ownerAccountId: accountId });
        } else rows.set(rid, item);
        if (route && route.v !== 3 && row.ownerAccountId === subject && row.ownerAccountId === accountId && id(row.sessionId)) {
          ordinaryOwnedTaskSources.set(rid, { origin: route, ownerAccountId: accountId,
            hostDeviceId: sharedTaskDeviceId(row.hostDeviceId), sessionId: row.sessionId });
        }
        if (route && !route.privateMember && row.ownerAccountId !== subject && id(row.hostDeviceId)
          && !state.book.routes.some(r => r.resourceId === rid && !r.retired)) {
          try {
            const detail = await (await business(state, route)).request<{ status: string; guests: { accountId: string; memberId: string }[] }>(
              '/api/device-link/shared-tasks/' + encodeURIComponent(rid), { method: 'GET', signal: AbortSignal.timeout(3000) });
            const member = detail.status === 'active' && detail.guests?.find(g => g.accountId === subject);
            if (!member || !id(member.memberId)) throw new Error('AGENT_NET_SHARING_ADMISSION_REQUIRED');
            const admitted: Route = { ...route, v: route.v ?? 2, kind: 'shared-task', resourceId: rid, hostDeviceId: row.hostDeviceId,
              memberId: member.memberId, seedId: toBase64Url(getRandomBytes(18)) };
            await remember(state, admitted, toBase64Url(getRandomBytes(32)));
            requestedAdmissions.set(routeKey(admitted), admission(admitted));
          } catch { unavailable.add(rid); rows.delete(rid); }
        }
      }
      if (route && !route.privateMember) {
        for (const snapshot of [...state.book.routes]) {
          if (snapshot.kind !== 'shared-task' || snapshot.retired || originKey(snapshot) !== originKey(route)) continue;
          const existingKey = routeKey(snapshot);
          const existing = state.book.routes.find(r => routeKey(r) === existingKey);
          if (!existing || existing.retired || requestedAdmissions.get(existingKey) !== admission(existing)) continue;
          const listed = originRows.get(existing.resourceId);
          if (listed === undefined && (pageIncomplete || unavailableHere.has(existing.resourceId))) {
            incomplete = true;
            unavailable.add(existing.resourceId);
            const retained = state.listedGuestTasks.get(existing.resourceId);
            if (retained !== undefined) retainedRows.set(existing.resourceId, retained);
            else if (!state.transportBackoff.get(existingKey)?.parked) pendingGuestPeers.add(sharedTaskHostPeer(existing.resourceId, existing.hostDeviceId));
            continue;
          }
          if (sequence < (state.listedGuestTaskSequence.get(existing.resourceId) ?? 0)) continue;
          state.listedGuestTaskSequence.set(existing.resourceId, sequence);
          if (listed === undefined) {
            state.listedGuestTasks.delete(existing.resourceId);
            const previousServerRetry = state.transportBackoff.get(existingKey)?.serverRetry;
            const now = Date.now();
            state.transportBackoff.set(existingKey, {
              failures: MOBILE_SHARING_4XX_BACKOFF_MS.length,
              retryAt: Number.MAX_SAFE_INTEGER,
              ...(previousServerRetry && mobileServerRetryAt(previousServerRetry, now) > now ? { serverRetry: previousServerRetry } : {}),
              parked: true,
              omittedFromList: true,
            });
            state.connections.get(existingKey)?.stop();
            state.connections.delete(existingKey);
            dropLive(state, existingKey);
            continue;
          }
          state.listedGuestTasks.set(existing.resourceId, listed);
          await reconcileMobileParkedSharedTask(state, route, subject, existing, listed, sequence, requestedAdmissions);
        }
      }
    }
    for (const [resourceId, row] of retainedRows) if (!rows.has(resourceId)) rows.set(resourceId, row);
    publishOrdinaryOwnedTaskSources();
    for (const [resourceId, task] of ownedPrivateTasks) {
      state.ownedPrivateTasks.delete(resourceId);
      state.ownedPrivateTasks.set(resourceId, task);
    }
    for (const closedId of closedListRows) rows.delete(closedId);
    for (const resourceId of state.ownedPrivateTasks.keys()) {
      if (state.ownedPrivateTasks.size <= 10_000) break;
      state.ownedPrivateTasks.delete(resourceId);
    }
    return { sharedTasks: [...rows.values()], unavailableSharedTaskIds: [...unavailable],
      ...(pendingGuestPeers.size ? { pendingGuestPeers } : {}), ...(incomplete ? { authorityIncomplete: true } : {}) };
  }
  const match = /^\/api\/device-link\/shared-tasks\/([^/]+)/.exec(path);
  const resourceId = match && decodeURIComponent(match[1]);
  const isOrdinaryDetail = options.method === 'GET' && match?.[0] === path;
  const isOrdinaryClose = options.method === 'POST' && !!match && path === match[0] + '/close';
  const ordinary = resourceId && (isOrdinaryDetail || isOrdinaryClose)
    ? state.ordinaryOwnedTaskSources.tasks.get(resourceId) : undefined;
  if (resourceId && ordinary) {
    if (isOrdinaryClose) {
      state.guard();
      if (ordinary.ownerAccountId !== getMobileAuthOwner().accountId
        || !sameOrdinaryOwnedTaskSource(state.ordinaryOwnedTaskSources.tasks.get(resourceId), ordinary))
        throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      assertOrdinaryCloseAuthority(ordinary.origin);
      const activeAuthority = activeMemberAuthority(ordinary.origin);
      const storedAuthority = activeAuthority ? null : await openStoredMemberAuthority(state, ordinary.origin);
      const closing = { origin: ordinary.origin, resource: path.slice('/api/device-link'.length) };
      let ephemeralClient: AgentNetSharingClient | null = null;
      let ephemeralBusinessSigner: MobileAgentNetEngine | null = null;
      try {
        state.guard();
        const authority = activeAuthority ?? storedAuthority?.api ?? null;
        if (!authority) throw new Error('AGENT_NET_SHARING_HOST_REQUIRED');
        const usedStoredAuthority = !activeAuthority;
        let client: AgentNetSharingClient;
        if (usedStoredAuthority) {
          const cachedSigner = state.business.get(JSON.stringify([originKey(ordinary.origin), null]))?.signer
            ?? state.business.values().next().value?.signer;
          const signer = cachedSigner ?? (ephemeralBusinessSigner = await MobileAgentNetEngine.create(
            { seed: state.seed, context: 'cindy-agent-net/sharing-business/2', deviceId: state.context.deviceId },
            state.guard,
          ));
          state.guard();
          client = ephemeralClient = createBusinessClient(state, ordinary.origin, signer, authority);
        } else {
          client = await business(state, ordinary.origin, activeAuthority);
        }
        state.guard();
        if (ordinary.ownerAccountId !== getMobileAuthOwner().accountId
          || !sameOrdinaryOwnedTaskSource(state.ordinaryOwnedTaskSources.tasks.get(resourceId), ordinary))
          throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        assertOrdinaryCloseAuthority(ordinary.origin);
        let closed: { sharedTaskId?: unknown; status?: unknown };
        state.ordinaryCloses.add(closing);
        try {
          closed = await client.request<{ sharedTaskId?: unknown; status?: unknown }>(path, options);
        } catch (error) {
          state.guard();
          if (usedStoredAuthority && error instanceof AgentNetSharingError && error.status === 401
            && (error.code === 'DEVICE_REVOKED' || error.code === 'CERTIFICATE_INVALID' || error.code === 'MEMBER_PROOF_REQUIRED')) {
            throw new Error('AGENT_NET_SHARING_HOST_REQUIRED');
          }
          throw error;
        }
        state.guard();
        const latest = state.ordinaryOwnedTaskSources.tasks.get(resourceId);
        if (closed?.sharedTaskId !== resourceId || closed.status !== 'closed'
          || (latest && !sameOrdinaryOwnedTaskSource(latest, ordinary)))
          throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        recordOrdinaryOwnedTaskClosed(state, resourceId, ordinary);
        return closed;
      } finally {
        state.ordinaryCloses.delete(closing);
        ephemeralClient?.close();
        if (ephemeralBusinessSigner) await ephemeralBusinessSigner.destroy().catch(() => undefined);
        if (storedAuthority) await storedAuthority.destroy();
      }
    }
    const client = await business(state, ordinary.origin);
    const detail = await client.request<SharedTaskIdentity>(path, options);
    state.guard();
    const latest = state.ordinaryOwnedTaskSources.tasks.get(resourceId);
    if (!sameOrdinaryOwnedTaskSource(latest, ordinary)
      || detail?.sharedTaskId !== resourceId || detail.ownerAccountId !== ordinary.ownerAccountId
      || detail.hostDeviceId !== ordinary.hostDeviceId || detail.sessionId !== ordinary.sessionId)
      throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
    return detail;
  }
  const owned = resourceId && state.ownedPrivateTasks.get(resourceId);
  if (owned) {
    if (options.method !== 'GET') throw new Error('AGENT_NET_SHARING_HOST_REQUIRED');
    const detail = await (await business(state, owned.origin)).request<{ sharedTaskId: string; hostDeviceId: string; ownerAccountId: string }>(path, options);
    state.guard();
    if (detail?.sharedTaskId !== resourceId || detail.hostDeviceId !== owned.hostDeviceId || detail.ownerAccountId !== owned.subject)
      throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
    return { ...detail, ownerAccountId: getMobileAuthOwner().accountId };
  }
  const route = resourceId && state.book.routes.find(r => r.resourceId === resourceId);
  if (!route) { if (!mobileAgentNetAllowsLegacy()) throw new Error('AGENT_NET_SHARING_ROUTE_REQUIRED'); return null; }
  const result = await (await business(state, route)).request(path, options); state.guard();
  if (path.endsWith('/leave')) await remember(state, { ...route, retired: true });
  return result;
}
async function syncOrigins(state: State): Promise<void> {
  state.guard(); if (state.originSync) return state.originSync;
  const identity = currentMobileAgentNetIdentity(); if (!identity || identity.api.delegation) return;
  const origins = new Map<string, SharingOrigin & { v?: 2 | 3 }>();
  for (const r of [...state.book.routes, ...(state.book.origins ?? [])]) {
    if ('v' in r && r.v === 3) continue;
    const o: SharingOrigin = { server: r.server, networkId: r.networkId, rootPublicKey: r.rootPublicKey, region: r.region }; origins.set(JSON.stringify(o), o);
  }
  const digest = JSON.stringify([identity.api.base, identity.api.certificate.signature, [...origins.values()]]);
  if (state.originDigest === digest && Date.now() - (state.originSyncedAt ?? 0) < 5 * 60_000) return;
  const work = (async () => {
    const found = await syncAgentNetSharingOrigins({ client: identity.api, signer: identity.signer, origins: [...origins.values()], assertCurrent: state.guard,
      verifyCertificate: verifyMobileAgentNetCertificate, verifySignature: verifyMobileAgentNetSignature }); state.guard();
    const save = state.writes.then(async () => {
      state.guard();
      const merged = new Map((state.book.origins ?? []).map(o => [JSON.stringify(o), o])); for (const o of found) merged.set(JSON.stringify(o), o);
      if (merged.size > 1024) throw new Error('AGENT_NET_ORIGIN_LIMIT');
      await saveBook(state, { ...state.book, origins: [...merged.values()] }, 2);
    }); state.writes = save.catch(() => undefined); await save;
    state.originDigest = digest; state.originSyncedAt = Date.now();
  })().catch(() => { });
  state.originSync = work; try { await work; } finally { if (state.originSync === work) state.originSync = undefined; }
}
function binarySocket(url: string, headers: Record<string, string>): BinarySocket {
  const Constructor = globalThis.WebSocket as unknown as new (url: string, protocols?: null, options?: { headers: Record<string, string> }) => BinarySocket;
  return new Constructor(url, null, { headers });
}
function liveFor(state: State, route: Route): Promise<Live> {
  const key = routeKey(route), pending = state.livePending.get(key); if (pending) return pending;
  let work!: Promise<Live>;
  work = prepareLive(state, route, () => {
    if (state.livePending.get(key) !== work) throw new Error('AGENT_NET_SHARING_SUPERSEDED');
  }).finally(() => { if (state.livePending.get(key) === work) state.livePending.delete(key); });
  state.livePending.set(key, work); return work;
}
async function prepareLive(state: State, route: Route, assertCurrentPending: () => void): Promise<Live> {
  state.guard(); const key = routeKey(route), saved = state.live.get(key);
  const guard = () => { state.guard(); const pin = state.book.routes.find(r => routeKey(r) === key);
    if (!mobileAgentNetSharingEnabled() || !pin || pin.retired || pin.seedId !== route.seedId) throw new Error('AGENT_NET_SHARING_RETIRED'); };
  if (saved) {
    const delegation = await saved.lease.acquire(); guard(); assertCurrentPending(); saved.signer.assertCurrent();
    if (delegation !== saved.api.delegation) saved.api = guestApi(route, saved.signer, delegation, guard);
    return saved;
  }
  guard(); const seed = await getSecureItem(state.storage[route.v] + '.' + route.seedId); guard(); assertCurrentPending();
  if (!seed) throw new Error('AGENT_NET_SHARING_SEED_UNAVAILABLE');
  const api = await business(state, route); assertCurrentPending();
  const guestId = 'guest:' + api.options.signer.identity.signingKey;
  const native = { seed, context: JSON.stringify(['cindy-agent-net/sharing-transport/2', route.rootPublicKey, route.kind, route.resourceId]), deviceId: route.v === 3 ? guestId : state.context.deviceId };
  const signer = await MobileAgentNetEngine.create(native, guard);
  let lease: AgentNetSharingTransport | undefined;
  try {
    assertCurrentPending();
    lease = new AgentNetSharingTransport({ client: api, applicant: signer, assertCurrent: guard,
      verifyCertificate: verifyMobileAgentNetCertificate, verifyDelegation: verifyMobileAgentNetDelegation,
      scope: { ...route, guestSubject: route.v === 3 ? guestId : agentNetSharingSubject(getMobileAuthOwner().accountId, getActiveMobileSessionRealm() === 'cn' ? 'cn' : 'global', route.region) } });
    const delegation = await lease.acquire(); guard(); assertCurrentPending();
    const guest = guestApi(route, signer, delegation, guard);
    const result = { api: guest, signer, native, lease }; state.live.set(key, result);
    return result;
  } catch (error) { lease?.close(); await signer.destroy(); throw error; }
}
function guestApi(route: Route, signer: MobileAgentNetEngine, delegation: Delegation, guard: () => void) {
  return new PortableAgentNetClient(route.server, signer, delegation.issuerCertificate, route.rootPublicKey, {
    delegation, assertCurrent: guard, sha256: bytes => toBase64Url(sha256(bytes)), createWebSocket: binarySocket,
    verifyCertificate: verifyMobileAgentNetCertificate, verifyDelegation: verifyMobileAgentNetDelegation,
    mediaRoute: mobileAgentNetMediaRoute(route.server),
    ...(isNativeBackgroundUploadSupported()
      ? {
          directUpload: (target, body, opts) => uploadBytesInBackground(target.url, body, target.headers, {
            method: target.method,
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
            disableRedirects: true,
          }),
        }
      : {}),
  });
}
function install(state: State, route: Route): void {
  if (!state.binding || state.pins.has(routeKey(route))) return;
  const { client, options } = state.binding, key = routeKey(route);
  if (route.retired) { state.pins.set(key, client.registerScopedConnection(route, 'blocked')); return; }
  const scoped = new DeviceLinkClient({ ...options, scopedPeersOnly: true, frameAuth: undefined, directRuntime: undefined,
    timing: { ...options.timing, reconnectMaxMs: options.timing?.reconnectMaxMs ?? MOBILE_DEFAULT_SCOPED_RECONNECT_MAX_MS },
    transportAllowed: () => mobileAgentNetSharingEnabled() && !state.transportBackoff.get(key)?.parked, getWsUrl: () => route.server.replace(/^http/, 'ws') + '/api/agent-net/guest/ws',
    getToken: async () => { state.guard(); return 'agent-net-scoped-native'; },
    createWebSocket: async () => {
      const backoff = state.transportBackoff.get(key);
      const gateNow = Date.now();
      if (backoff?.parked) {
        const retryAt = Math.max(backoff.retryAt, gateNow + MOBILE_SHARING_4XX_BACKOFF_MS[MOBILE_SHARING_4XX_BACKOFF_MS.length - 1]);
        throw Object.assign(new Error('AGENT_NET_SHARING_BACKOFF'), { retryAt, quietBackoff: true });
      }
      const gateRetryAt = route.kind === 'shared-task'
        ? Math.max(backoff?.retryAt ?? 0, mobileServerRetryAt(backoff?.serverRetry, gateNow))
        : (backoff?.retryAt ?? 0);
      if (gateRetryAt > gateNow) {
        throw Object.assign(new Error('AGENT_NET_SHARING_BACKOFF'), { retryAt: gateRetryAt, quietBackoff: true });
      }
      let live: Live;
      try {
        live = await liveFor(state, route);
        if (state.connections.get(key) === scoped) {
          const prevBackoff = state.transportBackoff.get(key);
          if (prevBackoff?.userRetryResumeAt !== undefined) releaseMobileUserRetryHost(state, route);
          if (prevBackoff?.authRejectStreak) {
            state.transportBackoff.set(key, { failures: 0, authRejectStreak: prevBackoff.authRejectStreak, retryAt: 0 });
          } else {
            state.transportBackoff.delete(key);
          }
        }
      } catch (error) {
        if (state.connections.get(key) === scoped) {
          const status = mobileSharingStatusOf(error);
          const now = Date.now();
          const currentBackoff = state.transportBackoff.get(key);
          const resumeAt = currentBackoff?.userRetryResumeAt;
          const serverRetry = recordMobileServerRetry(currentBackoff?.serverRetry, route.kind,
            resumeAt === undefined ? error : mobileSharingResponseOf(error), now);
          const serverRetryAt = mobileServerRetryAt(serverRetry, now);
          if (status === 400 || status === 403 || status === 404) {
            const failures = (currentBackoff?.failures ?? 0) + 1;
            const delayMs = MOBILE_SHARING_4XX_BACKOFF_MS[Math.min(failures - 1, MOBILE_SHARING_4XX_BACKOFF_MS.length - 1)];
            const parked = status === 404 && failures >= 3 && !state.unlistedGuestRoutes.has(key);
            state.transportBackoff.set(key, {
              failures,
              ...(currentBackoff?.authRejectStreak ? { authRejectStreak: currentBackoff.authRejectStreak } : {}),
              retryAt: Math.max(route.kind === 'provider-share' ? serverRetryAt : 0, now + delayMs),
              ...(serverRetry ? { serverRetry } : {}),
              ...(parked ? { parked: true } : {}),
            });
          } else if (error instanceof Error && error.message === 'AGENT_NET_SHARING_HOST_UNAVAILABLE') {
            const hostUnavailableStreak = (currentBackoff?.hostUnavailableStreak ?? 0) + (resumeAt === undefined ? 1 : 0);
            const delayMs = MOBILE_HOST_UNAVAILABLE_BACKOFF_MS[Math.min(hostUnavailableStreak - 1, MOBILE_HOST_UNAVAILABLE_BACKOFF_MS.length - 1)];
            const retryAt = Math.max(route.kind === 'provider-share' ? serverRetryAt : 0, resumeAt ?? now + delayMs);
            state.transportBackoff.set(key, {
              failures: currentBackoff?.failures ?? 0,
              ...(currentBackoff?.authRejectStreak ? { authRejectStreak: currentBackoff.authRejectStreak } : {}),
              hostUnavailableStreak,
              waitingForHost: true,
              retryAt,
              ...(serverRetry ? { serverRetry } : {}),
              ...(currentBackoff?.parked ? { parked: true } : {}),
            });
            throw Object.assign(new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE'), { retryAt });
          } else if (currentBackoff && resumeAt !== undefined) {
            state.transportBackoff.set(key, { ...currentBackoff, retryAt: resumeAt, serverRetry,
              userRetryResumeAt: undefined, waitingForHost: isMobileConnectivityError(error) });
          } else if (serverRetry && serverRetryAt > now) {
            state.transportBackoff.set(key, {
              failures: currentBackoff?.failures ?? 0,
              ...(currentBackoff?.authRejectStreak ? { authRejectStreak: currentBackoff.authRejectStreak } : {}),
              retryAt: Math.max(currentBackoff?.retryAt ?? 0, route.kind === 'provider-share' ? serverRetryAt : 0),
              serverRetry,
              ...(currentBackoff?.parked ? { parked: true } : {}),
            });
          }
        }
        throw error;
      }
      const guard = () => {
        state.guard();
        if (state.live.get(key) !== live || state.connections.get(key) !== scoped) throw new Error('AGENT_NET_SHARING_SUPERSEDED');
        live.signer.assertCurrent();
      };
      const engine = await MobileAgentNetEngine.create({ ...live.native, udp: true, enhancedTransport: true }, guard);
      let socket: AgentNetSocket | undefined;
      let handshakeInFlight = true;
      let replacing = false;
      let relayAuthRejected = false;
      try {
        socket = await AgentNetSocket.openWithBindings({ client: live.api, scoped: true, assertCurrent: guard,
          userId: getMobileAuthOwner().accountId,
          onRelayClosed: (closeCode, _serverReason, _localReason, grant) => {
            if ([4401, 4403, 4408, 4410].includes(closeCode)) {
              const grantCurrent = live.lease.invalidate(grant);
              if (grantCurrent && state.connections.get(key) === scoped && state.live.get(key) === live && !handshakeInFlight && !replacing && !relayAuthRejected && [4401, 4403, 4410].includes(closeCode)) {
                relayAuthRejected = true;
                recordMobileGuestAuthRejection(state, key, route.kind, new Error('AGENT_NET_CLOSED_' + closeCode));
              }
            }
          },
          bindings: { verifyCertificate: verifyMobileAgentNetCertificate,
            verifyDelegation: verifyMobileAgentNetDelegation, createTransport: opts => NativeTransport.create(engine, opts) } });
        guard(); live.socket = socket;
        handshakeInFlight = false;
        if (sharingSessions) socket.useSessions(sharingSessions);
        let timer: ReturnType<typeof setTimeout> | undefined, ended = false;
        let stableTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
          stableTimer = undefined;
          if (!ended && state.live.get(key) === live && state.connections.get(key) === scoped) {
            state.parkedTransportSnapshots.delete(key);
            const currentBackoff = state.transportBackoff.get(key);
            const now = Date.now();
            if (currentBackoff && !currentBackoff.parked && mobileServerRetryAt(currentBackoff.serverRetry, now) <= now) {
              state.transportBackoff.delete(key);
            }
          }
        }, MOBILE_STABLE_GUEST_CONNECTION_MS);
        let renewTransientFailures = 0, renewRejectedFailures = 0;
        const schedule = (delayMs?: number) => { if (ended) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => { void renew(); }, delayMs ?? Math.max(1000, live.api.delegation!.expiresAt - Date.now() - 60_000)); };
        const renew = async () => {
          let attemptedDelegation: Delegation | undefined;
          let stage: 'renew' | 'replace' = 'renew';
          try {
            guard(); if (ended || state.live.get(key) !== live || state.transportBackoff.get(key)?.parked) return;
            const delegation = await live.lease.acquire(); guard(); if (ended) return;
            attemptedDelegation = delegation;
            stage = 'replace';
            const next = guestApi(route, live.signer, delegation, guard);
            replacing = true;
            await socket!.replaceClient(next);
            replacing = false;
            guard(); live.api = next;
            renewTransientFailures = 0; renewRejectedFailures = 0;
            state.transportBackoff.delete(key);
            state.parkedTransportSnapshots.delete(key);
            schedule();
          } catch (error) {
            replacing = false;
            if (state.live.get(key) !== live || state.connections.get(key) !== scoped) return;
            const now = Date.now();
            const currentBackoff = state.transportBackoff.get(key);
            const serverRetry = recordMobileServerRetry(currentBackoff?.serverRetry, route.kind, error, now);
            const serverRetryAt = mobileServerRetryAt(serverRetry, now);
            const authRejected = stage === 'replace' && isAgentNetGuestAuthRejection(error);
            const expired = stage === 'replace' && isAgentNetDelegationExpired(error);
            if (authRejected || expired) {
              live.lease.invalidate(attemptedDelegation ?? live.api.delegation);
              if (authRejected) {
                const retryAt = recordMobileGuestAuthRejection(state, key, route.kind, error);
                if (!ended && !state.transportBackoff.get(key)?.parked) schedule(Math.max(0, retryAt - now));
                return;
              }
              const localRetryAt = now + MOBILE_AUTH_REJECT_FIRST_RETRY_MS;
              const retryAt = Math.max(serverRetryAt, localRetryAt);
              state.transportBackoff.set(key, {
                failures: currentBackoff?.failures ?? 0,
                ...(currentBackoff?.authRejectStreak ? { authRejectStreak: currentBackoff.authRejectStreak } : {}),
                retryAt: route.kind === 'provider-share' ? retryAt : localRetryAt,
                ...(serverRetry ? { serverRetry } : {}),
              });
              if (!ended) schedule(Math.max(0, retryAt - now));
              return;
            }
            if (serverRetry && serverRetryAt > now) {
              state.transportBackoff.set(key, {
                failures: currentBackoff?.failures ?? 0,
                ...(currentBackoff?.authRejectStreak ? { authRejectStreak: currentBackoff.authRejectStreak } : {}),
                retryAt: Math.max(currentBackoff?.retryAt ?? 0, route.kind === 'provider-share' ? serverRetryAt : 0),
                serverRetry,
                ...(currentBackoff?.parked ? { parked: true } : {}),
              });
            }
            if (ended) return;
            const status = mobileSharingStatusOf(error);
            const serverWait = serverRetryAt > now ? serverRetryAt - now : 0;
            if (status === 400 || status === 403 || status === 404) {
              renewRejectedFailures += 1;
              if (status === 404 && renewRejectedFailures >= 3 && !state.unlistedGuestRoutes.has(key)) {
                state.transportBackoff.set(key, {
                  failures: renewRejectedFailures,
                  ...(currentBackoff?.authRejectStreak ? { authRejectStreak: currentBackoff.authRejectStreak } : {}),
                  retryAt: Math.max(route.kind === 'provider-share' ? serverRetryAt : 0, now + MOBILE_SHARING_4XX_BACKOFF_MS[MOBILE_SHARING_4XX_BACKOFF_MS.length - 1]),
                  ...(serverRetry ? { serverRetry } : {}),
                  parked: true,
                });
                return;
              }
              schedule(Math.max(serverWait, MOBILE_SHARING_4XX_BACKOFF_MS[Math.min(renewRejectedFailures - 1, MOBILE_SHARING_4XX_BACKOFF_MS.length - 1)]));
            } else {
              renewTransientFailures += 1;
              schedule(Math.max(serverWait, MOBILE_RENEW_TRANSIENT_BACKOFF_MS[Math.min(renewTransientFailures - 1, MOBILE_RENEW_TRANSIENT_BACKOFF_MS.length - 1)]));
            }
          }
        };
        schedule(); socket.once('close', () => {
          ended = true;
          if (timer) clearTimeout(timer);
          if (stableTimer) { clearTimeout(stableTimer); stableTimer = undefined; }
        }); return socket;
      } catch (error) {
        handshakeInFlight = false;
        socket?.close(); await engine.destroy();
        if (state.connections.get(key) === scoped && (isAgentNetGuestAuthRejection(error) || isAgentNetDelegationExpired(error))) {
          live.lease.invalidate(live.api.delegation);
          const now = Date.now();
          const currentBackoff = state.transportBackoff.get(key);
          const serverRetry = recordMobileServerRetry(currentBackoff?.serverRetry, route.kind, error, now);
          const serverRetryAt = mobileServerRetryAt(serverRetry, now);
          if (isAgentNetDelegationExpired(error)) {
            const localRetryAt = now + MOBILE_AUTH_REJECT_FIRST_RETRY_MS;
            const retryAt = Math.max(serverRetryAt, localRetryAt);
            state.transportBackoff.set(key, {
              failures: currentBackoff?.failures ?? 0,
              ...(currentBackoff?.authRejectStreak ? { authRejectStreak: currentBackoff.authRejectStreak } : {}),
              retryAt: route.kind === 'provider-share' ? retryAt : localRetryAt,
              ...(serverRetry ? { serverRetry } : {}),
            });
            throw Object.assign(new Error(error instanceof Error ? error.message : 'AGENT_NET_DELEGATION_EXPIRED'), { retryAt });
          }
          const retryAt = recordMobileGuestAuthRejection(state, key, route.kind, error);
          throw Object.assign(new Error(error instanceof Error ? error.message : 'AGENT_NET_UPGRADE_401'), { retryAt });
        }
        throw error;
      }
    } });
  state.connections.set(key, scoped); state.pins.set(key, client.registerScopedConnection(route, scoped));
}
const mobileUserRetryHostKey = (route: Route) => JSON.stringify([originKey(route), route.hostDeviceId]);
function releaseMobileUserRetryHost(state: State, route: Route): void {
  const host = mobileUserRetryHostKey(route);
  if (state.userRetryHosts.get(host)?.key === routeKey(route)) state.userRetryHosts.delete(host);
}
export async function retryMobileAgentNetSharedTask(sharedTaskId?: string): Promise<boolean> {
  const state = current;
  if (!state?.binding || !mobileAgentNetSharingEnabled()) return false;
  try { state.guard(); } catch { return false; }
  const now = Date.now();
  const retryAt = (route: Route) => state.transportBackoff.get(routeKey(route))?.retryAt ?? 0;
  const waiting = state.book.routes.filter(route => {
    if (route.kind !== 'shared-task' || route.retired || sharedTaskId !== undefined && route.resourceId !== sharedTaskId) return false;
    const key = routeKey(route), backoff = state.transportBackoff.get(key);
    return !!backoff?.waitingForHost && !backoff.parked && backoff.retryAt > now && mobileServerRetryAt(backoff.serverRetry, now) <= now
      && state.connections.get(key)?.getConnectionIssue()?.kind !== 'device-removed';
  }).sort((a, b) => retryAt(b) - retryAt(a));
  let retried = false;
  for (const route of waiting) {
    const host = mobileUserRetryHostKey(route), key = routeKey(route), elapsed = now - (state.userRetryHosts.get(host)?.at ?? -Infinity);
    if (elapsed >= 0 && elapsed < MOBILE_USER_RETRY_HOST_FLOOR_MS) continue;
    const backoff = state.transportBackoff.get(key)!;
    state.userRetryHosts.set(host, { key, at: now });
    resetScopedConnection(state, route, { ...backoff, retryAt: 0, userRetryResumeAt: backoff.retryAt });
    retried = true;
  }
  if (sharedTaskId !== undefined) {
    const key = routeKey({ kind: 'shared-task', resourceId: sharedTaskId });
    if (state.transportBackoff.get(key)?.userRetryResumeAt !== undefined) {
      await state.connections.get(key)?.waitUntilOnline(MOBILE_USER_RETRY_ONLINE_WAIT_MS).catch(() => undefined);
    }
  }
  return retried;
}
export function bindMobileAgentNetSharing(client: RoutedDeviceLinkClient, options: Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'>,
  context: MobileSharingContext): () => void {
  let stopped = false, bound: State | null = null;
  void stateFor(context).then(state => { if (stopped) return; state.guard(); bound = state; state.binding = { client, options };
    for (const route of state.book.routes) install(state, route);
  }).catch(() => undefined);
  return () => { stopped = true; if (bound?.binding?.client === client) closeState(bound); };
}
function mediaSlot(route: Route): string {
  const hex = hash(JSON.stringify(['cindy-agent-net/sharing-media-slot/2', route.rootPublicKey, route.networkId, route.kind, route.resourceId, null])).slice(0, 32);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
export function mobileAgentNetSharingMediaTarget(peer: string) {
  const task = parseSharedTaskPeer(peer), state = current;
  if (!task || !state) return null; state.guard();
  const route = state.book.routes.find(r => r.kind === 'shared-task' && r.resourceId === task.sharedTaskId);
  if (!route) return null;
  const live = state.live.get(routeKey(route)), target = live?.socket?.scopedPeerTarget(peer);
  if (!live || !target || route.retired) throw new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
  const slot = mediaSlot(route);
  return { ...live, slot, binding: agentNetMediaBinding(slot), recipient: target.relayId, transportKey: target.transportKey,
    sharedTaskId: route.resourceId };
}
export function mobileAgentNetSharingMediaSource(slot: string, networkId: string, sharedTaskId?: string) {
  const state = current; if (!state) return null; state.guard();
  const route = state.book.routes.find(r => mediaSlot(r) === slot && r.networkId === networkId);
  if (!route) return null;
  if (route.retired || sharedTaskId && route.resourceId !== sharedTaskId) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  const live = state.live.get(routeKey(route)); if (!live) throw new Error('AGENT_NET_MEDIA_SOURCE_UNAVAILABLE');
  return { ...live, slot, binding: agentNetMediaBinding(slot) };
}
