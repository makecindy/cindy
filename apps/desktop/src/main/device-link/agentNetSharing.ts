import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { safeStorage } from 'electron';
import { openLinkWebSocket } from './linkWebSocket.desktop.js';
import { createAgentNetSharingDiagnostics } from './agentNetSharingDiagnostics.js';
import { DeviceLinkClient, parseSharedTaskPeer, parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer, type DeviceLinkClientOptions, type RoutedDeviceLinkClient, type SharedTaskApi } from '@cindy/device-link';
import { AgentNetSharingClient, AgentNetSharingTransport, buildAgentNetSharingInvitation,
  parseAgentNetSharingInvitation,
  encodeAgentNetSharingInvitation, syncAgentNetSharingOrigins,
  grantAgentNetSharingExecutor, revokeAgentNetSharingExecutor, checkAgentNetSharingExecutor, type SharingExecutorInput,
  type AgentNetSharingInvitation, type SharingRequestOptions } from '@cindy/agent-net';
import { identityFromSeed, signature, verifyCertificate, verifyDelegation, verifySignature, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentUserId, getDeviceId, getAuthState, getActiveAuthRealm } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { agentNetClientForRelay, agentNetPeerSnapshot, agentNetRelayConnected, agentNetRelayRoute, currentAgentNetClient, currentAgentNetScopedTarget, isAgentNetActive, openScopedAgentNetAppSocket,
  outgoingAgentNetClient, outgoingAgentNetClientForRelay, setAgentNetScopedSessionRoute } from './agentNetRuntime.js';
import { currentOfficialAgentNetClient, officialAgentNetBase, outgoingOfficialAgentNetClient } from './agentNetOfficial.js';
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
interface ProviderListRead { key: string; departedMembers: Set<string>; }
interface Session {
  key: string;
  files: Record<RouteVersion, string>;
  vault: Vault;
  clients: Map<string, AgentNetSharingClient>;
  connections: Map<string, DeviceLinkClient>;
  leases: Set<AgentNetSharingTransport>;
  committed: Map<string, { route: AgentNetSharingRoute; member: AgentNetClient }>;
  sockets: Map<string, { api: AgentNetClient; socket: import('@cindy/agent-net').AgentNetAppSocket }>;
  lists: Map<string, unknown[]>;
  unavailableProviderOrigins: Set<string>;
  providerListReads: Set<ProviderListRead>;
  originSync?: Promise<void>;
  originDigest?: string;
  originSyncedAt?: number;
  guard(): void;
}
let session: Session | null = null;
type ScopedConnectionOptions = Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'>;
/** `via`: where each installed resource is registered — the main connection, a resource-only connection (its
 * `connectionKey`), or blocked (retired, unavailable, or its pin released). Agent-Net sessions follow it. */
let binding: { client: RoutedDeviceLinkClient; options: ScopedConnectionOptions; session: Session;
  selection: string; pins: Map<string, () => void>; via: Map<string, 'primary' | 'blocked' | { connection: string }>; stop(): void } | null = null;
const keyOf = (kind: Kind, id: string) => kind + ':' + id;
const originKey = (route: AgentNetSharingRoute) => JSON.stringify([route.v, route.server, route.networkId, route.rootPublicKey]);
const listIdentityKey = (route: AgentNetSharingRoute) => route.v === 3
  ? originKey(route) + (route.memberId || route.guest ? ':guest' : ':member')
  : originKey(route);
const providerListKey = (received: boolean, route?: AgentNetSharingRoute | null) =>
  '/api/device-link/provider-shares' + (received ? '/received' : '') + (route ? listIdentityKey(route) : ':legacy');
/** After a binding stops (and until the next one), its resources stay retired on that routed client. */
let retiredVia: { client: RoutedDeviceLinkClient; via: Map<string, 'blocked'> } | null = null;
/**
 * The connection a cross-account peer's Agent-Net session may use: the one its scoped Device Link route is registered on
 * (`installRoute`), so a session carries exactly what the scoped frames would have. Same rule as the routed client's
 * `acceptsScopedEvent`: a blocked or retired resource (left the share, credentials unavailable) gets none, and one this
 * computer has not installed yet only the main connection (an executor or owner learns of a share from the guest's first
 * open and installs it then).
 */
function sessionRoute(peer: string): import('@cindy/agent-net').AgentNetAppSocket | 'primary' | null {
  const task = parseSharedTaskPeer(peer), provider = task ? null : parseProviderSharePeer(peer);
  if (!task && !provider) return null;
  const key = task ? keyOf('shared-task', task.sharedTaskId) : keyOf('provider-share', provider!.shareId);
  const via = binding ? binding.via.get(key) : retiredVia?.via.get(key);
  if (via === undefined) {
    // A Device Link share this guest moved to Agent-Net (agentNetLinkedShares.ts): its own connection, or Device Link until it is up.
    const linked = provider && binding ? linkedProviderShareSessionSocket(peer) : undefined;
    return linked === undefined ? 'primary' : linked;
  }
  if (via === 'blocked') return null;
  return via === 'primary' ? 'primary' : binding!.session.sockets.get(via.connection)?.socket ?? null;
}
setAgentNetScopedSessionRoute(sessionRoute);
/** A listing origin may be any pinned route or a discovery placeholder on that
 * authority: carry only the authority, never another resource's host, member or aliases. */
const resourceRoute = (origin: AgentNetSharingRoute, kind: Kind, resourceId: string, hostDeviceId: string): AgentNetSharingRoute =>
  ({ v: origin.v, kind, resourceId, server: origin.server, networkId: origin.networkId, rootPublicKey: origin.rootPublicKey, region: origin.region, hostDeviceId });
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const seedValid = (seed: unknown): seed is string => typeof seed === 'string' && /^[A-Za-z0-9_-]{43}$/.test(seed)
  && Buffer.from(seed, 'base64url').toString('base64url') === seed;
