import { poolTargetsByShareId, replacePoolTargets, selectPoolTargets, type PoolTarget } from './agentNetPoolTarget.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getUserDataDir } from '../userDataPath.js';
import { readSharingVault, publishSharingVault, validSharingRoute, VaultDecryptError } from './agentNetSharingVaultCore.js';
import { createHash, randomBytes } from 'node:crypto';
import { safeStorage } from 'electron';
import { openLinkWebSocket } from './linkWebSocket.desktop.js';
import { classifyAgentNetSharingError, createAgentNetSharingDiagnostics } from './agentNetSharingDiagnostics.js';
import { DeviceLinkClient, SERVER_RETRY_MAX_WAIT_MS, parseSharedTaskPeer, parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer, sharedTaskHostPeer, type DeviceLinkClientOptions, type RoutedDeviceLinkClient, type SharedTaskApi } from '@cindy/device-link';
import { AgentNetSharingClient, AgentNetSharingError, AgentNetSharingTransport, buildAgentNetSharingInvitation,
  isAgentNetDelegationExpired, isAgentNetGuestAuthRejection,
  parseAgentNetSharingInvitation,
  syncAgentNetSharingOrigins,
  grantAgentNetSharingExecutor, revokeAgentNetSharingExecutor, checkAgentNetSharingExecutor, type SharingExecutorInput,
  type AgentNetSharingInvitation, type SharingRequestOptions, createProviderShareMembershipReader, type ProviderShareMembershipReader } from '@cindy/agent-net';
