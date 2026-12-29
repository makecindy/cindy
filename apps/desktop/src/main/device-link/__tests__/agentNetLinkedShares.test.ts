import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, verifyDelegation, verifyRequestProof, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { resetAgentNetClockOffsets, type Delegation, type DelegationRequest } from '@cindy/agent-net-protocol';
import { RoutedDeviceLinkClient, providerShareGuestPeer, providerShareHostPeer, type ProviderShareReceived } from '@cindy/device-link';

const OFFICIAL = 'https://agent-net.example.test';
const state = vi.hoisted(() => ({ key: 'owner-a', selfDeviceId: 'self-device', files: new Map<string, string>(), writes: 0, asyncWrites: 0,
  onAsyncRename: null as null | (() => Promise<void>), writeFail: false, warn: vi.fn(), http: vi.fn(), card: vi.fn(),
  api: null as any, active: true, agentNetEnabled: true, linkedSupported: true, onlyEncrypted: false, relayConnected: true,
  sessionRoute: null as null | ((peer: string) => unknown), openSocket: vi.fn(), scopedTarget: vi.fn(), executorCert: vi.fn(),
  readSettings: vi.fn((_forceRead?: boolean, _maxAgeMs?: number) => ({ agentNetEnabled: true })),
  delegationListeners: new Set<() => void>(), refreshDirectory: vi.fn() }));
vi.mock('node:fs', () => ({ default: {
  existsSync: (file: string) => state.files.has(file), statSync: (file: string) => ({ size: state.files.get(file)?.length ?? 0 }),
  readFileSync: (file: string) => state.files.get(file), mkdirSync() {},
  writeFileSync(file: string, data: string) { if (state.writeFail) throw new Error('ENOSPC'); state.writes++; state.files.set(file, data); },
  renameSync(from: string, to: string) { state.files.set(to, state.files.get(from)!); state.files.delete(from); },
  rmSync: (file: string) => state.files.delete(file),
  promises: {
    async mkdir() {},
    async writeFile(file: string, data: string) { state.asyncWrites++; state.files.set(file, data); },
    async rename(from: string, to: string) {
      if (state.onAsyncRename) await state.onAsyncRename();
      state.files.set(to, state.files.get(from)!); state.files.delete(from);
    },
    async rm(file: string) { state.files.delete(file); },
  },
} }));
vi.mock('electron', () => ({ safeStorage: {
  encryptString: (value: string) => Buffer.from('unit-vault:' + value),
  decryptString: (value: Buffer) => value.toString().slice('unit-vault:'.length),
} }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn: state.warn, debug() {}, error() {} }) }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => state.key, getDataOwnerLifetime: () => 0,
  isAppSessionBoundaryPending: () => false }));
vi.mock('../../authManager.js', () => ({ getCurrentUserId: () => 'account-' + state.key, getDeviceId: () => state.selfDeviceId,
  getActiveAuthRealm: () => 'global', getAuthState: () => ({ isAuthenticated: true }) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: (key: string) => key === 'agentNetApiBaseUrl' ? OFFICIAL : 'https://auth.example.test' }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: state.card }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: state.http }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => null }));
vi.mock('../../localDb/sharedTasks.js', () => ({ createSharedTaskJournal: () => ({ latest: async () => [] }) }));
vi.mock('../selfHostedRelayConfig.js', () => ({ secureStorageAvailable: () => true, readRelayConfig: () => null,
  relayDataPath: (_area: string, file: string) => '/unit-only-vault/' + state.key + '/' + file }));
vi.mock('../selfHostedRelayRouting.js', () => ({ activeSelfHostedRelay: () => null }));
vi.mock('../settings-store.desktop.js', () => ({
  readDeviceLinkSettings: (forceRead?: boolean, maxAgeMs?: number) => {
    state.readSettings(forceRead, maxAgeMs);
    return { agentNetEnabled: state.agentNetEnabled };
  },
}));
vi.mock('../linkWebSocket.desktop.js', () => ({ openLinkWebSocket: () => { throw new Error('NO_REAL_SOCKETS'); } }));
vi.mock('../agentNetOfficial.js', () => ({ officialAgentNetBase: () => OFFICIAL, currentOfficialAgentNetClient: () => state.api,
  outgoingOfficialAgentNetClient: () => state.api }));
vi.mock('../agentNetRuntime.js', () => ({ currentAgentNetClient: () => state.active ? state.api : null, isAgentNetActive: () => state.active,
  supportsLinkedProviderShares: () => state.linkedSupported, agentNetRequiresEncryption: () => state.onlyEncrypted,
  supportsPrivateAgentNetSharing: () => false, currentAgentNetScopedTarget: state.scopedTarget,
  currentAgentNetExecutorCertificate: state.executorCert, openScopedAgentNetAppSocket: state.openSocket,
  outgoingAgentNetClient: () => state.api, outgoingAgentNetClientForRelay: () => null, agentNetClientForRelay: () => null,
  agentNetAllowsLegacy: () => true, agentNetSelectionKey: () => 'official', agentNetPeerSnapshot: () => null,
  agentNetRelayRoute: () => null, agentNetRelayConnected: () => state.relayConnected,
  onAgentNetDelegationsChange: (listener: () => void) => { state.delegationListeners.add(listener); return () => { state.delegationListeners.delete(listener); }; },
  refreshCurrentAgentNetDirectory: () => state.refreshDirectory(),
  setAgentNetScopedSessionRoute: (route: (peer: string) => unknown) => { state.sessionRoute = route; } }));
import { agentNetProviderShareRoutes, agentNetSharingRoute, bindAgentNetSharing, stopAgentNetSharing } from '../agentNetSharing.js';
import { sharingVaultFiles } from '../agentNetSharingVaultCore.js';
import { __testing, ensureLinkedProviderShares, grantLinkedProviderShareExecutor, handleProviderShareAgentNetLink,
  hasLinkedProviderShareGuest, isLinkedProviderShareConnecting, linkReceivedProviderShares, linkedProviderShareAdmission,
  linkedProviderShareExecutorProof, linkedProviderShareMediaClient, linkedProviderShareMediaTarget,
  noteLinkedProviderShareExecutor, onLinkedProviderShareSocketState, reconcileLinkedProviderShares,
  revokeLinkedProviderShareExecutor, revokeLinkedProviderShareGuests, setLinkedShareControlTransport,
  waitLinkedProviderShareExecutorProof, waitLinkedProviderShareSocket, wakeLinkedProviderShares } from '../agentNetLinkedShares.js';
import { PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL } from '../../../shared/providerShareAgentNetLink.js';

function unitIdentityCard() {
  const iat = Math.floor(Date.now() / 1000), exp = iat + 300;
  return { card: ['e30', Buffer.from(JSON.stringify({ iat, exp })).toString('base64url'), 'unit-signature'].join('.'),
    expiresAt: new Date(exp * 1000).toISOString() };
}
function accountNetwork(deviceId: string, subject: string) {
  const identity = generateIdentity(deviceId), { root, bootstrap } = createPrivateNetwork('Unit ' + subject, identity);
  const certificate = issueCertificate(root, { networkId: 'account:' + subject, subject, identity, role: 'owner' });
  return { root, identity, certificate, rootPublicKey: bootstrap.rootPublicKey };
}
const request = (guest: Identity, overrides: Partial<DelegationRequest> = {}): DelegationRequest => ({ id: '00000000-0000-4000-8000-000000000001',
  kind: 'provider-share', networkId: 'account:account-owner-a', hostDeviceId: 'self-device', resourceId: 'share-1', guestDeviceId: guest.deviceId,
  guestSigningKey: guest.signingKey, guestTransportKey: guest.transportKey, scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 },
  requestedAt: Date.now(), expiresAt: Date.now() + 60_000, ...overrides });