function publicReceipt(route: AgentNetSharingRoute, invitation: string): AgentNetSharingInvitation {
  return { v: route.v, kind: route.kind, resourceId: route.resourceId, networkId: route.networkId,
    rootPublicKey: route.rootPublicKey, hostDeviceId: route.hostDeviceId, region: route.region, invitation };
}
function routeValid(route: AgentNetSharingRoute, outgoing = false): boolean {
  try {
    const { server, memberId, seed, aliases } = route;
    encodeAgentNetSharingInvitation(publicReceipt(route, 'A'.repeat(43)));
    const url = new URL(server);
    const secure = url.protocol === 'https:' || url.protocol === 'http:' &&
      (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !memberId && !!hostClient(route, outgoing));
    return secure && !url.username && !url.password && !url.hash && !url.search
      && server === server.replace(/\/+$/, '') && (memberId === undefined || /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(memberId))
      && (seed === undefined || seedValid(seed)) && (memberId === undefined) === (seed === undefined)
      && (route.retired === undefined || typeof route.retired === 'boolean')
      && (route.guest === undefined || route.guest === true)
      && (aliases === undefined || Object.entries(aliases).every(([name, ids]) => ['members', 'requests', 'invitations'].includes(name)
        && Array.isArray(ids) && ids.length <= 10_000 && ids.every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))));
  } catch { return false; }
}
function retire(state: Session): void {
  for (const client of state.clients.values()) client.close();
  for (const lease of state.leases) lease.close();
  for (const connection of state.connections.values()) connection.stop();
  state.clients.clear(); state.leases.clear(); state.connections.clear(); state.sockets.clear();
}
function owner(): Session {
  const account = getCurrentUserId(), key = activeOwnerScopeKey(), auth = getClientEndpoint('authApiBaseUrl');
  if (!account || !getAuthState().isAuthenticated || isAppSessionBoundaryPending()) throw new Error('AGENT_NET_OWNER_CHANGED');
  if (session?.key === key) { session.guard(); return session; }
  if (session) retire(session);
  const guard = () => {
    if (!getAuthState().isAuthenticated || getCurrentUserId() !== account || activeOwnerScopeKey() !== key
      || isAppSessionBoundaryPending() || getClientEndpoint('authApiBaseUrl') !== auth) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  session = { key, ...readVault(), guard, clients: new Map(), connections: new Map(), leases: new Set(), committed: new Map(), sockets: new Map(),
    lists: new Map(), unavailableProviderOrigins: new Set(), providerListReads: new Set() };
  return session;
}
/** Reads the current owner's sharing vault; never writes or publishes a session.
 * `outgoing` validates LAN host routes with the handover-close authority. */
function readVault(outgoing = false): Pick<Session, 'files' | 'vault'> {
  const files = { 2: relayDataPath('agent-net', 'sharing-v2.enc'), 3: relayDataPath('agent-net', 'sharing-v3.enc') };
  const read = (version: RouteVersion): VaultFile => {
    const file = files[version];
    if (!fs.existsSync(file)) return { version, seed: randomBytes(32).toString('base64url'), routes: [] };
    if (!secureStorageAvailable() || fs.statSync(file).size > 2 * 1024 * 1024) throw new Error('AGENT_NET_SHARING_VAULT_UNAVAILABLE');
    let saved: VaultFile;
    try { saved = JSON.parse(safeStorage.decryptString(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64'))); }
    catch { throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE'); }
    const validRoutes = (routes: AgentNetSharingRoute[]) =>
      Array.isArray(routes) && routes.length <= 1024 && routes.every(route => route?.v === version && routeValid(route, outgoing));
    if (saved?.version !== version || !seedValid(saved.seed) || !validRoutes(saved.routes)
      || saved.services !== undefined && !validRoutes(saved.services)) throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
    return saved;
  };
  const legacy = read(2), local = read(3);
  const routes = [...legacy.routes, ...local.routes];
  if (new Set(routes.map(r => keyOf(r.kind, r.resourceId))).size !== routes.length) throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
  return { files, vault: { seeds: { 2: legacy.seed, 3: local.seed }, routes,
    services: [...(legacy.services ?? []), ...(local.services ?? [])] } };
}
function save(state: Session, vault: Vault, version: RouteVersion): void {
  state.guard();
  if (!secureStorageAvailable()) throw new Error('SECURE_STORAGE_UNAVAILABLE');
  const saved: VaultFile = { version, seed: vault.seeds[version], routes: vault.routes.filter(r => r.v === version),
    services: vault.services?.filter(r => r.v === version) };
  const encrypted = safeStorage.encryptString(JSON.stringify(saved)).toString('base64'); state.guard();
  const file = state.files[version];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(temporary, encrypted, { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); }
  catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
  state.vault = vault;
}
function remember(state: Session, route: AgentNetSharingRoute, newAdmission = false): AgentNetSharingRoute {
  state.guard();
  if (!routeValid(route)) throw new Error('INVALID_AGENT_NET_SHARING_ROUTE');
  const key = keyOf(route.kind, route.resourceId), old = state.vault.routes.find(r => keyOf(r.kind, r.resourceId) === key);
  if (old && (old.v !== route.v || old.server !== route.server || old.rootPublicKey !== route.rootPublicKey || old.networkId !== route.networkId
    || old.hostDeviceId !== route.hostDeviceId || old.region !== route.region || !newAdmission && old.memberId !== route.memberId))
    throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
  if (old) {
    const next = { ...old, ...route, aliases: { ...old.aliases, ...route.aliases } };
    if (JSON.stringify(old) !== JSON.stringify(next)) {
      save(state, { ...state.vault, routes: state.vault.routes.map(r => r === old ? next : r) }, route.v);
      if (old.memberId !== next.memberId || old.seed !== next.seed || old.retired !== next.retired) dropConnection(state, key);
    }
    installRoute(state, next); return next;
  }
  if (state.vault.routes.filter(r => r.v === route.v).length >= 1024) throw new Error('AGENT_NET_SHARING_ROUTE_LIMIT');
  save(state, { ...state.vault, routes: [...state.vault.routes, route] }, route.v);
  installRoute(state, route); return route;
}
const leaseOf = new WeakMap<DeviceLinkClient, AgentNetSharingTransport>();
function dropConnection(state: Session, key: string): void {
  const scoped = state.connections.get(key), lease = scoped && leaseOf.get(scoped);
  scoped?.stop(); if (lease) { lease.close(); state.leases.delete(lease); }
  binding?.pins.get(key)?.(); binding?.pins.delete(key); state.connections.delete(key); state.sockets.delete(key);
  // A released pin leaves the resource retired on the routed client until it is installed again; sessions likewise.
  if (binding?.via.has(key)) binding.via.set(key, 'blocked');
}
/** The relay closes a member socket (4410) whenever the admission version moves: a pause, the
 * member's next device or a rotated credential. That client never restarts by itself, so once
 * the owner's list shows the share active again, rebuild it with a fresh lease. */
function reviveMemberConnection(state: Session, route: AgentNetSharingRoute): void {
  const key = keyOf(route.kind, route.resourceId);
  if (!route.memberId || route.retired || state.connections.get(key)?.getConnectionIssue()?.kind !== 'device-removed') return;
  dropConnection(state, key); installRoute(state, route);
}
function signer(identity: Identity) {
  return { identity, sign: async (value: string) => signature(identity.signingPrivateKey, value),
    random: async () => randomBytes(18).toString('base64url') };
}
/** `outgoing` is only for the account-handover close: the boundary is already
 * pending, so the ordinary accessors refuse; the caller has verified that the
 * outgoing owner scope is still current and captures the result synchronously. */
function hostClient(route: AgentNetSharingRoute, outgoing = false): AgentNetClient | null {
  if (route.memberId || route.guest) return null;
  let active: AgentNetClient | null = null;
  try { active = outgoing ? outgoingAgentNetClient() : currentAgentNetClient(); } catch { /* A different selected route is not this resource's authority. */ }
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
function privateSubject(state: Session, route: AgentNetSharingRoute): string {
  return hostClient(route)?.certificate.subject ?? 'guest:' + business(state, route).options.signer.identity.signingKey;
}
function assertPrivateGuest(route: AgentNetSharingRoute): void {
  if (route.v !== 3 || !hostClient({ ...route, memberId: undefined, guest: undefined })) return;
  if (route.kind === 'shared-task') throwIpcError('SHARED_TASK_SELF_JOIN', 'Use existing same-account device control');
  throwIpcError('PROVIDER_SHARE_SELF', 'This provider belongs to your own account');
}
function business(state: Session, route: AgentNetSharingRoute): AgentNetSharingClient {
  state.guard();
  const member = hostClient(route);
  if (route.v === 3 && !route.memberId && !route.guest && !member) throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
  const key = JSON.stringify([route.v, route.server, route.networkId, route.rootPublicKey, member?.certificate.signature ?? null]);
  const existing = state.clients.get(key); if (existing) return existing;
  // A guest's account proof is separate from every resource's transport key.
  // No official Agent-Net enrollment is needed to join a private invitation.
  const identity = identityFromSeed('cindy-agent-net/sharing-business/2', state.vault.seeds[route.v], getDeviceId());
  // Persist the identity before its first external use, including an empty book.
  if (!fs.existsSync(state.files[route.v])) save(state, state.vault, route.v);
  const api = new AgentNetSharingClient({ privateSharing: route.v === 3, base: member?.base ?? route.server, networkId: route.networkId, rootPublicKey: route.rootPublicKey,
    signer: signer(identity), hash, assertCurrent: state.guard, fetch: outboundFetch, ownerPinnedHttp: !!member,
    memberAuthorization: member ? (method, path, body) => { state.guard(); return member.header(method, path, body); } : undefined,
    async getIdentityCard(nonce) {
      return serverApiFetch<{ card: string; expiresAt: string }>('/api/me/identity-card', { method: 'POST',
        body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce },
        baseUrl: () => { state.guard(); return getClientEndpoint('authApiBaseUrl'); }, timeoutMs: 12_000,
        cache: 'no-store', logLabel: '/api/me/identity-card', redactErrorDetails: true });
    } });
  state.clients.set(key, api); return api;
}
export function agentNetSharingRoute(kind: Kind, resourceId: string): AgentNetSharingRoute | null {
  return owner().vault.routes.find(r => r.kind === kind && r.resourceId === resourceId) ?? null;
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
/** Media keys only select a locally pinned origin, never a URL supplied by a
 * remote attachment. Guest lease IDs are included in the encrypted reference. */
export function agentNetSharingMediaTarget(peer: string) {
  const task = parseSharedTaskPeer(peer), provider = parseProviderSharePeer(peer);
  if (!task && !provider) return null;
  const route = agentNetSharingRoute(task ? 'shared-task' : 'provider-share', task?.sharedTaskId ?? provider!.shareId);
  if (!route) return null;
  if (route.retired) throw new Error('AGENT_NET_SHARING_RETIRED');
  const state = owner(), live = state.sockets.get(connectionKey(route));
  const api = live?.api ?? hostClient(route), target = live?.socket.scopedPeerTarget(peer) ?? (!route.memberId ? currentAgentNetScopedTarget(peer) : null);
  if (!api || !target || target.delegation.resourceId !== route.resourceId || target.delegation.networkId !== route.networkId
    || !verifyDelegation(route.rootPublicKey, target.delegation)) throw new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
  const slot = mediaSlot(route, target.delegation.scope!.memberId);
  return { api, recipient: target.relayId, transportKey: target.transportKey, slot, grantId: target.delegation.id, binding: agentNetMediaBinding(slot) };
}
export function agentNetSharingMediaClient(slot: string, networkId: string, caller?: string, sharedTaskId?: string): AgentNetClient | null {
  const task = parseSharedTaskPeer(caller), provider = parseProviderSharePeer(caller);
  const state = owner(), route = state.vault.routes.find(r => mediaSlot(r, provider?.role === 'guest' ? provider.memberId : r.memberId) === slot && r.networkId === networkId);
  if (!route) return null;
  if (route.retired) throw new Error('AGENT_NET_SHARING_RETIRED');
  if (sharedTaskId && (route.kind !== 'shared-task' || route.resourceId !== sharedTaskId)) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  if (task && (route.kind !== 'shared-task' || route.resourceId !== task.sharedTaskId)
    || provider && (route.kind !== 'provider-share' || route.resourceId !== provider.shareId)) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  return state.sockets.get(connectionKey(route))?.api ?? hostClient(route);
}
export function selectedAgentNetSharingRoute(kind: Kind): AgentNetSharingRoute | null {
  if (!isAgentNetActive()) return null;
  const api = currentAgentNetClient(); if (!api) return null;
  let server = api.base;
  const relay = activeSelfHostedRelay();
  if (relay?.relayId && api.certificate.networkId === 'private:' + relay.relayId) {
    const config = readRelayConfig();
    if (config.active?.origin === 'host') {
      const address = hostJoinBaseUrl(config); if (!address) throw new Error('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
      server = address.replace(/\/+$/, '');
      // The owner may upgrade its own published origin from an old loopback
      // receipt. The full pinned member credential still uses the local API.
      const state = owner();
      for (const version of [2, 3] as const) {
        const ownRoot = (r: AgentNetSharingRoute) => r.v === version && !r.memberId && !r.guest
          && r.networkId === api.certificate.networkId && r.rootPublicKey === api.rootPublicKey && r.server !== server;
        if (state.vault.routes.some(ownRoot) || state.vault.services?.some(ownRoot)) {
          const update = (r: AgentNetSharingRoute) => ownRoot(r) ? { ...r, server } : r;
          save(state, { ...state.vault, routes: state.vault.routes.map(update), services: state.vault.services?.map(update) }, version);
        }
      }
    }
  }
  return { v: relay && api.certificate.networkId.startsWith('private:') && supportsPrivateAgentNetSharing(api.base, api.rootPublicKey) ? 3 : 2, kind, resourceId: 'pending-resource', server, networkId: api.certificate.networkId,
    rootPublicKey: api.rootPublicKey, hostDeviceId: api.identity.deviceId,
    region: getActiveAuthRealm() };
}
export function rememberAgentNetSharingHost(kind: Kind, resourceId: string, selected: AgentNetSharingRoute): void {
  remember(owner(), { ...selected, kind, resourceId, guest: undefined });
}
export function rememberAgentNetSharingAliases(route: AgentNetSharingRoute, aliases: NonNullable<AgentNetSharingRoute['aliases']>): void {
  remember(owner(), { ...route, aliases: { ...route.aliases, ...aliases } });
}
export function agentNetSharingAlias(kind: Kind, category: 'members' | 'requests' | 'invitations', id: string): AgentNetSharingRoute | null {
  return owner().vault.routes.find(route => route.kind === kind && route.aliases?.[category]?.includes(id)) ?? null;
}
export function rememberAgentNetSharingGuest(route: AgentNetSharingRoute, memberId?: string): AgentNetSharingRoute {
  const state = owner(), old = state.vault.routes.find(r => r.kind === route.kind && r.resourceId === route.resourceId);
  return remember(state, { ...old, ...route, guest: true, retired: memberId ? false : old?.retired,
    ...(memberId ? { memberId, seed: old?.memberId === memberId && !old.retired ? old.seed : randomBytes(32).toString('base64url') }
      : old?.memberId ? { memberId: old.memberId, seed: old.seed } : {}) }, !!memberId);
}
/** Keep a closed pin so old task records cannot fall back to the official route. */
export function retireAgentNetSharingGuest(kind: Kind, resourceId: string): void {
  const route = agentNetSharingRoute(kind, resourceId);
  if (route?.memberId && !route.retired) remember(owner(), { ...route, retired: true });
}
/** A confirmed leave overrides this origin's display cache and reads already in
 * flight. Fences live only with those reads, so a later admission is not hidden. */
export function forgetAgentNetProviderShareMember(memberId: string, route: AgentNetSharingRoute | null): void {
  const state = owner(), key = providerListKey(true, route), cached = state.lists.get(key);
  if (cached) state.lists.set(key, cached.filter(row => (row as { memberId?: string })?.memberId !== memberId));
  for (const read of state.providerListReads) if (read.key === key) read.departedMembers.add(memberId);
}
/** Save the origin before a mutation: an uncertain create still needs cleanup
 * there after a relay switch or a cold restart, even without its committed ID. */
export function rememberAgentNetSharingService(selected: AgentNetSharingRoute): void {
  const state = owner();
  if (!routeValid(selected) || selected.memberId) throw new Error('INVALID_AGENT_NET_SHARING_SERVICE');
  const services = state.vault.services ?? [];
  if (services.some(r => r.v === selected.v && r.server === selected.server && r.networkId === selected.networkId && r.rootPublicKey === selected.rootPublicKey)) return;
  if (services.filter(r => r.v === selected.v).length >= 1024) throw new Error('AGENT_NET_SHARING_SERVICE_LIMIT');
  save(state, { ...state.vault, services: [...services, selected] }, selected.v);
}
async function syncOrigins(state: Session): Promise<void> {
  state.guard(); if (state.originSync) return state.originSync;
  const api = currentAgentNetClient(); if (!api || api.delegation) return;
  const origins = new Map<string, { server: string; networkId: string; rootPublicKey: string; region: 'cn' | 'global' }>();
  for (const route of [...state.vault.routes, ...(state.vault.services ?? [])]) {
    if (route.v === 3) continue;
    const origin = { server: route.server, networkId: route.networkId, rootPublicKey: route.rootPublicKey, region: route.region };
    origins.set(JSON.stringify(origin), origin);
  }
  const digest = JSON.stringify([api.base, api.certificate.signature, [...origins.values()]]);
  if (state.originDigest === digest && Date.now() - (state.originSyncedAt ?? 0) < 5 * 60_000) return;
  const work = (async () => {
    const found = await syncAgentNetSharingOrigins({ client: api, signer: signer(api.identity), origins: [...origins.values()],
      assertCurrent: state.guard, verifyCertificate, verifySignature }); state.guard();
    let services = state.vault.services ?? [];
    for (const origin of found) if (!services.some(r => r.v === 2 && r.server === origin.server && r.networkId === origin.networkId && r.rootPublicKey === origin.rootPublicKey))
      services = [...services, { ...origin, v: 2, kind: 'shared-task', resourceId: 'origin-discovery', hostDeviceId: 'origin-discovery' }];
    if (services.filter(r => r.v === 2).length > 1024) throw new Error('AGENT_NET_SHARING_SERVICE_LIMIT');
    if (services !== state.vault.services && services.length) save(state, { ...state.vault, services }, 2);
    state.originDigest = digest; state.originSyncedAt = Date.now();
  })().catch(() => { /* Previously pinned resources remain usable during own-relay outages. */ });
  state.originSync = work; try { await work; } finally { if (state.originSync === work) state.originSync = undefined; }
}
export function requestAgentNetSharing(route: AgentNetSharingRoute, path: string, options: SharingRequestOptions): Promise<unknown> {
  const state = owner(), api = business(state, route);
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
export async function checkAgentNetProviderExecutor(input: SharingExecutorInput, signal?: AbortSignal) {
  if (!readDeviceLinkSettings().agentNetEnabled && !session?.vault.routes.some(r => r.kind === 'provider-share' && r.resourceId === input.shareId)) return null;
  const state = owner(), pinned = state.vault.routes.find(r => r.kind === 'provider-share' && r.resourceId === input.shareId);
  if (pinned && !readDeviceLinkSettings().agentNetEnabled) return { active: false as const };
  const selected = selectedAgentNetSharingRoute('provider-share');
  const candidates = pinned ? [pinned] : [...(selected ? [selected] : []), ...state.vault.routes,
    ...(state.vault.services ?? [])].map(r => ({ ...r, kind: 'provider-share' as const, memberId: undefined, seed: undefined }));
  const roots = new Map(candidates.map(r => [originKey(r), r]));
  let failure: unknown;
  for (const route of roots.values()) {
    const client = hostClient(route); if (!client) continue;
    try {
      const result = await checkAgentNetSharingExecutor({ client, sharing: business(state, route), assertCurrent: state.guard }, input, signal);
      if (result.active) rememberAgentNetSharingHost('provider-share', input.shareId, { ...route, hostDeviceId: result.ownerDeviceId });
      return result;
    } catch (error) { state.guard(); if (signal?.aborted) throw error;
      if (pinned) throw error;
      if ((error as { status?: number }).status !== 404) failure = error;
    }
  }
  if (failure && !agentNetAllowsLegacy()) throw failure;
  return null;
}

/** The current worker directory already carries the relay-confirmed, owner-signed authority. */
export function agentNetProviderExecutorProof(input: SharingExecutorInput, pinGeneration?: string) {
  if (isAppSessionBoundaryPending() || !getAuthState().isAuthenticated
    || !readDeviceLinkSettings().agentNetEnabled || input.executorDeviceId !== getDeviceId()) return null;
  const peer = providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId);
  const route = agentNetSharingRoute('provider-share', input.shareId);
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
    const selected = selectedAgentNetSharingRoute('provider-share');
    if (!selected || selected.networkId !== proof.networkId || selected.rootPublicKey !== api.rootPublicKey) return null;
    rememberAgentNetSharingHost('provider-share', input.shareId, { ...selected, hostDeviceId: proof.hostDeviceId });
  }
  return { delegation: proof, generation: executor.generation, expiresAt: executor.expiresAt,
    ownerDeviceId: proof.hostDeviceId, active: true as const };
}

const AGENT_NET_EXECUTOR_PROOF_WAIT_MS = 1_500;

/**
 * When O sends `delegate: grant` over LAN right after POST /grants, the LAN RPC
 * can arrive ahead of the cloud relay's directory push. Wait briefly for shares
 * already known to use Agent-Net before falling back to an HTTP check; return
 * null synchronously when no relay wait applies (e.g. pure V1 legacy shares).
 */
export function waitAgentNetProviderExecutorProof(
  input: SharingExecutorInput,
  generation: string | undefined,
  signal?: AbortSignal,
): Promise<ReturnType<typeof agentNetProviderExecutorProof>> | null {
  if (signal?.aborted || isAppSessionBoundaryPending() || !getAuthState().isAuthenticated
    || !readDeviceLinkSettings().agentNetEnabled || input.executorDeviceId !== getDeviceId()) return null;
  const route = agentNetSharingRoute('provider-share', input.shareId);
  if (route?.retired || route?.memberId) return null;
  const capturedOwner = owner(), selection = agentNetSelectionKey();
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
  if (!route && !immediate && agentNetAllowsLegacy()) return null;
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
      // A whole switch can finish between ticks. Never inspect or pin a proof
      // from the replacement owner/relay, even when it is already healthy.
      assertCurrent();
      if (!readDeviceLinkSettings().agentNetEnabled || !hasLiveRelay()) return null;
      const found = agentNetProviderExecutorProof(input, generation);
      if (found && (generation === undefined || found.generation === generation)) return found;
    }
    signal?.throwIfAborted();
    return null;
  })();
}

/** The guest's authenticated relay directory can confirm an already joined share during a list outage. */
export function hasAgentNetProviderGuestRoute(shareId: string, memberId: string, ownerDeviceId: string): boolean {
  if (isAppSessionBoundaryPending() || !getAuthState().isAuthenticated || !getCurrentUserId()) return false;
  const state = owner();
  const route = state.vault.routes.find(row => row.kind === 'provider-share' && row.resourceId === shareId);
  if (!route || route.retired || route.memberId !== memberId || route.hostDeviceId !== ownerDeviceId
    || !state.unavailableProviderOrigins.has(providerListKey(true, route))) return false;
  const live = state.sockets.get(connectionKey(route));
  const proof = live?.socket.scopedPeerTarget(providerShareHostPeer(shareId, ownerDeviceId))?.delegation;
  return !!proof && proof.kind === 'provider-share' && proof.networkId === route.networkId && proof.resourceId === shareId
    && proof.scope?.memberId === memberId && proof.hostDeviceId === ownerDeviceId && proof.expiresAt > Date.now()
    && proof.executors?.some(executor => executor.expiresAt > Date.now()) === true;
}
/** Close-only cleanup for an outgoing account. Credentials, endpoints and pins
 * are captured before the boundary; nothing refreshes into the next account.
 *
 * Runs inside account teardown, after the app-session boundary is already
 * pending. `owner()` and the ordinary network accessors refuse that window by
 * design, so this reads the outgoing owner's live session (its scope key cannot
 * have advanced yet — the owner commit happens after teardown) or, failing that,
 * its vault without publishing a session, and resolves each hosted route's
 * authority synchronously here. Never throw: a throw aborted every account
 * switch after its services were already torn down. */
export function captureAgentNetSharingBoundaryClose(token: string, authBase: string) {
  const live = session?.key === activeOwnerScopeKey() ? session : null;
  let vault = live?.vault ?? null;
  if (!vault && getCurrentUserId()) { try { vault = readVault(true).vault; } catch { /* Unreadable vault: legacy close and journal retry still apply. */ } }
  if (!vault) return () => null;
  const committed = live?.committed ?? new Map<string, { route: AgentNetSharingRoute; member: AgentNetClient }>();
  const routes = vault.routes.filter(r => r.kind === 'shared-task' && !r.memberId);
  const seeds = vault.seeds, deviceId = getDeviceId();
  // Resolve each hosted route's authority now, while the outgoing owner is still
  // current; a null capture must not mask a committed create's own member client.
  const captured = new Map(routes.map(route => [route.resourceId, { route, member: hostClient(route, true) }]));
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
  const route = agentNetSharingRoute(kind, resourceId); if (!route) return null;
  return buildAgentNetSharingInvitation(publicReceipt(route, invitation), route.server, app);
}
export function agentNetSharingInvitationRoute(input: string, kind: Kind): { route: AgentNetSharingRoute; invitation: string } | null {
  const parsed = parseAgentNetSharingInvitation(input, kind); if (!parsed) return null;
  const { invitation, ...receipt } = parsed.receipt, route: AgentNetSharingRoute = { ...receipt, server: parsed.server, guest: true };
  const pinned = agentNetSharingRoute(kind, route.resourceId);
  if (pinned && (pinned.v !== route.v || pinned.server !== route.server || pinned.networkId !== route.networkId || pinned.rootPublicKey !== route.rootPublicKey
    || pinned.hostDeviceId !== route.hostDeviceId || pinned.region !== route.region)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
  assertPrivateGuest(route);
  return { route, invitation };
}
/** Each origin is its own authority. A failed origin retains its last display
 * rows, but is explicitly unavailable for permission/freshness decisions. */
export async function listAgentNetProviderShares(received: boolean, legacy: () => Promise<unknown>): Promise<unknown | null> {
  const state = owner(), selected = selectedAgentNetSharingRoute('provider-share');
  await syncOrigins(state);
  const known = state.vault.routes.filter(r => r.kind === 'provider-share');
  const origins = new Map<string, AgentNetSharingRoute>();
  for (const route of [...(selected ? [selected] : []), ...known, ...(state.vault.services ?? []).map(r => ({ ...r, kind: 'provider-share' as const }))]) {
    if (received || !route.memberId && hostClient(route)) origins.set(listIdentityKey(route), route);
  }
  if (!selected && known.length === 0 && origins.size === 0) return null;
  const path = '/api/device-link/provider-shares' + (received ? '/received' : '');
  const sources = [...origins.values()].map(route => ({ route, key: providerListKey(received, route), departedMembers: new Set<string>(),
    work: (signal: AbortSignal) => business(state, route).request(path, { method: 'GET', signal }) }));
  if (agentNetAllowsLegacy()) sources.push({ route: undefined as unknown as AgentNetSharingRoute, key: providerListKey(received),
    departedMembers: new Set<string>(), work: () => legacy() });
  if (received) for (const source of sources) state.providerListReads.add(source);
  const throttleOwner = directoryThrottleMembershipOf(state.key);
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12_000);
  const values: PromiseSettledResult<unknown>[] = new Array(sources.length); let cursor = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(4, sources.length) }, async () => {
      for (;;) {
        const i = cursor++; if (i >= sources.length) break;
        const source = sources[i];
        const deadline = received ? directoryRetryDeadline(throttleOwner, source.key) : 0;
        if (deadline) {
          values[i] = { status: 'rejected', reason: { status: 429 } };
          continue;
        }
        try {
          state.guard();
          if (controller.signal.aborted) throw new Error('AGENT_NET_DIRECTORY_DEADLINE');
          const value = await source.work(controller.signal);
          const rows = (value as { shares?: unknown })?.shares;
          if (!Array.isArray(rows) || rows.length > 10_000) throw new Error('INVALID_AGENT_NET_PROVIDER_LIST');
          values[i] = { status: 'fulfilled', value: rows };
        } catch (reason) {
          const failure = reason as { status?: number; statusCode?: number; code?: string; retryAt?: number } | null | undefined;
          if (received && ((failure?.statusCode ?? failure?.status) === 429 || failure?.code === 'RATE_LIMITED')) {
            state.guard();
            const retryAt = failure?.retryAt;
            recordDirectoryRetryDeadline(throttleOwner, source.key,
              typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000);
          }
          values[i] = { status: 'rejected', reason };
        }
      }
    }));
  } finally {
    clearTimeout(timer); controller.abort();
    for (const source of sources) state.providerListReads.delete(source);
  }
  state.guard();
  const denied = new Set<string>();
  if (received) for (const [i, result] of values.entries()) {
    const key = sources[i].key;
    const status = result.status === 'rejected' ? result.reason?.statusCode ?? result.reason?.status : undefined;
    if (result.status === 'rejected' && (result.reason instanceof TypeError || result.reason?.name === 'TimeoutError'
      || result.reason?.name === 'AbortError' || result.reason?.message === 'AGENT_NET_DIRECTORY_DEADLINE'
      || status === 0 || status === 429 || status >= 500 && status < 600)) {
      state.unavailableProviderOrigins.add(key);
    } else state.unavailableProviderOrigins.delete(key);
    if (status === 401 || status === 403) denied.add(key);
  }
  if (values.length === 0 || !denied.size && values.every(v => v.status === 'rejected')) throw new Error('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
  const rows = new Map<string, unknown>(), unavailable = new Set<string>();
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i], result = values[i];
    if (denied.has(source.key)) {
      state.lists.delete(source.key);
      continue;
    }
    const listed = result.status === 'fulfilled' ? result.value as unknown[] : state.lists.get(source.key) ?? [];
    const items = source.departedMembers.size
      ? listed.filter(row => !source.departedMembers.has((row as { memberId?: string })?.memberId ?? '')) : listed;
    if (result.status === 'fulfilled') state.lists.set(source.key, items);
    else if (source.route) for (const route of known.filter(r => listIdentityKey(r) === listIdentityKey(source.route))) unavailable.add(route.resourceId);
    for (const item of items) {
      const row = item as { shareId: string; hostDeviceId: string; memberId?: string; status?: string; members?: { memberId: string }[]; requests?: { requestId: string; linkId?: string }[] };
      if (!row || typeof row.shareId !== 'string' || rows.has(row.shareId)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      rows.set(row.shareId, item);
      if (result.status === 'rejected') { unavailable.add(row.shareId); continue; }
      if (!source.route) continue;
      let route = known.find(r => r.resourceId === row.shareId);
      if (!received && row.hostDeviceId === getDeviceId()) {
        rememberAgentNetSharingHost('provider-share', row.shareId, resourceRoute(source.route, 'provider-share', row.shareId, row.hostDeviceId));
        route = agentNetSharingRoute('provider-share', row.shareId)!;
      } else if (received && row.memberId) {
        route = rememberAgentNetSharingGuest(resourceRoute(source.route, 'provider-share', row.shareId, row.hostDeviceId), row.memberId);
      }
      if (route) rememberAgentNetSharingAliases(route, { members: row.memberId ? [row.memberId] : row.members?.map(m => m.memberId) ?? [],
        requests: row.requests?.map(r => r.requestId) ?? route.aliases?.requests ?? [],
        invitations: [...new Set([...(route.aliases?.invitations ?? []), ...(row.requests?.flatMap(r => r.linkId ? [r.linkId] : []) ?? [])])] });
      if (received && row.memberId && row.status === 'active') reviveMemberConnection(state, agentNetSharingRoute('provider-share', row.shareId)!);
    }
    if (received && source.route && result.status === 'fulfilled') {
      const ids = new Set(items.map(r => (r as { shareId: string }).shareId));
      for (const route of known) if (route.memberId && listIdentityKey(route) === listIdentityKey(source.route) && !ids.has(route.resourceId)) retireAgentNetSharingGuest('provider-share', route.resourceId);
    }
  }
  return { shares: [...rows.values()], unavailableShareIds: [...unavailable],
    ...(values.some(v => v.status === 'rejected') ? { authorityIncomplete: true } : {}) };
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
  remember(state, { ...route, retired: false, memberId: value.memberId, seed: old?.memberId === value.memberId && !old.retired ? old.seed : randomBytes(32).toString('base64url') }, true);
  return value;
}
/** Merge independent authority lists without interpreting a failed service as
 * deletion. The Host still fetches/validates each available resource's snapshot. */