import { getOfficialAgentNetPeerBase } from '@cindy/maker-shared/client-endpoints';
import { identityFromSeed, signature, verifyCertificate, verifyDelegation, verifySignature, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { activeOwnerScopeKey, getDataOwnerLifetime, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentUserId, getDeviceId, getAuthState, getActiveAuthRealm } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { agentNetClientForRelay, agentNetPeerSnapshot, agentNetRelayConnected, agentNetRelayRoute, currentAgentNetClient, currentAgentNetScopedTarget, isAgentNetActive, openScopedAgentNetAppSocket,
  outgoingAgentNetClient, outgoingAgentNetClientForRelay, setAgentNetScopedSessionRoute } from './agentNetRuntime.js';
import { currentOfficialAgentNetClient, officialAgentNetBase, outgoingOfficialAgentNetClient } from './agentNetOfficial.js';
import { agentNetMediaPeerUnavailable, type AgentNetMediaFailureReason } from './agentNetMediaFailure.js';
import { desktopAgentNetMediaRoute } from './agentNetMediaRouteStore.js';
import type { DeviceLinkPeerLinkView, DeviceLinkProviderShareRouteView } from '../../shared/deviceLinkIpc.js';
import { relayDataPath, secureStorageAvailable, readRelayConfig } from './selfHostedRelayConfig.js';
import { activeSelfHostedRelay } from './selfHostedRelayRouting.js';
import { hostJoinBaseUrl } from './selfHostedRelayAddress.js';
import { agentNetAllowsLegacy } from './agentNetRuntime.js';
import { directoryRetryDeadline, directoryThrottleMembershipOf, recordDirectoryRetryDeadline } from './directoryThrottle.js';
import { agentNetSelectionKey, supportsPrivateAgentNetSharing } from './agentNetRuntime.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createSharedTaskJournal } from '../localDb/sharedTasks.js';
import { agentNetMediaBinding, agentNetSharingSubject } from '@cindy/agent-net-protocol';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { bindLinkedProviderShares, ensureLinkedProviderShares, linkedProviderShareRouteViews,
  linkedProviderShareSessionSocket, stopLinkedProviderShares } from './agentNetLinkedShares.js';
import { createProviderShareApi, type ProviderShareOwned, type ProviderShareReceived } from '@cindy/device-link';
import {
  captureProviderShareMemberCommitFrom, isTransientProviderListFailure, matchesProviderShareMember, providerListConfirmationAfterFailure,
  providerListTime, remainingAuthorityGraceMs, type ProviderListConfirmed, type ProviderListTime, type ProviderShareMemberIdentity,
} from './providerShareListAuthority.js';
import { createLogger } from '../logger.js';
import { ProviderShareListUnavailableError, publishProviderShareAuthorityObservation } from './providerShareListContinuity.js';
import { wakeProviderShareDelegationRechecks } from './providerShareDelegationChecks.js';

const providerListLog = createLogger('provider-share:authority');
const SHARING_4XX_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const HOST_UNAVAILABLE_BACKOFF_MS = [15_000, 60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const SHARED_TASK_HOST_UNAVAILABLE_BACKOFF_MS = [...HOST_UNAVAILABLE_BACKOFF_MS, 60 * 60_000] as const;
const DEFAULT_SCOPED_RECONNECT_MAX_MS = 5 * 60_000;
const HOST_ONLINE_PARKED_WAKE_FLOOR_MS = 60_000;
const RENEW_TRANSIENT_BACKOFF_MS = [5_000, 10_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000] as const;
const AUTH_REJECT_FIRST_RETRY_MS = 5_000;
const PARKED_HALF_OPEN_COOLDOWN_MS = [30 * 60_000, 60 * 60_000] as const;
const MAX_UNCHANGED_REVIVALS = 3;
const STABLE_GUEST_CONNECTION_MS = 60_000;
const MAX_PARKED_LIST_SEQUENCE_ENTRIES = 1024;
const MAX_EXECUTOR_404_BACKOFF_ENTRIES = 512;

const providerShareRecoveryListeners = new Set<(shareId: string) => void>();
export function onAgentNetProviderShareRecovered(listener: (shareId: string) => void): () => void {
  providerShareRecoveryListeners.add(listener);
  return () => { providerShareRecoveryListeners.delete(listener); };
}
function notifyProviderShareRecovered(shareId: string): void {
  for (const listener of [...providerShareRecoveryListeners]) {
    try { listener(shareId); } catch { }
  }
}

function httpStatusOf(error: unknown): number | undefined {
  const row = error as { status?: unknown; statusCode?: unknown; httpStatus?: unknown } | null | undefined;
  const value = typeof row?.status === 'number' ? row.status
    : typeof row?.statusCode === 'number' ? row.statusCode
    : typeof row?.httpStatus === 'number' ? row.httpStatus
    : undefined;
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}
function retryAtOf(error: unknown): number | undefined {
  const value = (error as { retryAt?: unknown } | null | undefined)?.retryAt;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function errorCodeOf(error: unknown, fallback: string): string {
  const row = error as { code?: unknown; message?: unknown } | null | undefined;
  if (typeof row?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(row.code)) return row.code;
  if (typeof row?.message === 'string' && /^[A-Z0-9_]{1,80}$/.test(row.message)) return row.message;
  return fallback;
}
function sharing4xxBackoffDelayMs(failures: number): number {
  return SHARING_4XX_BACKOFF_MS[Math.min(Math.max(0, failures - 1), SHARING_4XX_BACKOFF_MS.length - 1)];
}
function hostUnavailableBackoffDelayMs(streak: number, kind: AgentNetSharingRoute['kind'] = 'provider-share'): number {
  const ladder = kind === 'shared-task' ? SHARED_TASK_HOST_UNAVAILABLE_BACKOFF_MS : HOST_UNAVAILABLE_BACKOFF_MS;
  return ladder[Math.min(Math.max(0, streak - 1), ladder.length - 1)];
}
function isHostUnavailableError(error: unknown): boolean {
  return errorCodeOf(error, '') === 'AGENT_NET_SHARING_HOST_UNAVAILABLE';
}
interface TransportServerRetry {
  readonly wallUntil: number;
  readonly monotonicUntil?: number;
}
function transportRetryAt(retry: TransportServerRetry | undefined, now: number): number {
  if (!retry || retry.wallUntil <= now) return 0;
  if (retry.monotonicUntil === undefined) return retry.wallUntil;
  const remaining = Math.ceil(retry.monotonicUntil - performance.now());
  return remaining > 0 ? Math.min(retry.wallUntil, now + remaining) : 0;
}
function recordTransportRetry(control: TransportBackoffControl, kind: Kind, error: unknown): void {
  const retryAt = retryAtOf(error), now = Date.now();
  if (!retryAt || retryAt <= now) return;
  const wallUntil = kind === 'shared-task' ? Math.min(retryAt, now + SERVER_RETRY_MAX_WAIT_MS) : retryAt;
  if (wallUntil <= transportRetryAt(control.serverRetry, now)) return;
  control.serverRetry = kind === 'shared-task'
    ? { wallUntil, monotonicUntil: performance.now() + (wallUntil - now) }
    : { wallUntil };
  if (httpStatusOf(error) === 429) {
    control.lastStatus = 429;
    control.lastCode = errorCodeOf(error, 'TOO_MANY_REQUESTS');
  }
}
interface TransportBackoffControl {
  failures: number;
  notFoundStreak: number;
  authRejectStreak: number;
  hostUnavailableStreak: number;
  retryAt: number;
  serverRetry?: TransportServerRetry;
  readonly serverRetryAt: number;
  lastStatus: number;
  lastCode: string;
  parked?: boolean;
  parkedReason?: 'not-found' | 'auth-reject' | 'host-unavailable';
  wasUnavailable?: boolean;
  lastHostOnlineWakeAt?: number;
  wakeRenew?: (singleProbe?: boolean, scheduleAtServerRetry?: boolean) => void;
}
interface InitialTransportControl {
  failures?: number;
  notFoundStreak?: number;
  authRejectStreak?: number;
  hostUnavailableStreak?: number;
  wasUnavailable?: boolean;
  lastHostOnlineWakeAt?: number;
  serverRetry?: TransportServerRetry;
  lastStatus?: number;
  lastCode?: string;
}
interface ParkedTransportSnapshot {
  signature: string;
  revivals: number;
  nextProbeAt: number;
  probes: number;
}
interface ProviderListHealth {
  directoryScope?: string;
  revision: number;
  evidenceRevision?: number;
  invalidatedRevision?: number;
  confirmed?: ProviderListConfirmed;
  failed?: { wall: number; mono: number };
  failures: number;
}

type Kind = AgentNetSharingInvitation['kind'];
export interface AgentNetSharingRoute extends Omit<AgentNetSharingInvitation, 'invitation'> {
  server: string;
  memberId?: string;
  seed?: string;
  retired?: boolean;
  guest?: true;
  aliases?: { members?: string[]; requests?: string[]; invitations?: string[] };
}
type RouteVersion = AgentNetSharingRoute['v'];
interface SharingRoutes { routes: AgentNetSharingRoute[]; services?: AgentNetSharingRoute[]; }
interface VaultFile extends SharingRoutes { version: RouteVersion; seed: string; }
interface Vault extends SharingRoutes { seeds: Record<RouteVersion, string>; }
interface ProviderListRead {
  key: string;
  departedMembers: Set<string>;
  memberChanges?: { member: ProviderShareMemberIdentity; status: 'paused' | 'removed' }[];
  forgotten?: boolean;
}
interface Session {
  key: string;
  files: Record<RouteVersion, string>;
  vault: Vault;
  clients: Map<string, AgentNetSharingClient>;
  connections: Map<string, DeviceLinkClient>;
  leases: Set<AgentNetSharingTransport>;
  committed: Map<string, { route: AgentNetSharingRoute; member: AgentNetClient }>;
  sockets: Map<string, { api: AgentNetClient; socket: import('@cindy/agent-net').AgentNetAppSocket; closed?: boolean }>;
  lists: Map<string, unknown[]>;
  providerListHealth: Map<string, ProviderListHealth>;
  unqueriedFailures: Map<string, number>;
  unavailableProviderOrigins: Set<string>;
  providerListReads: Set<ProviderListRead>;
  prunedRemovedRelays: Map<string, Set<RouteVersion>>;
  pendingProviderDiscoveryScope?: string;
  originSyncGeneration: number;
  originSync?: Promise<void>;
  originDigest?: string;
  originSyncedAt?: number;
  originBackoff?: { base: string; digest: string; failures: number; retryAt: number; serverRetryAt: number };
  membershipReader?: ProviderShareMembershipReader;
  membershipChecks: Map<string, { failures: number; nextAt: number; serverRetryAt: number }>;
  membershipSync?: Promise<void>;
  executorNotFoundBackoff: Map<string, { shareId: string; failures: number; retryAt: number; code: string }>;
  verifiedNativeAccountLists: Map<string, { confirmedAt: { wall: number; mono: number }; shareIds: Set<string> }>;
  transportControls: Map<string, TransportBackoffControl>;
  retiredTaskRetries: Map<string, TransportServerRetry>;
  parkedTransportSnapshots: Map<string, ParkedTransportSnapshot>;
  lastParkedListSequence: Map<string, number>;
  admissionEpoch: Map<string, number>;
  sharedTaskListSequence: number;
  providerShareListSequence: number;
  poolRoutes: Map<string, AgentNetSharingRoute>;
  poolHosts: Map<string, string>;
  hostOnline: Map<string, boolean>;
  guestStatus: Map<string, string>;
  listedGuestTasks: Map<string, unknown>;
  ephemeralRoutes: Map<string, AgentNetSharingRoute>;
  ephemeralSharedTaskIds: Map<string, Set<string>>;
  guard(): void;
}
let session: Session | null = null;
let providerAuthority: Pick<Session, 'lists' | 'providerListHealth' | 'unqueriedFailures' | 'ephemeralSharedTaskIds'> & { key: string } | undefined;
let unreadableVaultScope: string | null = null;
const vaultUnreadableListeners = new Set<() => void>();
function notifyVaultUnreadableChanged(): void {
  for (const listener of [...vaultUnreadableListeners]) {
    try { listener(); } catch { }
  }
}
export function onAgentNetSharingVaultUnreadableChange(listener: () => void): () => void {
  vaultUnreadableListeners.add(listener);
  return () => { vaultUnreadableListeners.delete(listener); };
}
export function agentNetSharingVaultUnreadable(): boolean {
  return unreadableVaultScope !== null && unreadableVaultScope === activeOwnerScopeKey();
}
function noteSharingVaultUnreadable(): void {
  const scope = activeOwnerScopeKey();
  if (!scope || unreadableVaultScope === scope) return;
  unreadableVaultScope = scope;
  notifyVaultUnreadableChanged();
}
function clearSharingVaultUnreadable(): void {
  if (unreadableVaultScope === null) return;
  unreadableVaultScope = null;
  notifyVaultUnreadableChanged();
}
export function isAgentNetSharingVaultUnreadableError(error: unknown): boolean {
  return error instanceof Error
    && (error.message === 'AGENT_NET_SHARING_VAULT_UNREADABLE'
      || error.message === 'AGENT_NET_SHARING_VAULT_UNAVAILABLE');
}
type ScopedConnectionOptions = Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'>;
let binding: { client: RoutedDeviceLinkClient; options: ScopedConnectionOptions; session: Session;
  selection: string; pins: Map<string, () => void>; via: Map<string, 'primary' | 'blocked' | { connection: string }>; stop(): void } | null = null;
const keyOf = (kind: Kind, id: string) => kind + ':' + id;
const originKey = (route: AgentNetSharingRoute) => JSON.stringify([route.v, route.server, route.networkId, route.rootPublicKey]);
const listIdentityKey = (route: AgentNetSharingRoute) => route.v === 3
  ? originKey(route) + (route.memberId || route.guest ? ':guest' : ':member')
  : originKey(route);
const providerListKey = (received: boolean, route?: AgentNetSharingRoute | null) =>
  '/api/device-link/provider-shares' + (received ? '/received' : '')
    + (route ? listIdentityKey(route) : ':legacy:' + getClientEndpoint('deviceLinkApiBaseUrl'));
let retiredVia: { client: RoutedDeviceLinkClient; via: Map<string, 'blocked'> } | null = null;
function sessionRoute(peer: string): import('@cindy/agent-net').AgentNetAppSocket | 'primary' | null {
  const task = parseSharedTaskPeer(peer), provider = task ? null : parseProviderSharePeer(peer);
  if (!task && !provider) return null;
  const key = task ? keyOf('shared-task', task.sharedTaskId) : keyOf('provider-share', provider!.shareId);
  const via = binding ? binding.via.get(key) : retiredVia?.via.get(key);
  if (via === undefined) {
    const linked = provider && binding ? linkedProviderShareSessionSocket(peer) : undefined;
    return linked === undefined ? 'primary' : linked;
  }
  if (via === 'blocked') return null;
  return via === 'primary' ? 'primary' : binding!.session.sockets.get(via.connection)?.socket ?? null;
}
setAgentNetScopedSessionRoute(sessionRoute);
const resourceRoute = (origin: AgentNetSharingRoute, kind: Kind, resourceId: string, hostDeviceId: string): AgentNetSharingRoute =>
  ({ v: origin.v, kind, resourceId, server: origin.server, networkId: origin.networkId, rootPublicKey: origin.rootPublicKey, region: origin.region, hostDeviceId });
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
function publicReceipt(route: AgentNetSharingRoute, invitation: string): AgentNetSharingInvitation {
  return { v: route.v, kind: route.kind, resourceId: route.resourceId, networkId: route.networkId,
    rootPublicKey: route.rootPublicKey, hostDeviceId: route.hostDeviceId, region: route.region, invitation };
}
function routeValid(
  route: AgentNetSharingRoute,
  outgoing = false,
  allowRemovedPrivateHost = false,
  forgettingRelayId?: string,
): boolean {
  return validSharingRoute(route, () => !!hostClient(route, outgoing) || allowRemovedPrivateHost && !route.memberId && !route.guest
    && (isRemovedPrivateHostRoute(route, outgoing) || forgettingRelayId !== undefined && route.networkId === 'private:' + forgettingRelayId));
}
function retire(state: Session): void {
  clearNonPersistentProviderListCache(state);
  replacePoolTargets(new Map());
  for (const client of state.clients.values()) client.close();
  for (const lease of state.leases) lease.close();
  for (const connection of state.connections.values()) connection.stop();
  state.clients.clear(); state.leases.clear(); state.connections.clear(); state.sockets.clear();
  state.originBackoff = undefined; state.executorNotFoundBackoff.clear(); state.verifiedNativeAccountLists.clear();
  state.membershipReader = undefined; state.membershipChecks.clear();
  state.retiredTaskRetries.clear();
  state.transportControls.clear(); state.parkedTransportSnapshots.clear(); state.lastParkedListSequence.clear(); state.admissionEpoch.clear(); state.hostOnline.clear(); state.guestStatus.clear(); state.listedGuestTasks.clear(); state.ephemeralRoutes.clear();
}
function providerAuthorityOwnerKey(): string {
  return JSON.stringify([getDataOwnerLifetime(), getCurrentUserId(), getActiveAuthRealm(),
    getClientEndpoint('authApiBaseUrl'), getDeviceId()]);
}
function owner(forgettingRelayId?: string): Session {
  const account = getCurrentUserId(), key = activeOwnerScopeKey(), auth = getClientEndpoint('authApiBaseUrl');
  if (!account || !getAuthState().isAuthenticated || isAppSessionBoundaryPending()) throw new Error('AGENT_NET_OWNER_CHANGED');
  if (session?.key === key) { session.guard(); return session; }
  if (session) retire(session);
  const guard = () => {
    if (session?.guard !== guard || !getAuthState().isAuthenticated || getCurrentUserId() !== account || activeOwnerScopeKey() !== key
      || isAppSessionBoundaryPending() || getClientEndpoint('authApiBaseUrl') !== auth) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  const authorityKey = providerAuthorityOwnerKey();
  if (providerAuthority?.key !== authorityKey) providerAuthority = {
    key: authorityKey, lists: new Map(), providerListHealth: new Map(), unqueriedFailures: new Map(), ephemeralSharedTaskIds: new Map(),
  };
  session = { key, ...readVault(false, forgettingRelayId), guard, clients: new Map(), connections: new Map(), leases: new Set(), committed: new Map(), sockets: new Map(),
    lists: providerAuthority.lists, providerListHealth: providerAuthority.providerListHealth,
    unqueriedFailures: providerAuthority.unqueriedFailures,
    ephemeralSharedTaskIds: providerAuthority.ephemeralSharedTaskIds,
    unavailableProviderOrigins: new Set(), providerListReads: new Set(),
    originSyncGeneration: 0, membershipChecks: new Map(),
    executorNotFoundBackoff: new Map(), verifiedNativeAccountLists: new Map(),
    retiredTaskRetries: new Map(),
    transportControls: new Map(), parkedTransportSnapshots: new Map(), lastParkedListSequence: new Map(), admissionEpoch: new Map(), sharedTaskListSequence: 0, providerShareListSequence: 0, poolRoutes: new Map(), poolHosts: new Map(), hostOnline: new Map(), guestStatus: new Map(), listedGuestTasks: new Map(), ephemeralRoutes: new Map() };
  return session;
}
const desktopVaultCodec = {
  encrypt(value: string) {
    if (!secureStorageAvailable()) throw new Error('SECURE_STORAGE_UNAVAILABLE');
    return safeStorage.encryptString(value).toString('base64');
  },
  decrypt(cipher: string) {
    return safeStorage.decryptString(Buffer.from(cipher, 'base64'));
  },
};
function isInsideDir(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function vaultTarget(file: string): { root: string; file: string } {
  const userDataDir = getUserDataDir();
  if (isInsideDir(userDataDir, file)) return { root: userDataDir, file };
  const tmpRoot = path.resolve(os.tmpdir());
  const fallbackDir = path.join(tmpRoot, 'cindy-no-session', String(process.pid));
  if (isInsideDir(fallbackDir, file)) {
    const physicalTmp = fs.realpathSync?.native ? fs.realpathSync.native(tmpRoot) : tmpRoot;
    return { root: physicalTmp, file: path.join(physicalTmp, path.relative(tmpRoot, file)) };
  }
  return { root: userDataDir, file };
}
function decryptVaultFile(file: string, version: RouteVersion): VaultFile {
  if (fs.existsSync(file) && !secureStorageAvailable()) throw new Error('AGENT_NET_SHARING_VAULT_UNAVAILABLE');
  const target = vaultTarget(file);
  return readSharingVault(target.root, target.file, version, desktopVaultCodec);
}
function readVaultFile(
  file: string,
  version: RouteVersion,
  outgoing = false,
  forgettingRelayId?: string,
): VaultFile {
  const saved = decryptVaultFile(file, version);
  const validRoutes = (routes: AgentNetSharingRoute[]) =>
    routes.every(route => route?.v === version && routeValid(route, outgoing, true, forgettingRelayId));
  if (!validRoutes(saved.routes) || saved.services !== undefined && !validRoutes(saved.services)) {
    throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
  }
  return saved;
}
function readVault(
  outgoing = false,
  forgettingRelayId?: string,
): Pick<Session, 'files' | 'vault' | 'prunedRemovedRelays'> {
  const files = { 2: relayDataPath('agent-net', 'sharing-v2.enc'), 3: relayDataPath('agent-net', 'sharing-v3.enc') };
  let legacy: VaultFile;
  let local: VaultFile;
  try {
    legacy = readVaultFile(files[2], 2, outgoing, forgettingRelayId);
    local = readVaultFile(files[3], 3, outgoing, forgettingRelayId);
    const combined = [...legacy.routes, ...local.routes];
    if (new Set(combined.map(r => keyOf(r.kind, r.resourceId))).size !== combined.length) {
      throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
    }
  } catch (error) {
    if (!outgoing && error instanceof VaultDecryptError) {
      noteSharingVaultUnreadable();
    }
    throw error;
  }
  if (!outgoing && unreadableVaultScope === activeOwnerScopeKey()) clearSharingVaultUnreadable();
  const rawRoutes = [...legacy.routes, ...local.routes];
  const prunedRemovedRelays = new Map<string, Set<RouteVersion>>();
  const keepIfNotRemoved = (route: AgentNetSharingRoute): boolean => {
    if (!isRemovedPrivateHostRoute(route, outgoing)) return true;
    const relayId = route.networkId.slice('private:'.length);
    let versions = prunedRemovedRelays.get(relayId);
    if (!versions) { versions = new Set(); prunedRemovedRelays.set(relayId, versions); }
    versions.add(route.v);
    return false;
  };
  const routes = rawRoutes.filter(keepIfNotRemoved);
  const services = [...(legacy.services ?? []), ...(local.services ?? [])].filter(keepIfNotRemoved);
  return { files, vault: { seeds: { 2: legacy.seed, 3: local.seed }, routes, services }, prunedRemovedRelays };
}
export function backupUnreadableAgentNetSharingVaults(): number {
  if (!getCurrentUserId() || !getAuthState().isAuthenticated || isAppSessionBoundaryPending() || !secureStorageAvailable()) {
    return 0;
  }
  const files: Record<RouteVersion, string> = {
    2: relayDataPath('agent-net', 'sharing-v2.enc'),
    3: relayDataPath('agent-net', 'sharing-v3.enc'),
  };
  let backedUp = 0;
  for (const version of [2, 3] as const) {
    const file = files[version];
    if (!fs.existsSync(file)) continue;
    try {
      decryptVaultFile(file, version);
    } catch (error) {
      if (!(error instanceof VaultDecryptError)) continue;
      const backup = `${file}.unreadable-${Date.now()}-${randomBytes(4).toString('hex')}.bak`;
      fs.renameSync(file, backup);
      backedUp++;
    }
  }
  if (backedUp > 0 || unreadableVaultScope === activeOwnerScopeKey()) {
    stopAgentNetSharing();
    clearSharingVaultUnreadable();
  }
  return backedUp;
}
function save(state: Session, vault: Vault, version: RouteVersion): void {
  state.guard();
  if (!secureStorageAvailable()) throw new Error('SECURE_STORAGE_UNAVAILABLE');
  const saved: VaultFile = { version, seed: vault.seeds[version], routes: vault.routes.filter(r => r.v === version),
    services: vault.services?.filter(r => r.v === version) };
  const target = vaultTarget(state.files[version]);
  publishSharingVault(target.root, target.file, saved, desktopVaultCodec, state.guard);
  state.vault = vault;
}
function clearExecutorNotFoundForShare(state: Session, shareId: string): void {
  for (const [key, entry] of state.executorNotFoundBackoff) {
    if (entry.shareId === shareId) state.executorNotFoundBackoff.delete(key);
  }
}
function routeAdmission(
  state: Session,
  route: Pick<AgentNetSharingRoute, 'kind' | 'resourceId' | 'memberId' | 'seed' | 'retired'>,
): string {
  return JSON.stringify([
    route.memberId ?? null,
    route.seed ?? null,
    route.retired === true,
    state.admissionEpoch.get(keyOf(route.kind, route.resourceId)) ?? 0,
  ]);
}
function bumpAdmissionEpoch(state: Session, key: string): void {
  state.admissionEpoch.set(key, (state.admissionEpoch.get(key) ?? 0) + 1);
}
function recordParkedListSequence(state: Session, key: string, listSeq: number): void {
  const prev = state.lastParkedListSequence.get(key) ?? 0;
  const next = Math.max(prev, listSeq);
  state.lastParkedListSequence.delete(key);
  while (state.lastParkedListSequence.size >= MAX_PARKED_LIST_SEQUENCE_ENTRIES) {
    const oldest = state.lastParkedListSequence.keys().next().value;
    if (oldest === undefined) break;
    state.lastParkedListSequence.delete(oldest);
  }
  state.lastParkedListSequence.set(key, next);
}
function recordGuestAuthRejection(control: TransportBackoffControl, error: unknown): number {
  const now = Date.now();
  control.authRejectStreak += 1;
  control.lastStatus = errorCodeOf(error, '').includes('403') ? 403 : 401;
  control.lastCode = errorCodeOf(error, 'AGENT_NET_UPGRADE_401');
  if (control.authRejectStreak >= 3) {
    control.parked = true;
    control.parkedReason = 'auth-reject';
  }
  const delayMs = control.authRejectStreak === 1
    ? AUTH_REJECT_FIRST_RETRY_MS
    : sharing4xxBackoffDelayMs(control.authRejectStreak - 1);
  const retryAt = Math.max(control.retryAt, control.serverRetryAt, now + delayMs);
  control.retryAt = retryAt;
  return retryAt;
}
function reinstallPreservingPresence(state: Session, route: AgentNetSharingRoute, initialControl?: InitialTransportControl): void {
  const key = keyOf(route.kind, route.resourceId);
  const prevHostOnline = state.hostOnline.get(key);
  const prevGuestStatus = state.guestStatus.get(key);
  dropConnection(state, key);
  if (prevHostOnline !== undefined) state.hostOnline.set(key, prevHostOnline);
  if (prevGuestStatus !== undefined) state.guestStatus.set(key, prevGuestStatus);
  installRoute(state, route, initialControl);
}
function wakeTransportControl(state: Session, key: string, options: boolean | { force?: boolean; singleProbe?: boolean; hostOnlineWakeAt?: number } = false): boolean {
  const force = typeof options === 'boolean' ? options : options.force === true;
  const singleProbe = typeof options === 'object' && options.singleProbe === true;
  const hostOnlineWakeAt = typeof options === 'object' ? options.hostOnlineWakeAt : undefined;
  const control = state.transportControls.get(key);
  if (!control) return false;
  const guestStatus = state.guestStatus.get(key);
  if (!force && (control.parked || (guestStatus !== undefined && guestStatus !== 'active'))) return false;
  const now = Date.now();
  if (control.serverRetryAt > now) return false;
  const hadBackoff = control.failures > 0 || control.hostUnavailableStreak > 0 || control.retryAt > now || control.parked === true;
  const preservedNotFoundStreak = singleProbe ? 2 : force ? 0 : control.notFoundStreak;
  const preservedAuthRejectStreak = singleProbe ? 2 : force ? 0 : control.authRejectStreak;
  const preservedHostUnavailableStreak = singleProbe && key.startsWith('provider-share:')
    ? HOST_UNAVAILABLE_BACKOFF_MS.length - 1
    : force ? 0 : control.hostUnavailableStreak;
  const nextHostOnlineWakeAt = hostOnlineWakeAt ?? control.lastHostOnlineWakeAt;
  control.failures = singleProbe ? 2 : 0;
  control.notFoundStreak = preservedNotFoundStreak;
  control.authRejectStreak = preservedAuthRejectStreak;
  control.hostUnavailableStreak = preservedHostUnavailableStreak;
  control.lastHostOnlineWakeAt = nextHostOnlineWakeAt;
  control.retryAt = 0;
  control.parked = false;
  control.parkedReason = undefined;
  if (control.wakeRenew) {
    control.wakeRenew(singleProbe);
    return true;
  }
  if (hadBackoff) {
    const route = state.vault.routes.find(r => keyOf(r.kind, r.resourceId) === key);
    if (route && route.memberId && !route.retired) {
      reinstallPreservingPresence(state, route, {
        failures: singleProbe ? 2 : 0,
        notFoundStreak: preservedNotFoundStreak,
        authRejectStreak: preservedAuthRejectStreak,
        hostUnavailableStreak: preservedHostUnavailableStreak,
        wasUnavailable: true,
        ...(nextHostOnlineWakeAt !== undefined ? { lastHostOnlineWakeAt: nextHostOnlineWakeAt } : {}),
      });
      return true;
    }
  }
  const existing = state.connections.get(key);
  const live = state.sockets.get(key);
  const liveConnected = live !== undefined && live.closed !== true
    && live.socket.relayConnected?.() === true && live.socket.closing?.() !== true;
  if (existing && !liveConnected && existing.getStatus() !== 'online' && existing.getConnectionIssue()?.kind !== 'device-removed') {
    control.wasUnavailable = true;
    existing.connectNow('host-online', { keepInFlightAttempt: true });
    return true;
  }
  return false;
}
function clearLocalTransportPark(state: Session, route: AgentNetSharingRoute): void {
  if (!route.memberId || route.retired) return;
  const key = keyOf(route.kind, route.resourceId);
  state.parkedTransportSnapshots.delete(key);
  if (route.kind === 'provider-share') {
    const guestStatus = state.guestStatus.get(key);
    if (guestStatus !== undefined && guestStatus !== 'active') return;
  }
  const control = state.transportControls.get(key);
  const deviceRemoved = state.connections.get(key)?.getConnectionIssue()?.kind === 'device-removed';
  if (!control && !deviceRemoved) return;
  const now = Date.now();
  if (control && control.serverRetryAt > now) {
    if (!deviceRemoved && control.wakeRenew) {
      control.failures = 0;
      control.notFoundStreak = 0;
      control.authRejectStreak = 0;
      control.hostUnavailableStreak = 0;
      control.parked = false;
      control.parkedReason = undefined;
      control.retryAt = route.kind === 'provider-share' ? control.serverRetryAt : 0;
      control.wakeRenew(false, true);
      return;
    }
    const { serverRetry, lastStatus, lastCode } = control;
    const hadUnavailable = Boolean(control.wasUnavailable || control.parked || control.hostUnavailableStreak > 0 || control.failures > 0);
    reinstallPreservingPresence(state, route, { serverRetry, lastStatus, lastCode, ...(hadUnavailable ? { wasUnavailable: true } : {}) });
    return;
  }
  if (deviceRemoved) {
    reviveMemberConnection(state, route);
    return;
  }
  if (control) {
    const hadLocalState = control.failures > 0 || control.notFoundStreak > 0 || control.authRejectStreak > 0
      || control.hostUnavailableStreak > 0 || control.retryAt > now || control.parked === true;
    if (hadLocalState) wakeTransportControl(state, key, true);
  }
}
function transferServerRetry(state: Session, key: string, next: AgentNetSharingRoute): InitialTransportControl | undefined {
  const control = state.transportControls.get(key);
  const serverRetry = control?.serverRetry ?? state.retiredTaskRetries.get(key);
  state.retiredTaskRetries.delete(key);
  if (!next.memberId || !serverRetry || !transportRetryAt(serverRetry, Date.now())) return;
  if (next.retired) {
    if (next.kind === 'shared-task') state.retiredTaskRetries.set(key, serverRetry);
    return;
  }
  return { serverRetry, lastStatus: control?.lastStatus ?? 429, lastCode: control?.lastCode ?? 'TOO_MANY_REQUESTS' };
}
function remember(state: Session, route: AgentNetSharingRoute, newAdmission = false, clearLocalPark = false): AgentNetSharingRoute {
  state.guard();
  if (!routeValid(route)) throw new Error('INVALID_AGENT_NET_SHARING_ROUTE');
  const key = keyOf(route.kind, route.resourceId), old = state.vault.routes.find(r => keyOf(r.kind, r.resourceId) === key);
  if (old && (old.v !== route.v || old.server !== route.server || old.rootPublicKey !== route.rootPublicKey || old.networkId !== route.networkId
    || old.hostDeviceId !== route.hostDeviceId || old.region !== route.region || !newAdmission && old.memberId !== route.memberId))
    throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
  if (old) {
    state.ephemeralRoutes.delete(key);
    if (route.kind === 'shared-task') forgetRememberedEphemeralSharedTaskId(state, route.resourceId);
    const next = { ...old, ...route, aliases: { ...old.aliases, ...route.aliases } };
    const admissionChanged = old.memberId !== next.memberId || old.seed !== next.seed || old.retired !== next.retired;
    let initialControl: InitialTransportControl | undefined;
    if (JSON.stringify(old) !== JSON.stringify(next)) {
      save(state, { ...state.vault, routes: state.vault.routes.map(r => r === old ? next : r) }, route.v);
      if (admissionChanged) {
        initialControl = transferServerRetry(state, key, next);
        if (route.kind === 'provider-share') clearExecutorNotFoundForShare(state, route.resourceId);
        if (route.kind === 'shared-task') state.listedGuestTasks.delete(route.resourceId);
        state.parkedTransportSnapshots.delete(key);
        bumpAdmissionEpoch(state, key);
        dropConnection(state, key);
      }
    }
    installRoute(state, next, initialControl);
    if (!admissionChanged && clearLocalPark) {
      if (route.kind === 'provider-share') clearExecutorNotFoundForShare(state, route.resourceId);
      bumpAdmissionEpoch(state, key);
      clearLocalTransportPark(state, next);
    }
    return next;
  }
  if (state.vault.routes.filter(r => r.v === route.v).length >= 1024) throw new Error('AGENT_NET_SHARING_ROUTE_LIMIT');
  save(state, { ...state.vault, routes: [...state.vault.routes, route] }, route.v);
  state.ephemeralRoutes.delete(key);
  if (route.kind === 'shared-task') forgetRememberedEphemeralSharedTaskId(state, route.resourceId);
  if (route.kind === 'provider-share') clearExecutorNotFoundForShare(state, route.resourceId);
  state.parkedTransportSnapshots.delete(key);
  bumpAdmissionEpoch(state, key);
  installRoute(state, route); return route;
}
const leaseOf = new WeakMap<DeviceLinkClient, AgentNetSharingTransport>();
function dropConnection(state: Session, key: string): void {
  const scoped = state.connections.get(key), lease = scoped && leaseOf.get(scoped);
  scoped?.stop(); if (lease) { lease.close(); state.leases.delete(lease); }
  binding?.pins.get(key)?.(); binding?.pins.delete(key); state.connections.delete(key); state.sockets.delete(key);
  state.transportControls.delete(key); state.hostOnline.delete(key); state.guestStatus.delete(key);
  if (binding?.via.has(key)) binding.via.set(key, 'blocked');
}
function reviveMemberConnection(state: Session, route: AgentNetSharingRoute, singleProbe = false): boolean {
  const key = keyOf(route.kind, route.resourceId);
  if (!route.memberId || route.retired || state.connections.get(key)?.getConnectionIssue()?.kind !== 'device-removed') return false;
  if ((state.transportControls.get(key)?.serverRetryAt ?? 0) > Date.now()) return false;
  reinstallPreservingPresence(
    state,
    route,
    singleProbe
      ? {
          failures: 2,
          notFoundStreak: 2,
          authRejectStreak: 2,
          ...(route.kind === 'provider-share' ? { hostUnavailableStreak: HOST_UNAVAILABLE_BACKOFF_MS.length - 1 } : {}),
        }
      : undefined,
  );
  return true;
}
function parkedCooldownMs(probes: number): number {
  return PARKED_HALF_OPEN_COOLDOWN_MS[Math.min(probes, PARKED_HALF_OPEN_COOLDOWN_MS.length - 1)];
}
function reconcileParkedProviderShare(
  state: Session,
  route: AgentNetSharingRoute,
  signature: string,
  statusChanged: boolean,
  hostCameOnline: boolean,
  listSeq: number,
): void {
  const key = keyOf(route.kind, route.resourceId);
  if (listSeq < (state.lastParkedListSequence.get(key) ?? 0)) return;
  const control = state.transportControls.get(key);
  const deviceRemoved = state.connections.get(key)?.getConnectionIssue()?.kind === 'device-removed';
  if (statusChanged) {
    recordParkedListSequence(state, key, listSeq);
    state.parkedTransportSnapshots.delete(key);
    if (deviceRemoved) reviveMemberConnection(state, route);
    else wakeTransportControl(state, key, true);
    return;
  }
  if (!control?.parked && !deviceRemoved) {
    if (hostCameOnline) wakeTransportControl(state, key, false);
    return;
  }
  const now = Date.now();
  if ((control?.serverRetryAt ?? 0) > now) return;
  if (hostCameOnline && !deviceRemoved && control?.parked && control.parkedReason === 'host-unavailable'
    && now - (control.lastHostOnlineWakeAt ?? 0) >= HOST_ONLINE_PARKED_WAKE_FLOOR_MS) {
    recordParkedListSequence(state, key, listSeq);
    if (wakeTransportControl(state, key, { force: true, singleProbe: true, hostOnlineWakeAt: now })) {
      state.parkedTransportSnapshots.set(key, { signature, revivals: MAX_UNCHANGED_REVIVALS, nextProbeAt: now + parkedCooldownMs(0), probes: 0 });
    }
    return;
  }
  const prev = state.parkedTransportSnapshots.get(key);
  if (deviceRemoved && !control?.parked) {
    if (!prev || prev.signature !== signature) {
      if (reviveMemberConnection(state, route)) {
        recordParkedListSequence(state, key, listSeq);
        state.parkedTransportSnapshots.set(key, { signature, revivals: 1, nextProbeAt: 0, probes: 0 });
      }
      return;
    }
    if (prev.revivals < MAX_UNCHANGED_REVIVALS) {
      const nextRevivals = prev.revivals + 1;
      if (reviveMemberConnection(state, route)) {
        recordParkedListSequence(state, key, listSeq);
        state.parkedTransportSnapshots.set(key, {
          signature,
          revivals: nextRevivals,
          nextProbeAt: nextRevivals >= MAX_UNCHANGED_REVIVALS ? now + parkedCooldownMs(0) : 0,
          probes: 0,
        });
      }
      return;
    }
    if (prev.nextProbeAt > 0 && now < prev.nextProbeAt) return;
    const nextProbes = prev.probes + 1;
    if (reviveMemberConnection(state, route, true)) {
      recordParkedListSequence(state, key, listSeq);
      state.parkedTransportSnapshots.set(key, { signature, revivals: MAX_UNCHANGED_REVIVALS, nextProbeAt: now + parkedCooldownMs(nextProbes), probes: nextProbes });
    }
    return;
  }
  if (!prev || prev.nextProbeAt === 0) {
    recordParkedListSequence(state, key, listSeq);
    state.parkedTransportSnapshots.set(key, { signature, revivals: MAX_UNCHANGED_REVIVALS, nextProbeAt: now + parkedCooldownMs(0), probes: 0 });
    return;
  }
  if (prev.signature !== signature) {
    recordParkedListSequence(state, key, listSeq);
    if (wakeTransportControl(state, key, true)) state.parkedTransportSnapshots.delete(key);
    return;
  }
  if (now < prev.nextProbeAt) return;
  const nextProbes = prev.probes + 1;
  recordParkedListSequence(state, key, listSeq);
  if (wakeTransportControl(state, key, { force: true, singleProbe: true })) {
    state.parkedTransportSnapshots.set(key, { signature, revivals: MAX_UNCHANGED_REVIVALS, nextProbeAt: now + parkedCooldownMs(nextProbes), probes: nextProbes });
  }
}
async function reconcileParkedSharedTask(state: Session, route: AgentNetSharingRoute, listed: unknown, listSeq: number): Promise<void> {
  const key = keyOf('shared-task', route.resourceId);
  if (listSeq < (state.lastParkedListSequence.get(key) ?? 0)) return;
  const control = state.transportControls.get(key);
  const deviceRemoved = state.connections.get(key)?.getConnectionIssue()?.kind === 'device-removed';
  if (!control?.parked && !deviceRemoved) return;
  const now = Date.now();
  if ((control?.serverRetryAt ?? 0) > now) return;
  const row = listed as { revision?: unknown; status?: unknown } | null;
  const signature = JSON.stringify([route.memberId ?? null, row?.revision ?? null, row?.status ?? null]);
  const prev = state.parkedTransportSnapshots.get(key);
  if (deviceRemoved && !control?.parked) {
    if (!prev || prev.signature !== signature) {
      if (reviveMemberConnection(state, route)) {
        recordParkedListSequence(state, key, listSeq);
        state.parkedTransportSnapshots.set(key, { signature, revivals: 1, nextProbeAt: 0, probes: 0 });
      }
      return;
    }
    if (prev.revivals < MAX_UNCHANGED_REVIVALS) {
      const nextRevivals = prev.revivals + 1;
      if (reviveMemberConnection(state, route)) {
        recordParkedListSequence(state, key, listSeq);
        state.parkedTransportSnapshots.set(key, {
          signature,
          revivals: nextRevivals,
          nextProbeAt: nextRevivals >= MAX_UNCHANGED_REVIVALS ? now + parkedCooldownMs(0) : 0,
          probes: 0,
        });
      }
      return;
    }
    if (prev.nextProbeAt > 0 && now < prev.nextProbeAt) return;
  } else if (prev && prev.signature === signature && prev.nextProbeAt > 0 && now < prev.nextProbeAt) {
    return;
  }
  const capturedAdmission = routeAdmission(state, route);
  const isAdmissionCurrent = () => {
    const latest = agentNetSharingRoute('shared-task', route.resourceId);
    return !!latest && routeAdmission(state, latest) === capturedAdmission ? latest : null;
  };
  try {
    const detail = await business(state, route).request<{ status?: unknown; guests?: { accountId?: unknown; memberId?: unknown }[] }>(
      '/api/device-link/shared-tasks/' + encodeURIComponent(route.resourceId), { method: 'GET', signal: AbortSignal.timeout(3000) });
    state.guard();
    const latest = isAdmissionCurrent();
    if (!latest) return;
    if (detail && typeof detail.status === 'string' && Array.isArray(detail.guests)) {
      const guestSubject = route.v === 3 ? privateSubject(state, route) : agentNetSharingSubject(getCurrentUserId()!, getActiveAuthRealm(), route.region);
      const member = detail.status === 'active' ? detail.guests.find(g => g.accountId === guestSubject) : undefined;
      if (!member || typeof member.memberId !== 'string') {
        if (listSeq < (state.lastParkedListSequence.get(key) ?? 0)) return;
        recordParkedListSequence(state, key, listSeq);
        retireAgentNetSharingGuest('shared-task', route.resourceId);
        state.parkedTransportSnapshots.delete(key);
        return;
      }
      if (member.memberId !== latest.memberId) {
        if (listSeq < (state.lastParkedListSequence.get(key) ?? 0)) return;
        recordParkedListSequence(state, key, listSeq);
        rememberAgentNetSharingGuest(latest, member.memberId);
        return;
      }
    }
  } catch (error) {
    state.guard();
    if (!isAdmissionCurrent()) return;
    const status = httpStatusOf(error);
    if ((status === 404 || status === 403) && listSeq >= (state.lastParkedListSequence.get(key) ?? 0)) {
      recordParkedListSequence(state, key, listSeq);
      retireAgentNetSharingGuest('shared-task', route.resourceId);
      state.parkedTransportSnapshots.delete(key);
    }
    return;
  }
  const latestRoute = isAdmissionCurrent();
  if (!latestRoute) return;
  const currentControl = state.transportControls.get(key);
  const currentDeviceRemoved = state.connections.get(key)?.getConnectionIssue()?.kind === 'device-removed';
  if (!currentControl?.parked && !currentDeviceRemoved) return;
  const latestNow = Date.now();
  if ((currentControl?.serverRetryAt ?? 0) > latestNow) return;
  if (listSeq < (state.lastParkedListSequence.get(key) ?? 0)) return;
  const latestPrev = state.parkedTransportSnapshots.get(key);
  if (latestPrev && latestPrev.signature === signature && latestPrev.nextProbeAt > 0 && latestNow < latestPrev.nextProbeAt) {
    return;
  }
  if (currentDeviceRemoved && !currentControl?.parked) {
    if (latestPrev && latestPrev.signature !== signature) {
      recordParkedListSequence(state, key, listSeq);
      if (reviveMemberConnection(state, latestRoute)) state.parkedTransportSnapshots.delete(key);
      return;
    }
    const nextProbes = (latestPrev?.probes ?? 0) + 1;
    recordParkedListSequence(state, key, listSeq);
    state.parkedTransportSnapshots.set(key, { signature, revivals: MAX_UNCHANGED_REVIVALS, nextProbeAt: latestNow + parkedCooldownMs(nextProbes), probes: nextProbes });
    reviveMemberConnection(state, latestRoute, true);
    return;
  }
  if (!latestPrev || latestPrev.nextProbeAt === 0) {
    recordParkedListSequence(state, key, listSeq);
    state.parkedTransportSnapshots.set(key, { signature, revivals: MAX_UNCHANGED_REVIVALS, nextProbeAt: latestNow + parkedCooldownMs(0), probes: 0 });
    return;
  }
  if (latestPrev.signature !== signature) {
    recordParkedListSequence(state, key, listSeq);
    if (wakeTransportControl(state, key, true)) state.parkedTransportSnapshots.delete(key);
    return;
  }
  const nextProbes = latestPrev.probes + 1;
  recordParkedListSequence(state, key, listSeq);
  state.parkedTransportSnapshots.set(key, { signature, revivals: MAX_UNCHANGED_REVIVALS, nextProbeAt: latestNow + parkedCooldownMs(nextProbes), probes: nextProbes });
  wakeTransportControl(state, key, { force: true, singleProbe: true });
}
function signer(identity: Identity) {
  return { identity, sign: async (value: string) => signature(identity.signingPrivateKey, value),
    random: async () => randomBytes(18).toString('base64url') };
}
function hostClient(route: AgentNetSharingRoute, outgoing = false): AgentNetClient | null {
  if (route.memberId || route.guest) return null;
  let active: AgentNetClient | null = null;
  try { active = outgoing ? outgoingAgentNetClient() : currentAgentNetClient(); } catch { }
  if (active?.rootPublicKey === route.rootPublicKey && active.certificate.networkId === route.networkId) return active;
  if (route.networkId.startsWith('account:')) {
    const official = outgoing ? outgoingOfficialAgentNetClient() : currentOfficialAgentNetClient();
    return official?.base === route.server && official.rootPublicKey === route.rootPublicKey && official.certificate.networkId === route.networkId ? official : null;
  }
  if (!route.networkId.startsWith('private:')) return null;
  try {
    const relayId = route.networkId.slice('private:'.length);
    const api = outgoing ? outgoingAgentNetClientForRelay(relayId, route.server) : agentNetClientForRelay(relayId, route.server);
    return api.rootPublicKey === route.rootPublicKey ? api : null;
  } catch { return null; }
}
function isRemovedPrivateHostRoute(route: AgentNetSharingRoute, outgoing = false): boolean {
  if (route.memberId || route.guest || !route.networkId.startsWith('private:')) return false;
  if (hostClient(route, outgoing)) return false;
  const config = readRelayConfig();
  if (!config) return false;
  const relayId = route.networkId.slice('private:'.length);
  if (
    config.active?.relayId === relayId
    || config.host?.relayId === relayId
    || config.deployments?.some(item => item.relayId === relayId)
  ) {
    return false;
  }
  return !fs.existsSync(relayDataPath('secrets', `${relayId}.enc`));
}
export function forgetAgentNetSharingRelay(relayId: string): void {
  if (!relayId || isAppSessionBoundaryPending() || !getCurrentUserId() || !getAuthState().isAuthenticated) return;
  const state = owner(relayId);
  const networkId = 'private:' + relayId;
  const isRemovedHost = (route: AgentNetSharingRoute) => !route.memberId && !route.guest && route.networkId === networkId;
  for (const [ephemeralKey, ephemeralRoute] of [...state.ephemeralRoutes]) {
    if (isRemovedHost(ephemeralRoute)) state.ephemeralRoutes.delete(ephemeralKey);
  }
  for (const originKey of [...state.ephemeralSharedTaskIds.keys()]) {
    if (parseOwnHostListIdentityKey(originKey)?.networkId === networkId) {
      state.ephemeralSharedTaskIds.delete(originKey);
    }
  }
  clearNonPersistentProviderListCache(state, null, networkId);
  const removedRoutes = state.vault.routes.filter(isRemovedHost);
  const removedServices = (state.vault.services ?? []).filter(isRemovedHost);
  const prunedVersions = state.prunedRemovedRelays.get(relayId);
  if (removedRoutes.length === 0 && removedServices.length === 0 && !prunedVersions?.size && !state.originSync) return;

  state.originSyncGeneration += 1;
  state.originSync = undefined;
  state.originDigest = undefined;
  state.originSyncedAt = undefined;
  if (removedRoutes.length === 0 && removedServices.length === 0 && !prunedVersions?.size) return;

  const removedConnKeys = new Set<string>();
  const removedListKeys = new Set<string>();
  for (const route of removedRoutes) {
    dropConnection(state, keyOf(route.kind, route.resourceId));
    removedConnKeys.add(connectionKey(route));
    removedListKeys.add(providerListKey(false, route));
    removedListKeys.add(providerListKey(true, route));
  }
  for (const route of removedServices) {
    const asProvider: AgentNetSharingRoute = { ...route, kind: 'provider-share' };
    removedListKeys.add(providerListKey(false, asProvider));
    removedListKeys.add(providerListKey(true, asProvider));
  }
  for (const connKey of removedConnKeys) {
    state.connections.get(connKey)?.stop();
    state.connections.delete(connKey);
    state.sockets.delete(connKey);
  }
  for (const listKey of removedListKeys) {
    state.lists.delete(listKey);
    state.providerListHealth.delete(listKey);
    state.unavailableProviderOrigins.delete(listKey);
    state.unqueriedFailures.delete(listKey);
  }
  for (const read of state.providerListReads) {
    if (removedListKeys.has(read.key)) read.forgotten = true;
  }

  const nextRoutes = state.vault.routes.filter(route => !isRemovedHost(route));
  const nextServices = state.vault.services?.filter(route => !isRemovedHost(route));
  const nextVault: Vault = { ...state.vault, routes: nextRoutes, services: nextServices };
  for (const version of [2, 3] as const) {
    if (
      removedRoutes.some(r => r.v === version)
      || removedServices.some(r => r.v === version)
      || prunedVersions?.has(version)
    ) {
      if (fs.existsSync(state.files[version])) {
        save(state, nextVault, version);
      } else {
        state.vault = nextVault;
      }
    }
  }
  state.prunedRemovedRelays.delete(relayId);
}
function privateSubject(state: Session, route: AgentNetSharingRoute): string {
  return hostClient(route)?.certificate.subject ?? 'guest:' + business(state, route).options.signer.identity.signingKey;
}
function assertPrivateGuest(route: AgentNetSharingRoute): void {
  if (route.v !== 3 || !hostClient({ ...route, memberId: undefined, guest: undefined })) return;
  if (route.kind === 'shared-task') throwIpcError('SHARED_TASK_SELF_JOIN', 'Use existing same-account device control');
  throwIpcError('PROVIDER_SHARE_SELF', 'This provider belongs to your own account');
}
function businessIdentity(state: Session, version: RouteVersion): Identity {
  const identity = identityFromSeed('cindy-agent-net/sharing-business/2', state.vault.seeds[version], getDeviceId());
  if (!fs.existsSync(state.files[version])) save(state, state.vault, version);
  return identity;
}
function sharingIdentityCard(state: Session, nonce: string): Promise<{ card: string; expiresAt: string }> {
  return serverApiFetch<{ card: string; expiresAt: string }>('/api/me/identity-card', { method: 'POST',
    body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce },
    baseUrl: () => { state.guard(); return getClientEndpoint('authApiBaseUrl'); }, timeoutMs: 12_000,
    cache: 'no-store', logLabel: '/api/me/identity-card', redactErrorDetails: true });
}
function business(state: Session, route: AgentNetSharingRoute): AgentNetSharingClient {
  state.guard();
  const member = hostClient(route);
  if (route.v === 3 && !route.memberId && !route.guest && !member) throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
  const key = JSON.stringify([route.v, route.server, route.networkId, route.rootPublicKey, member?.certificate.signature ?? null]);
  const existing = state.clients.get(key); if (existing) return existing;
  const identity = businessIdentity(state, route.v);
  const api = new AgentNetSharingClient({ privateSharing: route.v === 3, base: member?.base ?? route.server, networkId: route.networkId, rootPublicKey: route.rootPublicKey,
    signer: signer(identity), hash, assertCurrent: state.guard, fetch: outboundFetch, ownerPinnedHttp: !!member,
    memberAuthorization: member ? (method, path, body) => { state.guard(); return member.header(method, path, body); } : undefined,
    getIdentityCard: nonce => sharingIdentityCard(state, nonce) });
  state.clients.set(key, api); return api;
}
function activeEphemeralRoute(state: Session, key: string, outgoing = false): AgentNetSharingRoute | null {
  const route = state.ephemeralRoutes.get(key);
  if (!route) return null;
  if (state.vault.routes.some(r => keyOf(r.kind, r.resourceId) === key)) {
    state.ephemeralRoutes.delete(key);
    return null;
  }
  const client = hostClient(route, outgoing);
  if (!client || client.base.replace(/\/+$/, '') !== route.server) {
    if (!outgoing) state.ephemeralRoutes.delete(key);
    return null;
  }
  return route;
}
function forgetRememberedEphemeralSharedTaskId(state: Session, resourceId: string): void {
  for (const [originKey, ids] of [...state.ephemeralSharedTaskIds]) {
    if (!ids.delete(resourceId)) continue;
    if (ids.size === 0) state.ephemeralSharedTaskIds.delete(originKey);
  }
}
function rememberEphemeralRoute(state: Session, route: AgentNetSharingRoute): AgentNetSharingRoute {
  state.guard();
  const key = keyOf(route.kind, route.resourceId);
  const persisted = state.vault.routes.find(r => keyOf(r.kind, r.resourceId) === key);
  if (persisted) {
    state.ephemeralRoutes.delete(key);
    if (route.kind === 'shared-task') forgetRememberedEphemeralSharedTaskId(state, route.resourceId);
    return persisted;
  }
  if (!routeValid(route)) throw new Error('INVALID_AGENT_NET_SHARING_ROUTE');
  const existing = state.ephemeralRoutes.get(key);
  const next: AgentNetSharingRoute = existing
    ? { ...existing, ...route, aliases: { ...existing.aliases, ...route.aliases } }
    : route;
  if (!existing && state.ephemeralRoutes.size >= 1024) {
    const oldest = state.ephemeralRoutes.keys().next().value;
    if (oldest !== undefined) state.ephemeralRoutes.delete(oldest);
  }
  state.ephemeralRoutes.delete(key);
  state.ephemeralRoutes.set(key, next);
  if (next.kind === 'shared-task' && !next.memberId && !next.guest) {
    const origin = listIdentityKey(next);
    let ids = state.ephemeralSharedTaskIds.get(origin);
    if (!ids) {
      ids = new Set();
      state.ephemeralSharedTaskIds.set(origin, ids);
    }
    if (!ids.has(next.resourceId) && ids.size >= 1024) {
      const oldest = ids.values().next().value;
      if (oldest !== undefined) ids.delete(oldest);
    }
    ids.delete(next.resourceId);
    ids.add(next.resourceId);
  }
  return next;
}
function isEphemeralRoute(state: Session, route: AgentNetSharingRoute): boolean {
  const key = keyOf(route.kind, route.resourceId);
  if (state.vault.routes.some(r => keyOf(r.kind, r.resourceId) === key)) return false;
  const active = activeEphemeralRoute(state, key);
  return !!active
    && active.v === route.v
    && active.server === route.server
    && active.networkId === route.networkId
    && active.rootPublicKey === route.rootPublicKey;
}
export function agentNetSharingRoute(kind: Kind, resourceId: string): AgentNetSharingRoute | null {
  const state = owner();
  return state.vault.routes.find(r => r.kind === kind && r.resourceId === resourceId)
    ?? activeEphemeralRoute(state, keyOf(kind, resourceId));
}
function poolSharingRoute(kind: Kind, resourceId: string): AgentNetSharingRoute | null {
  if (kind !== 'provider-share') return null;
  const state = owner(), guest = state.poolRoutes.get(resourceId);
  if (guest) return guest;
  const source = state.poolHosts.get(resourceId);
  if (!source) return null;
  const route = state.vault.routes.find(r => r.kind === kind && r.resourceId === source);
  return route && !route.retired ? { ...route, resourceId } : null;
}
function sharingMediaRoute(kind: Kind, resourceId: string): AgentNetSharingRoute | null {
  return agentNetSharingRoute(kind, resourceId) ?? poolSharingRoute(kind, resourceId);
}
function sharingMediaRoutes(state: Session): AgentNetSharingRoute[] {
  const pool = [...state.poolRoutes.values()];
  for (const [id, source] of state.poolHosts) {
    const route = state.vault.routes.find(r => r.kind === 'provider-share' && r.resourceId === source);
    if (route && !route.retired) pool.push({ ...route, resourceId: id });
  }
  return pool;
}
function connectionKey(route: AgentNetSharingRoute): string {
  return route.memberId ? keyOf(route.kind, route.resourceId) : JSON.stringify([route.v, route.server, route.networkId, route.rootPublicKey]);
}
function mediaSlot(route: AgentNetSharingRoute, memberId = route.memberId): string {
  const bytes = createHash('sha256').update(JSON.stringify(['cindy-agent-net/sharing-media-slot/2',
    route.rootPublicKey, route.networkId, route.kind, route.resourceId,
    route.kind === 'provider-share' ? memberId ?? null : null])).digest('hex').slice(0, 32);
  return [bytes.slice(0, 8), bytes.slice(8, 12), bytes.slice(12, 16), bytes.slice(16, 20), bytes.slice(20)].join('-');
}
function sharingTargetMissingReason(route: AgentNetSharingRoute, live: ReturnType<Session['sockets']['get']>): AgentNetMediaFailureReason {
  const scopedConnection = live?.socket.relayConnected?.() === true && live.socket.closing?.() !== true;
  const primaryConnection = binding?.via.get(keyOf(route.kind, route.resourceId)) === 'primary' && agentNetRelayConnected() === true;
  if (!scopedConnection && !primaryConnection) return 'SHARE_SOCKET_MISSING';
  const grant = live?.api.delegation;
  return grant && Math.min(grant.expiresAt, grant.issuerCertificate.expiresAt) <= Date.now() ? 'SHARE_GRANT_EXPIRED' : 'SHARE_TARGET_MISSING';
}
export function agentNetSharingMediaTarget(peer: string) {
  const task = parseSharedTaskPeer(peer), provider = parseProviderSharePeer(peer);
  if (!task && !provider) return null;
  const route = sharingMediaRoute(task ? 'shared-task' : 'provider-share', task?.sharedTaskId ?? provider!.shareId);
  if (!route) return null;
  if (route.retired) throw new Error('AGENT_NET_SHARING_RETIRED');
  const state = owner(), live = state.sockets.get(connectionKey(route));
  const api = live?.api ?? hostClient(route), target = live?.socket.scopedPeerTarget(peer) ?? (!route.memberId ? currentAgentNetScopedTarget(peer) : null);
  if (!api) throw agentNetMediaPeerUnavailable('SHARE_CLIENT_MISSING');
  if (!target) throw agentNetMediaPeerUnavailable(sharingTargetMissingReason(route, live));
  if (target.delegation.resourceId !== route.resourceId || target.delegation.networkId !== route.networkId) throw agentNetMediaPeerUnavailable('SHARE_TARGET_MISMATCH');
  const { expiresAt } = target.delegation;
  if (!verifyDelegation(route.rootPublicKey, target.delegation)) {
    throw agentNetMediaPeerUnavailable(expiresAt <= Date.now() ? 'SHARE_GRANT_EXPIRED' : 'SHARE_GRANT_INVALID');
  }
  const slot = mediaSlot(route, target.delegation.scope!.memberId);
  return { api, recipient: target.relayId, transportKey: target.transportKey, slot, grantId: target.delegation.id, binding: agentNetMediaBinding(slot) };
}
export function agentNetSharingMediaClient(slot: string, networkId: string, caller?: string, sharedTaskId?: string): AgentNetClient | null {
  const task = parseSharedTaskPeer(caller), provider = parseProviderSharePeer(caller);
  const state = owner();
  const match = (r: AgentNetSharingRoute) =>
    mediaSlot(r, provider?.role === 'guest' ? provider.memberId : r.memberId) === slot && r.networkId === networkId;
  let route = [...state.vault.routes, ...sharingMediaRoutes(state)].find(match);
  if (!route) {
    for (const key of [...state.ephemeralRoutes.keys()]) {
      const candidate = activeEphemeralRoute(state, key);
      if (candidate && match(candidate)) { route = candidate; break; }
    }
  }
  if (!route) return null;
  if (route.retired) throw new Error('AGENT_NET_SHARING_RETIRED');
  if (sharedTaskId && (route.kind !== 'shared-task' || route.resourceId !== sharedTaskId)) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  if (task && (route.kind !== 'shared-task' || route.resourceId !== task.sharedTaskId)
    || provider && (route.kind !== 'provider-share' || route.resourceId !== provider.shareId)) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  return state.sockets.get(connectionKey(route))?.api ?? hostClient(route);
}
type SelectedSharingRoute = {
  route: AgentNetSharingRoute;
  persistable: boolean;
};
function isLoopbackSharingServer(server: string): boolean {
  try {
    const { hostname } = new URL(server);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
  } catch {
    return false;
  }
}
function savedOwnHostServer(version: RouteVersion, networkId: string, rootPublicKey: string): string | null {
  let state: Session;
  try { state = owner(); }
  catch { return null; }
  const match = (r: AgentNetSharingRoute) => r.v === version && !r.memberId && !r.guest
    && r.networkId === networkId && r.rootPublicKey === rootPublicKey && !isLoopbackSharingServer(r.server);
  return state.vault.routes.find(match)?.server ?? state.vault.services?.find(match)?.server ?? null;
}
function parseOwnHostListIdentityKey(key: string): {
  version: RouteVersion;
  server: string;
  networkId: string;
  rootPublicKey: string;
  suffix: '' | ':member';
} | null {
  let body = key;
  let suffix: '' | ':member' = '';
  if (body.endsWith(':member')) {
    suffix = ':member';
    body = body.slice(0, -':member'.length);
  } else if (body.endsWith(':guest')) {
    return null;
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [version, server, networkId, rootPublicKey] = parsed;
    if ((version !== 2 && version !== 3) || typeof server !== 'string' || typeof networkId !== 'string' || typeof rootPublicKey !== 'string') return null;
    if (version === 3 && suffix !== ':member') return null;
    if (version === 2 && suffix !== '') return null;
    return { version, server, networkId, rootPublicKey, suffix };
  } catch {
    return null;
  }
}
function parseOwnHostProviderListKey(key: string): {
  prefix: string;
  version: RouteVersion;
  server: string;
  networkId: string;
  rootPublicKey: string;
  suffix: '' | ':member';
} | null {
  const prefix = key.startsWith('/api/device-link/provider-shares/received[')
    ? '/api/device-link/provider-shares/received'
    : key.startsWith('/api/device-link/provider-shares[')
      ? '/api/device-link/provider-shares'
      : null;
  if (!prefix) return null;
  const parsed = parseOwnHostListIdentityKey(key.slice(prefix.length));
  return parsed ? { prefix, ...parsed } : null;
}
function migrateOwnHostProviderListCache(state: Session, networkId: string, rootPublicKey: string, nextServer: string): void {
  const keys = new Set<string>([
    ...state.lists.keys(),
    ...state.providerListHealth.keys(),
    ...state.unqueriedFailures.keys(),
    ...state.unavailableProviderOrigins.keys(),
    ...[...state.providerListReads].map(read => read.key),
  ]);
  for (const oldKey of keys) {
    const parsed = parseOwnHostProviderListKey(oldKey);
    if (!parsed || parsed.networkId !== networkId || parsed.rootPublicKey !== rootPublicKey || parsed.server === nextServer) continue;
    const newKey = parsed.prefix + JSON.stringify([parsed.version, nextServer, parsed.networkId, parsed.rootPublicKey]) + parsed.suffix;
    if (state.lists.has(oldKey)) {
      if (!state.lists.has(newKey)) state.lists.set(newKey, state.lists.get(oldKey)!);
      state.lists.delete(oldKey);
    }
    if (state.providerListHealth.has(oldKey)) {
      if (!state.providerListHealth.has(newKey)) state.providerListHealth.set(newKey, state.providerListHealth.get(oldKey)!);
      state.providerListHealth.delete(oldKey);
    }
    if (state.unqueriedFailures.has(oldKey)) {
      if (!state.unqueriedFailures.has(newKey)) state.unqueriedFailures.set(newKey, state.unqueriedFailures.get(oldKey)!);
      state.unqueriedFailures.delete(oldKey);
    }
    if (state.unavailableProviderOrigins.has(oldKey)) {
      state.unavailableProviderOrigins.delete(oldKey);
      state.unavailableProviderOrigins.add(newKey);
    }
    for (const read of state.providerListReads) {
      if (read.key === oldKey) read.forgotten = true;
    }
  }
  for (const oldOriginKey of [...state.ephemeralSharedTaskIds.keys()]) {
    const parsed = parseOwnHostListIdentityKey(oldOriginKey);
    if (!parsed || parsed.networkId !== networkId || parsed.rootPublicKey !== rootPublicKey || parsed.server === nextServer) continue;
    const newOriginKey = JSON.stringify([parsed.version, nextServer, parsed.networkId, parsed.rootPublicKey]) + parsed.suffix;
    const oldIds = state.ephemeralSharedTaskIds.get(oldOriginKey);
    state.ephemeralSharedTaskIds.delete(oldOriginKey);
    if (!oldIds?.size) continue;
    let target = state.ephemeralSharedTaskIds.get(newOriginKey);
    if (!target) {
      target = new Set();
      state.ephemeralSharedTaskIds.set(newOriginKey, target);
    }
    for (const id of oldIds) target.add(id);
  }
}
function promoteOwnHostEphemeralRoutes(state: Session, networkId: string, rootPublicKey: string, server: string): void {
  if (isLoopbackSharingServer(server)) return;
  for (const [ephemeralKey, ephemeralRoute] of [...state.ephemeralRoutes]) {
    if (ephemeralRoute.memberId || ephemeralRoute.guest
      || ephemeralRoute.networkId !== networkId
      || ephemeralRoute.rootPublicKey !== rootPublicKey) {
      continue;
    }
    if (state.vault.routes.some(r => keyOf(r.kind, r.resourceId) === ephemeralKey)) {
      state.ephemeralRoutes.delete(ephemeralKey);
      continue;
    }
    const promoted: AgentNetSharingRoute = { ...ephemeralRoute, server };
    if (routeValid(promoted) && state.vault.routes.filter(r => r.v === promoted.v).length < 1024) {
      remember(state, promoted);
    }
  }
}
function hasPersistedOwnHostOrigin(
  state: Session,
  origin: { version: RouteVersion; server: string; networkId: string; rootPublicKey: string },
): boolean {
  const match = (r: AgentNetSharingRoute) =>
    r.v === origin.version
    && !r.memberId
    && !r.guest
    && r.server === origin.server
    && r.networkId === origin.networkId
    && r.rootPublicKey === origin.rootPublicKey;
  return state.vault.routes.some(match) || (state.vault.services?.some(match) ?? false);
}
function clearNonPersistentProviderListCache(
  state: Session,
  keepSelected: AgentNetSharingRoute | null = null,
  onlyNetworkId?: string,
): void {
  const keys = new Set<string>([
    ...state.lists.keys(),
    ...state.providerListHealth.keys(),
    ...state.unqueriedFailures.keys(),
    ...state.unavailableProviderOrigins.keys(),
    ...[...state.providerListReads].map(read => read.key),
  ]);
  for (const key of keys) {
    const parsed = parseOwnHostProviderListKey(key);
    if (!parsed || !isLoopbackSharingServer(parsed.server)) continue;
    if (onlyNetworkId !== undefined && parsed.networkId !== onlyNetworkId) continue;
    if (keepSelected
      && keepSelected.v === parsed.version
      && keepSelected.server === parsed.server
      && keepSelected.networkId === parsed.networkId
      && keepSelected.rootPublicKey === parsed.rootPublicKey) {
      continue;
    }
    if (hasPersistedOwnHostOrigin(state, parsed)) continue;
    state.lists.delete(key);
    state.providerListHealth.delete(key);
    state.unqueriedFailures.delete(key);
    state.unavailableProviderOrigins.delete(key);
    for (const read of state.providerListReads) {
      if (read.key === key) read.forgotten = true;
    }
  }
}
function selectAgentNetSharingRoute(kind: Kind, requirePublicUrl: boolean): SelectedSharingRoute | null {
  if (!isAgentNetActive()) return null;
  const api = currentAgentNetClient(); if (!api) return null;
  let server = api.base.replace(/\/+$/, '');
  let persistable = true;
  const relay = activeSelfHostedRelay();
  const v: RouteVersion = relay && api.certificate.networkId.startsWith('private:') && supportsPrivateAgentNetSharing(api.base, api.rootPublicKey) ? 3 : 2;
  if (relay?.relayId && api.certificate.networkId === 'private:' + relay.relayId) {
    const config = readRelayConfig();
    if (config.active?.origin === 'host') {
      const address = hostJoinBaseUrl(config);
      if (!address) {
        if (requirePublicUrl) throw new Error('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
        const saved = savedOwnHostServer(v, api.certificate.networkId, api.rootPublicKey);
        if (saved) {
          server = saved;
          try { promoteOwnHostEphemeralRoutes(owner(), api.certificate.networkId, api.rootPublicKey, server); } catch { }
        } else {
          persistable = false;
        }
        try { migrateOwnHostProviderListCache(owner(), api.certificate.networkId, api.rootPublicKey, server); } catch { }
      } else {
        server = address.replace(/\/+$/, '');
        const state = owner();
        for (const version of [2, 3] as const) {
          const ownRoot = (r: AgentNetSharingRoute) => r.v === version && !r.memberId && !r.guest
            && r.networkId === api.certificate.networkId && r.rootPublicKey === api.rootPublicKey && r.server !== server;
          if (state.vault.routes.some(ownRoot) || state.vault.services?.some(ownRoot)) {
            const update = (r: AgentNetSharingRoute) => ownRoot(r) ? { ...r, server } : r;
            save(state, { ...state.vault, routes: state.vault.routes.map(update), services: state.vault.services?.map(update) }, version);
          }
        }
        promoteOwnHostEphemeralRoutes(state, api.certificate.networkId, api.rootPublicKey, server);
        migrateOwnHostProviderListCache(state, api.certificate.networkId, api.rootPublicKey, server);
      }
    }
  }
  return {
    route: {
      v, kind, resourceId: 'pending-resource', server, networkId: api.certificate.networkId,
      rootPublicKey: api.rootPublicKey, hostDeviceId: api.identity.deviceId,
      region: getActiveAuthRealm(),
    },
    persistable,
  };
}
export function selectedAgentNetSharingRoute(kind: Kind): AgentNetSharingRoute | null {
  return selectAgentNetSharingRoute(kind, true)?.route ?? null;
}
export function rememberAgentNetSharingHost(kind: Kind, resourceId: string, selected: AgentNetSharingRoute): void {
  remember(owner(), { ...selected, kind, resourceId, guest: undefined });
}
export function rememberAgentNetSharingAliases(route: AgentNetSharingRoute, aliases: NonNullable<AgentNetSharingRoute['aliases']>): void {
  const state = owner();
  if (isEphemeralRoute(state, route)) {
    rememberEphemeralRoute(state, { ...route, aliases: { ...route.aliases, ...aliases } });
    return;
  }
  remember(state, { ...route, aliases: { ...route.aliases, ...aliases } });
}
export function agentNetSharingAlias(kind: Kind, category: 'members' | 'requests' | 'invitations', id: string): AgentNetSharingRoute | null {
  const state = owner();
  const persisted = state.vault.routes.find(route => route.kind === kind && route.aliases?.[category]?.includes(id));
  if (persisted) return persisted;
  for (const key of [...state.ephemeralRoutes.keys()]) {
    const route = activeEphemeralRoute(state, key);
    if (route && route.kind === kind && route.aliases?.[category]?.includes(id)) return route;
  }
  return null;
}
export function rememberAgentNetSharingGuest(
  route: AgentNetSharingRoute,
  memberId?: string,
  options?: { clearLocalPark?: boolean },
): AgentNetSharingRoute {
  const state = owner(), old = state.vault.routes.find(r => r.kind === route.kind && r.resourceId === route.resourceId);
  return remember(state, { ...old, ...route, guest: true, retired: memberId ? false : old?.retired,
    ...(memberId ? { memberId, seed: old?.memberId === memberId && !old.retired ? old.seed : randomBytes(32).toString('base64url') }
      : old?.memberId ? { memberId: old.memberId, seed: old.seed } : {}) }, !!memberId, !!memberId && options?.clearLocalPark === true);
}
export function retireAgentNetSharingGuest(kind: Kind, resourceId: string): void {
  const route = agentNetSharingRoute(kind, resourceId);
  if (route?.memberId && !route.retired) remember(owner(), { ...route, retired: true });
}
function filterCachedReceivedList(cached: unknown[], memberId: string): unknown[] {
  const filtered = cached.filter(row => (row as { memberId?: string })?.memberId !== memberId);
  const rawInvitations = (cached as { invitations?: readonly { shareId: string; memberId: string }[] }).invitations;
  if (rawInvitations !== undefined) {
    Object.defineProperty(filtered, 'invitations', {
      value: rawInvitations.filter(inv => inv.memberId !== memberId),
      enumerable: false,
    });
  }
  return filtered;
}
export function forgetAgentNetProviderShareMember(memberId: string, route: AgentNetSharingRoute | null): void {
  const key = providerListKey(true, route);
  let state: Session;
  try { state = owner(); }
  catch (error) {
    if (route === null && agentNetAllowsLegacy() && isAgentNetSharingVaultUnreadableError(error)) {
      const authority = providerAuthority?.key === providerAuthorityOwnerKey() ? providerAuthority : undefined;
      const cached = authority?.lists.get(key);
      if (cached) authority!.lists.set(key, filterCachedReceivedList(cached, memberId));
      return;
    }
    throw error;
  }
  const cached = state.lists.get(key);
  if (cached) state.lists.set(key, filterCachedReceivedList(cached, memberId));
  for (const read of state.providerListReads) if (read.key === key) read.departedMembers.add(memberId);
}
export function rememberAgentNetSharingService(selected: AgentNetSharingRoute): void {
  const state = owner();
  if (!routeValid(selected) || selected.memberId) throw new Error('INVALID_AGENT_NET_SHARING_SERVICE');
  const services = state.vault.services ?? [];
  if (services.some(r => r.v === selected.v && r.server === selected.server && r.networkId === selected.networkId && r.rootPublicKey === selected.rootPublicKey)) return;
  if (services.filter(r => r.v === selected.v).length >= 1024) throw new Error('AGENT_NET_SHARING_SERVICE_LIMIT');
  save(state, { ...state.vault, services: [...services, selected] }, selected.v);
}
type SharingOrigin = { server: string; networkId: string; rootPublicKey: string; region: 'cn' | 'global' };
function originDiscoveryRoute(origin: SharingOrigin): AgentNetSharingRoute {
  return { ...origin, v: 2, kind: 'shared-task', resourceId: 'origin-discovery', hostDeviceId: 'origin-discovery' };
}
function mergeSharingOrigins(state: Session, found: readonly SharingOrigin[]): number {
  let services = state.vault.services ?? [], added = 0;
  for (const origin of found) {
    const candidate = originDiscoveryRoute(origin);
    if (isRemovedPrivateHostRoute(candidate)) continue;
    if (!services.some(r => r.v === 2 && r.server === origin.server && r.networkId === origin.networkId && r.rootPublicKey === origin.rootPublicKey)) {
      services = [...services, candidate]; added++;
    }
  }
  if (services.filter(r => r.v === 2).length > 1024) throw new Error('AGENT_NET_SHARING_SERVICE_LIMIT');
  if (services !== state.vault.services && services.length) save(state, { ...state.vault, services }, 2);
  return added;
}
const MEMBERSHIP_RECHECK_MS = 5 * 60_000;
const MEMBERSHIP_TIMEOUT_MS = 5_000;
const MEMBERSHIP_TRANSIENT_BACKOFF_MS = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000] as const;
function membershipBases(): { server: string; region: 'cn' | 'global' }[] {
  const server = officialAgentNetBase(); if (!server) return [];
  const region = getActiveAuthRealm(), peer = getOfficialAgentNetPeerBase(server);
  return [{ server, region }, ...(peer ? [{ server: peer, region: region === 'cn' ? 'global' as const : 'cn' as const }] : [])];
}
function membershipReader(state: Session): ProviderShareMembershipReader {
  state.membershipReader ??= createProviderShareMembershipReader({ signer: signer(businessIdentity(state, 2)), hash,
    assertCurrent: state.guard, fetch: outboundFetch, getIdentityCard: nonce => sharingIdentityCard(state, nonce) });
  return state.membershipReader;
}
async function readMemberships(state: Session, reader: ProviderShareMembershipReader, generation: number,
  { server, region }: { server: string; region: 'cn' | 'global' }): Promise<void> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), MEMBERSHIP_TIMEOUT_MS);
  try {
    const memberships = await reader.read(server, controller.signal); state.guard();
    state.membershipChecks.set(server, { failures: 0, nextAt: Date.now() + MEMBERSHIP_RECHECK_MS, serverRetryAt: 0 });
    if (!memberships?.length || state.originSyncGeneration !== generation) return;
    const added = mergeSharingOrigins(state, memberships.map(m => ({ server, networkId: m.networkId, rootPublicKey: m.rootPublicKey, region }))
      .filter(origin => routeValid(originDiscoveryRoute(origin))));
    if (added) providerListLog.info('provider share memberships discovered', { region, origins: added });
  } catch (error) {
    if (session !== state) return;
    const previous = state.membershipChecks.get(server), failedAt = Date.now(), status = httpStatusOf(error);
    const failures = (previous?.failures ?? 0) + 1, serverRetryAt = Math.max(previous?.serverRetryAt ?? 0, retryAtOf(error) ?? 0);
    const delay = status !== undefined && status >= 400 && status < 500 ? sharing4xxBackoffDelayMs(failures)
      : MEMBERSHIP_TRANSIENT_BACKOFF_MS[Math.min(failures, MEMBERSHIP_TRANSIENT_BACKOFF_MS.length) - 1];
    state.membershipChecks.set(server, { failures, nextAt: Math.max(serverRetryAt, failedAt + delay), serverRetryAt });
    providerListLog.warn('provider share membership discovery failed', { region, status: status ?? null, failures,
      code: errorCodeOf(error, 'AGENT_NET_SHARING_FAILED') });
  } finally { clearTimeout(timer); }
}
async function discoverMemberships(state: Session): Promise<void> {
  state.guard(); if (state.membershipSync) return state.membershipSync;
  const now = Date.now(), due = membershipBases().filter(base => (state.membershipChecks.get(base.server)?.nextAt ?? 0) <= now);
  if (!due.length) return;
  const generation = state.originSyncGeneration;
  const work = (async () => {
    const reader = membershipReader(state);
    await Promise.all(due.map(base => readMemberships(state, reader, generation, base)));
  })().catch(() => undefined);
  state.membershipSync = work; try { await work; } finally { if (state.membershipSync === work) state.membershipSync = undefined; }
}
async function syncOrigins(state: Session): Promise<void> {
  state.guard(); if (state.originSync) return state.originSync;
  const api = currentAgentNetClient(); if (!api || api.delegation) return;
  const origins = new Map<string, { server: string; networkId: string; rootPublicKey: string; region: 'cn' | 'global' }>();
  for (const route of [...state.vault.routes, ...(state.vault.services ?? [])]) {
    if (route.v === 3 || isRemovedPrivateHostRoute(route)) continue;
    const origin = { server: route.server, networkId: route.networkId, rootPublicKey: route.rootPublicKey, region: route.region };
    origins.set(JSON.stringify(origin), origin);
  }
  const digest = JSON.stringify([api.base, api.certificate.signature, [...origins.values()]]);
  const now = Date.now();
  if (state.originBackoff) {
    if (state.originBackoff.base !== api.base) {
      state.originBackoff = undefined;
    } else if (state.originBackoff.digest !== digest) {
      state.originBackoff = state.originBackoff.serverRetryAt > now
        ? { base: api.base, digest, failures: 0, retryAt: state.originBackoff.serverRetryAt, serverRetryAt: state.originBackoff.serverRetryAt }
        : undefined;
    }
  }
  if (state.originBackoff && now < state.originBackoff.retryAt) return;
  if (state.originDigest === digest && now - (state.originSyncedAt ?? 0) < 5 * 60_000) return;
  const generation = state.originSyncGeneration;
  const work = (async () => {
    const found = await syncAgentNetSharingOrigins({ client: api, signer: signer(api.identity), origins: [...origins.values()],
      assertCurrent: state.guard, verifyCertificate, verifySignature }); state.guard();
    if (state.originSyncGeneration !== generation) return;
    mergeSharingOrigins(state, found);
    state.originBackoff = undefined;
    state.originDigest = digest; state.originSyncedAt = Date.now();
  })().catch((error) => {
    const status = httpStatusOf(error);
    const failedAt = Date.now();
    const serverRetryAt = retryAtOf(error) ?? 0;
    if (session === state && ((status !== undefined && status >= 400 && status < 500) || serverRetryAt > failedAt)) {
      const stale = state.originSyncGeneration !== generation;
      if (stale && serverRetryAt <= failedAt) return;
      const failures = stale ? 0 : (state.originBackoff?.digest === digest ? state.originBackoff.failures : 0) + 1;
      const mergedServerRetryAt = Math.max(
        state.originBackoff?.base === api.base ? state.originBackoff.serverRetryAt : 0,
        serverRetryAt,
      );
      const retryAt = stale || (mergedServerRetryAt > failedAt && (status === 429 || status === 503))
        ? mergedServerRetryAt
        : Math.max(mergedServerRetryAt, failedAt + sharing4xxBackoffDelayMs(failures));
      state.originBackoff = {
        base: api.base,
        digest: stale ? '' : digest,
        failures,
        retryAt,
        serverRetryAt: mergedServerRetryAt,
      };
    }
  });
  state.originSync = work; try { await work; } finally { if (state.originSync === work) state.originSync = undefined; }
}
export function requestAgentNetSharing(route: AgentNetSharingRoute, path: string, options: SharingRequestOptions): Promise<unknown> {
  const state = owner();
  if (options.method === 'POST' && /^\/api\/device-link\/shared-tasks\/[^/]+\/invites$/.test(path)
    && isEphemeralRoute(state, route)) {
    return Promise.reject(new Error('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED'));
  }
  const api = business(state, route);
  if (options.observeResponse && options.method === 'POST' && path === '/api/device-link/shared-tasks') {
    const member = hostClient(route), observe = options.observeResponse;
    return api.request(path, { ...options, observeResponse(value) {
      const id = (value as { sharedTaskId?: unknown })?.sharedTaskId;
      if (member && typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))
        state.committed.set(id, { route: { ...route, resourceId: id }, member });
      observe(value);
    } });
  }
  return api.request(path, options).then(value => {
    state.guard();
    if (route.v === 3 && route.kind === 'shared-task' && value && typeof value === 'object'
      && 'ownerAccountId' in value && value.ownerAccountId === hostClient(route)?.certificate.subject)
      return { ...value, ownerAccountId: getCurrentUserId() };
    return value;
  });
}
export async function grantAgentNetProviderExecutor(input: SharingExecutorInput) {
  const route = agentNetSharingRoute('provider-share', input.shareId); if (!route) return null;
  const state = owner(), client = hostClient(route);
  if (!client || route.hostDeviceId !== getDeviceId() || !readDeviceLinkSettings().agentNetEnabled) throw new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE');
  return grantAgentNetSharingExecutor({ client, sharing: business(state, route), assertCurrent: state.guard }, input);
}
export async function revokeAgentNetProviderExecutor(input: SharingExecutorInput & { generation: string }): Promise<boolean> {
  const route = agentNetSharingRoute('provider-share', input.shareId); if (!route) return false;
  const state = owner(), client = hostClient(route);
  if (!client || route.hostDeviceId !== getDeviceId()) throw new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE');
  await revokeAgentNetSharingExecutor({ client, sharing: business(state, route), assertCurrent: state.guard }, input); return true;
}
function isExecutorAccountProviderRoute(route: AgentNetSharingRoute | undefined): route is AgentNetSharingRoute {
  return !!route
    && route.v === 2
    && route.kind === 'provider-share'
    && !route.memberId
    && !route.guest
    && !route.retired
    && route.networkId.startsWith('account:')
    && route.hostDeviceId !== getDeviceId();
}
function hasNativeProviderShareInOriginList(state: Session, route: AgentNetSharingRoute, shareId: string): boolean {
  const items = state.lists.get(providerListKey(false, route));
  return !!items?.some(item => (item as { shareId?: unknown })?.shareId === shareId);
}
function freshVerifiedNativeAccountList(state: Session, route: AgentNetSharingRoute): Set<string> | null {
  const entry = state.verifiedNativeAccountLists.get(originKey(route));
  if (!entry) return null;
  if (remainingAuthorityGraceMs({ ...entry.confirmedAt }) <= 0) {
    state.verifiedNativeAccountLists.delete(originKey(route));
    return null;
  }
  return entry.shareIds;
}
function isKnownNativeAccountProviderShare(state: Session, route: AgentNetSharingRoute, shareId: string): boolean {
  return hasNativeProviderShareInOriginList(state, route, shareId)
    || freshVerifiedNativeAccountList(state, route)?.has(shareId) === true;
}
function isOriginOwnedListConfirmed(state: Session, route: AgentNetSharingRoute): boolean {
  const confirmed = state.providerListHealth.get(providerListKey(false, route))?.confirmed;
  return !!confirmed && !confirmed.expired && remainingAuthorityGraceMs({ ...confirmed }) > 0;
}
function hasLegacyProviderShareInOwnedList(state: Session, shareId: string): boolean {
  for (const [key, items] of state.lists) {
    if (!key.startsWith('/api/device-link/provider-shares:legacy:')) continue;
    if (items.some(item => (item as { shareId?: unknown })?.shareId === shareId)) return true;
  }
  return false;
}
function rememberVerifiedNativeAccountList(state: Session, route: AgentNetSharingRoute, shareIds: Set<string>): void {
  const key = originKey(route);
  if (!state.verifiedNativeAccountLists.has(key)
    && state.verifiedNativeAccountLists.size >= MAX_EXECUTOR_404_BACKOFF_ENTRIES) {
    state.verifiedNativeAccountLists.delete(state.verifiedNativeAccountLists.keys().next().value!);
  }
  state.verifiedNativeAccountLists.set(key, {
    confirmedAt: { wall: Date.now(), mono: performance.now() },
    shareIds,
  });
}
async function verifyExecutorAccountRouteNative(
  state: Session,
  route: AgentNetSharingRoute,
  signal?: AbortSignal,
): Promise<'native' | 'not-native' | 'unknown'> {
  if (isKnownNativeAccountProviderShare(state, route, route.resourceId)) return 'native';
  if (isOriginOwnedListConfirmed(state, route)) return 'not-native';
  const cached = freshVerifiedNativeAccountList(state, route);
  if (cached) return cached.has(route.resourceId) ? 'native' : 'not-native';
  const listKey = providerListKey(false, route);
  const throttleOwner = directoryThrottleMembershipOf(state.key);
  if (directoryRetryDeadline(throttleOwner, listKey)) return 'unknown';
  try {
    const raw = await business(state, route).request('/api/device-link/provider-shares', { method: 'GET', signal });
    state.guard();
    const parser = createProviderShareApi({
      captureScope: () => ({ isCurrent: () => { state.guard(); return true; } }),
      request: async () => raw,
    });
    const rows = await parser.listOwned();
    state.guard();
    const shareIds = new Set(rows.map(row => row.shareId));
    rememberVerifiedNativeAccountList(state, route, shareIds);
    return shareIds.has(route.resourceId) ? 'native' : 'not-native';
  } catch (error) {
    state.guard();
    if (signal?.aborted) throw error;
    const status = httpStatusOf(error);
    if (status !== 401 && status !== 403 && (status === 429 || errorCodeOf(error, '') === 'RATE_LIMITED')) {
      const retryAt = retryAtOf(error);
      recordDirectoryRetryDeadline(throttleOwner, listKey,
        retryAt !== undefined && retryAt > Date.now() ? retryAt : Date.now() + 60_000);
    }
    return 'unknown';
  }
}
function forgetExecutorAccountProviderRoute(state: Session, route: AgentNetSharingRoute): boolean {
  state.guard();
  if (!isExecutorAccountProviderRoute(route)) return false;
  const key = keyOf(route.kind, route.resourceId);
  const existing = state.vault.routes.find(r => keyOf(r.kind, r.resourceId) === key);
  if (!isExecutorAccountProviderRoute(existing) || originKey(existing) !== originKey(route)) return false;
  const nextRoutes = state.vault.routes.filter(r => r !== existing);
  const nextVault: Vault = { ...state.vault, routes: nextRoutes };
  if (fs.existsSync(state.files[2])) {
    save(state, nextVault, 2);
  } else {
    state.vault = nextVault;
  }
  state.verifiedNativeAccountLists.get(originKey(existing))?.shareIds.delete(existing.resourceId);
  const scope = { kind: existing.kind, resourceId: existing.resourceId };
  if (binding?.session === state) {
    binding.pins.delete(key);
    binding.via.delete(key);
    binding.client.releaseScopedConnectionPin?.(scope);
  }
  if (retiredVia) {
    retiredVia.via.delete(key);
    retiredVia.client.releaseScopedConnectionPin?.(scope);
  }
  const connKey = connectionKey(existing);
  if (!nextRoutes.some(other => connectionKey(other) === connKey)) {
    const scoped = state.connections.get(connKey);
    scoped?.stop();
    state.connections.delete(connKey);
    state.sockets.delete(connKey);
  }
  providerListLog.info('unpinned non-native executor provider-share route', {
    share: existing.resourceId.slice(0, 8),
    host: existing.hostDeviceId.slice(0, 8),
  });
  return true;
}