const share = (overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived => ({ shareId: 'share-1', memberId: 'member-1',
  providerId: 'claude', providerLabel: 'Remote', hostDeviceId: 'remote-host', deviceName: 'Owner',
  owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true, ...overrides });
const calls = (method: string, suffix: string) => state.http.mock.calls.filter(([url, init]) =>
  String(url).endsWith(suffix) && ((init as RequestInit | undefined)?.method ?? 'GET') === method);

beforeEach(() => {
  vi.spyOn(sharingVaultFiles, 'read').mockImplementation((_root, file) => state.files.get(file) ?? null);
  vi.spyOn(sharingVaultFiles, 'publish').mockImplementation((_root, file, cipher, check) => {
    check();
    if (state.writeFail) throw new Error('ENOSPC');
    state.writes++;
    state.files.set(file, cipher);
  });
  state.key = 'owner-a'; state.selfDeviceId = 'self-device'; state.files.clear(); state.writes = 0; state.asyncWrites = 0; state.onAsyncRename = null; state.active = true;
  state.agentNetEnabled = true; state.linkedSupported = true; state.onlyEncrypted = false; state.relayConnected = true;
  state.http.mockReset(); state.card.mockReset(); state.openSocket.mockReset(); state.scopedTarget.mockReset(); state.executorCert.mockReset();
  state.readSettings.mockReset(); state.warn.mockReset(); state.delegationListeners.clear(); state.refreshDirectory.mockReset();
  state.card.mockImplementation(async () => unitIdentityCard());
  const own = accountNetwork('self-device', 'account-owner-a');
  state.api = new AgentNetClient(OFFICIAL, own.identity, own.certificate, own.rootPublicKey, undefined, { fetch: state.http });
});
afterEach(() => { stopAgentNetSharing(); __testing.reset(); resetAgentNetClockOffsets(); vi.useRealTimers(); });

it('registers a guest key only on a capable official service and admits exactly that key until the member is revoked', async () => {
  const guest = generateIdentity('guest-laptop'), peer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  const keys = { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey } as const;
  state.active = false;
  await expect(handleProviderShareAgentNetLink(peer, keys)).resolves.toEqual({ unavailable: 'agent-net-off' });
  state.active = true; state.linkedSupported = false;
  await expect(handleProviderShareAgentNetLink(peer, keys)).resolves.toEqual({ unavailable: 'relay-unsupported' });
  expect(state.http).not.toHaveBeenCalled();
  state.linkedSupported = true;
  await expect(handleProviderShareAgentNetLink(providerShareHostPeer('share-1', 'self-device'), keys)).rejects.toThrow('INVALID_PARAMS');

  state.http.mockImplementation(async (url: string) => String(url).endsWith('/provider-shares/linked')
    ? Response.json({ shareId: 'share-1', linked: true }) : Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
  await expect(handleProviderShareAgentNetLink(peer, keys)).resolves.toEqual({ route: { server: OFFICIAL,
    networkId: 'account:account-owner-a', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'self-device', region: 'global' } });
  const [linked] = calls('POST', '/api/agent-net/sharing/provider-shares/linked');
  expect(JSON.parse(String((linked[1] as RequestInit).body))).toEqual({ shareId: 'share-1' });
  expect(new Headers((linked[1] as RequestInit).headers).get('x-agent-net-authorization')).toMatch(/^AgentNet /);

  expect(linkedProviderShareAdmission(request(guest))).toBe(true);
  const other = generateIdentity('guest-laptop');
  expect(linkedProviderShareAdmission(request(guest, { guestSigningKey: other.signingKey, guestTransportKey: other.transportKey }))).toBe(false);
  expect(linkedProviderShareAdmission(request(guest, { scope: { memberId: 'member-2', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(false);
  expect(linkedProviderShareAdmission(request(guest, { guestDeviceId: 'guest-phone' }))).toBe(false);
  expect(linkedProviderShareAdmission(request(guest, { resourceId: 'native-share' }))).toBeNull();
  __testing.reset();
  expect(linkedProviderShareAdmission(request(guest))).toBe(true);
  const signed = createDelegation(state.api.identity, state.api.certificate, { kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 }, guest });
  state.scopedTarget.mockReturnValue({ relayId: 'guest:' + signed.id, transportKey: guest.transportKey, delegation: signed });
  expect(linkedProviderShareMediaTarget(peer)).toBeNull();
  setLinkedShareControlTransport(controller => controller === peer);
  expect(linkedProviderShareMediaTarget(peer)).toMatchObject({ recipient: 'guest:' + signed.id, grantId: signed.id });

  const grant = (id: string, resourceId: string) => ({ id, kind: 'provider-share', resourceId, guestDeviceId: guest.deviceId, scope: { memberId: 'member-1' } });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => String(url).endsWith('/api/agent-net/grants') && init?.method === 'GET'
    ? Response.json({ grants: [grant('11111111-1111-4111-8111-111111111111', 'share-1'), grant('22222222-2222-4222-8222-222222222222', 'share-2')] })
    : Response.json({ deleted: true }));
  revokeLinkedProviderShareGuests(controller => controller === peer);
  expect(linkedProviderShareAdmission(request(guest))).toBe(false);
  await vi.waitFor(() => expect(calls('DELETE', '/api/agent-net/grants/11111111-1111-4111-8111-111111111111')).toHaveLength(1));
  expect(calls('DELETE', '/api/agent-net/grants/22222222-2222-4222-8222-222222222222')).toHaveLength(0);

  reconcileLinkedProviderShares(new Map([['share-1', new Set(['member-1'])]]));
  expect(calls('POST', '/provider-shares/linked/share-1/remove')).toHaveLength(0);
  reconcileLinkedProviderShares(new Map());
  expect(linkedProviderShareAdmission(request(guest))).toBe(false);
  expect(linkedProviderShareMediaTarget(peer)).toBeNull();
  await vi.waitFor(() => expect(calls('POST', '/api/agent-net/sharing/provider-shares/linked/share-1/remove')).toHaveLength(1));
  await vi.waitFor(() => expect(linkedProviderShareAdmission(request(guest))).toBeNull());
});

it('keeps a deleted share queued for removal until the service confirms, retrying at most every 10 minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const guest = generateIdentity('guest-laptop'), peer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  let removal: 'fail' | 'ok' = 'fail';
  state.http.mockImplementation(async (url: string) => String(url).endsWith('/provider-shares/linked') ? Response.json({ shareId: 'share-1', linked: true })
    : String(url).endsWith('/linked/share-1/remove') ? removal === 'ok' ? Response.json({ removed: true })
      : Response.json({ error: { code: 'SERVICE_UNAVAILABLE' } }, { status: 503 }) : Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
  await handleProviderShareAgentNetLink(peer, { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey });
  const removals = () => calls('POST', '/api/agent-net/sharing/provider-shares/linked/share-1/remove').length;
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  state.active = false;
  reconcileLinkedProviderShares(new Map());
  expect(removals()).toBe(0);
  state.active = true;
  reconcileLinkedProviderShares(new Map());
  await vi.waitFor(() => expect(removals()).toBe(1));
  await settle();
  expect(linkedProviderShareAdmission(request(guest))).toBe(false);
  reconcileLinkedProviderShares(new Map());
  expect(removals()).toBe(1);
  removal = 'ok'; vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
  reconcileLinkedProviderShares(new Map());
  await vi.waitFor(() => expect(removals()).toBe(2));
  await vi.waitFor(() => expect(linkedProviderShareAdmission(request(guest))).toBeNull());
  reconcileLinkedProviderShares(new Map());
  expect(removals()).toBe(2);
});

it('reports an old service when linking returns 404 instead of failing the guest', async () => {
  const guest = generateIdentity('guest-laptop'), peer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  state.http.mockResolvedValue(Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
  await expect(handleProviderShareAgentNetLink(peer, { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey }))
    .resolves.toEqual({ unavailable: 'relay-unsupported' });
  expect(linkedProviderShareAdmission(request(guest))).toBeNull();
});

class FakeSocket extends EventEmitter {
  deviceId = 'self-device'; bufferedAmount = 0; target: unknown = null;
  targets = new Map<string, unknown>();
  send() {} terminate() { this.close(); } close() { this.emit('close', 1000); }
  onDrain() {} async replaceClient() {} supports() { return true; } knowsPeer() { return false; } certificateFor() { return undefined; }
  scopedPeerTarget(peer: string) { return this.targets.get(peer) ?? this.target; } pathTo() { return null; } peerSnapshot() { return null; }
}
function bindGuest() {
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  return bindAgentNetSharing(new RoutedDeviceLinkClient(options), options);
}

it('moves an active Device Link share onto Agent-Net once, and routes its sessions and attachments there only while connected', async () => {
  const host = accountNetwork('remote-host', 'remote-owner'), hostPeer = providerShareHostPeer('share-1', 'remote-host');
  const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' };
  let keys: { signingKey: string; transportKey: string } | null = null;
  const invoke = vi.fn(async (_target: string, _channel: string, args: unknown[]) => {
    keys = args[0] as typeof keys; return { ok: true as const, result: { route } };
  });
  let delegation: ReturnType<typeof createDelegation> | null = null;
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    delegation = createDelegation(host.identity, host.certificate, { kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
      guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } });
    return Response.json({ id: delegation.id, status: 'ready', networkId: route.networkId, rootPublicKey: host.rootPublicKey,
      certificate: host.certificate, delegation });
  });
  const sockets: FakeSocket[] = [];
  state.openSocket.mockImplementation(async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; });
  const stop = bindGuest();
  const input = { received: [share()], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke };
  expect(state.sessionRoute!(hostPeer)).toBe('primary');
  linkReceivedProviderShares(input);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('share:share-1', PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
    [{ version: 1, signingKey: keys!.signingKey, transportKey: keys!.transportKey }]);
  const [transport] = calls('POST', '/api/agent-net/sharing/transport');
  expect(JSON.parse(String((transport[1] as RequestInit).body))).toEqual({ kind: 'provider-share', resourceId: 'share-1', memberId: 'member-1',
    signingKey: keys!.signingKey, transportKey: keys!.transportKey });
  expect(state.sessionRoute!(hostPeer)).toBe(sockets[0]);
  expect(state.sessionRoute!(providerShareGuestPeer('share-1', 'member-1', 'self-device'))).toBe('primary');

  sockets[0].target = { relayId: 'remote-host', transportKey: host.identity.transportKey, delegation: delegation! };
  expect(linkedProviderShareMediaTarget(hostPeer)).toBeNull();
  setLinkedShareControlTransport(peer => peer === hostPeer);
  const media = linkedProviderShareMediaTarget(hostPeer);
  expect(media).toMatchObject({ recipient: 'remote-host', grantId: delegation!.id, slot: __testing.mediaSlot(route as never, 'share-1', 'member-1') });
  expect(linkedProviderShareMediaClient(media!.slot, route.networkId, hostPeer)?.delegation?.id).toBe(delegation!.id);
  expect(linkedProviderShareMediaClient(media!.slot, 'account:someone-else', hostPeer)).toBeNull();

  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(1);
  sockets[0].close();
  expect(state.sessionRoute!(hostPeer)).toBeNull();
  expect(linkedProviderShareMediaTarget(hostPeer)).toBeNull();
  linkReceivedProviderShares({ ...input, received: [share({ status: 'paused' })] });
  expect(state.sessionRoute!(hostPeer)).toBe('primary');
  expect(state.files.get('/unit-only-vault/owner-a/linked-shares-v1.enc')).not.toContain('share-1');
  expect(invoke).toHaveBeenCalledTimes(1);
  stop();
});

it.each([
  { name: 'an older sharer', reply: { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'old' } }, retryAfterMs: 30 * 60_000 },
  { name: 'a sharer without Agent-Net', reply: { ok: true, result: { unavailable: 'agent-net-off' } }, retryAfterMs: 30 * 60_000 },
  { name: 'a sharer offering another server', reply: { ok: true, result: { route: { server: 'https://elsewhere.example.test',
    networkId: 'account:remote-owner', rootPublicKey: 'A'.repeat(43), hostDeviceId: 'remote-host', region: 'global' } } }, retryAfterMs: 30 * 60_000 },
] as const)('keeps the share on Device Link for $name, asks again after 30m, and clears cooldown when the sharer restarts', async ({ reply, retryAfterMs }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const invoke = vi.fn(async () => reply);
  const stop = bindGuest();
  const input = { received: [share()], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke };
  linkReceivedProviderShares(input);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 10_000);
  linkReceivedProviderShares({ ...input, received: [share({ hostOnline: false })] });
  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 60_000);
  linkReceivedProviderShares({ ...input, received: [share({ hostOnline: false })] });
  linkReceivedProviderShares(input);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  vi.setSystemTime(Date.now() + retryAfterMs - 1);
  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 2);
  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(state.sessionRoute!(providerShareHostPeer('share-1', 'remote-host'))).toBe('primary');
  expect(state.openSocket).not.toHaveBeenCalled();
  stop();
});