export async function listAgentNetSharedTasks(legacy: () => Promise<unknown>): Promise<unknown | null> {
  const selected = selectedAgentNetSharingRoute('shared-task');
  const state = owner(); await syncOrigins(state);
  const known = state.vault.routes.filter(r => r.kind === 'shared-task');
  if (!selected && known.length === 0 && !state.vault.services?.length) return null;
  const services = new Map<string, AgentNetSharingRoute>();
  for (const route of [...(selected ? [selected] : []), ...known, ...(state.vault.services ?? []).map(r => ({ ...r, kind: 'shared-task' as const }))]) services.set(listIdentityKey(route), route);
  const db = getCurrentDbClientSnapshot();
  const journal = db ? await createSharedTaskJournal(db.client).latest() : [];
  state.guard();
  const oldIds = journal.filter(item => !known.some(r => r.resourceId === item.sharedTaskId)).map(item => item.sharedTaskId);
  const sources: Array<{ route?: AgentNetSharingRoute; ids: string[]; work(signal: AbortSignal): Promise<unknown> }> = [...services.values()].map(route => ({
    route, ids: known.filter(r => listIdentityKey(r) === listIdentityKey(route)).map(r => r.resourceId),
    work: signal => business(state, route).request('/api/device-link/shared-tasks', { method: 'GET', signal }),
  }));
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
  for (let i = 0; i < values.length; i++) {
    const value = values[i], source = sources[i];
    if (value.status === 'rejected') { for (const id of source.ids) unavailable.add(id); continue; }
    const rows = (value.value as { sharedTasks?: unknown })?.sharedTasks;
    if (!Array.isArray(rows) || rows.length > 10_000) throw new Error('INVALID_AGENT_NET_SHARED_TASK_LIST');
    const origin = source.route;
    const member = origin?.v === 3 ? hostClient(origin) : null;
    const subject = origin?.v === 3 ? member?.certificate.subject ?? privateSubject(state, origin)
      : origin ? agentNetSharingSubject(getCurrentUserId()!, getActiveAuthRealm(), origin.region) : getCurrentUserId();
    for (const item of rows) {
      const row = item as { sharedTaskId?: unknown; hostDeviceId?: unknown; ownerAccountId?: unknown };
      if (typeof row?.sharedTaskId !== 'string') throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      const owned = !!member && row.ownerAccountId === member.certificate.subject;
      if (items.has(row.sharedTaskId)) {
        const previous = privateRows.get(row.sharedTaskId);
        if (!previous || origin?.v !== 3 || previous.owned === owned || previous.route.networkId !== origin.networkId
          || previous.route.rootPublicKey !== origin.rootPublicKey || previous.subject !== row.ownerAccountId
          || previous.device !== row.hostDeviceId) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        // A guest can subsequently pair with the owner's network. Keep the certified owner entry.
        if (!owned) continue;
      }
      items.set(row.sharedTaskId, owned ? { ...row, ownerAccountId: getCurrentUserId() } : item);
      if (origin?.v === 3) privateRows.set(row.sharedTaskId, { route: origin, subject: row.ownerAccountId, device: row.hostDeviceId, owned });
      if (origin && row.ownerAccountId === subject && row.hostDeviceId === getDeviceId()) {
        remember(state, resourceRoute(origin, 'shared-task', row.sharedTaskId, row.hostDeviceId));
      } else if (origin && row.ownerAccountId !== subject && typeof row.hostDeviceId === 'string' && !known.some(r => r.resourceId === row.sharedTaskId && !r.retired)) {
        const route = resourceRoute(origin, 'shared-task', row.sharedTaskId, row.hostDeviceId);
        rememberAgentNetSharingGuest(route);
        try {
          const detail = await business(state, route).request<{ status: string; guests: { accountId: string; memberId: string }[] }>(
            '/api/device-link/shared-tasks/' + encodeURIComponent(row.sharedTaskId), { method: 'GET', signal: AbortSignal.timeout(3000) });
          const subject = route.v === 3 ? privateSubject(state, route) : agentNetSharingSubject(getCurrentUserId()!, getActiveAuthRealm(), route.region);
          const member = detail.status === 'active' && detail.guests?.find(g => g.accountId === subject);
          if (member && typeof member.memberId === 'string') rememberAgentNetSharingGuest(route, member.memberId);
        } catch { unavailable.add(row.sharedTaskId); }
      }
    }
  }
  return { sharedTasks: [...items.values()], unavailableSharedTaskIds: [...unavailable],
    ...(values.some(value => value.status === 'rejected') ? { authorityIncomplete: true } : {}) };
}
function installRoute(state: Session, route: AgentNetSharingRoute): void {
  const target = binding;
  if (!target || target.session !== state || target.pins.has(keyOf(route.kind, route.resourceId))) return;
  state.guard();
  const active = currentAgentNetClient(), member = hostClient(route);
  if (route.retired || !route.memberId && !member) {
    target.pins.set(keyOf(route.kind, route.resourceId), target.client.registerScopedConnection(route, 'blocked'));
    target.via.set(keyOf(route.kind, route.resourceId), 'blocked');
    return; // Pending/unavailable credentials cannot fall through to V1.
  }
  const primary = !!member && active?.rootPublicKey === member.rootPublicKey
    && active.certificate.networkId === member.certificate.networkId;
  // An own route on another network is gated by this device's Agent-Net switch (the guard below). While the switch is
  // off its connection could never connect and would only retry; it stays blocked until the switch rebinds the routes.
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
        const pin = state.vault.routes.find(r => r.kind === route.kind && r.resourceId === route.resourceId);
        // A guest admission was joined explicitly over V2 and has no V1 path to fall back to, so
        // the 「新版连接」toggle (this device's own network) does not gate it; own routes still do.
        if (binding !== target || !route.memberId && !readDeviceLinkSettings().agentNetEnabled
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
      scoped = new DeviceLinkClient({ ...target.options, scopedPeersOnly: true, frameAuth: undefined, directRuntime: undefined,
        getWsUrl: () => route.server.replace(/^http/, 'ws') + '/api/agent-net' + (lease ? '/guest' : '') + '/ws',
        transportAllowed: () => { try { guard(); return true; } catch { return false; } },
        getToken: async () => { guard(); return 'agent-net-scoped-node'; },
        createWebSocket: async () => {
          guard();
          let api = member;
          let startedAt = Date.now();
          let stage: 'acquire' | 'connect' = lease ? 'acquire' : 'connect';
          diagnostic({ stage, outcome: 'started' });
          try {
            if (lease && identity) {
              const delegation = await lease.acquire(); guard();
              diagnostic({ stage, outcome: 'ok', grant: delegation, startedAt });
              api = new AgentNetClient(route.server, identity, delegation.issuerCertificate, route.rootPublicKey, delegation, { fetch: outboundFetch,
                createWebSocket: (url, options) => openLinkWebSocket('agent-net', url, options) });
            }
            if (!api) throw new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE');
            stage = 'connect'; startedAt = Date.now();
          } catch (error) {
            diagnostic({ stage, outcome: 'failed', error, startedAt }); throw error;
          }
          // The callback exists before open; its lease snapshot belongs to that
          // exact network connection, including a replacement not yet committed.
          const live = { api };
          let socket: Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
          try { socket = await openScopedAgentNetAppSocket(api, guard, (closeCode, serverReason, _localReason, grant) => {
            diagnostic({ stage: 'relay-close', outcome: 'closed', grant, closeCode, serverReason });
          }); guard(); }
          catch (error) { diagnostic({ stage, outcome: 'failed', error, grant: api.delegation, startedAt }); throw error; }
          diagnostic({ stage, outcome: 'ok', grant: api.delegation, startedAt });
          state.sockets.set(key, Object.assign(live, { socket }));
          let renewal: ReturnType<typeof setTimeout> | undefined, ended = false;
          const schedule = (retry = false) => {
            if (ended || !lease || !identity || !live.api.delegation) return;
            renewal = setTimeout(() => { void renew(); }, retry ? 5000 : Math.max(1000, live.api.delegation.expiresAt - Date.now() - 60_000)); renewal.unref();
          };
          const renew = async () => {
            let startedAt = Date.now(), grant = live.api.delegation;
            let stage: 'renew' | 'replace' = 'renew';
            try {
              guard(); if (ended || state.sockets.get(key) !== live || !lease || !identity) return;
              diagnostic({ stage, outcome: 'started', grant: live.api.delegation });
              const delegation = await lease.acquire(); guard(); if (ended || state.sockets.get(key) !== live) return;
              grant = delegation;
              diagnostic({ stage, outcome: 'ok', grant: delegation, startedAt });
              stage = 'replace'; startedAt = Date.now();
              const next = new AgentNetClient(route.server, identity, delegation.issuerCertificate, route.rootPublicKey, delegation, live.api.transport);
              await socket.replaceClient(next); guard(); live.api = next;
              diagnostic({ stage, outcome: 'ok', grant: delegation, startedAt }); schedule();
            } catch (error) { if (!ended && state.sockets.get(key) === live) {
              diagnostic({ stage, outcome: 'failed', grant, activeGrant: stage === 'replace' ? live.api.delegation : undefined,
                error, startedAt, retryMs: 5000 }); schedule(true);
            } }
          };
          schedule(); socket.once('close', (closeCode: number) => {
            diagnostic({ stage: 'close', outcome: 'closed', grant: live.api.delegation, closeCode });
            ended = true; if (renewal) clearTimeout(renewal);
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
    // The primary connection just came up (prepareAgentNetSharingPrimary): moved shares can connect now.
    ensureLinkedProviderShares();
    return binding.stop;
  }
  binding?.stop();
  const state = owner();
  const unprefer = client.preferPrimaryScopedConnection(isAgentNetActive);
  // The routed client keeps a released resource retired until it is registered again; so do its sessions.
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
  // Device Link shares moved to Agent-Net follow the same switch, account and relay selection (agentNetLinkedShares.ts).
  unbindLinked = bindLinkedProviderShares(client, options);
  return target.stop;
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

/**
 * 纯内存只读投影：汇总本机 Agent-Net 上已登记或已建链的跨账号供应商分享路由。
 * 不读盘、不拨号、不发探测帧，供「远程连接 → 远程供应商」拓扑零开销读取。
 * 只在主连接走 Agent-Net 时调用；`carriedByPrimary(peer)` 回答该 peer 是否由主连接承载——
 * 没登记 Agent-Net 分享路由、又不在主连接上的，落在 Device Link 兼容连接上（2026-11-26 用户要求写出实际协议）。
 */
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
        // 已登记的分享路由要么在 Agent-Net 主连接上，要么是专用的 Agent-Net 分享连接。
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
      // Device Link 兼容连接（旧版分享 / 旧跨账号连接）只经官方中转的 WebSocket；它的中转往返这里拿不到，不借用 Agent-Net 主中转的值。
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
}