export async function checkAgentNetProviderExecutor(
  input: SharingExecutorInput,
  signal?: AbortSignal,
  expectedGeneration?: string,
) {
  if (!readDeviceLinkSettings().agentNetEnabled && !session?.vault.routes.some(r => r.kind === 'provider-share' && r.resourceId === input.shareId)) return null;
  let state: Session;
  try { state = owner(); }
  catch (error) {
    if (agentNetAllowsLegacy() && isAgentNetSharingVaultUnreadableError(error)) return null;
    throw error;
  }
  let pinned = state.vault.routes.find(r => r.kind === 'provider-share' && r.resourceId === input.shareId);
  if (pinned && !readDeviceLinkSettings().agentNetEnabled) {
    if (isExecutorAccountProviderRoute(pinned) && agentNetAllowsLegacy()
      && hasLegacyProviderShareInOwnedList(state, pinned.resourceId)
      && !isKnownNativeAccountProviderShare(state, pinned, pinned.resourceId)) {
      forgetExecutorAccountProviderRoute(state, pinned);
      return null;
    }
    return { active: false as const };
  }
  const selectedInfo = selectAgentNetSharingRoute('provider-share', false);
  const selected = selectedInfo?.route ?? null;
  const nonPersistableOrigin = selectedInfo && !selectedInfo.persistable ? originKey(selectedInfo.route) : null;
  const candidates = pinned ? [pinned] : [...(selected ? [selected] : []), ...state.vault.routes,
    ...(state.vault.services ?? [])].map(r => ({ ...r, kind: 'provider-share' as const, memberId: undefined, seed: undefined }));
  const roots = new Map(candidates.map(r => [originKey(r), r]));
  if (!pinned && expectedGeneration !== undefined) {
    const unpinnedProof = agentNetProviderExecutorProof(input);
    if (unpinnedProof && unpinnedProof.generation === expectedGeneration) {
      const matched = [...roots.values()].find(r =>
        r.networkId.startsWith('account:') && r.networkId === unpinnedProof.delegation.networkId);
      if (matched) {
        const candidate = { ...matched, resourceId: input.shareId, hostDeviceId: unpinnedProof.ownerDeviceId };
        if (await verifyExecutorAccountRouteNative(state, candidate, signal) === 'native') {
          rememberAgentNetSharingHost('provider-share', input.shareId, candidate);
        }
        return {
          active: true as const,
          ownerDeviceId: unpinnedProof.ownerDeviceId,
          generation: unpinnedProof.generation,
          expiresAt: unpinnedProof.expiresAt,
          proofId: unpinnedProof.delegation.id,
        };
      }
    }
  }
  let failure: unknown;
  for (const route of roots.values()) {
    const client = hostClient(route); if (!client) continue;
    const backoffKey = JSON.stringify([originKey(route), input.shareId]);
    const backoff = state.executorNotFoundBackoff.get(backoffKey);
    if (backoff && Date.now() < backoff.retryAt) {
      if (pinned) {
        if (isExecutorAccountProviderRoute(pinned) && agentNetAllowsLegacy()
          && await verifyExecutorAccountRouteNative(state, pinned, signal) === 'not-native') {
          forgetExecutorAccountProviderRoute(state, pinned);
          pinned = undefined;
          continue;
        }
        throw new AgentNetSharingError(404, backoff.code, backoff.retryAt);
      }
      continue;
    }
    try {
      const result = await checkAgentNetSharingExecutor({ client, sharing: business(state, route), assertCurrent: state.guard }, input, signal);
      state.executorNotFoundBackoff.delete(backoffKey);
      if (pinned) {
        const mismatch = !result.active
          || (expectedGeneration !== undefined && result.generation !== expectedGeneration);
        if (mismatch && isExecutorAccountProviderRoute(pinned) && agentNetAllowsLegacy()
          && await verifyExecutorAccountRouteNative(state, pinned, signal) === 'not-native') {
          forgetExecutorAccountProviderRoute(state, pinned);
          pinned = undefined;
          continue;
        }
        return result;
      }
      if (!result.active) continue;
      if (expectedGeneration !== undefined && result.generation !== expectedGeneration) continue;
      if (!route.networkId.startsWith('account:')) {
        if (nonPersistableOrigin === null || originKey(route) !== nonPersistableOrigin) {
          rememberAgentNetSharingHost('provider-share', input.shareId, { ...route, hostDeviceId: result.ownerDeviceId });
        } else {
          rememberEphemeralRoute(state, { ...route, kind: 'provider-share', resourceId: input.shareId, hostDeviceId: result.ownerDeviceId, guest: undefined });
        }
      } else if (expectedGeneration !== undefined) {
        const candidate = { ...route, resourceId: input.shareId, hostDeviceId: result.ownerDeviceId };
        if (await verifyExecutorAccountRouteNative(state, candidate, signal) === 'native') {
          rememberAgentNetSharingHost('provider-share', input.shareId, candidate);
        }
      }
      return result;
    } catch (error) { state.guard(); if (signal?.aborted) throw error;
      if (httpStatusOf(error) === 404) {
        const failures = (backoff?.failures ?? 0) + 1;
        const retryAt = Math.max(retryAtOf(error) ?? 0, Date.now() + sharing4xxBackoffDelayMs(failures));
        const code = errorCodeOf(error, 'NOT_FOUND');
        if (!state.executorNotFoundBackoff.has(backoffKey) && state.executorNotFoundBackoff.size >= MAX_EXECUTOR_404_BACKOFF_ENTRIES) {
          state.executorNotFoundBackoff.delete(state.executorNotFoundBackoff.keys().next().value!);
        }
        state.executorNotFoundBackoff.set(backoffKey, { shareId: input.shareId, failures, retryAt, code });
        if (pinned) {
          if (isExecutorAccountProviderRoute(pinned) && agentNetAllowsLegacy()
            && await verifyExecutorAccountRouteNative(state, pinned, signal) === 'not-native') {
            forgetExecutorAccountProviderRoute(state, pinned);
            pinned = undefined;
            continue;
          }
          throw new AgentNetSharingError(404, code, retryAt);
        }
        continue;
      }
      if (pinned) throw error;
      failure = error;
    }
  }
  if (failure && !agentNetAllowsLegacy()) throw failure;
  return null;
}