it('signs group executor grants onto a moved share lease without pinning V2 routes on the executor, and routes guest sessions and media to approved executors', async () => {
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const execIdentity = generateIdentity('builder13');
  const execCert = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: execIdentity, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const guestPeer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  const hostPeer = providerShareHostPeer('share-1', 'cooker02');
  const executorPeer = providerShareHostPeer('share-1', 'builder13');
  const unapprovedPeer = providerShareHostPeer('share-1', 'legacy-exec');

  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  let savedGrant = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url), method = init?.method ?? 'GET';
    if (u.endsWith('/provider-shares/linked') && method === 'POST') return Response.json({ shareId: 'share-1', linked: true });
    if (u.endsWith('/api/agent-net/grants') && method === 'GET') return Response.json({ grants: [savedGrant] });
    if (u.endsWith('/api/agent-net/grants') && method === 'POST') {
      savedGrant = JSON.parse(String(init?.body)).delegation;
      return Response.json({ delegation: savedGrant, guestRelayId: 'guest:' + savedGrant.id }, { status: 201 });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });
  await expect(handleProviderShareAgentNetLink(guestPeer, { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey }))
    .resolves.toMatchObject({ route: { hostDeviceId: 'cooker02' } });
  state.executorCert.mockReturnValue(null);
  await expect(grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' }))
    .resolves.toBeNull();
  state.executorCert.mockReturnValue(execCert);
  const granted = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(granted).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  expect(savedGrant.executors).toEqual([expect.objectContaining({ generation: granted!.generation, certificate: execCert })]);

  state.key = 'exec-scope'; state.selfDeviceId = 'builder13';
  state.api = new AgentNetClient(OFFICIAL, execIdentity, execCert, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  state.scopedTarget.mockReturnValue(null);
  expect(linkedProviderShareExecutorProof({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' })).toBeNull();
  setTimeout(() => { state.scopedTarget.mockReturnValue({ relayId: 'guest:' + savedGrant.id, transportKey: guest.transportKey, delegation: savedGrant }); }, 15);
  await expect(waitLinkedProviderShareExecutorProof({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' }, granted!.generation))
    .resolves.toMatchObject({ active: true, ownerDeviceId: 'cooker02', generation: granted!.generation, proofId: savedGrant.id });
  expect(agentNetSharingRoute('provider-share', 'share-1')).toBeNull();
  setLinkedShareControlTransport(peer => peer === guestPeer);
  const execMedia = linkedProviderShareMediaTarget(guestPeer);
  expect(execMedia).toMatchObject({ recipient: 'guest:' + savedGrant.id, grantId: savedGrant.id });
  expect(linkedProviderShareMediaClient(execMedia!.slot, 'account:owner-group', guestPeer)).toBe(state.api);

  state.key = 'guest-a'; state.selfDeviceId = guest.deviceId;
  const route = { server: OFFICIAL, networkId: 'account:owner-group', rootPublicKey: ownerNet.rootPublicKey, hostDeviceId: 'cooker02', region: 'global' as const };
  const sockets: FakeSocket[] = [];
  state.openSocket.mockImplementation(async () => { const s = new FakeSocket(); sockets.push(s); return s; });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    const guestGrant = createDelegation(ownerNet.identity, ownerNet.certificate, {
      kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-guest-a', memberVersion: 1 },
      guest: { deviceId: guest.deviceId, signingKey: body.signingKey, transportKey: body.transportKey },
    });
    return Response.json({ id: guestGrant.id, status: 'ready', networkId: route.networkId, rootPublicKey: ownerNet.rootPublicKey,
      certificate: ownerNet.certificate, delegation: guestGrant });
  });
  const stop = bindGuest();
  linkReceivedProviderShares({ received: [share({ hostDeviceId: 'cooker02' })], confirmedShareIds: new Set(['share-1']),
    isAgentNetShare: () => false, invoke: async () => ({ ok: true as const, result: { route } }) });
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  expect(hasLinkedProviderShareGuest('share-1')).toBe(true);
  expect(state.sessionRoute!(executorPeer)).toBe('primary');
  noteLinkedProviderShareExecutor('share-1', 'builder13', Date.now() + 60_000);
  expect(state.sessionRoute!(executorPeer)).toBe(sockets[0]);
  expect(state.sessionRoute!(unapprovedPeer)).toBe('primary');
  sockets[0].targets.set(executorPeer, { relayId: 'builder13', transportKey: execCert.transportKey, delegation: savedGrant });
  setLinkedShareControlTransport(peer => peer === executorPeer || peer === hostPeer);
  expect(linkedProviderShareMediaTarget(executorPeer)).toMatchObject({ recipient: 'builder13', transportKey: execCert.transportKey, grantId: savedGrant.id });
  expect(agentNetProviderShareRoutes([{ deviceId: executorPeer, open: true, path: 'direct', rttMs: 4, sentAgoMs: 10, receivedAgoMs: 10 }], () => false))
    .toEqual([expect.objectContaining({ shareId: 'share-1', protocol: 'agent-net' })]);
  stop();

  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url), method = init?.method ?? 'GET';
    if (u.endsWith('/api/agent-net/grants') && method === 'GET') return Response.json({ grants: [savedGrant] });
    if (u.endsWith('/api/agent-net/grants') && method === 'POST') {
      savedGrant = JSON.parse(String(init?.body)).delegation;
      return Response.json({ delegation: savedGrant, guestRelayId: 'guest:' + savedGrant.id }, { status: 201 });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });
  await expect(revokeLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId,
    executorDeviceId: 'builder13', generation: granted!.generation })).resolves.toBe(false);
  await expect(revokeLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId,
    executorDeviceId: 'builder13', generation: granted!.generation, linkedShareAgentNet: true })).resolves.toBe(true);
  expect(savedGrant.executors).toEqual([]);
});

it.each([
  { name: 'Agent-Net is off here', setup: () => { state.agentNetEnabled = false; }, input: {} },
  { name: '「仅使用 Agent-Net」 hides V1 shares here', setup: () => { state.onlyEncrypted = true; }, input: {} },
  { name: 'the share is already an Agent-Net share', setup: () => undefined, input: { isAgentNetShare: () => true } },
  { name: 'the share lives in the other region', setup: () => undefined, input: { received: [share({ owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' } })] } },
  { name: 'the sharer is offline', setup: () => undefined, input: { received: [share({ hostOnline: false })] } },
])('never asks the sharer when $name', ({ setup, input }) => {
  setup();
  const invoke = vi.fn();
  const stop = bindGuest();
  linkReceivedProviderShares({ received: [share()], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke, ...input });
  expect(invoke).not.toHaveBeenCalled();
  stop();
});

it('retains JoinedLink and seed across transient 503/429/single-404 lease outages and self-heals on wake without 30m exile', async () => {
  vi.useFakeTimers();
  try {
    const host = accountNetwork('remote-host', 'remote-owner');
    const hostPeer = providerShareHostPeer('share-1', 'remote-host');
    const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' };
    let registeredKey: { signingKey: string; transportKey: string } | null = null;
    const invoke = vi.fn(async (_target: string, _channel: string, args: unknown[]) => {
      registeredKey = args[0] as typeof registeredKey;
      return { ok: true as const, result: { route } };
    });
    const seenKeys: string[] = [];
    let attempt = 0;
    const responses: Array<() => Response> = [
      () => Response.json({ error: { code: 'SERVICE_UNAVAILABLE' } }, { status: 503 }),
      () => Response.json({ error: { code: 'SERVICE_UNAVAILABLE' } }, { status: 503 }),
      () => Response.json({ error: { code: 'SERVICE_UNAVAILABLE' } }, { status: 503 }),
      () => Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }),
      () => Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '12' } }),
    ];
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      const body = JSON.parse(String(init?.body));
      seenKeys.push(body.signingKey);
      const next = responses[attempt++];
      if (next) return next();
      const delegation = createDelegation(host.identity, host.certificate, {
        kind: 'provider-share', resourceId: body.resourceId,
        scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
        guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey },
      });
      return Response.json({ id: delegation.id, status: 'ready', networkId: route.networkId, rootPublicKey: host.rootPublicKey,
        certificate: host.certificate, delegation });
    });
    const sockets: FakeSocket[] = [];
    const socketEvents: string[] = [];
    const offEvents = onLinkedProviderShareSocketState((e) => socketEvents.push(`${e.kind}:${e.shareId}`));
    state.openSocket.mockImplementation(async () => { const s = new FakeSocket(); sockets.push(s); return s; });
    const stop = bindGuest();
    linkReceivedProviderShares({ received: [share()], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    const vaultFile = '/unit-only-vault/owner-a/linked-shares-v1.enc';
    const decodeVault = () => Buffer.from(state.files.get(vaultFile) ?? '', 'base64').toString('utf8');
    const initialVault = state.files.get(vaultFile)!;
    expect(decodeVault()).toContain('share-1');

    while (attempt < 5) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(attempt).toBe(5);
    expect(state.files.get(vaultFile)).toBe(initialVault);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(new Set(seenKeys)).toEqual(new Set([registeredKey!.signingKey]));

    wakeLinkedProviderShares('network-changed');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempt).toBe(5);

    await vi.advanceTimersByTimeAsync(12_000);
    wakeLinkedProviderShares('network-changed');
    await vi.advanceTimersByTimeAsync(100);
    expect(sockets).toHaveLength(1);
    expect(state.sessionRoute!(hostPeer)).toBe(sockets[0]);
    expect(socketEvents).toEqual(['ready:share-1']);
    expect(new Set(seenKeys)).toEqual(new Set([registeredKey!.signingKey]));
    expect(invoke).toHaveBeenCalledTimes(1);

    offEvents();
    stop();
  } finally { vi.useRealTimers(); }
});