export function agentNetPoolGuestProof(peer: string, sourceShareId: string) {
  const input = parseProviderSharePeer(peer);
  if (input?.role !== 'guest' || !input.shareId.startsWith('pool-') || !readDeviceLinkSettings().agentNetEnabled) return null;
  const route = agentNetSharingRoute('provider-share', sourceShareId);
  if (!route || route.v !== 2 || route.retired || route.memberId || route.hostDeviceId !== getDeviceId()) return null;
  const api = hostClient(route);
  if (!api || api.delegation) return null;
  const live = owner().sockets.get(connectionKey(route));
  const proof = (live ? live.socket.scopedPeerTarget(peer) : currentAgentNetScopedTarget(peer))?.delegation;
  if (!proof || proof.kind !== 'provider-share' || proof.networkId !== route.networkId
    || proof.resourceId !== input.shareId || proof.scope?.memberId !== input.memberId
    || proof.guestDeviceId !== input.deviceId || proof.hostDeviceId !== route.hostDeviceId
    || !verifyDelegation(route.rootPublicKey, proof)) return null;
  return proof;
}

export function registerAgentNetPoolHosts(sourceShareId: string, ids: readonly string[]): void {
  const state = owner(), route = agentNetSharingRoute('provider-share', sourceShareId);
  for (const [id, source] of state.poolHosts) {
    if (source !== sourceShareId || ids.includes(id)) continue;
    state.poolHosts.delete(id);
    dropConnection(state, keyOf('provider-share', id));
  }
  if (!route || route.retired || route.memberId || route.hostDeviceId !== getDeviceId()) return;
  for (const id of ids) {
    if (!/^pool-[a-f0-9-]{36}$/.test(id)) continue;
    state.poolHosts.set(id, sourceShareId);
    installRoute(state, { ...route, resourceId: id });
  }
}

export function agentNetProviderExecutorProof(input: SharingExecutorInput, pinGeneration?: string) {
  if (isAppSessionBoundaryPending() || !getAuthState().isAuthenticated
    || !readDeviceLinkSettings().agentNetEnabled || input.executorDeviceId !== getDeviceId()) return null;
  const peer = providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId);
  let route: AgentNetSharingRoute | null;
  try { route = agentNetSharingRoute('provider-share', input.shareId); }
  catch (error) {
    if (agentNetAllowsLegacy() && isAgentNetSharingVaultUnreadableError(error)) return null;
    throw error;
  }
  if (route?.retired || route?.memberId) return null;
  const active = currentAgentNetClient();
  const live = route ? owner().sockets.get(connectionKey(route)) : undefined;
  const primary = active && (!route || route.rootPublicKey === active.rootPublicKey
    && route.networkId === active.certificate.networkId) ? active : null;
  const api = live?.api ?? primary;
  if (!api || api.delegation) return null;
  const target = live ? live.socket.scopedPeerTarget(peer) : currentAgentNetScopedTarget(peer);
  const proof = target?.delegation;
  if (!proof || proof.kind !== 'provider-share' || proof.networkId !== api.certificate.networkId
    || proof.resourceId !== input.shareId || proof.scope?.memberId !== input.memberId
    || proof.guestDeviceId !== input.guestDeviceId || (route && proof.hostDeviceId !== route.hostDeviceId)
    || !verifyDelegation(api.rootPublicKey, proof)) return null;
  const executor = proof.executors?.find(row => row.certificate.deviceId === input.executorDeviceId);
  if (!executor || executor.expiresAt <= Date.now() || executor.certificate.subject !== api.certificate.subject
    || executor.certificate.signingKey !== api.identity.signingKey || executor.certificate.transportKey !== api.identity.transportKey) return null;
  if (!route && pinGeneration === executor.generation) {
    const selectedInfo = selectAgentNetSharingRoute('provider-share', false);
    const selected = selectedInfo?.route ?? null;
    if (!selected || selected.networkId !== proof.networkId || selected.rootPublicKey !== api.rootPublicKey) return null;
    if (selected.networkId.startsWith('account:')
      && !isKnownNativeAccountProviderShare(owner(), selected, input.shareId)) {
      return null;
    }
    if (selectedInfo?.persistable) {
      rememberAgentNetSharingHost('provider-share', input.shareId, { ...selected, hostDeviceId: proof.hostDeviceId });
    } else {
      rememberEphemeralRoute(owner(), { ...selected, kind: 'provider-share', resourceId: input.shareId, hostDeviceId: proof.hostDeviceId, guest: undefined });
    }
  }
  return { delegation: proof, generation: executor.generation, expiresAt: executor.expiresAt,
    ownerDeviceId: proof.hostDeviceId, active: true as const };
}

const AGENT_NET_EXECUTOR_PROOF_WAIT_MS = 1_500;