it.each([
  { name: 'explicit 403 refusal', statuses: [403] },
  { name: 'confirmed consecutive 404 unlink', statuses: [404, 404] },
] as const)('forgets JoinedLink and returns to Device Link on terminal $name', async ({ statuses }) => {
  vi.useFakeTimers();
  try {
    const host = accountNetwork('remote-host', 'remote-owner');
    const hostPeer = providerShareHostPeer('share-1', 'remote-host');
    const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' };
    const invoke = vi.fn(async () => ({ ok: true as const, result: { route } }));
    let index = 0;
    state.http.mockImplementation(async () => {
      const status = statuses[Math.min(index++, statuses.length - 1)];
      return Response.json({ error: { code: status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND' } }, { status });
    });
    const stop = bindGuest();
    linkReceivedProviderShares({ received: [share()], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(0);
    const vaultFile = '/unit-only-vault/owner-a/linked-shares-v1.enc';
    const decodeVault = () => Buffer.from(state.files.get(vaultFile) ?? '', 'base64').toString('utf8');
    if (statuses.length === 2) {
      expect(decodeVault()).toContain('share-1');
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(decodeVault()).not.toContain('share-1');
    expect(state.sessionRoute!(hostPeer)).toBe('primary');
    stop();
  } finally { vi.useRealTimers(); }
});

it('converges pending received shares immediately on ensureLinkedProviderShares and retries transient linkOne failures with short backoff', async () => {
  vi.useFakeTimers();
  try {
    const host1 = accountNetwork('remote-host-1', 'remote-owner-1');
    const host2 = accountNetwork('remote-host-2', 'remote-owner-2');
    const route1 = { server: OFFICIAL, networkId: 'account:remote-owner-1', rootPublicKey: host1.rootPublicKey, hostDeviceId: 'remote-host-1', region: 'global' };
    const route2 = { server: OFFICIAL, networkId: 'account:remote-owner-2', rootPublicKey: host2.rootPublicKey, hostDeviceId: 'remote-host-2', region: 'global' };
    let share1Attempts = 0;
    const invoke = vi.fn(async (target: string) => {
      if (target === 'share:share-1') {
        share1Attempts += 1;
        if (share1Attempts === 1) return { ok: true as const, result: { unavailable: 'link-failed' } };
        return { ok: true as const, result: { route: route1 } };
      }
      return { ok: true as const, result: { route: route2 } };
    });
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      const body = JSON.parse(String(init?.body));
      const net = body.resourceId === 'share-1' ? host1 : host2;
      const route = body.resourceId === 'share-1' ? route1 : route2;
      const delegation = createDelegation(net.identity, net.certificate, {
        kind: 'provider-share', resourceId: body.resourceId,
        scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
        guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey },
      });
      return Response.json({ id: delegation.id, status: 'ready', networkId: route.networkId, rootPublicKey: net.rootPublicKey,
        certificate: net.certificate, delegation });
    });
    const sockets: FakeSocket[] = [];
    state.openSocket.mockImplementation(async () => { const s = new FakeSocket(); sockets.push(s); return s; });

    state.active = false;
    const stop = bindGuest();
    linkReceivedProviderShares({
      received: [
        share({ shareId: 'share-1', hostDeviceId: 'remote-host-1' }),
        share({ shareId: 'share-2', hostDeviceId: 'remote-host-2' }),
      ],
      confirmedShareIds: new Set(['share-1', 'share-2']),
      isAgentNetShare: () => false,
      invoke,
    });
    expect(invoke).not.toHaveBeenCalled();

    state.active = true;
    ensureLinkedProviderShares();
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(1);
    expect(share1Attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(5_500);
    expect(share1Attempts).toBe(2);
    expect(sockets).toHaveLength(2);
    stop();
  } finally { vi.useRealTimers(); }
});

it('exposes actively connecting linked share socket via waitLinkedProviderShareSocket and revives 4410 when share stays active', async () => {
  const host = accountNetwork('remote-host', 'remote-owner');
  const hostPeer = providerShareHostPeer('share-1', 'remote-host');
  const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' };
  let releaseOpen!: (sock: FakeSocket) => void;
  const sockets: FakeSocket[] = [];
  state.openSocket.mockImplementation(() => new Promise<FakeSocket>((resolve) => {
    releaseOpen = (sock) => { sockets.push(sock); resolve(sock); };
  }));
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    const delegation = createDelegation(host.identity, host.certificate, {
      kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
      guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey },
    });
    return Response.json({ id: delegation.id, status: 'ready', networkId: route.networkId, rootPublicKey: host.rootPublicKey,
      certificate: host.certificate, delegation });
  });
  const stop = bindGuest();
  const input = { received: [share()], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false,
    invoke: async () => ({ ok: true as const, result: { route } }) };
  linkReceivedProviderShares(input);
  await vi.waitFor(() => expect(isLinkedProviderShareConnecting(hostPeer)).toBe(true));
  const waiting = waitLinkedProviderShareSocket(hostPeer, 1_500);
  const firstSocket = new FakeSocket();
  releaseOpen(firstSocket);
  await expect(waiting).resolves.toBe(firstSocket);
  expect(isLinkedProviderShareConnecting(hostPeer)).toBe(false);

  state.openSocket.mockImplementation(async () => { const s = new FakeSocket(); sockets.push(s); return s; });
  firstSocket.emit('close', 4410, Buffer.from('access unavailable'));
  expect(state.sessionRoute!(hostPeer)).toBeNull();
  linkReceivedProviderShares(input);
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  expect(state.sessionRoute!(hostPeer)).toBe(sockets[1]);
  stop();
});

it('starts linking an initially offline share as soon as host presence comes online without waiting for the next poll', async () => {
  const host = accountNetwork('remote-host', 'remote-owner');
  const hostPeer = providerShareHostPeer('share-1', 'remote-host');
  const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' };
  const invoke = vi.fn(async () => ({ ok: true as const, result: { route } }));
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    const delegation = createDelegation(host.identity, host.certificate, {
      kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
      guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey },
    });
    return Response.json({ id: delegation.id, status: 'ready', networkId: route.networkId, rootPublicKey: host.rootPublicKey,
      certificate: host.certificate, delegation });
  });
  const sockets: FakeSocket[] = [];
  state.openSocket.mockImplementation(async () => { const s = new FakeSocket(); sockets.push(s); return s; });
  let onPresence: ((snap: { deviceId: string; online: boolean }) => void) | null = null;
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const routed = new RoutedDeviceLinkClient(options);
  vi.spyOn(routed, 'onPresenceChanged').mockImplementation((cb) => { onPresence = cb as typeof onPresence; return () => { onPresence = null; }; });
  const stop = bindAgentNetSharing(routed, options);

  linkReceivedProviderShares({ received: [share({ hostOnline: false })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
  expect(invoke).not.toHaveBeenCalled();

  onPresence!({ deviceId: hostPeer, online: true });
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(state.sessionRoute!(hostPeer)).toBe(sockets[0]);
  stop();
});

it('preserves host 429 Retry-After across wakes and backs off on save failures without hot-looping', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const host = accountNetwork('remote-host', 'remote-owner');
    const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
    const guestId = __testing.transportIdentity('share-1', 'A'.repeat(43));

    let registerCalls = 0;
    state.http.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/provider-shares/linked')) {
        registerCalls += 1;
        if (registerCalls === 1) {
          return new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), { status: 429, headers: { 'Retry-After': '45' } });
        }
        return new Response(JSON.stringify({ error: { code: 'LINKED_SHARE_LIMIT' } }), { status: 403 });
      }
      return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    });
    const host429 = await handleProviderShareAgentNetLink(
      providerShareGuestPeer('share-1', 'member-1', 'guest-dev'),
      { version: 1, signingKey: guestId.signingKey, transportKey: guestId.transportKey },
    );
    expect(host429).toMatchObject({ unavailable: 'rate-limited' });
    expect('retryAfterMs' in host429 && host429.retryAfterMs).toBeGreaterThanOrEqual(44_000);

    const hostLimit = await handleProviderShareAgentNetLink(
      providerShareGuestPeer('share-1', 'member-1', 'guest-dev'),
      { version: 1, signingKey: guestId.signingKey, transportKey: guestId.transportKey },
    );
    expect(hostLimit).toEqual({ unavailable: 'limit-reached' });

    state.key = 'owner-guest';
    let invokeCount = 0;
    const invoke = vi.fn(async () => {
      invokeCount += 1;
      if (invokeCount === 1) return { ok: true as const, result: host429 };
      return { ok: true as const, result: { route } };
    });
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    const routed = new RoutedDeviceLinkClient(options);
    const stop = bindAgentNetSharing(routed, options);
    linkReceivedProviderShares({ received: [share()], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(invoke).toHaveBeenCalledTimes(1);

    wakeLinkedProviderShares('network-changed');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invoke).toHaveBeenCalledTimes(1);

    state.writeFail = true;
    try {
      await vi.advanceTimersByTimeAsync(36_000);
      expect(invoke).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      state.writeFail = false;
      stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('retains >64 guests up to 512, keeps active guests alive via throttled LRU persistence, and logs redacted warnings on eviction', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const baseTime = 1_796_000_000_000;
  vi.setSystemTime(baseTime);
  const ownerNet = accountNetwork('self-device', 'account-owner-a');
  const execCert = issueCertificate(ownerNet.root, { networkId: 'account:account-owner-a', subject: 'account-owner-a',
    identity: generateIdentity('builder13'), role: 'member' });
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  state.executorCert.mockImplementation((id: string) => id === 'builder13' ? execCert : null);

  const syntheticGuest = (index: number): Identity => {
    const key = (tag: number) => {
      const buf = Buffer.alloc(32, tag);
      buf.writeUInt32BE(index, 0);
      return buf.toString('base64url');
    };
    return {
      deviceId: `guest-device-${String(index).padStart(3, '0')}`,
      signingKey: key(1),
      transportKey: key(2),
    } as Identity;
  };
  const g0 = generateIdentity('guest-device-000');
  const g1 = generateIdentity('guest-device-001');
  const g64 = generateIdentity('guest-device-064');
  const g512 = generateIdentity('guest-device-512');
  const guestAt = (index: number) => index === 0 ? g0 : index === 1 ? g1 : index === 64 ? g64 : syntheticGuest(index);

  let savedGrant = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 },
    guest: { deviceId: g0.deviceId, signingKey: g0.signingKey, transportKey: g0.transportKey },
  });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url), method = init?.method ?? 'GET';
    if (u.endsWith('/provider-shares/linked')) return Response.json({ shareId: 'share-1', linked: true });
    if (u.endsWith('/api/agent-net/grants') && method === 'GET') return Response.json({ grants: [savedGrant] });
    if (u.endsWith('/api/agent-net/grants') && method === 'POST') {
      savedGrant = JSON.parse(String(init?.body)).delegation;
      return Response.json({ delegation: savedGrant, guestRelayId: 'guest:' + savedGrant.id }, { status: 201 });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });

  for (let i = 0; i < 512; i++) {
    vi.setSystemTime(baseTime + i * 1_000);
    const g = guestAt(i);
    const res = await handleProviderShareAgentNetLink(
      providerShareGuestPeer('share-1', `member-${String(i).padStart(3, '0')}`, g.deviceId),
      { version: 1, signingKey: g.signingKey, transportKey: g.transportKey },
    );
    expect(res).toHaveProperty('route');
  }
  expect(state.warn).not.toHaveBeenCalled();
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  expect(linkedProviderShareAdmission(request(g64, { scope: { memberId: 'member-064', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  const execGranted = await grantLinkedProviderShareExecutor({
    shareId: 'share-1', memberId: 'member-000', guestDeviceId: g0.deviceId, executorDeviceId: 'builder13',
  });
  expect(execGranted).toMatchObject({ linkedShareAgentNet: true });

  const writesBeforeRenew = state.writes;
  vi.setSystemTime(baseTime + 30 * 60_000);
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(state.writes).toBe(writesBeforeRenew);
  expect(state.asyncWrites).toBe(0);

  vi.setSystemTime(baseTime + 61 * 60_000);
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  expect(state.writes).toBe(writesBeforeRenew);
  await vi.waitFor(() => expect(state.asyncWrites).toBe(1));
  vi.setSystemTime(baseTime + 62 * 60_000);
  expect(linkedProviderShareAdmission(request(g64, { scope: { memberId: 'member-064', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(state.writes).toBe(writesBeforeRenew);
  expect(state.asyncWrites).toBe(1);

  __testing.reset();
  vi.setSystemTime(baseTime + 63 * 60_000);
  await expect(handleProviderShareAgentNetLink(
    providerShareGuestPeer('share-1', 'member-512', g512.deviceId),
    { version: 1, signingKey: g512.signingKey, transportKey: g512.transportKey },
  )).resolves.toHaveProperty('route');

  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  expect(linkedProviderShareAdmission(request(g1, { scope: { memberId: 'member-001', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(false);
  expect(linkedProviderShareAdmission(request(g512, { scope: { memberId: 'member-512', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);

  expect(state.warn).toHaveBeenCalledTimes(1);
  const [warnMsg, warnMeta] = state.warn.mock.calls[0];
  expect(String(warnMsg)).toContain('evicted');
  expect(warnMeta).toMatchObject({
    shareId: 'share-1',
    limit: 512,
    evictedCount: 1,
    oldestMemberId: 'member-0',
    oldestDeviceId: 'guest-de',
    oldestActiveAt: baseTime + 1_000,
  });
  expect(JSON.stringify(warnMeta)).not.toContain(g1.signingKey);
  expect(JSON.stringify(warnMeta)).not.toContain(g1.transportKey);

  const g513 = generateIdentity('guest-device-513');
  const g514 = generateIdentity('guest-device-514');
  const g515 = generateIdentity('guest-device-515');
  vi.setSystemTime(baseTime - 60_000);
  await expect(handleProviderShareAgentNetLink(
    providerShareGuestPeer('share-1', 'member-513', g513.deviceId),
    { version: 1, signingKey: g513.signingKey, transportKey: g513.transportKey },
  )).resolves.toHaveProperty('route');
  vi.setSystemTime(baseTime - 59_000);
  await expect(handleProviderShareAgentNetLink(
    providerShareGuestPeer('share-1', 'member-514', g514.deviceId),
    { version: 1, signingKey: g514.signingKey, transportKey: g514.transportKey },
  )).resolves.toHaveProperty('route');
  expect(linkedProviderShareAdmission(request(g513, { scope: { memberId: 'member-513', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  expect(linkedProviderShareAdmission(request(g514, { scope: { memberId: 'member-514', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  const g4 = guestAt(4);
  const g5 = guestAt(5);
  expect(linkedProviderShareAdmission(request(g4, { scope: { memberId: 'member-004', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await expect(handleProviderShareAgentNetLink(
    providerShareGuestPeer('share-1', 'member-515', g515.deviceId),
    { version: 1, signingKey: g515.signingKey, transportKey: g515.transportKey },
  )).resolves.toHaveProperty('route');
  expect(linkedProviderShareAdmission(request(g4, { scope: { memberId: 'member-004', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  expect(linkedProviderShareAdmission(request(g5, { scope: { memberId: 'member-005', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(false);
  expect(linkedProviderShareAdmission(request(g515, { scope: { memberId: 'member-515', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);

  const asyncWritesBeforeRollback = state.asyncWrites;
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(state.asyncWrites).toBe(asyncWritesBeforeRollback);
  vi.setSystemTime(baseTime + 60 * 60_000 + 1_000);
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await vi.waitFor(() => expect(state.asyncWrites).toBe(asyncWritesBeforeRollback + 1));
});

it('enforces the 2 MiB vault size budget across shares via global LRU eviction so saved vaults always reload', async () => {
  const baseTime = 1_796_000_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(baseTime);
  const route = {
    server: OFFICIAL,
    networkId: 'account:account-owner-a',
    rootPublicKey: state.api.rootPublicKey,
    hostDeviceId: 'self-device',
    region: 'global' as const,
  };
  const key = (shareIdx: number, guestIdx: number, tag: number) => {
    const buf = Buffer.alloc(32, tag);
    buf.writeUInt16BE(shareIdx, 0);
    buf.writeUInt16BE(guestIdx, 2);
    return buf.toString('base64url');
  };
  const longPad = 'x'.repeat(100);
  const hosted = Array.from({ length: 8 }, (_, shareIdx) => ({
    shareId: `share-${shareIdx}-${longPad}`,
    route,
    guests: Array.from({ length: 512 }, (_, guestIdx) => ({
      memberId: `member-${shareIdx}-${String(guestIdx).padStart(3, '0')}-${longPad}`,
      deviceId: `device-${shareIdx}-${String(guestIdx).padStart(3, '0')}-${longPad}`,
      signingKey: key(shareIdx, guestIdx, 1),
      transportKey: key(shareIdx, guestIdx, 2),
      at: baseTime + shareIdx * 100_000 + guestIdx,
    })),
  }));
  const vaultFile = '/unit-only-vault/owner-a/linked-shares-v1.enc';
  const seed = Buffer.alloc(32, 7).toString('base64url');
  const encode = () => Buffer.from('unit-vault:' + JSON.stringify({ version: 1, seed, hosted, joined: [] })).toString('base64');
  let trimShare = 0;
  let initialEncoded = encode();
  for (let bytes = Buffer.byteLength(initialEncoded, 'utf8'); bytes > 2 * 1024 * 1024 - 200; bytes = Buffer.byteLength(initialEncoded, 'utf8')) {
    while (trimShare < hosted.length && hosted[trimShare].guests.length === 0) trimShare++;
    const drop = Math.max(1, Math.min(hosted[trimShare].guests.length, Math.floor((bytes - (2 * 1024 * 1024 - 200)) / 650)));
    hosted[trimShare].guests.splice(0, drop);
    initialEncoded = encode();
  }
  expect(Buffer.byteLength(initialEncoded, 'utf8')).toBeGreaterThan(2 * 1024 * 1024 - 1_000);
  expect(Buffer.byteLength(initialEncoded, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024);
  state.files.set(vaultFile, initialEncoded);

  state.http.mockResolvedValue(Response.json({ shareId: 'share-new', linked: true }));
  vi.setSystemTime(baseTime + 10_000_000);
  const newcomer = generateIdentity('device-new-' + longPad);
  const newShareId = `share-new-${longPad}`;
  const newMemberId = `member-new-${longPad}`;
  await expect(handleProviderShareAgentNetLink(
    providerShareGuestPeer(newShareId, newMemberId, newcomer.deviceId),
    { version: 1, signingKey: newcomer.signingKey, transportKey: newcomer.transportKey },
  )).resolves.toHaveProperty('route');

  const savedBytes = Buffer.byteLength(state.files.get(vaultFile)!, 'utf8');
  expect(savedBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(state.warn).toHaveBeenCalledWith(
    expect.stringContaining('vault size budget'),
    expect.objectContaining({ limitBytes: 2 * 1024 * 1024, oldestShareId: `share-${trimShare}-` }),
  );

  __testing.reset();
  expect(linkedProviderShareAdmission(request(newcomer, {
    resourceId: newShareId,
    scope: { memberId: newMemberId, guestSubject: 'guest-account', memberVersion: 1 },
  }))).toBe(true);
  const recentGuest = hosted[7].guests[511];
  expect(linkedProviderShareAdmission(request({
    deviceId: recentGuest.deviceId,
    signingKey: recentGuest.signingKey,
    transportKey: recentGuest.transportKey,
  } as Identity, {
    resourceId: hosted[7].shareId,
    scope: { memberId: recentGuest.memberId, guestSubject: 'guest-account', memberVersion: 1 },
  }))).toBe(true);
});

it('serializes async activity writes per vault path and preserves a concurrent revocation across owner generations', async () => {
  const baseTime = 1_796_000_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(baseTime);
  state.http.mockImplementation(async () => Response.json({ shareId: 'share-1', linked: true }));
  const guest = generateIdentity('guest-race');
  const guest2 = generateIdentity('guest-race-2');
  const peer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  const peer2 = providerShareGuestPeer('share-1', 'member-2', guest2.deviceId);
  await expect(handleProviderShareAgentNetLink(peer, { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey }))
    .resolves.toHaveProperty('route');
  await expect(handleProviderShareAgentNetLink(peer2, { version: 1, signingKey: guest2.signingKey, transportKey: guest2.transportKey }))
    .resolves.toHaveProperty('route');

  let renameStarted!: () => void;
  let releaseRename!: () => void;
  const started = new Promise<void>(resolve => { renameStarted = resolve; });
  const gate = new Promise<void>(resolve => { releaseRename = resolve; });
  state.onAsyncRename = async () => { renameStarted(); await gate; };

  vi.setSystemTime(baseTime + 61 * 60_000);
  expect(linkedProviderShareAdmission(request(guest))).toBe(true);
  await started;

  state.key = 'owner-b';
  expect(linkedProviderShareAdmission(request(guest))).toBeNull();
  state.key = 'owner-a';
  expect(linkedProviderShareAdmission(request(guest2, { scope: { memberId: 'member-2', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(state.asyncWrites).toBe(1);
  revokeLinkedProviderShareGuests(controller => controller === peer);
  state.key = 'owner-b';
  releaseRename();
  await new Promise(resolve => setImmediate(resolve));

  state.onAsyncRename = null;
  state.key = 'owner-a';
  __testing.reset();
  expect(linkedProviderShareAdmission(request(guest))).toBe(false);
  expect(linkedProviderShareAdmission(request(guest2, { scope: { memberId: 'member-2', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
});

it('keeps hasLinkedProviderShareGuest true during transient live.socket startup/reconnect windows while staying false when ineligible', async () => {
  const host = accountNetwork('remote-host', 'remote-owner');
  const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' };
  const executorPeer = providerShareHostPeer('share-1', 'builder13');
  let resolveSocket!: (socket: FakeSocket) => void;
  state.openSocket.mockImplementation(() => new Promise<FakeSocket>(resolve => { resolveSocket = resolve; }));
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    const guestGrant = createDelegation(host.identity, host.certificate, {
      kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
      guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey },
    });
    return Response.json({ id: guestGrant.id, status: 'ready', networkId: route.networkId, rootPublicKey: host.rootPublicKey,
      certificate: host.certificate, delegation: guestGrant });
  });
  const stop = bindGuest();
  expect(hasLinkedProviderShareGuest('share-1')).toBe(false);
  linkReceivedProviderShares({ received: [share()], confirmedShareIds: new Set(['share-1']),
    isAgentNetShare: () => false, invoke: async () => ({ ok: true as const, result: { route } }) });
  await vi.waitFor(() => expect(state.openSocket).toHaveBeenCalledTimes(1));
  expect(hasLinkedProviderShareGuest('share-1')).toBe(true);
  noteLinkedProviderShareExecutor('share-1', 'builder13', Date.now() + 60_000);
  expect(isLinkedProviderShareConnecting(executorPeer)).toBe(true);
  const firstSocket = new FakeSocket();
  resolveSocket(firstSocket);
  await vi.waitFor(() => expect(isLinkedProviderShareConnecting(executorPeer)).toBe(false));
  expect(state.sessionRoute!(executorPeer)).toBe(firstSocket);
  firstSocket.emit('close', 1006);
  expect(hasLinkedProviderShareGuest('share-1')).toBe(true);
  expect(isLinkedProviderShareConnecting(executorPeer)).toBe(false);
  state.agentNetEnabled = false;
  expect(hasLinkedProviderShareGuest('share-1')).toBe(false);
  expect(isLinkedProviderShareConnecting(executorPeer)).toBe(false);
  state.agentNetEnabled = true;
  state.onlyEncrypted = true;
  expect(hasLinkedProviderShareGuest('share-1')).toBe(false);
  stop();
});

it('caches confirmed host delegations across concurrent executor grants, recovers CAS via targeted GET /grants/<id>, and enforces revocation/key-rotation fences', async () => {
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const exec1 = generateIdentity('builder13');
  const exec2 = generateIdentity('builder14');
  const cert1 = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: exec1, role: 'member' });
  const cert2 = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: exec2, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const guestPeer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  let savedGrant = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  let injectCasConflictOnce = false;
  let fullListGets = 0;
  let targetedGets = 0;
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url), method = init?.method ?? 'GET';
    if (u.endsWith('/provider-shares/linked') && method === 'POST') return Response.json({ shareId: 'share-1', linked: true });
    if (u.endsWith('/api/agent-net/grants') && method === 'GET') {
      fullListGets += 1;
      return Response.json({ grants: [savedGrant] });
    }
    if (u.endsWith('/api/agent-net/grants/' + savedGrant.id) && method === 'GET') {
      targetedGets += 1;
      return Response.json({ delegation: savedGrant });
    }
    if (u.endsWith('/api/agent-net/grants') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { delegation: typeof savedGrant; previousSignature?: string };
      if (injectCasConflictOnce) {
        injectCasConflictOnce = false;
        savedGrant = createDelegation(ownerNet.identity, ownerNet.certificate, {
          id: savedGrant.id, kind: 'provider-share', resourceId: 'share-1',
          scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
          now: savedGrant.issuedAt + 1,
        });
        return Response.json({ error: { code: 'GRANT_CHANGED' } }, { status: 409 });
      }
      if (body.previousSignature && body.previousSignature !== savedGrant.signature) {
        return Response.json({ error: { code: 'GRANT_CHANGED' } }, { status: 409 });
      }
      savedGrant = body.delegation;
      return Response.json({ delegation: savedGrant, guestRelayId: 'guest:' + savedGrant.id }, { status: 201 });
    }
    if (u.includes('/api/agent-net/grants/') && method === 'DELETE') return Response.json({ deleted: true });
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });
  state.executorCert.mockImplementation((id: string) => id === 'builder13' ? cert1 : id === 'builder14' ? cert2 : null);

  await handleProviderShareAgentNetLink(guestPeer, { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey });

  const [g1, g2] = await Promise.all([
    grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' }),
    grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder14' }),
  ]);
  expect(g1).toMatchObject({ linkedShareAgentNet: true });
  expect(g2).toMatchObject({ linkedShareAgentNet: true });
  expect(g1!.generation).not.toBe(g2!.generation);
  expect(fullListGets).toBe(1);
  expect(targetedGets).toBe(0);
  expect(savedGrant.executors?.map(e => e.certificate.deviceId).sort()).toEqual(['builder13', 'builder14']);

  injectCasConflictOnce = true;
  const g3 = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(g3).toMatchObject({ linkedShareAgentNet: true });
  expect(fullListGets).toBe(1);
  expect(targetedGets).toBe(1);

  await expect(revokeLinkedProviderShareExecutor({
    shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId,
    executorDeviceId: 'builder13', generation: g3!.generation, linkedShareAgentNet: true,
  })).resolves.toBe(true);
  expect(fullListGets).toBe(1);

  const rotated = generateIdentity('guest-laptop');
  await handleProviderShareAgentNetLink(guestPeer, { version: 1, signingKey: rotated.signingKey, transportKey: rotated.transportKey });
  state.warn.mockClear();
  await expect(grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' }))
    .resolves.toBeNull();
  expect(state.warn).toHaveBeenCalledWith(expect.stringContaining('reason=grant_missing'));
  expect(state.warn.mock.calls.flat().join(' ')).not.toContain(rotated.signingKey);

  revokeLinkedProviderShareGuests(peer => peer === guestPeer);
  state.warn.mockClear();
  await expect(grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' }))
    .resolves.toBeNull();
  expect(state.warn).toHaveBeenCalledWith(expect.stringContaining('reason=guest_unregistered'));
});

it('wakes waitLinkedProviderShareExecutorProof immediately on delegation events and triggers bounded refresh after 400ms', async () => {
  vi.useFakeTimers();
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const execIdentity = generateIdentity('builder13');
  const execCert = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: execIdentity, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const generation = '11111111-1111-4111-8111-111111111111';
  const delegation = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  const withExec = { ...delegation, executors: [{ certificate: execCert, generation, expiresAt: delegation.expiresAt }] };
  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  let signed = delegation;
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url), method = init?.method ?? 'GET';
    if (u.endsWith('/provider-shares/linked') && method === 'POST') return Response.json({ shareId: 'share-1', linked: true });
    if (u.endsWith('/api/agent-net/grants') && method === 'GET') return Response.json({ grants: [signed] });
    if (u.endsWith('/api/agent-net/grants') && method === 'POST') {
      signed = JSON.parse(String(init?.body)).delegation;
      return Response.json({ delegation: signed, guestRelayId: 'guest:' + signed.id }, { status: 201 });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });
  state.executorCert.mockReturnValue(execCert);
  await handleProviderShareAgentNetLink(providerShareGuestPeer('share-1', 'member-1', guest.deviceId),
    { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey });
  const granted = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(granted).toBeTruthy();

  state.key = 'exec-scope'; state.selfDeviceId = 'builder13';
  state.api = new AgentNetClient(OFFICIAL, execIdentity, execCert, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  state.scopedTarget.mockReturnValue(null);

  const fastWait = waitLinkedProviderShareExecutorProof(
    { shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' },
    granted!.generation,
  );
  await vi.advanceTimersByTimeAsync(5);
  state.scopedTarget.mockReturnValue({ relayId: 'guest:' + signed.id, transportKey: guest.transportKey, delegation: signed });
  for (const listener of [...state.delegationListeners]) listener();
  await expect(fastWait).resolves.toMatchObject({ active: true, generation: granted!.generation, proofId: signed.id });
  expect(state.refreshDirectory).not.toHaveBeenCalled();

  state.scopedTarget.mockReturnValue(null);
  const delayedWait = waitLinkedProviderShareExecutorProof(
    { shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' },
    granted!.generation,
  );
  await vi.advanceTimersByTimeAsync(399);
  expect(state.refreshDirectory).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(state.refreshDirectory).toHaveBeenCalledTimes(1);
  state.scopedTarget.mockReturnValue({ relayId: 'guest:' + signed.id, transportKey: guest.transportKey, delegation: signed });
  for (const listener of [...state.delegationListeners]) listener();
  await expect(delayedWait).resolves.toMatchObject({ active: true, generation: granted!.generation, proofId: signed.id });
  void withExec;
});

it('uses bounded readDeviceLinkSettings maxAgeMs in scoped socket hot guard while still rejecting immediately when Agent-Net is disabled', async () => {
  const ownerNet = accountNetwork('host-stat', 'owner-stat');
  const route = { server: OFFICIAL, networkId: 'account:owner-stat', rootPublicKey: ownerNet.rootPublicKey, hostDeviceId: 'host-stat', region: 'global' as const };
  let capturedGuard: (() => void) | undefined;
  state.openSocket.mockImplementationOnce(async (_api: unknown, guard: () => void) => {
    capturedGuard = guard;
    return new FakeSocket();
  });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    const guestGrant = createDelegation(ownerNet.identity, ownerNet.certificate, {
      kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
      guest: { deviceId: state.selfDeviceId, signingKey: body.signingKey, transportKey: body.transportKey },
    });
    return Response.json({ id: guestGrant.id, status: 'ready', networkId: route.networkId, rootPublicKey: ownerNet.rootPublicKey,
      certificate: ownerNet.certificate, delegation: guestGrant });
  });

  const stop = bindGuest();
  try {
    linkReceivedProviderShares({
      received: [share({ shareId: 'share-stat', memberId: 'member-stat', hostDeviceId: 'host-stat' })],
      confirmedShareIds: new Set(['share-stat']),
      isAgentNetShare: () => false,
      invoke: async () => ({ ok: true as const, result: { route } }),
    });
    await vi.waitFor(() => expect(capturedGuard).toBeTypeOf('function'));
    state.readSettings.mockClear();

    capturedGuard!();
    expect(state.readSettings).toHaveBeenCalledTimes(1);
    const [forceRead, maxAgeMs] = state.readSettings.mock.calls[0];
    expect(forceRead).toBe(false);
    expect(Number.isFinite(maxAgeMs)).toBe(true);
    expect(maxAgeMs!).toBeGreaterThan(0);
    expect(maxAgeMs!).toBeLessThanOrEqual(60_000);

    state.agentNetEnabled = false;
    expect(() => capturedGuard!()).toThrow('AGENT_NET_OWNER_CHANGED');
  } finally {
    stop();
  }
});

it('ignores delayed relay auth closes carrying a grant that is no longer the cached one so they never park a connection with a valid grant', async () => {
  vi.useFakeTimers();
  const host = accountNetwork('remote-host', 'remote-owner');
  const hostPeer = providerShareHostPeer('share-stale', 'remote-host');
  const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    const guestGrant = createDelegation(host.identity, host.certificate, {
      kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
      guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey },
      now: Date.now(), lifetimeMs: 600_000,
    });
    return Response.json({ id: guestGrant.id, status: 'ready', networkId: route.networkId, rootPublicKey: host.rootPublicKey,
      certificate: host.certificate, delegation: guestGrant });
  });
  let onClosed: ((code: number, serverReason?: string, localReason?: string, grant?: { id: string; expiresAt: number }) => void) | undefined;
  let currentGrant: { id: string; expiresAt: number } | undefined;
  const opened: FakeSocket[] = [];
  state.openSocket.mockImplementation(async (api: { delegation: { id: string; expiresAt: number } }, _guard: () => void, onRelayClosed?: typeof onClosed) => {
    onClosed = onRelayClosed;
    currentGrant = { id: api.delegation.id, expiresAt: api.delegation.expiresAt };
    const socket = new FakeSocket();
    socket.send = ((raw: string) => {
      const frame = JSON.parse(raw);
      if (frame.kind === 'hello') queueMicrotask(() => socket.emit('message', JSON.stringify({
        v: 1, kind: 'hello-ack',
        payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-owner-a', capabilities: ['provider-share-v1'] },
      })));
      if (frame.kind === 'ping') queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
    }) as FakeSocket['send'];
    setTimeout(() => socket.emit('open'), 0);
    opened.push(socket);
    return socket;
  });
  const invoke = vi.fn(async () => ({ ok: true as const, result: { route } }));
  const stop = bindGuest();
  try {
    linkReceivedProviderShares({
      received: [share({ shareId: 'share-stale', memberId: 'member-stale', hostDeviceId: 'remote-host' })],
      confirmedShareIds: new Set(['share-stale']),
      isAgentNetShare: () => false,
      invoke,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(opened).toHaveLength(1);
    expect(state.sessionRoute!(hostPeer)).toBe(opened[0]);
    expect(currentGrant).toBeDefined();

    const stale = { id: 'previous-grant', expiresAt: currentGrant!.expiresAt - 1 };
    onClosed!(4410, 'access unavailable', undefined, stale);
    opened[0]!.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(opened).toHaveLength(2);
    expect(hasLinkedProviderShareGuest('share-stale')).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    onClosed!(4410, 'access unavailable', undefined, currentGrant);
    opened[1]!.emit('close', 4410);
    await vi.advanceTimersByTimeAsync(100);
    expect(hasLinkedProviderShareGuest('share-stale')).toBe(true);
  } finally {
    stop();
  }
});

it('invalidates cached grant on guest 4401/4408, avoids double-counting handshake 4401, and falls back to Device Link across rapid device-removed reinstalls', async () => {
  vi.useFakeTimers();
  const host = accountNetwork('remote-host', 'remote-owner');
  const hostPeer = providerShareHostPeer('share-auth', 'remote-host');
  const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  let grantSeq = 0;
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/agent-net/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const body = JSON.parse(String(init?.body));
    grantSeq += 1;
    const guestGrant = createDelegation(host.identity, host.certificate, {
      kind: 'provider-share', resourceId: body.resourceId,
      scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
      guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey },
      now: Date.now(), lifetimeMs: 600_000,
    });
    return Response.json({ id: guestGrant.id, status: 'ready', networkId: route.networkId, rootPublicKey: host.rootPublicKey,
      certificate: host.certificate, delegation: guestGrant });
  });
  let openAttempt = 0;
  const sockets: Array<{ socket: FakeSocket; grant: { id: string; expiresAt: number }; onRelayClosed?: (code: number, serverReason?: string, localReason?: string, grant?: { id: string; expiresAt: number }) => void }> = [];
  state.openSocket.mockImplementation(async (api: { delegation: { id: string; expiresAt: number } }, _guard: () => void, onRelayClosed?: (code: number, serverReason?: string, localReason?: string, grant?: { id: string; expiresAt: number }) => void) => {
    openAttempt += 1;
    const grant = { id: api.delegation.id, expiresAt: api.delegation.expiresAt };
    if (openAttempt === 1) {
      onRelayClosed?.(4401, 'access revoked', undefined, grant);
      throw new Error('AGENT_NET_CLOSED_4401');
    }
    const socket = new FakeSocket();
    socket.send = ((raw: string) => {
      const frame = JSON.parse(raw);
      if (frame.kind === 'hello') queueMicrotask(() => socket.emit('message', JSON.stringify({
        v: 1, kind: 'hello-ack',
        payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-owner-a', capabilities: ['provider-share-v1'] },
      })));
      if (frame.kind === 'ping') queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
    }) as FakeSocket['send'];
    setTimeout(() => socket.emit('open'), 0);
    sockets.push({ socket, grant, onRelayClosed });
    return socket;
  });
  const invoke = vi.fn(async () => ({ ok: true as const, result: { route } }));
  const stop = bindGuest();
  try {
    const input = {
      received: [share({ shareId: 'share-auth', memberId: 'member-auth', hostDeviceId: 'remote-host' })],
      confirmedShareIds: new Set(['share-auth']),
      isAgentNetShare: () => false,
      invoke,
    };
    linkReceivedProviderShares(input);
    await vi.advanceTimersByTimeAsync(100);
    expect(openAttempt).toBe(1);
    expect(grantSeq).toBe(1);
    expect(hasLinkedProviderShareGuest('share-auth')).toBe(true);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(openAttempt).toBe(2);
    expect(grantSeq).toBe(2);
    expect(sockets).toHaveLength(1);
    expect(state.sessionRoute!(hostPeer)).toBe(sockets[0]!.socket);

    sockets[0]!.onRelayClosed?.(4408, 'credential expired', undefined, sockets[0]!.grant);
    sockets[0]!.socket.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(openAttempt).toBe(3);
    expect(grantSeq).toBe(3);
    expect(sockets).toHaveLength(2);
    expect(hasLinkedProviderShareGuest('share-auth')).toBe(true);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(openAttempt).toBe(3);
    expect(grantSeq).toBe(3);
    sockets[1]!.onRelayClosed?.(4410, 'access unavailable', undefined, sockets[1]!.grant);
    sockets[1]!.socket.emit('close', 4410);
    await vi.advanceTimersByTimeAsync(100);
    expect(hasLinkedProviderShareGuest('share-auth')).toBe(true);

    linkReceivedProviderShares(input);
    await vi.advanceTimersByTimeAsync(100);
    expect(openAttempt).toBe(4);
    expect(grantSeq).toBe(4);
    expect(sockets).toHaveLength(3);
    expect(state.sessionRoute!(hostPeer)).toBe(sockets[2]!.socket);

    await vi.advanceTimersByTimeAsync(5_000);
    sockets[2]!.onRelayClosed?.(4410, 'access unavailable', undefined, sockets[2]!.grant);
    sockets[2]!.socket.emit('close', 4410);
    await vi.advanceTimersByTimeAsync(100);
    expect(hasLinkedProviderShareGuest('share-auth')).toBe(false);
    expect(state.sessionRoute!(hostPeer)).toBe('primary');
  } finally {
    stop();
  }
});

function serveSkewedExecutorRelay(net: ReturnType<typeof accountNetwork>, serverNow: number, initial: Delegation) {
  let saved = initial;
  const headers = { date: new Date(serverNow).toUTCString() };
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = new URL(String(url)), method = init?.method ?? 'GET', bodyText = typeof init?.body === 'string' ? init.body : '';
    if (target.pathname.endsWith('/provider-shares/linked') && method === 'POST') {
      return Response.json({ shareId: 'share-1', linked: true }, { headers });
    }
    if (!String(url).startsWith(OFFICIAL + '/api/agent-net/')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404, headers });
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const proof = auth.startsWith('AgentNet ')
      ? (JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: unknown }).proof
      : null;
    if (!proof || !verifyRequestProof(net.identity.signingKey, proof, method, target.pathname, bodyText, serverNow)) {
      return Response.json({ error: { code: 'PROOF_INVALID' } }, { status: 401, headers });
    }
    if (target.pathname === '/api/agent-net/directory') return Response.json({ rootPublicKey: net.rootPublicKey, devices: [] }, { headers });
    if (target.pathname === '/api/agent-net/grants' && method === 'GET') return Response.json({ grants: [saved] }, { headers });
    if (target.pathname === '/api/agent-net/grants' && method === 'POST') {
      const delegation = (JSON.parse(bodyText) as { delegation: Delegation }).delegation;
      if (!verifyDelegation(net.rootPublicKey, delegation, serverNow)) {
        return Response.json({ error: { code: 'GRANT_INVALID' } }, { status: 403, headers });
      }
      saved = delegation;
      return Response.json({ delegation: saved, guestRelayId: 'guest:' + saved.id }, { status: 201, headers });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404, headers });
  });
  return { current: () => saved };
}

it('grants a linked executor when the local clock is fast by 135s', async () => {
  const serverNow = new Date('2026-12-23T05:00:00.000Z').getTime(), skewMs = 135_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(serverNow);
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const executor = generateIdentity('builder13');
  const executorCert = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: executor, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const initial = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1', lifetimeMs: 600_000,
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  const relay = serveSkewedExecutorRelay(ownerNet, serverNow, initial);
  vi.setSystemTime(serverNow + skewMs);
  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  await expect(handleProviderShareAgentNetLink(providerShareGuestPeer('share-1', 'member-1', guest.deviceId),
    { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey })).resolves.toMatchObject({ route: { hostDeviceId: 'cooker02' } });
  state.executorCert.mockReturnValue(executorCert);
  const granted = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(granted).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  expect(relay.current().issuedAt).toBeLessThanOrEqual(serverNow + 30_000);
  expect(relay.current().executors).toEqual([expect.objectContaining({ certificate: executorCert, generation: granted!.generation })]);
});

it('revokes a linked executor after the local clock jumps forward by 135s', async () => {
  const serverNow = new Date('2026-12-23T06:00:00.000Z').getTime(), skewMs = 135_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(serverNow);
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const executor = generateIdentity('builder13');
  const executorCert = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: executor, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const initial = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1', lifetimeMs: 600_000,
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  const relay = serveSkewedExecutorRelay(ownerNet, serverNow, initial);
  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  await handleProviderShareAgentNetLink(providerShareGuestPeer('share-1', 'member-1', guest.deviceId),
    { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey });
  state.executorCert.mockReturnValue(executorCert);
  const granted = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(granted).not.toBeNull();
  vi.setSystemTime(serverNow + skewMs);
  await expect(revokeLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId,
    executorDeviceId: 'builder13', generation: granted!.generation, linkedShareAgentNet: true })).resolves.toBe(true);
  expect(relay.current().executors).toEqual([]);
});

it('grants from a cached delegation after the local clock jumps forward by 135s', async () => {
  const serverNow = new Date('2026-12-23T07:00:00.000Z').getTime(), skewMs = 135_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(serverNow);
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const executor = generateIdentity('builder13');
  const executorCert = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: executor, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const initial = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1', lifetimeMs: 600_000,
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  const relay = serveSkewedExecutorRelay(ownerNet, serverNow, initial);
  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  await handleProviderShareAgentNetLink(providerShareGuestPeer('share-1', 'member-1', guest.deviceId),
    { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey });
  state.executorCert.mockReturnValue(executorCert);
  const first = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(first).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  vi.setSystemTime(serverNow + skewMs);
  const second = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(second).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  expect(second!.generation).not.toBe(first!.generation);
  expect(relay.current().issuedAt).toBeLessThanOrEqual(serverNow + 30_000);
  expect(relay.current().executors).toEqual([expect.objectContaining({ certificate: executorCert, generation: second!.generation })]);
});

it('grants from a cached delegation with a fresh certificate after the local clock recovers', async () => {
  const serverNow = new Date('2026-12-23T07:00:00.000Z').getTime(), skewMs = 135_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(serverNow);
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const executor = generateIdentity('builder13');
  const executorCert = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: executor, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const initial = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1', lifetimeMs: 600_000,
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  const relay = serveSkewedExecutorRelay(ownerNet, serverNow, initial);
  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  await handleProviderShareAgentNetLink(providerShareGuestPeer('share-1', 'member-1', guest.deviceId),
    { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey });
  state.executorCert.mockReturnValue(executorCert);
  const first = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(first).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  vi.setSystemTime(serverNow + skewMs);
  state.api.syncClockOffsetFromDate(new Date(serverNow).toUTCString());
  vi.setSystemTime(serverNow + 120_000);
  const recovered = serveSkewedExecutorRelay(ownerNet, Date.now(), relay.current());
  const fresh = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: executor,
    role: 'member', now: Date.now() - 10_000 });
  state.executorCert.mockReturnValue(fresh);
  const second = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(second).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  expect(second!.generation).not.toBe(first!.generation);
  expect(recovered.current().issuedAt).toBe(Date.now());
  expect(recovered.current().executors).toEqual([expect.objectContaining({ certificate: fresh, generation: second!.generation })]);
});

it('grants from a cached delegation when the local clock is 60s fast', async () => {
  const serverNow = new Date('2026-12-23T08:00:00.000Z').getTime(), skewMs = 60_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(serverNow);
  const ownerNet = accountNetwork('cooker02', 'owner-group');
  const executor = generateIdentity('builder13');
  const executorCert = issueCertificate(ownerNet.root, { networkId: 'account:owner-group', subject: 'owner-group', identity: executor, role: 'member' });
  const guest = generateIdentity('guest-laptop');
  const initial = createDelegation(ownerNet.identity, ownerNet.certificate, {
    kind: 'provider-share', resourceId: 'share-1', lifetimeMs: 600_000,
    scope: { memberId: 'member-1', guestSubject: 'account-guest-a', memberVersion: 1 }, guest,
  });
  const relay = serveSkewedExecutorRelay(ownerNet, serverNow, initial);
  state.key = 'owner-group'; state.selfDeviceId = 'cooker02';
  state.api = new AgentNetClient(OFFICIAL, ownerNet.identity, ownerNet.certificate, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  await handleProviderShareAgentNetLink(providerShareGuestPeer('share-1', 'member-1', guest.deviceId),
    { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey });
  state.executorCert.mockReturnValue(executorCert);
  const first = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(first).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  vi.setSystemTime(serverNow + skewMs);
  const second = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(second).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  expect(second!.generation).not.toBe(first!.generation);
  expect(relay.current().issuedAt).toBeLessThanOrEqual(serverNow + 30_000);
  expect(relay.current().executors).toEqual([expect.objectContaining({ certificate: executorCert, generation: second!.generation })]);
});

it('gates linked share transport while hostOnline is false and wakes once host comes online', async () => {
  vi.useFakeTimers();
  const ownerNet = accountNetwork('remote-host', 'owner-offline');
  const route = {
    server: OFFICIAL,
    networkId: 'account:owner-offline',
    rootPublicKey: ownerNet.rootPublicKey,
    hostDeviceId: 'remote-host',
    region: 'global' as const,
  };
  let transportCalls = 0;
  state.http.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/sharing/transport')) {
      transportCalls += 1;
      return Response.json({
        id: `pending-${transportCalls}`, status: 'pending', networkId: route.networkId,
        rootPublicKey: route.rootPublicKey, certificate: ownerNet.certificate,
      });
    }
    if (String(url).endsWith('/sharing/transport/status')) {
      return Response.json({
        id: `pending-${transportCalls}`, status: 'pending', networkId: route.networkId,
        rootPublicKey: route.rootPublicKey, certificate: ownerNet.certificate,
      });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });
  const invoke = vi.fn(async () => ({ ok: true as const, result: { version: 1, route } }));
  const stop = bindGuest();
  try {
    linkReceivedProviderShares({ received: [share({ hostOnline: true })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transportCalls).toBe(1);

    linkReceivedProviderShares({ received: [share({ hostOnline: false })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(transportCalls).toBe(1);

    linkReceivedProviderShares({ received: [share({ hostOnline: true })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transportCalls).toBe(2);

    linkReceivedProviderShares({ received: [share({ hostOnline: false })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(8_000);
    linkReceivedProviderShares({ received: [share({ hostOnline: true })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transportCalls).toBe(3);

    linkReceivedProviderShares({ received: [share({ hostOnline: false })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(1_000);
    linkReceivedProviderShares({ received: [share({ hostOnline: true })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transportCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(transportCalls).toBe(4);
  } finally {
    stop();
  }
});

it('preserves an established linked share carrier when only hostOnline turns false', async () => {
  vi.useFakeTimers();
  const ownerNet = accountNetwork('remote-host', 'owner-standby');
  const route = {
    server: OFFICIAL,
    networkId: 'account:owner-standby',
    rootPublicKey: ownerNet.rootPublicKey,
    hostDeviceId: 'remote-host',
    region: 'global' as const,
  };
  let pings = 0;
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/sharing/transport')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof ownerNet.identity;
      const delegation = createDelegation(ownerNet.identity, ownerNet.certificate, {
        kind: 'provider-share', resourceId: 'share-1', lifetimeMs: 600_000,
        scope: { memberId: 'member-1', guestSubject: 'account-owner-a', memberVersion: 1 }, guest,
      });
      return Response.json({ id: delegation.id, status: 'ready', networkId: route.networkId, rootPublicKey: route.rootPublicKey, certificate: ownerNet.certificate, delegation });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });
  state.openSocket.mockImplementation(async () => {
    const socket: EventEmitter & { readyState: number; bufferedAmount: number; send: (raw: string) => void; close: () => void; terminate: () => void; replaceClient: ReturnType<typeof vi.fn>; relayConnected: ReturnType<typeof vi.fn>; closing: ReturnType<typeof vi.fn> } = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send(raw: string) {
        const frame = JSON.parse(raw);
        if (frame.kind === 'hello') {
          queueMicrotask(() => socket.emit('message', JSON.stringify({
            v: 1,
            kind: 'hello-ack',
            payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-owner-a', capabilities: ['provider-share-v1'] },
          })));
        } else if (frame.kind === 'ping') {
          pings += 1;
          queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
        }
      },
      close() { socket.readyState = 3; socket.emit('close', 1000); },
      terminate() { socket.close(); },
      replaceClient: vi.fn(),
      relayConnected: vi.fn(() => socket.readyState === 1),
      closing: vi.fn(() => socket.readyState !== 1),
    });
    setTimeout(() => socket.emit('open'), 0);
    return socket as unknown as Awaited<ReturnType<typeof state.openSocket>>;
  });
  const invoke = vi.fn(async () => ({ ok: true as const, result: { version: 1, route } }));
  const stop = bindGuest();
  try {
    linkReceivedProviderShares({ received: [share({ hostOnline: true })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(1_000);
    const pingsBefore = pings;

    linkReceivedProviderShares({ received: [share({ hostOnline: false })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(pings).toBeGreaterThan(pingsBefore);
  } finally {
    stop();
  }
});