export function waitAgentNetProviderExecutorProof(
  input: SharingExecutorInput,
  generation: string | undefined,
  signal?: AbortSignal,
): Promise<ReturnType<typeof agentNetProviderExecutorProof>> | null {
  if (signal?.aborted || isAppSessionBoundaryPending() || !getAuthState().isAuthenticated
    || !readDeviceLinkSettings().agentNetEnabled || input.executorDeviceId !== getDeviceId()) return null;
  let route: AgentNetSharingRoute | null;
  let capturedOwner: Session;
  try {
    route = agentNetSharingRoute('provider-share', input.shareId);
    if (route?.retired || route?.memberId) return null;
    capturedOwner = owner();
  } catch (error) {
    if (agentNetAllowsLegacy() && isAgentNetSharingVaultUnreadableError(error)) return null;
    throw error;
  }
  const selection = agentNetSelectionKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const assertCurrent = () => {
    capturedOwner.guard();
    if (session !== capturedOwner || agentNetSelectionKey() !== selection
      || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  const hasLiveRelay = () => {
    const currentRoute = agentNetSharingRoute('provider-share', input.shareId);
    if (currentRoute?.retired || currentRoute?.memberId) return false;
    const live = currentRoute ? owner().sockets.get(connectionKey(currentRoute)) : undefined;
    if (live) {
      return !live.api.delegation && live.socket.relayConnected?.() === true;
    }
    const active = currentAgentNetClient();
    const primary = active && (!currentRoute || currentRoute.rootPublicKey === active.rootPublicKey
      && currentRoute.networkId === active.certificate.networkId) ? active : null;
    return !!primary && !primary.delegation && agentNetRelayConnected() === true;
  };
  if (!hasLiveRelay()) return null;
  const immediate = agentNetProviderExecutorProof(input, generation);
  if (immediate && (generation === undefined || immediate.generation === generation)) {
    return Promise.resolve(immediate);
  }
  if (!route && !immediate && generation !== undefined) {
    const rawProof = agentNetProviderExecutorProof(input);
    if (rawProof && rawProof.generation === generation) return null;
  }
  const unconfirmedExecutorAccountRoute = isExecutorAccountProviderRoute(route ?? undefined)
    && !isKnownNativeAccountProviderShare(capturedOwner, route!, input.shareId);
  const confirmedRoute = !!route && !unconfirmedExecutorAccountRoute;
  const selected = selectAgentNetSharingRoute('provider-share', false)?.route ?? null;
  const knownNonNative = !confirmedRoute && (
    (hasLegacyProviderShareInOwnedList(capturedOwner, input.shareId) && !hasAgentNetProviderShareInLists(input.shareId))
    || (!!selected && selected.networkId.startsWith('account:')
      && ((isOriginOwnedListConfirmed(capturedOwner, selected) && !hasNativeProviderShareInOriginList(capturedOwner, selected, input.shareId))
        || freshVerifiedNativeAccountList(capturedOwner, selected)?.has(input.shareId) === false))
  );
  if (agentNetAllowsLegacy() && (unconfirmedExecutorAccountRoute || (!confirmedRoute && !immediate) || knownNonNative)) return null;
  return (async () => {
    const deadline = performance.now() + AGENT_NET_EXECUTOR_PROOF_WAIT_MS;
    while (performance.now() < deadline && !signal?.aborted) {
      assertCurrent();
      if (isAppSessionBoundaryPending() || !getAuthState().isAuthenticated
        || !readDeviceLinkSettings().agentNetEnabled || !hasLiveRelay()) return null;
      await new Promise<void>((resolve) => {
        const onAbort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 25);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) break;
      assertCurrent();
      if (!readDeviceLinkSettings().agentNetEnabled || !hasLiveRelay()) return null;
      const found = agentNetProviderExecutorProof(input, generation);
      if (found && (generation === undefined || found.generation === generation)) return found;
      if (!found && generation !== undefined) {
        const rawFound = agentNetProviderExecutorProof(input);
        if (rawFound && rawFound.generation === generation) return null;
      }
    }
    signal?.throwIfAborted();
    return null;
  })();
}

export function hasAgentNetProviderShareInLists(shareId: string): boolean {
  if (!shareId || isAppSessionBoundaryPending() || !getAuthState().isAuthenticated || !getCurrentUserId()) return false;
  const state = owner();
  for (const [key, items] of state.lists) {
    if (!key.startsWith('/api/device-link/provider-shares[') && !key.startsWith('/api/device-link/provider-shares/received[')) continue;
    if (items.some(item => (item as { shareId?: unknown })?.shareId === shareId)) return true;
  }
  return false;
}

export function hasAgentNetProviderGuestRoute(shareId: string, memberId: string, ownerDeviceId: string): boolean {
  if (isAppSessionBoundaryPending() || !getAuthState().isAuthenticated || !getCurrentUserId()) return false;
  let state: Session;
  try { state = owner(); }
  catch (error) {
    if (isAgentNetSharingVaultUnreadableError(error)) return false;
    throw error;
  }
  const route = state.vault.routes.find(row => row.kind === 'provider-share' && row.resourceId === shareId);
  if (!route || route.retired || route.memberId !== memberId || route.hostDeviceId !== ownerDeviceId
    || !state.unavailableProviderOrigins.has(providerListKey(true, route))) return false;
  const live = state.sockets.get(connectionKey(route));
  const proof = live?.socket.scopedPeerTarget(providerShareHostPeer(shareId, ownerDeviceId))?.delegation;
  return !!proof && proof.kind === 'provider-share' && proof.networkId === route.networkId && proof.resourceId === shareId
    && proof.scope?.memberId === memberId && proof.hostDeviceId === ownerDeviceId && proof.expiresAt > Date.now()
    && proof.executors?.some(executor => executor.expiresAt > Date.now()) === true;
}
export function captureAgentNetSharingBoundaryClose(token: string, authBase: string) {
  const live = session?.key === activeOwnerScopeKey() ? session : null;
  let vault = live?.vault ?? null;
  if (!vault && getCurrentUserId()) { try { vault = readVault(true).vault; } catch { } }
  if (!vault) return () => null;
  const committed = live?.committed ?? new Map<string, { route: AgentNetSharingRoute; member: AgentNetClient }>();
  const routes = vault.routes.filter(r => r.kind === 'shared-task' && !r.memberId);
  const seeds = vault.seeds, deviceId = getDeviceId();
  const captured = new Map(routes.map(route => [route.resourceId, { route, member: hostClient(route, true) }]));
  if (live) {
    for (const key of [...live.ephemeralRoutes.keys()]) {
      const route = activeEphemeralRoute(live, key, true);
      if (route && route.kind === 'shared-task' && !route.memberId && !route.guest && !captured.has(route.resourceId)) {
        captured.set(route.resourceId, { route, member: hostClient(route, true) });
      }
    }
  }
  return (resourceId: string): Promise<unknown> | null => {
    const hosted = captured.get(resourceId);
    const value = hosted?.member ? hosted : committed.get(resourceId); if (!value?.member) return null;
    const { route, member } = value, expires = Date.now() + 3000;
    const identity = identityFromSeed('cindy-agent-net/sharing-business/2', seeds[route.v], deviceId);
    const guard = () => { if (Date.now() >= expires) throw new Error('AGENT_NET_CLEANUP_EXPIRED'); };
    const client = new AgentNetSharingClient({ privateSharing: route.v === 3, base: member.base, networkId: route.networkId, rootPublicKey: route.rootPublicKey,
      signer: signer(identity), hash, assertCurrent: guard, fetch: outboundFetch, ownerPinnedHttp: true,
      memberAuthorization: (method, path, body) => member.header(method, path, body),
      getIdentityCard: nonce => serverApiFetch<{ card: string; expiresAt: string }>('/api/me/identity-card', {
        method: 'POST', body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce },
        token, baseUrl: authBase, skipAutoRefresh: true, skipSessionInvalidation: true,
        timeoutMs: 3000, cache: 'no-store', logLabel: '/api/me/identity-card', redactErrorDetails: true,
      }),
    });
    return client.request('/api/device-link/shared-tasks/' + encodeURIComponent(resourceId) + '/close', {
      method: 'POST', body: {}, signal: AbortSignal.timeout(3000),
    }).finally(() => client.close());
  };
}
export function agentNetSharingInvitation(kind: Kind, resourceId: string, invitation: string,
  app: 'cindy' | 'cindycn' | 'cindydev'): string | null {
  const state = owner();
  const route = state.vault.routes.find(r => r.kind === kind && r.resourceId === resourceId);
  if (route) return buildAgentNetSharingInvitation(publicReceipt(route, invitation), route.server, app);
  if (activeEphemeralRoute(state, keyOf(kind, resourceId))) throw new Error('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
  return null;
}
export function agentNetSharingInvitationRoute(input: string, kind: Kind): { route: AgentNetSharingRoute; invitation: string } | null {
  const parsed = parseAgentNetSharingInvitation(input, kind); if (!parsed) return null;
  const { invitation, ...receipt } = parsed.receipt, route: AgentNetSharingRoute = { ...receipt, server: parsed.server, guest: true };
  const pinned = owner().vault.routes.find(r => r.kind === kind && r.resourceId === route.resourceId) ?? null;
  if (pinned && (pinned.v !== route.v || pinned.server !== route.server || pinned.networkId !== route.networkId || pinned.rootPublicKey !== route.rootPublicKey
    || pinned.hostDeviceId !== route.hostDeviceId || pinned.region !== route.region)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
  assertPrivateGuest(route);
  return { route, invitation };
}
export function invalidateAgentNetProviderListAuthority(received: boolean): void {
  const state = providerAuthority;
  if (!state || state.key !== providerAuthorityOwnerKey()) return;
  const prefix = '/api/device-link/provider-shares' + (received ? '/received' : '');
  const now = { wall: Date.now(), mono: performance.now() };
  for (const [key, health] of state.providerListHealth) if (key.startsWith(prefix + '[') || key.startsWith(prefix + ':')) {
    const revision = health.revision + 1;
    state.providerListHealth.set(key, { ...health, confirmed: undefined, failed: health.failed ?? now,
      failures: health.failures + 1, revision, evidenceRevision: revision, invalidatedRevision: revision });
  }
}

export type { ProviderShareMemberCommit, ProviderShareMemberIdentity } from './providerShareListAuthority.js';
export function captureAgentNetProviderShareMemberCommit(memberId: string, route?: AgentNetSharingRoute | null) {
  const key = providerListKey(false, route), state = providerAuthority;
  return captureProviderShareMemberCommitFrom(state && {
    key, state,
    current: () => providerAuthority === state && state.key === providerAuthorityOwnerKey(),
    recordChange(member, status) {
      if (session?.providerListHealth !== state.providerListHealth) return;
      for (const read of session.providerListReads) if (read.key === key) (read.memberChanges ??= []).push({ member, status });
    },
  }, memberId);
}

async function listLegacyProviderSharesWithoutVault(
  received: boolean,
  legacy: () => Promise<unknown>,
  requested: ProviderListTime,
): Promise<unknown> {
  const account = getCurrentUserId(), key = activeOwnerScopeKey(), auth = getClientEndpoint('authApiBaseUrl');
  const selection = agentNetSelectionKey(), endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  if (!account || !getAuthState().isAuthenticated || isAppSessionBoundaryPending()) {
    throw new Error('AGENT_NET_OWNER_CHANGED');
  }
  const assertListScope = () => {
    if (!getAuthState().isAuthenticated || getCurrentUserId() !== account || activeOwnerScopeKey() !== key
      || isAppSessionBoundaryPending() || getClientEndpoint('authApiBaseUrl') !== auth
      || agentNetSelectionKey() !== selection || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint) {
      throw new Error('AGENT_NET_OWNER_CHANGED');
    }
  };
  const authorityKey = providerAuthorityOwnerKey();
  if (providerAuthority?.key !== authorityKey) {
    providerAuthority = { key: authorityKey, lists: new Map(), providerListHealth: new Map(), unqueriedFailures: new Map(), ephemeralSharedTaskIds: new Map() };
  }
  const authority = providerAuthority;
  const path = '/api/device-link/provider-shares' + (received ? '/received' : '');
  const legacyKey = providerListKey(received);
  const unavailableSources = new Set<string>([path + '[vault-unreadable]']);
  const unavailableAgentNetIds = new Set<string>();
  for (const [sourceKey, items] of authority.lists) {
    if (!sourceKey.startsWith(path + '[')) continue;
    unavailableSources.add(sourceKey);
    for (const item of items) unavailableAgentNetIds.add((item as { shareId: string }).shareId);
  }
  for (const [sourceKey, health] of authority.providerListHealth) {
    if (!sourceKey.startsWith(path + '[')) continue;
    unavailableSources.add(sourceKey);
    if (health.confirmed) {
      const nextRevision = health.revision + 1;
      authority.providerListHealth.set(sourceKey, {
        ...health,
        confirmed: undefined,
        failed: health.failed ?? requested,
        failures: health.failures + 1,
        revision: nextRevision,
        evidenceRevision: nextRevision,
      });
    }
  }
  const currentHealth = authority.providerListHealth.get(legacyKey) ?? { failures: 0, revision: 0 };
  currentHealth.revision++;
  authority.providerListHealth.set(legacyKey, currentHealth);
  const revision = currentHealth.revision;
  const throttleOwner = directoryThrottleMembershipOf(key);
  const previous = authority.lists.get(legacyKey) ?? [];
  let result: PromiseSettledResult<unknown[]>;
  const deadline = directoryRetryDeadline(throttleOwner, legacyKey);
  if (deadline) {
    result = { status: 'rejected', reason: { status: 429 } };
  } else {
    try {
      assertListScope();
      const value = await legacy();
      assertListScope();
      const parser = createProviderShareApi({
        captureScope: () => ({ isCurrent: () => { assertListScope(); return true; } }),
        request: async () => value,
      });
      const rows = received ? await parser.listReceived() : await parser.listOwned();
      assertListScope();
      result = { status: 'fulfilled', value: rows };
    } catch (reason) {
      assertListScope();
      const failure = reason as { status?: number; statusCode?: number; code?: string; retryAt?: number } | null | undefined;
      const status = failure?.statusCode ?? failure?.status;
      if (status !== 401 && status !== 403 && (status === 429 || failure?.code === 'RATE_LIMITED')) {
        const retryAt = failure?.retryAt;
        recordDirectoryRetryDeadline(
          throttleOwner,
          legacyKey,
          typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000,
        );
      }
      result = { status: 'rejected', reason };
    }
  }
  assertListScope();
  const latestHealth = authority.providerListHealth.get(legacyKey) ?? currentHealth;
  if (revision < (latestHealth.evidenceRevision ?? 0)) {
    result = { status: 'rejected', reason: new Error('AGENT_NET_PROVIDER_LIST_SUPERSEDED') };
  }
  const health: ProviderListHealth = { ...latestHealth };
  if (result.status === 'fulfilled') {
    health.confirmed = { ...requested };
    health.failed = undefined;
    health.failures = 0;
    health.evidenceRevision = revision;
    authority.lists.set(legacyKey, result.value);
  } else {
    health.failed ??= requested;
    health.failures++;
    health.confirmed = providerListConfirmationAfterFailure(health.confirmed, result.reason);
    if (!isTransientProviderListFailure(result.reason)) health.evidenceRevision = revision;
    providerListLog.warn('provider share authority read failed', {
      source: 'device-link',
      received,
      failureDurationMs: Math.max(0, Date.now() - health.failed.wall, performance.now() - health.failed.mono),
      retainedSnapshot: remainingAuthorityGraceMs(health.confirmed) > 0,
      ...classifyAgentNetSharingError(result.reason),
    });
  }
  authority.providerListHealth.set(legacyKey, health);
  const requestedBudget = remainingAuthorityGraceMs(health.confirmed, requested);
  const remaining = Math.min(remainingAuthorityGraceMs(health.confirmed), requestedBudget);
  const legacyUsable = remaining > 0;
  const unconfirmedCommit = (health.invalidatedRevision ?? 0) > (health.evidenceRevision ?? 0);
  const legacyFailed = Boolean(health.failed || unconfirmedCommit);
  const legacyConfirmed = legacyUsable && !legacyFailed;
  const authorityCurrent = (sourceKey?: string) => {
    try { assertListScope(); } catch { return false; }
    if (providerAuthority !== authority) return false;
    if (sourceKey !== undefined && sourceKey !== legacyKey) return false;
    return authority.providerListHealth.get(legacyKey) === health;
  };
  const refused = new Set<string>(unavailableAgentNetIds);
  if (!legacyUsable) {
    unavailableSources.add(legacyKey);
    for (const item of authority.lists.get(legacyKey) ?? []) refused.add((item as { shareId: string }).shareId);
  }
  publishProviderShareAuthorityObservation({
    received,
    shareIds: refused,
    unavailableSources,
    incomplete: true,
    isCurrent: authorityCurrent,
    ...(received && result.status === 'rejected' && legacyUsable
      ? { retainedShareIds: new Set(previous.map(item => (item as { shareId: string }).shareId)) }
      : {}),
  });
  if (result.status === 'fulfilled') {
    const snapshot = {
      sourceKey: legacyKey,
      confirmedAt: health.confirmed,
      previousShareIds: new Set(previous.map(item => (item as { shareId: string }).shareId)),
    };
    publishProviderShareAuthorityObservation({
      received,
      shareIds: new Set(),
      incomplete: true,
      isCurrent: authorityCurrent,
      ...(received
        ? { receivedList: { ...snapshot, shares: result.value as ProviderShareReceived[] } }
        : { owned: { ...snapshot, shares: result.value as ProviderShareOwned[] } }),
    });
  }
  if (result.status === 'rejected' && !authority.lists.has(legacyKey)) {
    throw new ProviderShareListUnavailableError([...refused], authorityCurrent, 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
  }
  const rows = new Map<string, unknown>();
  const rowSources = new Map<string, string>();
  const unavailable = new Set<string>(unavailableAgentNetIds);
  const retained = new Set<string>();
  const shareBudgets: { shareId: string; remainingMs: number }[] = [];
  const items = authority.lists.get(legacyKey) ?? [];
  for (const item of items) {
    const row = item as { shareId: string };
    if (rows.has(row.shareId) || rows.size >= 10_000) {
      const ids = new Set([...rows.keys(), ...items.map(value => (value as { shareId: string }).shareId), ...unavailableAgentNetIds]);
      publishProviderShareAuthorityObservation({ received, shareIds: ids, unavailableSources, incomplete: true, isCurrent: authorityCurrent });
      throw new ProviderShareListUnavailableError([...ids], authorityCurrent);
    }
    rows.set(row.shareId, item);
    rowSources.set(row.shareId, legacyKey);
    shareBudgets.push({ shareId: row.shareId, remainingMs: legacyUsable ? requestedBudget : 0 });
    if (legacyFailed) retained.add(row.shareId);
    if (!legacyUsable) unavailable.add(row.shareId);
  }
  assertListScope();
  let retryAfterMs = 60_000;
  if (!health.failed && unconfirmedCommit) retryAfterMs = Math.min(retryAfterMs, 5_000);
  if (health.failed) retryAfterMs = Math.min(retryAfterMs, 5_000 * 2 ** Math.min(4, Math.max(0, health.failures - 1)));
  const rawInvitations = received && legacyUsable
    ? (items as { invitations?: readonly { shareId: string; memberId: string }[] }).invitations
    : undefined;
  const invitations = received && legacyUsable
    ? (rawInvitations ?? []).filter(inv => !rows.has(inv.shareId))
    : undefined;
  return {
    shares: [...rows.values()],
    ...(invitations !== undefined ? { invitations } : {}),
    unavailableShareIds: [...unavailable],
    shareBudgets,
    authorityCurrent,
    authoritySource: (shareId: string) => rowSources.get(shareId),
    authorityConfirmed: (sourceKey: string) => sourceKey === legacyKey && legacyConfirmed,
    authorityIncomplete: true,
    retainedShareIds: [...retained],
    retryAfterMs,
  };
}

export function takePendingAgentNetProviderShareDiscovery(): boolean {
  const state = session;
  if (!state?.pendingProviderDiscoveryScope) return false;
  try { state.guard(); } catch { return false; }
  const pending = state.pendingProviderDiscoveryScope;
  state.pendingProviderDiscoveryScope = undefined;
  return pending === JSON.stringify([agentNetSelectionKey(), getClientEndpoint('deviceLinkApiBaseUrl')]);
}

function providerListOrigins(state: Session, received: boolean, selected: AgentNetSharingRoute | null,
  known = state.vault.routes.filter(r => r.kind === 'provider-share')): Map<string, AgentNetSharingRoute> {
  const origins = new Map<string, AgentNetSharingRoute>();
  for (const route of [...(selected ? [selected] : []), ...known, ...(state.vault.services ?? []).map(r => ({ ...r, kind: 'provider-share' as const }))]) {
    if (isRemovedPrivateHostRoute(route)) continue;
    if (received || !route.memberId && hostClient(route)) origins.set(listIdentityKey(route), route);
  }
  return origins;
}
function providerShareSource(route: AgentNetSharingRoute | null): string {
  if (!route) return JSON.stringify(['legacy', getActiveAuthRealm()]);
  return JSON.stringify([route.v, route.networkId, route.rootPublicKey, ...(route.networkId.startsWith('private:') ? [] : [route.region])]);
}
export function ownedProviderShareSource(shareId: string): string {
  return providerShareSource(agentNetSharingRoute('provider-share', shareId));
}
export function newProviderShareSource(): string {
  return providerShareSource(selectAgentNetSharingRoute('provider-share', false)?.route ?? null);
}
export function legacyProviderShareSource(): string {
  return providerShareSource(null);
}
function reachableProviderShareLists(): { source: string; key: string }[] {
  const selected = selectAgentNetSharingRoute('provider-share', false)?.route ?? null;
  const routes = [...providerListOrigins(owner(), false, selected).values(), ...(agentNetAllowsLegacy() ? [null] : [])];
  return routes.map(route => ({ source: providerShareSource(route), key: providerListKey(false, route) }));
}
export function reachableProviderShareSources(): string[] {
  return [...new Set(reachableProviderShareLists().map(list => list.source))];
}
export function providerShareSourceConfirmed(source: string, confirmed: (listKey: string) => boolean): boolean {
  const lists = reachableProviderShareLists().filter(list => list.source === source);
  return lists.length > 0 && lists.every(list => confirmed(list.key));
}
function poolPinPayload(shareId: string, memberId: string,
  source: Pick<PoolTarget, 'networkId' | 'rootPublicKey' | 'hostDeviceId'>, providerId: string) {
  return JSON.stringify(['cindy-agent-net/pool-route/1', shareId, memberId, source.networkId,
    source.rootPublicKey, source.hostDeviceId, providerId]);
}

export function signAgentNetPoolRoute(route: AgentNetSharingRoute, memberId: string,
  source: AgentNetSharingRoute, providerId: string) {
  const api = hostClient(route);
  if (!api || api.delegation || route.hostDeviceId !== api.identity.deviceId || !source.memberId
    || route.server !== source.server || route.v !== 2 || source.v !== 2) throw new Error('INVALID_AGENT_NET_POOL_HOST');
  return { certificate: api.certificate, signature: signature(api.identity.signingPrivateKey,
    poolPinPayload(route.resourceId, memberId, source, providerId)) };
}

const poolCandidates = new WeakMap<object, unknown>();

function projectPoolRoutes(state: Session, rows: Map<string, unknown>, confirmed: (id: string) => boolean, retained: ReadonlySet<string> = new Set()) {
  const next = new Map<string, PoolTarget>();
  const allVerified: Array<{ shareId: string; target: PoolTarget }> = [];
  for (const [id, value] of rows) {
    const share = value as ProviderShareReceived;
    if (!confirmed(id)) {
      const priors = retained.has(id) ? poolTargetsByShareId(id) : [];
      let selected: PoolTarget | undefined;
      for (const prior of priors) {
        if (share.status !== 'active' || !state.poolRoutes.has(prior.resourceId)
          || prior.memberId !== share.memberId || prior.shareHostDeviceId !== share.hostDeviceId
          || prior.shareProviderId !== share.providerId) continue;
        allVerified.push({ shareId: id, target: prior });
        selected ??= prior;
      }
      if (selected) {
        next.set(id, selected);
        if (!share.hostOnline) rows.set(id, { ...share, hostDeviceId: selected.hostDeviceId, providerId: selected.providerId, hostOnline: true, hostCapable: true });
      }
      continue;
    }
    const candidates = selectPoolTargets(share, poolCandidates.get(share));
    if (!candidates.length) continue;
    const original = agentNetSharingRoute('provider-share', id);
    if (!original || original.v !== 2 || original.retired || original.memberId !== share.memberId
      || !original.networkId.startsWith('account:') || original.hostDeviceId !== share.hostDeviceId) continue;
    let selected: PoolTarget | undefined;
    for (const candidate of candidates) {
      const { resourceId, memberId, hostDeviceId, networkId, rootPublicKey, providerId } = candidate;
      const certificate = candidate.pin?.certificate;
      if (!verifyCertificate(original.rootPublicKey, certificate) || certificate.networkId !== original.networkId
        || certificate.deviceId !== original.hostDeviceId || !verifySignature(certificate.signingKey,
          poolPinPayload(id, memberId, candidate, providerId), candidate.pin.signature)) continue;
      const prior = state.poolRoutes.get(resourceId);
      const route: AgentNetSharingRoute = { v: 2, server: original.server, region: original.region,
        kind: 'provider-share', resourceId, memberId, hostDeviceId, networkId, rootPublicKey,
        seed: prior?.seed ?? randomBytes(32).toString('base64url') };
      if (!routeValid(route) || prior && JSON.stringify(prior) !== JSON.stringify(route)) continue;
      state.poolRoutes.set(resourceId, route);
      installRoute(state, route);
      const target = { ...candidate, shareHostDeviceId: share.hostDeviceId, shareProviderId: share.providerId };
      allVerified.push({ shareId: id, target });
      selected ??= target;
    }
    if (!selected) continue;
    next.set(id, selected);
    if (!share.hostOnline) rows.set(id, { ...share, hostDeviceId: selected.hostDeviceId, providerId: selected.providerId, hostOnline: true, hostCapable: true });
  }
  const keep = new Set(allVerified.map(row => row.target.resourceId));
  for (const id of state.poolRoutes.keys()) {
    if (keep.has(id)) continue;
    state.poolRoutes.delete(id);
    dropConnection(state, keyOf('provider-share', id));
  }
  replacePoolTargets(next, allVerified);
}

export async function listAgentNetProviderShares(received: boolean, legacy: () => Promise<unknown>): Promise<unknown> {
  const requested = providerListTime(received);
  let state: Session;
  try {
    state = owner();
  } catch (error) {
    if (received && isAgentNetSharingVaultUnreadableError(error) && agentNetAllowsLegacy()) {
      return listLegacyProviderSharesWithoutVault(true, legacy, requested);
    }
    throw error;
  }
  const selectedInfo = selectAgentNetSharingRoute('provider-share', false);
  const selected = selectedInfo?.route ?? null;
  const nonPersistableOriginKey = selectedInfo && !selectedInfo.persistable ? listIdentityKey(selectedInfo.route) : null;
  clearNonPersistentProviderListCache(state, selected);
  const selection = agentNetSelectionKey(), endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const directoryScope = JSON.stringify([selection, endpoint]);
  const discoveryPending = received && !selected && isAgentNetActive();
  if (discoveryPending) state.pendingProviderDiscoveryScope = directoryScope;
  const assertListScope = () => {
    state.guard();
    if (session !== state || agentNetSelectionKey() !== selection || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint) {
      throw new Error('AGENT_NET_OWNER_CHANGED');
    }
  };
  await Promise.all([syncOrigins(state), received ? discoverMemberships(state) : undefined]);
  assertListScope();
  const known = state.vault.routes.filter(r => r.kind === 'provider-share');
  const requestedAdmissions = new Map(known.map(r => [keyOf('provider-share', r.resourceId), routeAdmission(state, r)]));
  const providerListSeq = received ? ++state.providerShareListSequence : 0;
  const origins = providerListOrigins(state, received, selected, known);
  const path = '/api/device-link/provider-shares' + (received ? '/received' : '');
  const sources = [...origins.values()].map(route => ({ route, key: providerListKey(received, route), departedMembers: new Set<string>(),
    work: (signal: AbortSignal) => business(state, route).request(path, { method: 'GET', signal }) }));
  if (agentNetAllowsLegacy()) sources.push({ route: undefined as unknown as AgentNetSharingRoute, key: providerListKey(received),
    departedMembers: new Set<string>(), work: () => legacy() });
  const expectedSourceKeys = () => {
    const expected = new Set([...state.lists].filter(([key, items]) => items.length > 0
      && (key.startsWith(path + '[') || key.startsWith(path + ':'))).map(([key]) => key));
    for (const route of state.vault.routes) if (route.kind === 'provider-share'
      && !isRemovedPrivateHostRoute(route)
      && (received || !route.memberId && !route.guest && route.hostDeviceId === getDeviceId())) {
      expected.add(providerListKey(received, route));
    }
    return expected;
  };
  if (!sources.length) {
    const unavailableSources = expectedSourceKeys(), ids = new Set<string>();
    for (const key of unavailableSources) for (const item of state.lists.get(key) ?? []) ids.add((item as { shareId: string }).shareId);
    for (const route of known) if (unavailableSources.has(providerListKey(received, route))) ids.add(route.resourceId);
    const authorityCurrent = () => { try { assertListScope(); return true; } catch { return false; } };
    publishProviderShareAuthorityObservation({ received, shareIds: ids, unavailableSources, unavailableAll: true, incomplete: true, isCurrent: authorityCurrent });
    throw new ProviderShareListUnavailableError([...ids], authorityCurrent, 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
  }
  const revisions = sources.map(source => {
    const health = state.providerListHealth.get(source.key) ?? { failures: 0, revision: 0 };
    health.revision++;
    state.providerListHealth.set(source.key, health);
    return health.revision;
  });
  for (const source of sources) state.providerListReads.add(source);
  const throttleOwner = directoryThrottleMembershipOf(state.key);
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12_000);
  const values: PromiseSettledResult<unknown>[] = new Array(sources.length); let cursor = 0;
  const completeSource = (i: number, input: PromiseSettledResult<unknown>) => {
    assertListScope();
    const source = sources[i] as (typeof sources)[number] & ProviderListRead;
    const currentHealth = state.providerListHealth.get(source.key);
    if (source.forgotten || !currentHealth) {
      values[i] = { status: 'rejected', reason: new Error('AGENT_NET_PROVIDER_LIST_FORGOTTEN') };
      return;
    }
    if (revisions[i] < (currentHealth.evidenceRevision ?? 0)) {
      values[i] = { status: 'rejected', reason: new Error('AGENT_NET_PROVIDER_LIST_SUPERSEDED') };
      return;
    }
    const previous = state.lists.get(source.key) ?? [];
    let result = input;
    if (result.status === 'fulfilled') try {
      const originsByShare = new Map<string, string>();
      for (const [key, items] of state.lists) if (key.startsWith(path + '[') || key.startsWith(path + ':')) {
        if (!source.route && key !== source.key && key.startsWith(path + ':legacy:')) continue;
        for (const item of items) originsByShare.set((item as { shareId: string }).shareId, key);
      }
      let listed = result.value as unknown[];
      if (!received) for (const change of (source as ProviderListRead).memberChanges ?? []) {
        listed = (listed as ProviderShareOwned[]).map(share => !matchesProviderShareMember(share, change.member) ? share : ({ ...share,
          members: share.members.flatMap(member => member.memberId !== change.member.memberId || member.joinedAt !== change.member.joinedAt
            ? [member] : change.status === 'removed' ? [] : [{ ...member, status: change.status }]),
        }));
      }
      const rawInvitations = received
        ? (listed as { invitations?: readonly { shareId: string; memberId: string }[] }).invitations
        : undefined;
      const items = source.departedMembers.size
        ? listed.filter(row => !source.departedMembers.has((row as { memberId?: string })?.memberId ?? '')) : listed;
      if (received && rawInvitations !== undefined) {
        const filteredInvitations = source.departedMembers.size
          ? rawInvitations.filter(inv => !source.departedMembers.has(inv.memberId))
          : rawInvitations;
        if (items !== listed || filteredInvitations !== rawInvitations) {
          Object.defineProperty(items, 'invitations', { value: filteredInvitations, enumerable: false });
        }
      }
      const ids = new Set<string>();
      for (const item of items) {
        const row = item as { shareId: string; hostDeviceId: string; memberId?: string; status?: string;
          hostDeviceOnline?: boolean; hostOnline?: boolean;
          members?: { memberId: string }[]; requests?: { requestId: string; linkId?: string }[]; links?: { linkId?: string }[] };
        if (ids.has(row.shareId) || originsByShare.has(row.shareId) && originsByShare.get(row.shareId) !== source.key) {
          throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        }
        ids.add(row.shareId);
        if (!source.route) continue;
        const canPersistSource = nonPersistableOriginKey === null || listIdentityKey(source.route) !== nonPersistableOriginKey;
        let route = known.find(r => r.resourceId === row.shareId);
        let previousGuestStatus: string | undefined;
        if (!received && row.hostDeviceId === getDeviceId()) {
          if (canPersistSource) {
            rememberAgentNetSharingHost('provider-share', row.shareId, resourceRoute(source.route, 'provider-share', row.shareId, row.hostDeviceId));
            route = agentNetSharingRoute('provider-share', row.shareId)!;
          } else {
            route = rememberEphemeralRoute(state, resourceRoute(source.route, 'provider-share', row.shareId, row.hostDeviceId));
          }
        } else if (received && row.memberId) {
          const shareKey = keyOf('provider-share', row.shareId);
          previousGuestStatus = state.guestStatus.get(shareKey);
          if (typeof row.status === 'string') state.guestStatus.set(shareKey, row.status);
          if (canPersistSource) {
            route = rememberAgentNetSharingGuest(resourceRoute(source.route, 'provider-share', row.shareId, row.hostDeviceId), row.memberId);
          }
        }
        if (route) rememberAgentNetSharingAliases(route, { members: row.memberId ? [row.memberId] : row.members?.map(m => m.memberId) ?? [],
          requests: row.requests?.map(r => r.requestId) ?? route.aliases?.requests ?? [],
          invitations: [...new Set([
            ...(route.aliases?.invitations ?? []),
            ...(row.requests?.flatMap(r => r.linkId ? [r.linkId] : []) ?? []),
            ...(row.links?.flatMap(l => l.linkId ? [l.linkId] : []) ?? []),
          ])] });
        if (received && row.memberId) {
          const shareKey = keyOf('provider-share', row.shareId);
          const reportedOnline = row.hostDeviceOnline ?? row.hostOnline;
          const wasOnline = state.hostOnline.get(shareKey);
          const prevStatus = previousGuestStatus;
          if (typeof reportedOnline === 'boolean') state.hostOnline.set(shareKey, reportedOnline);
          if (typeof row.status === 'string') state.guestStatus.set(shareKey, row.status);
          if (row.status === 'active') {
            const currentRoute = agentNetSharingRoute('provider-share', row.shareId);
            if (currentRoute) {
              const statusChanged = prevStatus !== undefined && prevStatus !== 'active';
              const hostCameOnline = wasOnline === false && reportedOnline === true;
              const signature = JSON.stringify([currentRoute.memberId ?? null, row.status, currentRoute.hostDeviceId]);
              reconcileParkedProviderShare(state, currentRoute, signature, statusChanged, hostCameOnline, providerListSeq);
            }
          }
        }
      }
      if (received && source.route) {
        for (const route of known) {
          if (!route.memberId || listIdentityKey(route) !== listIdentityKey(source.route) || ids.has(route.resourceId)) continue;
          const shareKey = keyOf('provider-share', route.resourceId);
          const latest = agentNetSharingRoute('provider-share', route.resourceId);
          if (!latest || latest.retired || routeAdmission(state, latest) !== requestedAdmissions.get(shareKey)) continue;
          retireAgentNetSharingGuest('provider-share', route.resourceId);
        }
      }
      if (!received && source.route && nonPersistableOriginKey !== null && listIdentityKey(source.route) === nonPersistableOriginKey) {
        for (const [ephemeralKey, ephemeralRoute] of [...state.ephemeralRoutes]) {
          if (ephemeralRoute.kind === 'provider-share'
            && ephemeralRoute.hostDeviceId === getDeviceId()
            && listIdentityKey(ephemeralRoute) === nonPersistableOriginKey
            && !ids.has(ephemeralRoute.resourceId)) {
            state.ephemeralRoutes.delete(ephemeralKey);
          }
        }
      }
      if (!received && source.route && source.route.v === 2 && source.route.networkId.startsWith('account:')) {
        state.verifiedNativeAccountLists.delete(originKey(source.route));
      }
      result = { status: 'fulfilled', value: items };
    } catch (reason) {
      assertListScope();
      result = { status: 'rejected', reason };
    }
    values[i] = result;
    const health = { ...currentHealth };
    if (result.status === 'fulfilled') {
      health.directoryScope = directoryScope;
      health.confirmed = { ...requested }; health.failed = undefined; health.failures = 0;
      health.evidenceRevision = revisions[i];
    } else {
      health.failed ??= requested; health.failures++;
      health.confirmed = providerListConfirmationAfterFailure(health.confirmed, result.reason);
      if (!isTransientProviderListFailure(result.reason)) health.evidenceRevision = revisions[i];
      providerListLog.warn('provider share authority read failed', {
        source: source.route ? 'agent-net' : 'device-link', received,
        failureDurationMs: Math.max(0, Date.now() - health.failed.wall, performance.now() - health.failed.mono),
        retainedSnapshot: remainingAuthorityGraceMs(health.confirmed) > 0,
        ...classifyAgentNetSharingError(result.reason),
      });
    }
    state.providerListHealth.set(source.key, health);
    if (result.status === 'fulfilled') state.lists.set(source.key, result.value as unknown[]);
    if (received && health.confirmed && result.status === 'rejected' && isTransientProviderListFailure(result.reason)) state.unavailableProviderOrigins.add(source.key);
    else state.unavailableProviderOrigins.delete(source.key);
    const remaining = remainingAuthorityGraceMs(health.confirmed);
    const ids = new Set<string>();
    if (!remaining) {
      for (const item of state.lists.get(source.key) ?? []) ids.add((item as { shareId: string }).shareId);
      if (source.route) for (const route of known) if (listIdentityKey(route) === listIdentityKey(source.route)) ids.add(route.resourceId);
    }
    const isCurrent = () => {
      try { assertListScope(); } catch { return false; }
      return state.providerListHealth.get(source.key) === health;
    };
    publishProviderShareAuthorityObservation({ received, shareIds: ids,
      unavailableSources: remaining ? new Set() : new Set([source.key]),
      incomplete: result.status === 'rejected' || !remaining, isCurrent,
      ...(received && result.status === 'rejected' && remaining ? {
        retainedShareIds: new Set(previous.map(item => (item as { shareId: string }).shareId)),
      } : {}) });
    if (result.status === 'fulfilled') {
      const snapshot = { sourceKey: source.key, confirmedAt: health.confirmed, previousShareIds: new Set([
        ...previous.map(item => (item as { shareId: string }).shareId),
        ...known.filter(route => source.route && listIdentityKey(route) === listIdentityKey(source.route)).map(route => route.resourceId),
      ]) };
      publishProviderShareAuthorityObservation({ received, shareIds: new Set(), incomplete: !remaining, isCurrent,
        ...(received ? { receivedList: { ...snapshot, shares: result.value as ProviderShareReceived[],
          previouslyListedShareIds: currentHealth.directoryScope === directoryScope
            ? new Set(previous.map(item => (item as ProviderShareReceived).shareId)) : undefined,
          previousConfirmation: currentHealth.directoryScope === directoryScope && !currentHealth.failed
            && (currentHealth.invalidatedRevision ?? 0) <= (currentHealth.evidenceRevision ?? 0) ? currentHealth.confirmed : undefined } }
          : { owned: { ...snapshot, shares: result.value as ProviderShareOwned[] } }),
      });
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(4, sources.length) }, async () => {
      for (;;) {
        const i = cursor++; if (i >= sources.length) break;
        const source = sources[i];
        const deadline = directoryRetryDeadline(throttleOwner, source.key);
        if (deadline) {
          completeSource(i, { status: 'rejected', reason: { status: 429 } });
          continue;
        }
        try {
          assertListScope();
          if (controller.signal.aborted) throw new Error('AGENT_NET_DIRECTORY_DEADLINE');
          const value = await source.work(controller.signal);
          const parser = createProviderShareApi({ captureScope: () => ({ isCurrent: () => { assertListScope(); return true; } }),
            request: async () => value });
          const rows = received ? await parser.listReceived() : await parser.listOwned();
          if (received && source.route?.v === 2 && source.route.networkId.startsWith('account:')) {
            const raw = (value as { shares?: { shareId: string; memberId: string; poolRoutes?: unknown }[] }).shares;
            if (Array.isArray(raw)) rows.forEach((row, index) => {
              const item = raw[index];
              if (item?.shareId === row.shareId && 'memberId' in row && item.memberId === row.memberId)
                poolCandidates.set(row, item.poolRoutes);
            });
          }
          completeSource(i, { status: 'fulfilled', value: rows });
        } catch (reason) {
          const failure = reason as { status?: number; statusCode?: number; code?: string; retryAt?: number } | null | undefined;
          const status = failure?.statusCode ?? failure?.status;
          if (status !== 401 && status !== 403 && (status === 429 || failure?.code === 'RATE_LIMITED')) {
            assertListScope();
            const retryAt = failure?.retryAt;
            recordDirectoryRetryDeadline(throttleOwner, source.key,
              typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000);
          }
          completeSource(i, { status: 'rejected', reason });
        }
      }
    }));
  } finally {
    clearTimeout(timer); controller.abort();
    for (const source of sources) state.providerListReads.delete(source);
  }
  assertListScope();
  const activeEntries = sources
    .map((source, i) => ({ source: source as (typeof sources)[number] & ProviderListRead, i }))
    .filter(({ source }) => !source.forgotten && state.providerListHealth.has(source.key));
  const activeSources = activeEntries.map(({ source }) => source);
  for (const { source, i } of activeEntries) {
    const health = state.providerListHealth.get(source.key)!;
    if (revisions[i] < (health.evidenceRevision ?? 0)) {
      values[i] = { status: 'rejected', reason: new Error('AGENT_NET_PROVIDER_LIST_SUPERSEDED') };
    }
  }

  const retained = new Set<string>(), usable = new Set<string>();
  const sourceBudgets = new Map<string, number>(), failedSources = new Set<string>();
  const nextHealth = new Map<string, ProviderListHealth>();
  let retryAfterMs = 60_000;
  for (const source of activeSources) {
    const key = source.key, health = state.providerListHealth.get(key)!;
    const requestedBudget = remainingAuthorityGraceMs(health.confirmed, requested);
    const remaining = Math.min(remainingAuthorityGraceMs(health.confirmed), requestedBudget);
    if (remaining > 0) usable.add(key);
    const unconfirmedCommit = (health.invalidatedRevision ?? 0) > (health.evidenceRevision ?? 0);
    if (health.failed || unconfirmedCommit) {
      failedSources.add(key);
      if (!health.failed && unconfirmedCommit) retryAfterMs = Math.min(retryAfterMs, 5_000);
      if (health.failed) retryAfterMs = Math.min(retryAfterMs, 5_000 * 2 ** Math.min(4, Math.max(0, health.failures - 1)));
    }
    sourceBudgets.set(key, remaining > 0 ? requestedBudget : 0);
    nextHealth.set(key, health);
  }
  const expectedSources = expectedSourceKeys();
  const authorityCurrent = (sourceKey?: string) => {
    try { assertListScope(); } catch { return false; }
    if (sourceKey !== undefined) {
      const health = nextHealth.get(sourceKey);
      return health !== undefined && state.providerListHealth.get(sourceKey) === health;
    }
    const currentSources = expectedSourceKeys();
    return currentSources.size === expectedSources.size && [...currentSources].every(key => expectedSources.has(key))
      && [...nextHealth].every(([key, health]) => state.providerListHealth.get(key) === health);
  };
  const unavailableSources = new Set(activeSources.filter(source => !usable.has(source.key)).map(source => source.key));
  const queriedSources = new Set(activeSources.map(source => source.key));
  for (const key of queriedSources) state.unqueriedFailures.delete(key);
  for (const key of [...state.unqueriedFailures.keys()]) {
    if ((key.startsWith(path + '[') || key.startsWith(path + ':')) && !expectedSources.has(key)) {
      state.unqueriedFailures.delete(key);
    }
  }
  for (const key of expectedSources) if (!queriedSources.has(key)) {
    unavailableSources.add(key);
    const failures = (state.unqueriedFailures.get(key) ?? 0) + 1;
    state.unqueriedFailures.set(key, failures);
    retryAfterMs = Math.min(retryAfterMs, 5_000 * 2 ** Math.min(4, failures - 1));
  }
  const confirmedSources = new Set(activeSources.filter(source => usable.has(source.key) && !failedSources.has(source.key)).map(source => source.key));
  const hasUnavailableSources = failedSources.size > 0 || unavailableSources.size > 0;
  const authorityIncomplete = discoveryPending || hasUnavailableSources;
  const publishUnavailable = (shareIds: ReadonlySet<string>) => publishProviderShareAuthorityObservation({ received, shareIds,
    incomplete: authorityIncomplete, unavailableSources,
    isCurrent: authorityCurrent });
  const refused = new Set<string>();
  for (const source of activeSources) if (!usable.has(source.key)) {
    for (const item of state.lists.get(source.key) ?? []) refused.add((item as { shareId: string }).shareId);
    if (source.route) for (const route of known) if (listIdentityKey(route) === listIdentityKey(source.route)) refused.add(route.resourceId);
  }
  publishUnavailable(refused);
  if (activeEntries.every(({ i }) => values[i].status === 'rejected') && !activeSources.some(s => state.lists.has(s.key))) {
    throw new ProviderShareListUnavailableError([...refused], authorityCurrent, 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
  }
  const rows = new Map<string, unknown>(), unavailable = new Set<string>();
  const rowSources = new Map<string, string>();
  const shareBudgets: { shareId: string; remainingMs: number }[] = [];
  const invitationsByMember = new Map<string, { shareId: string; memberId: string }>();
  for (const source of activeSources) {
    const items = state.lists.get(source.key) ?? [];
    if (!usable.has(source.key) && source.route) for (const route of known) {
      if (listIdentityKey(route) === listIdentityKey(source.route)) unavailable.add(route.resourceId);
    }
    for (const item of items) {
      const row = item as { shareId: string };
      if (rows.has(row.shareId) || rows.size >= 10_000) {
        const ids = new Set([...rows.keys(), ...activeSources.flatMap(s =>
          (state.lists.get(s.key) ?? []).map(value => (value as { shareId: string }).shareId))]);
        publishUnavailable(ids);
        throw new ProviderShareListUnavailableError([...ids], authorityCurrent);
      }
      rows.set(row.shareId, item);
      rowSources.set(row.shareId, source.key);
      shareBudgets.push({ shareId: row.shareId, remainingMs: sourceBudgets.get(source.key) ?? 0 });
      if (failedSources.has(source.key)) retained.add(row.shareId);
      if (!usable.has(source.key)) unavailable.add(row.shareId);
    }
    if (received && usable.has(source.key)) {
      const sourceInvitations = (items as { invitations?: readonly { shareId: string; memberId: string }[] }).invitations;
      if (sourceInvitations) {
        for (const invitation of sourceInvitations) {
          if (!invitationsByMember.has(invitation.memberId)) {
            invitationsByMember.set(invitation.memberId, invitation);
          }
        }
      }
    }
  }
  const invitationsAuthoritative = received
    && activeSources.some(source => usable.has(source.key))
    && activeSources.every(source => usable.has(source.key) || (
      Boolean(source.route)
      && !((state.lists.get(source.key) as { invitations?: readonly unknown[] } | undefined)?.invitations?.length)
    ));
  const mergedInvitations = invitationsAuthoritative
    ? [...invitationsByMember.values()].filter(inv => !rows.has(inv.shareId))
    : undefined;
  assertListScope();
  if (received) projectPoolRoutes(state, rows, id => !unavailable.has(id) && !retained.has(id), retained);
  return { shares: [...rows.values()], ...(mergedInvitations !== undefined ? { invitations: mergedInvitations } : {}), unavailableShareIds: [...unavailable], shareBudgets,
    authorityCurrent,
    authoritySource: (shareId: string) => rowSources.get(shareId),
    authorityConfirmed: (sourceKey: string) => confirmedSources.has(sourceKey),
    ...(authorityIncomplete ? { authorityIncomplete: true, retainedShareIds: [...retained] } : {}),
    ...(hasUnavailableSources ? { retryAfterMs } : {}) };
}
export async function joinAgentNetSharedTask(input: string, displayName: string): Promise<Awaited<ReturnType<SharedTaskApi['join']>> | null> {
  const parsed = parseAgentNetSharingInvitation(input, 'shared-task'); if (!parsed) return null;
  const state = owner(), { invitation, ...receipt } = parsed.receipt;
  const route: AgentNetSharingRoute = { ...receipt, server: parsed.server, guest: true };
  const pinned = state.vault.routes.find(r => r.kind === route.kind && r.resourceId === route.resourceId);
  if (pinned && (pinned.v !== route.v || pinned.server !== route.server || pinned.networkId !== route.networkId || pinned.rootPublicKey !== route.rootPublicKey
    || pinned.hostDeviceId !== route.hostDeviceId || pinned.region !== route.region)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
  assertPrivateGuest(route);
  const value = await business(state, route).request<Awaited<ReturnType<SharedTaskApi['join']>>>(
    '/api/device-link/shared-tasks/join', { method: 'POST', body: { invitation, displayName } });
  state.guard();
  if (value.sharedTaskId !== route.resourceId || value.status !== 'joined' || typeof value.created !== 'boolean'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.memberId)) throw new Error('INVALID_AGENT_NET_SHARING_ADMISSION');
  const old = state.vault.routes.find(r => r.kind === route.kind && r.resourceId === route.resourceId);
  remember(state, { ...route, retired: false, memberId: value.memberId, seed: old?.memberId === value.memberId && !old.retired ? old.seed : randomBytes(32).toString('base64url') }, true, true);
  return value;
}
export async function listAgentNetSharedTasks(legacy: () => Promise<unknown>): Promise<unknown | null> {
  const selectedInfo = selectAgentNetSharingRoute('shared-task', false);
  const selected = selectedInfo?.route ?? null;
  const nonPersistableOriginKey = selectedInfo && !selectedInfo.persistable ? listIdentityKey(selectedInfo.route) : null;
  const state = owner(); await syncOrigins(state);
  const db = getCurrentDbClientSnapshot();
  const journal = db ? await createSharedTaskJournal(db.client).latest() : [];
  state.guard();
  const known = state.vault.routes.filter(r => r.kind === 'shared-task');
  const ephemeralKnown: AgentNetSharingRoute[] = [];
  for (const key of [...state.ephemeralRoutes.keys()]) {
    const route = activeEphemeralRoute(state, key);
    if (route && route.kind === 'shared-task') ephemeralKnown.push(route);
  }
  const allKnown = [...known, ...ephemeralKnown];
  if (!selected && allKnown.length === 0 && !state.vault.services?.length) return null;
  const services = new Map<string, AgentNetSharingRoute>();
  for (const route of [...(selected ? [selected] : []), ...allKnown, ...(state.vault.services ?? []).map(r => ({ ...r, kind: 'shared-task' as const }))]) {
    if (isRemovedPrivateHostRoute(route)) continue;
    services.set(listIdentityKey(route), route);
  }
  const knownIds = new Set(allKnown.map(r => r.resourceId));
  const rememberedEphemeralIds = (originKey: string): string[] =>
    [...(state.ephemeralSharedTaskIds.get(originKey) ?? [])].filter(id => !knownIds.has(id));
  const activeEphemeralIds = new Set<string>();
  for (const originKey of services.keys()) {
    for (const id of rememberedEphemeralIds(originKey)) activeEphemeralIds.add(id);
  }
  const oldIds = journal
    .filter(item => !knownIds.has(item.sharedTaskId) && !activeEphemeralIds.has(item.sharedTaskId))
    .map(item => item.sharedTaskId);
  const requestedAdmissions = new Map(known.map(r => [keyOf('shared-task', r.resourceId), routeAdmission(state, r)]));
  const listSeq = ++state.sharedTaskListSequence;
  const sources: Array<{ route?: AgentNetSharingRoute; ids: string[]; work(signal: AbortSignal): Promise<unknown> }> = [...services.values()].map(route => {
    const originKey = listIdentityKey(route);
    return {
      route,
      ids: [...new Set([
        ...allKnown.filter(r => listIdentityKey(r) === originKey).map(r => r.resourceId),
        ...rememberedEphemeralIds(originKey),
      ])],
      work: signal => business(state, route).request('/api/device-link/shared-tasks', { method: 'GET', signal }),
    };
  });
  if (agentNetAllowsLegacy()) sources.push({ ids: oldIds, work: () => legacy() });
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12_000);
  const values: PromiseSettledResult<unknown>[] = new Array(sources.length); let cursor = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(4, sources.length) }, async () => {
      for (;;) {
        const i = cursor++; if (i >= sources.length) break;
        try { state.guard(); if (controller.signal.aborted) throw new Error('AGENT_NET_DIRECTORY_DEADLINE');
          values[i] = { status: 'fulfilled', value: await sources[i].work(controller.signal) }; }
        catch (reason) { values[i] = { status: 'rejected', reason }; }
      }
    }));
  } finally { clearTimeout(timer); controller.abort(); }
  state.guard();
  if (values.every(value => value.status === 'rejected')) throw new Error('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
  const items = new Map<string, unknown>(), unavailable = new Set(agentNetAllowsLegacy() ? [] : oldIds);
  const privateRows = new Map<string, { route: AgentNetSharingRoute; subject: unknown; device: unknown; owned: boolean }>();
  const retainedRows = new Map<string, unknown>();
  const pendingGuestPeers = new Set<string>();
  let incomplete = values.some(value => value.status === 'rejected');
  let nonPersistableOriginIncomplete = false;
  for (let i = 0; i < values.length; i++) {
    const value = values[i], source = sources[i];
    if (value.status === 'rejected') {
      for (const id of source.ids) unavailable.add(id);
      if (source.route) {
        if (nonPersistableOriginKey !== null && listIdentityKey(source.route) === nonPersistableOriginKey) {
          nonPersistableOriginIncomplete = true;
        }
        for (const route of known) {
          if (route.retired || listIdentityKey(route) !== listIdentityKey(source.route)) continue;
          const taskKey = keyOf('shared-task', route.resourceId);
          const latest = agentNetSharingRoute('shared-task', route.resourceId);
          if (!latest || latest.retired || routeAdmission(state, latest) !== requestedAdmissions.get(taskKey)) continue;
          const retained = latest.memberId ? state.listedGuestTasks.get(route.resourceId) : undefined;
          if (retained !== undefined) retainedRows.set(route.resourceId, retained);
          else if (latest.memberId) pendingGuestPeers.add(sharedTaskHostPeer(route.resourceId, latest.hostDeviceId));
        }
      }
      continue;
    }
    const page = value.value as { sharedTasks?: unknown; unavailableSharedTaskIds?: unknown; authorityIncomplete?: unknown } | null;
    const rows = page?.sharedTasks;
    if (!Array.isArray(rows) || rows.length > 10_000) throw new Error('INVALID_AGENT_NET_SHARED_TASK_LIST');
    const pageUnavailable = page?.unavailableSharedTaskIds;
    if (pageUnavailable !== undefined && (!Array.isArray(pageUnavailable) || pageUnavailable.length > 10_000
      || pageUnavailable.some(id => typeof id !== 'string'))) throw new Error('INVALID_AGENT_NET_SHARED_TASK_LIST');
    const unavailableHere = new Set<string>(pageUnavailable ?? []);
    for (const id of unavailableHere) unavailable.add(id);
    const pageIncomplete = page?.authorityIncomplete === true;
    incomplete ||= pageIncomplete;
    const origin = source.route;
    const member = origin?.v === 3 ? hostClient(origin) : null;
    const subject = origin?.v === 3 ? member?.certificate.subject ?? privateSubject(state, origin)
      : origin ? agentNetSharingSubject(getCurrentUserId()!, getActiveAuthRealm(), origin.region) : getCurrentUserId();
    const originRows = new Map<string, unknown>();
    for (const item of rows) {
      const row = item as { sharedTaskId?: unknown; hostDeviceId?: unknown; ownerAccountId?: unknown };
      if (typeof row?.sharedTaskId !== 'string') throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      originRows.set(row.sharedTaskId, item);
      const owned = !!member && row.ownerAccountId === member.certificate.subject;
      if (items.has(row.sharedTaskId)) {
        const previous = privateRows.get(row.sharedTaskId);
        if (!previous || origin?.v !== 3 || previous.owned === owned || previous.route.networkId !== origin.networkId
          || previous.route.rootPublicKey !== origin.rootPublicKey || previous.subject !== row.ownerAccountId
          || previous.device !== row.hostDeviceId) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        if (!owned) continue;
      }
      items.set(row.sharedTaskId, owned ? { ...row, ownerAccountId: getCurrentUserId() } : item);
      if (origin?.v === 3) privateRows.set(row.sharedTaskId, { route: origin, subject: row.ownerAccountId, device: row.hostDeviceId, owned });
      const persistableOrigin = origin && (nonPersistableOriginKey === null || listIdentityKey(origin) !== nonPersistableOriginKey) ? origin : null;
      if (origin && row.ownerAccountId === subject && row.hostDeviceId === getDeviceId()) {
        if (persistableOrigin) {
          remember(state, resourceRoute(persistableOrigin, 'shared-task', row.sharedTaskId, row.hostDeviceId));
        } else {
          rememberEphemeralRoute(state, resourceRoute(origin, 'shared-task', row.sharedTaskId, row.hostDeviceId));
        }
      } else if (persistableOrigin && row.ownerAccountId !== subject && typeof row.hostDeviceId === 'string' && !known.some(r => r.resourceId === row.sharedTaskId && !r.retired)) {
        const route = resourceRoute(persistableOrigin, 'shared-task', row.sharedTaskId, row.hostDeviceId);
        rememberAgentNetSharingGuest(route);
        try {
          const detail = await business(state, route).request<{ status: string; guests: { accountId: string; memberId: string }[] }>(
            '/api/device-link/shared-tasks/' + encodeURIComponent(row.sharedTaskId), { method: 'GET', signal: AbortSignal.timeout(3000) });
          const subject = route.v === 3 ? privateSubject(state, route) : agentNetSharingSubject(getCurrentUserId()!, getActiveAuthRealm(), route.region);
          const member = detail.status === 'active' && detail.guests?.find(g => g.accountId === subject);
          if (member && typeof member.memberId === 'string') {
            rememberAgentNetSharingGuest(route, member.memberId);
            state.listedGuestTasks.set(row.sharedTaskId, item);
          }
        } catch { unavailable.add(row.sharedTaskId); }
      }
    }
    if (origin) {
      const originIdentityKey = listIdentityKey(origin);
      if (pageIncomplete) {
        if (nonPersistableOriginKey !== null && originIdentityKey === nonPersistableOriginKey) {
          nonPersistableOriginIncomplete = true;
        }
        for (const route of ephemeralKnown) {
          if (listIdentityKey(route) === originIdentityKey && !originRows.has(route.resourceId)) {
            unavailable.add(route.resourceId);
          }
        }
        for (const id of rememberedEphemeralIds(originIdentityKey)) {
          if (!originRows.has(id)) unavailable.add(id);
        }
      } else {
        const rememberedIds = state.ephemeralSharedTaskIds.get(originIdentityKey);
        if (rememberedIds) {
          for (const id of [...rememberedIds]) {
            if (!originRows.has(id) && !unavailableHere.has(id)) rememberedIds.delete(id);
          }
          if (rememberedIds.size === 0) state.ephemeralSharedTaskIds.delete(originIdentityKey);
        }
        if (nonPersistableOriginKey !== null && originIdentityKey === nonPersistableOriginKey) {
          for (const [ephemeralKey, ephemeralRoute] of [...state.ephemeralRoutes]) {
            if (ephemeralRoute.kind === 'shared-task'
              && listIdentityKey(ephemeralRoute) === nonPersistableOriginKey
              && !originRows.has(ephemeralRoute.resourceId)
              && !unavailableHere.has(ephemeralRoute.resourceId)) {
              state.ephemeralRoutes.delete(ephemeralKey);
            }
          }
        }
      }
      for (const route of known) {
        if (route.retired || listIdentityKey(route) !== listIdentityKey(origin)) continue;
        const taskKey = keyOf('shared-task', route.resourceId);
        const latest = agentNetSharingRoute('shared-task', route.resourceId);
        if (!latest || latest.retired || routeAdmission(state, latest) !== requestedAdmissions.get(taskKey)) continue;
        const listed = originRows.get(route.resourceId);
        if (listed === undefined && (pageIncomplete || unavailableHere.has(route.resourceId))) {
          incomplete = true;
          unavailable.add(route.resourceId);
          const retained = latest.memberId ? state.listedGuestTasks.get(route.resourceId) : undefined;
          if (retained !== undefined) retainedRows.set(route.resourceId, retained);
          else if (latest.memberId) pendingGuestPeers.add(sharedTaskHostPeer(route.resourceId, latest.hostDeviceId));
          continue;
        }
        if (!latest.memberId) continue;
        if (listed === undefined) {
          retireAgentNetSharingGuest('shared-task', route.resourceId);
        } else {
          state.listedGuestTasks.set(route.resourceId, listed);
          await reconcileParkedSharedTask(state, latest, listed, listSeq);
        }
      }
    }
  }
  if (nonPersistableOriginIncomplete) {
    for (const id of oldIds) {
      if (!items.has(id)) unavailable.add(id);
    }
  }
  for (const [id, row] of retainedRows) if (!items.has(id)) items.set(id, row);
  return { sharedTasks: [...items.values()], unavailableSharedTaskIds: [...unavailable],
    ...(pendingGuestPeers.size ? { pendingGuestPeers } : {}),
    ...(incomplete ? { authorityIncomplete: true } : {}) };
}
function installRoute(state: Session, route: AgentNetSharingRoute, initialControl?: InitialTransportControl): void {
  const target = binding;
  if (!target || target.session !== state || target.pins.has(keyOf(route.kind, route.resourceId))) return;
  state.guard();
  const active = currentAgentNetClient(), member = hostClient(route);
  if (route.retired || !route.memberId && !member) {
    target.pins.set(keyOf(route.kind, route.resourceId), target.client.registerScopedConnection(route, 'blocked'));
    target.via.set(keyOf(route.kind, route.resourceId), 'blocked');
    return;
  }
  const primary = !!member && active?.rootPublicKey === member.rootPublicKey
    && active.certificate.networkId === member.certificate.networkId;
  if (!primary && !route.memberId && !readDeviceLinkSettings().agentNetEnabled) {
    target.pins.set(keyOf(route.kind, route.resourceId), target.client.registerScopedConnection(route, 'blocked'));
    target.via.set(keyOf(route.kind, route.resourceId), 'blocked');
    return;
  }
  let connection: DeviceLinkClient | 'primary' = 'primary';
  if (!primary) {
    const key = connectionKey(route);
    let scoped = state.connections.get(key);
    if (!scoped) {
      const guard = () => { state.guard();
        const pin = state.poolRoutes.get(route.resourceId) ?? state.vault.routes.find(r => r.kind === route.kind && r.resourceId === route.resourceId);
        if (binding !== target || !route.memberId && !readDeviceLinkSettings(false, 5_000).agentNetEnabled
          || route.memberId && (!pin || pin.retired || pin.seed !== route.seed || pin.memberId !== route.memberId))
          throw new Error('AGENT_NET_OWNER_CHANGED'); };
      let lease: AgentNetSharingTransport | null = null;
      let identity: Identity | null = null;
      if (route.memberId && route.seed) {
        identity = identityFromSeed(JSON.stringify(['cindy-agent-net/sharing-transport/2', route.rootPublicKey, route.kind, route.resourceId]), route.seed, route.v === 3 ? 'guest:' + business(state, route).options.signer.identity.signingKey : getDeviceId());
        lease = new AgentNetSharingTransport({ client: business(state, route), applicant: signer(identity), assertCurrent: guard,
          verifyCertificate, verifyDelegation, scope: { ...route, memberId: route.memberId,
            guestSubject: route.v === 3 ? 'guest:' + business(state, route).options.signer.identity.signingKey : agentNetSharingSubject(getCurrentUserId()!, getActiveAuthRealm(), route.region) } });
        state.leases.add(lease);
      }
      const diagnostic = createAgentNetSharingDiagnostics({ ...route, role: route.memberId ? 'guest' : 'host' });
      const control: TransportBackoffControl | null = lease
        ? {
            failures: initialControl?.failures ?? 0,
            notFoundStreak: initialControl?.notFoundStreak ?? 0,
            authRejectStreak: initialControl?.authRejectStreak ?? 0,
            hostUnavailableStreak: initialControl?.hostUnavailableStreak ?? 0,
            wasUnavailable: initialControl?.wasUnavailable,
            lastHostOnlineWakeAt: initialControl?.lastHostOnlineWakeAt,
            retryAt: route.kind === 'provider-share' ? initialControl?.serverRetry?.wallUntil ?? 0 : 0,
            serverRetry: initialControl?.serverRetry,
            get serverRetryAt() { return transportRetryAt(this.serverRetry, Date.now()); },
            lastStatus: initialControl?.lastStatus ?? 404,
            lastCode: initialControl?.lastCode ?? 'NOT_FOUND',
          }
        : null;
      if (control) state.transportControls.set(key, control);
      const isGuestInactive = () => {
        if (!lease || route.kind !== 'provider-share') return false;
        const status = state.guestStatus.get(key);
        return status !== undefined && status !== 'active';
      };
      scoped = new DeviceLinkClient({ ...target.options, scopedPeersOnly: true, frameAuth: undefined, directRuntime: undefined,
        timing: {
          ...target.options.timing,
          reconnectMaxMs: target.options.timing?.reconnectMaxMs ?? DEFAULT_SCOPED_RECONNECT_MAX_MS,
        },
        getWsUrl: () => route.server.replace(/^http/, 'ws') + '/api/agent-net' + (lease ? '/guest' : '') + '/ws',
        waitUntilOnlineAllowed: route.kind === 'provider-share'
          ? () => { try { guard(); return !isGuestInactive() && !control?.parked; } catch { return false; } }
          : undefined,
        transportAllowed: () => { try { guard(); return !isGuestInactive() && !control?.parked; } catch { return false; } },
        getToken: async () => { guard(); return 'agent-net-scoped-node'; },
        createWebSocket: async () => {
          guard();
          if (isGuestInactive()) throw Object.assign(new AgentNetSharingError(404, 'MEMBER_INACTIVE', Date.now() + SHARING_4XX_BACKOFF_MS[SHARING_4XX_BACKOFF_MS.length - 1]), { quietBackoff: true });
          let api = member;
          let startedAt = Date.now();
          let stage: 'acquire' | 'connect' = lease ? 'acquire' : 'connect';
          if (lease && identity && control) {
            const now = Date.now();
            if (control.parked) {
              throw Object.assign(new AgentNetSharingError(control.lastStatus, control.lastCode, now + SHARING_4XX_BACKOFF_MS[SHARING_4XX_BACKOFF_MS.length - 1]), { quietBackoff: true });
            }
            const retryAt = route.kind === 'shared-task' ? Math.max(control.retryAt, control.serverRetryAt) : control.retryAt;
            if (retryAt > now) {
              throw Object.assign(new AgentNetSharingError(control.lastStatus, control.lastCode, retryAt), { quietBackoff: true });
            }
          }
          const hadFailureState = Boolean(control && (control.parked || control.wasUnavailable || control.hostUnavailableStreak > 0 || control.failures > 0));
          diagnostic({ stage, outcome: 'started' });
          try {
            if (lease && identity) {
              const delegation = await lease.acquire(); guard();
              if (control) {
                if (hadFailureState) control.wasUnavailable = true;
                control.failures = 0; control.notFoundStreak = 0; control.hostUnavailableStreak = 0;
                control.retryAt = 0; control.serverRetry = undefined; control.parked = false; control.parkedReason = undefined;
              }
              diagnostic({ stage, outcome: 'ok', grant: delegation, startedAt });
              api = new AgentNetClient(route.server, identity, delegation.issuerCertificate, route.rootPublicKey, delegation, { fetch: outboundFetch,
                createWebSocket: (url, options) => openLinkWebSocket('agent-net', url, options),
                mediaRoute: desktopAgentNetMediaRoute(route.server) });
            }
            if (!api) throw new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE');
            stage = 'connect'; startedAt = Date.now();
          } catch (error) {
            const status = httpStatusOf(error);
            if (control) recordTransportRetry(control, route.kind, error);
            if (stage === 'acquire' && control && (status === 400 || status === 403 || status === 404)) {
              control.failures += 1;
              control.notFoundStreak = status === 404 ? control.notFoundStreak + 1 : 0;
              control.hostUnavailableStreak = 0;
              control.lastStatus = status;
              control.lastCode = errorCodeOf(error, 'AGENT_NET_SHARING_FAILED');
              if (status === 404 && control.notFoundStreak >= 3) {
                control.parked = true;
                control.parkedReason = 'not-found';
              }
              const retryAt = Math.max(control.serverRetryAt, Date.now() + sharing4xxBackoffDelayMs(control.failures));
              control.retryAt = retryAt;
              const deferred = new AgentNetSharingError(status, control.lastCode, retryAt);
              diagnostic({ stage, outcome: 'failed', error: deferred, startedAt });
              throw deferred;
            }
            if (stage === 'acquire' && control && isHostUnavailableError(error)) {
              control.hostUnavailableStreak += 1;
              control.notFoundStreak = 0;
              control.lastStatus = 503;
              control.lastCode = 'AGENT_NET_SHARING_HOST_UNAVAILABLE';
              if (route.kind === 'provider-share' && control.hostUnavailableStreak >= HOST_UNAVAILABLE_BACKOFF_MS.length) {
                control.parked = true;
                control.parkedReason = 'host-unavailable';
              }
              const retryAt = Math.max(control.serverRetryAt, Date.now() + hostUnavailableBackoffDelayMs(control.hostUnavailableStreak, route.kind));
              control.retryAt = retryAt;
              const deferred = Object.assign(new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE'), { retryAt });
              diagnostic({ stage, outcome: 'failed', error: deferred, startedAt });
              throw deferred;
            }
            diagnostic({ stage, outcome: 'failed', error, startedAt }); throw error;
          }
          const live = { api };
          let socket: Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
          let handshakeInFlight = true;
          let replacing = false;
          let relayAuthRejected = false;
          try { socket = await openScopedAgentNetAppSocket(api, guard, (closeCode, serverReason, _localReason, grant) => {
            if (lease && [4401, 4403, 4408, 4410].includes(closeCode)) {
              const grantCurrent = lease.invalidate(grant);
              if (grantCurrent && control && state.transportControls.get(key) === control && !handshakeInFlight && !replacing && !relayAuthRejected && [4401, 4403, 4410].includes(closeCode)) {
                relayAuthRejected = true;
                recordGuestAuthRejection(control, new Error('AGENT_NET_CLOSED_' + closeCode));
              }
            }
            diagnostic({ stage: 'relay-close', outcome: 'closed', grant, closeCode, serverReason });
          }); guard(); }
          catch (error) {
            handshakeInFlight = false;
            if (lease && control && (isAgentNetGuestAuthRejection(error) || isAgentNetDelegationExpired(error))) {
              lease.invalidate(api.delegation);
              const now = Date.now();
              if (isAgentNetDelegationExpired(error)) {
                const retryAt = Math.max(control.serverRetryAt, now + AUTH_REJECT_FIRST_RETRY_MS);
                control.lastStatus = 401;
                control.lastCode = errorCodeOf(error, 'AGENT_NET_DELEGATION_EXPIRED');
                control.retryAt = retryAt;
                const deferred = new AgentNetSharingError(401, control.lastCode, retryAt);
                diagnostic({ stage, outcome: 'failed', error, grant: api.delegation, startedAt });
                throw deferred;
              }
              const retryAt = recordGuestAuthRejection(control, error);
              const deferred = new AgentNetSharingError(control.lastStatus, control.lastCode, retryAt);
              diagnostic({ stage, outcome: 'failed', error, grant: api.delegation, startedAt });
              throw deferred;
            }
            diagnostic({ stage, outcome: 'failed', error, grant: api.delegation, startedAt }); throw error;
          }
          handshakeInFlight = false;
          diagnostic({ stage, outcome: 'ok', grant: api.delegation, startedAt });
          const liveEntry = Object.assign(live, { socket, closed: false });
          state.sockets.set(key, liveEntry);
          if (route.kind === 'provider-share' && hadFailureState) notifyProviderShareRecovered(route.resourceId);
          if (control) control.wasUnavailable = false;
          let renewal: ReturnType<typeof setTimeout> | undefined, ended = false, inRetryBackoff = false;
          let stableTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
            stableTimer = undefined;
            if (!ended && state.sockets.get(key) === live) {
              state.parkedTransportSnapshots.delete(key);
              if (control && state.transportControls.get(key) === control) control.authRejectStreak = 0;
            }
          }, STABLE_GUEST_CONNECTION_MS);
          stableTimer.unref();
          let renewTransientFailures = 0, renewRejectedFailures = 0, renewParked = false;
          const schedule = (delayMs?: number) => {
            if (ended || !lease || !identity || !live.api.delegation) return;
            if (renewal) clearTimeout(renewal);
            inRetryBackoff = delayMs !== undefined;
            const wait = delayMs ?? Math.max(1000, live.api.delegation.expiresAt - Date.now() - 60_000);
            renewal = setTimeout(() => { renewal = undefined; inRetryBackoff = false; void renew(); }, wait); renewal.unref();
          };
          const renew = async () => {
            let startedAt = Date.now(), grant = live.api.delegation;
            let stage: 'renew' | 'replace' = 'renew';
            try {
              guard(); if (ended || state.sockets.get(key) !== live || !lease || !identity || isGuestInactive() || control?.parked) return;
              diagnostic({ stage, outcome: 'started', grant: live.api.delegation });
              const delegation = await lease.acquire(); guard(); if (ended || state.sockets.get(key) !== live) return;
              grant = delegation;
              diagnostic({ stage, outcome: 'ok', grant: delegation, startedAt });
              stage = 'replace'; startedAt = Date.now();
              const next = new AgentNetClient(route.server, identity, delegation.issuerCertificate, route.rootPublicKey, delegation, live.api.transport);
              replacing = true;
              await socket.replaceClient(next);
              replacing = false;
              guard(); live.api = next;
              renewTransientFailures = 0; renewRejectedFailures = 0; renewParked = false;
              if (control) {
                control.failures = 0; control.notFoundStreak = 0; control.authRejectStreak = 0; control.hostUnavailableStreak = 0;
                control.retryAt = 0; control.serverRetry = undefined; control.parked = false; control.parkedReason = undefined;
              }
              state.parkedTransportSnapshots.delete(key);
              diagnostic({ stage, outcome: 'ok', grant: delegation, startedAt }); schedule();
            } catch (error) {
              replacing = false;
              const authRejected = stage === 'replace' && isAgentNetGuestAuthRejection(error);
              const expired = stage === 'replace' && isAgentNetDelegationExpired(error);
              if (lease && (authRejected || expired)) lease.invalidate(grant);
              const controlCurrent = !!control && state.transportControls.get(key) === control;
              if (controlCurrent) {
                recordTransportRetry(control, route.kind, error);
                if (route.kind === 'provider-share') control.retryAt = Math.max(control.retryAt, control.serverRetryAt);
              }
              if (controlCurrent && authRejected) {
                recordGuestAuthRejection(control, error);
              } else if (controlCurrent && expired) {
                const now = Date.now();
                control.lastStatus = 401;
                control.lastCode = errorCodeOf(error, 'AGENT_NET_DELEGATION_EXPIRED');
                control.retryAt = Math.max(control.retryAt, control.serverRetryAt, now + AUTH_REJECT_FIRST_RETRY_MS);
              }
              if (!ended && state.sockets.get(key) === live) {
                const status = httpStatusOf(error);
                let retryMs: number;
                if (authRejected) {
                  if (control?.parked) {
                    renewParked = true;
                    diagnostic({ stage, outcome: 'failed', grant, activeGrant: live.api.delegation, error, startedAt });
                    return;
                  }
                  retryMs = control ? Math.max(AUTH_REJECT_FIRST_RETRY_MS, control.retryAt - Date.now()) : AUTH_REJECT_FIRST_RETRY_MS;
                } else if (expired) {
                  retryMs = AUTH_REJECT_FIRST_RETRY_MS;
                } else if (stage === 'renew' && (status === 400 || status === 403 || status === 404)) {
                  renewRejectedFailures += 1;
                  if (status === 404 && renewRejectedFailures >= 3 && control) {
                    control.parked = true; control.parkedReason = 'not-found'; renewParked = true;
                    diagnostic({ stage, outcome: 'failed', grant, error, startedAt });
                    return;
                  }
                  retryMs = sharing4xxBackoffDelayMs(renewRejectedFailures);
                } else {
                  renewTransientFailures += 1;
                  const rawTransientMs = RENEW_TRANSIENT_BACKOFF_MS[Math.min(renewTransientFailures - 1, RENEW_TRANSIENT_BACKOFF_MS.length - 1)];
                  const remainingMs = live.api.delegation ? Math.max(0, live.api.delegation.expiresAt - Date.now()) : 0;
                  retryMs = remainingMs > 0
                    ? Math.min(rawTransientMs, Math.max(RENEW_TRANSIENT_BACKOFF_MS[0], Math.floor(remainingMs / 2)))
                    : rawTransientMs;
                }
                const serverWait = (control?.serverRetryAt ?? 0) - Date.now();
                retryMs = Math.max(retryMs, serverWait);
                diagnostic({ stage, outcome: 'failed', grant, activeGrant: stage === 'replace' ? live.api.delegation : undefined,
                  error, startedAt, retryMs }); schedule(retryMs);
              }
            }
          };
          if (control) {
            control.wakeRenew = (singleProbe = false, scheduleAtServerRetry = false) => {
              if (ended || state.sockets.get(key) !== live) return;
              const serverWait = control.serverRetryAt - Date.now();
              if (scheduleAtServerRetry) {
                renewParked = false;
                renewRejectedFailures = singleProbe ? 2 : 0;
                renewTransientFailures = 0;
                if (renewal) clearTimeout(renewal);
                renewal = undefined;
                if (serverWait > 0) { schedule(serverWait); return; }
                inRetryBackoff = false;
                void renew();
                return;
              }
              if ((!inRetryBackoff && !renewParked) || serverWait > 0) return;
              renewParked = false;
              renewRejectedFailures = singleProbe ? 2 : 0;
              renewTransientFailures = 0;
              if (renewal) clearTimeout(renewal);
              renewal = undefined;
              inRetryBackoff = false;
              void renew();
            };
          }
          schedule(); socket.once('close', (closeCode: number) => {
            diagnostic({ stage: 'close', outcome: 'closed', grant: live.api.delegation, closeCode });
            ended = true; liveEntry.closed = true; if (renewal) clearTimeout(renewal);
            if (stableTimer) { clearTimeout(stableTimer); stableTimer = undefined; }
            if (control) control.wakeRenew = undefined;
          });
          return socket;
        } });
      if (lease) leaseOf.set(scoped, lease);
      state.connections.set(key, scoped);
    }
    connection = scoped;
  }
  target.pins.set(keyOf(route.kind, route.resourceId), target.client.registerScopedConnection(route, connection));
  target.via.set(keyOf(route.kind, route.resourceId), primary ? 'primary' : { connection: connectionKey(route) });
}
export function bindAgentNetSharing(client: RoutedDeviceLinkClient, options: ScopedConnectionOptions): () => void {
  const selection = agentNetSelectionKey();
  if (binding?.client === client && binding.session.key === activeOwnerScopeKey() && binding.selection === selection) {
    ensureLinkedProviderShares();
    return binding.stop;
  }
  binding?.stop();
  const state = owner();
  const unprefer = client.preferPrimaryScopedConnection(isAgentNetActive);
  const via = new Map<string, 'primary' | 'blocked' | { connection: string }>(
    retiredVia?.client === client ? [...retiredVia.via.keys()].map(key => [key, 'blocked' as const]) : []);
  let unbindLinked = () => undefined as void;
  const target: NonNullable<typeof binding> = { client, options, session: state, selection, pins: new Map(), via, stop() {
    if (binding !== target) return;
    binding = null; unprefer(); unbindLinked(); for (const off of target.pins.values()) off();
    retiredVia = { client, via: new Map([...target.via.keys()].map(key => [key, 'blocked' as const])) };
    retire(state); if (session === state) session = null;
  } };
  binding = target;
  for (const route of state.vault.routes) installRoute(state, route);
  unbindLinked = bindLinkedProviderShares(client, options);
  return target.stop;
}
export function wakeAgentNetSharing(): void {
  const state = session;
  if (state) {
    if (state.originBackoff) {
      const now = Date.now();
      state.originBackoff = state.originBackoff.serverRetryAt > now
        ? { ...state.originBackoff, failures: 0, retryAt: state.originBackoff.serverRetryAt }
        : undefined;
    }
    for (const [server, check] of state.membershipChecks) {
      if (check.failures) state.membershipChecks.set(server, { failures: 0, nextAt: check.serverRetryAt, serverRetryAt: check.serverRetryAt });
    }
    state.executorNotFoundBackoff.clear();
    for (const key of [...state.transportControls.keys()]) {
      wakeTransportControl(state, key);
    }
  }
  wakeProviderShareDelegationRechecks();
}
function safeRelayHost(server: string): string | null {
  try {
    return new URL(server).host || null;
  } catch {
    return null;
  }
}

function peerPathRank(path: 'direct' | 'relay' | 'connecting' | null | undefined): number {
  if (path === 'direct') return 3;
  if (path === 'relay') return 2;
  if (path === 'connecting') return 1;
  return 0;
}

function fresherAgo(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

export function agentNetProviderShareRoutes(
  peerLinks: readonly DeviceLinkPeerLinkView[],
  carriedByPrimary: (peer: string) => boolean,
): DeviceLinkProviderShareRouteView[] {
  if (isAppSessionBoundaryPending()) return [];
  const linkByShare = new Map<string, DeviceLinkPeerLinkView>();
  for (const link of peerLinks) {
    const parsed = parseProviderSharePeer(link.deviceId);
    if (!parsed) continue;
    const prev = linkByShare.get(parsed.shareId);
    if (!prev || peerPathRank(link.path) > peerPathRank(prev.path)) {
      linkByShare.set(parsed.shareId, link);
    } else if (prev) {
      linkByShare.set(parsed.shareId, {
        ...prev,
        sentAgoMs: fresherAgo(prev.sentAgoMs, link.sentAgoMs),
        receivedAgoMs: fresherAgo(prev.receivedAgoMs, link.receivedAgoMs),
      });
    }
  }

  const selfHostedBase = activeSelfHostedRelay()?.baseUrl.replace(/\/+$/, '') ?? '';
  const officialBase = officialAgentNetBase().replace(/\/+$/, '');
  const primaryRelay = agentNetRelayRoute();
  const out = new Map<string, DeviceLinkProviderShareRouteView>();

  if (binding) {
    for (const route of binding.session.vault.routes) {
      if (route.kind !== 'provider-share' || route.retired) continue;
      if (!route.guest && !route.memberId) continue;
      const shareId = route.resourceId;
      const via = binding.via.get(keyOf('provider-share', shareId));
      if (via === 'blocked') continue;

      const server = route.server.replace(/\/+$/, '');
      let relayKind: DeviceLinkProviderShareRouteView['relayKind'];
      let relayHost: string | null = null;
      if (selfHostedBase && server === selfHostedBase) {
        relayKind = 'self-hosted';
      } else if ((officialBase && server === officialBase) || Boolean(route.region)) {
        relayKind = 'official';
      } else {
        relayKind = 'sharer-relay';
        relayHost = safeRelayHost(server);
      }

      const link = linkByShare.get(shareId) ?? null;
      let path: DeviceLinkProviderShareRouteView['path'] = link?.open ? link.path : null;
      let rttMs: number | null = link?.open ? link.rttMs : null;
      let relayTransport: 'udp' | 'websocket' | undefined;
      let relayRttMs: number | null = null;

      if (via === 'primary' || via === undefined) {
        relayTransport = primaryRelay?.via;
        relayRttMs = primaryRelay?.rttMs ?? null;
        const peerKey = link?.deviceId ?? (route.hostDeviceId ? providerShareHostPeer(shareId, route.hostDeviceId) : null);
        const snap = peerKey ? agentNetPeerSnapshot(peerKey) : null;
        if (snap) {
          path = snap.path;
          if (snap.rttMs !== null) rttMs = snap.rttMs;
        }
      } else {
        const live = binding.session.sockets.get(via.connection);
        const sock = live?.socket ?? null;
        const scopedRelay = sock?.relayRoute?.() ?? null;
        relayTransport = scopedRelay?.via;
        relayRttMs = scopedRelay?.rttMs ?? null;
        const peerKey = link?.deviceId ?? (route.hostDeviceId ? providerShareHostPeer(shareId, route.hostDeviceId) : null);
        if (sock && peerKey) {
          const targetId = sock.sessionDevice?.(peerKey) ?? peerKey;
          const snap = sock.peerSnapshot(targetId);
          if (snap) {
            path = snap.path;
            if (snap.rttMs !== null) rttMs = snap.rttMs;
          }
        }
      }

      out.set(shareId, {
        shareId,
        path,
        protocol: 'agent-net',
        rttMs,
        sentAgoMs: link?.sentAgoMs ?? null,
        receivedAgoMs: link?.receivedAgoMs ?? null,
        relayKind,
        relayHost,
        ...(relayTransport ? { relayTransport } : {}),
        relayRttMs,
        ...(route.region ? { region: route.region } : {}),
      });
    }
  }

  for (const row of linkedProviderShareRouteViews(linkByShare)) {
    if (!out.has(row.shareId)) out.set(row.shareId, row);
  }

  for (const [shareId, link] of linkByShare.entries()) {
    if (out.has(shareId)) continue;
    if (!carriedByPrimary(link.deviceId)) {
      out.set(shareId, {
        shareId,
        path: link.open ? link.path : null,
        protocol: 'device-link',
        rttMs: link.open ? link.rttMs : null,
        sentAgoMs: link.sentAgoMs,
        receivedAgoMs: link.receivedAgoMs,
        relayKind: 'official',
        relayHost: null,
        relayTransport: 'websocket',
        relayRttMs: null,
      });
      continue;
    }
    const snap = agentNetPeerSnapshot(link.deviceId);
    out.set(shareId, {
      shareId,
      path: snap?.path ?? (link.open ? link.path : null),
      protocol: 'agent-net',
      rttMs: snap?.rttMs ?? (link.open ? link.rttMs : null),
      sentAgoMs: link.sentAgoMs,
      receivedAgoMs: link.receivedAgoMs,
      relayKind: selfHostedBase ? 'self-hosted' : 'official',
      relayHost: null,
      ...(primaryRelay?.via ? { relayTransport: primaryRelay.via } : {}),
      relayRttMs: primaryRelay?.rttMs ?? null,
    });
  }

  return Array.from(out.values());
}

export function stopAgentNetSharing(): void {
  binding?.stop();
  stopLinkedProviderShares();
  if (session) retire(session);
  session = null;
  if (!getAuthState().isAuthenticated || isAppSessionBoundaryPending()) {
    providerAuthority = undefined;
    clearSharingVaultUnreadable();
  }
}
