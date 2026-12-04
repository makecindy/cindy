/**
 * 测试价值
 * - 生产入口与可观察结果：分享者电脑的登记入口 handleProviderShareAgentNetLink、放行判断 linkedProviderShareAdmission、
 *   组内执行机签发/撤销 grantLinkedProviderShareExecutor / revokeLinkedProviderShareExecutor、执行机验签
 *   linkedProviderShareExecutorProof / waitLinkedProviderShareExecutorProof、成员撤销与分享清理；受邀者的
 *   linkReceivedProviderShares 经真实 bindAgentNetSharing 装上连接后，agentNetSharing.ts 的会话选路、拓扑投影与附件选路。
 * - Bug／规则依据：2026-11-26/27 旧 Device Link 供应商分享（含供应商组所有执行机）在开启 Agent-Net 后无感改走 Agent-Net，
 *   冷却缩短至 30 分钟并在分享主机重连上线后立即清冷却（docs/dev-rules/protocol-compatibility/agent-net-linked-provider-shares.md）。
 * - 现有覆盖缺口：此前只覆盖「受邀者 ↔ 分享主机」一对一路由与 12 小时固定冷却，未覆盖组内执行机委托签发/验签/不污染 V2
 *   路由表、受邀端直达组内执行机的选路与双向附件、以及分享主机重启上线后的冷却清除与 1 分钟防抖下限。
 * - 最小失败输入：分配到组内执行机 builder13 时 sessionRoute 返回 primary 退回 Device Link；执行机验签时将旧分享写入 V2 路由表；
 *   分享者重启升级后仍被旧冷却挡住 30 分钟；10 秒内抖动重连绕过防抖重复探测。
 * - tier：unit；内存文件系统、系统钥匙串、账号与网络边界替换为桩，无真实网络、无用户数据。
 * - 实测耗时：2026-11-27 本机单独运行约 2.5 秒（测试体 0.47 秒，其余为模块加载）。
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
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
import { __testing, ensureLinkedProviderShares, grantLinkedProviderShareExecutor, handleProviderShareAgentNetLink,
  hasLinkedProviderShareGuest, isLinkedProviderShareConnecting, linkReceivedProviderShares, linkedProviderShareAdmission,
  linkedProviderShareExecutorProof, linkedProviderShareMediaClient, linkedProviderShareMediaTarget,
  noteLinkedProviderShareExecutor, onLinkedProviderShareSocketState, reconcileLinkedProviderShares,
  revokeLinkedProviderShareExecutor, revokeLinkedProviderShareGuests, setLinkedShareControlTransport,
  waitLinkedProviderShareExecutorProof, waitLinkedProviderShareSocket, wakeLinkedProviderShares } from '../agentNetLinkedShares.js';
import { PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL } from '../../../shared/providerShareAgentNetLink.js';

/** Account-service identity card shape: a JWT whose iat/exp the sharing client reads for its lifetime. */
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
  state.key = 'owner-a'; state.selfDeviceId = 'self-device'; state.files.clear(); state.writes = 0; state.asyncWrites = 0; state.onAsyncRename = null; state.active = true;
  state.agentNetEnabled = true; state.linkedSupported = true; state.onlyEncrypted = false; state.relayConnected = true;
  state.http.mockReset(); state.card.mockReset(); state.openSocket.mockReset(); state.scopedTarget.mockReset(); state.executorCert.mockReset();
  state.readSettings.mockReset(); state.warn.mockReset(); state.delegationListeners.clear(); state.refreshDirectory.mockReset();
  state.card.mockImplementation(async () => unitIdentityCard());
  const own = accountNetwork('self-device', 'account-owner-a');
  state.api = new AgentNetClient(OFFICIAL, own.identity, own.certificate, own.rootPublicKey, undefined, { fetch: state.http });
});
afterEach(() => { stopAgentNetSharing(); __testing.reset(); vi.useRealTimers(); });

it('registers a guest key only on a capable official service and admits exactly that key until the member is revoked', async () => {
  const guest = generateIdentity('guest-laptop'), peer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  const keys = { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey } as const;
  // Agent-Net off, or a service without `linked-provider-shares-v1`: answered locally, nothing sent anywhere.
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
  // The service only accepts a certified device of the network for this write.
  expect(new Headers((linked[1] as RequestInit).headers).get('x-agent-net-authorization')).toMatch(/^AgentNet /);

  expect(linkedProviderShareAdmission(request(guest))).toBe(true);
  const other = generateIdentity('guest-laptop');
  expect(linkedProviderShareAdmission(request(guest, { guestSigningKey: other.signingKey, guestTransportKey: other.transportKey }))).toBe(false);
  expect(linkedProviderShareAdmission(request(guest, { scope: { memberId: 'member-2', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(false);
  expect(linkedProviderShareAdmission(request(guest, { guestDeviceId: 'guest-phone' }))).toBe(false);
  // Not a linked share: the ordinary Agent-Net sharing rule decides.
  expect(linkedProviderShareAdmission(request(guest, { resourceId: 'native-share' }))).toBeNull();
  // The registration is durable: a restart keeps admitting the same key without asking the guest again.
  __testing.reset();
  expect(linkedProviderShareAdmission(request(guest))).toBe(true);
  // Attachments to this guest use Agent-Net only while its control link to this computer came over the session.
  const signed = createDelegation(state.api.identity, state.api.certificate, { kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 }, guest });
  state.scopedTarget.mockReturnValue({ relayId: 'guest:' + signed.id, transportKey: guest.transportKey, delegation: signed });
  expect(linkedProviderShareMediaTarget(peer)).toBeNull();
  setLinkedShareControlTransport(controller => controller === peer);
  expect(linkedProviderShareMediaTarget(peer)).toMatchObject({ recipient: 'guest:' + signed.id, grantId: signed.id });

  // Pausing or removing the member forgets its key and withdraws only its signed leases.
  const grant = (id: string, resourceId: string) => ({ id, kind: 'provider-share', resourceId, guestDeviceId: guest.deviceId, scope: { memberId: 'member-1' } });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => String(url).endsWith('/api/agent-net/grants') && init?.method === 'GET'
    ? Response.json({ grants: [grant('11111111-1111-4111-8111-111111111111', 'share-1'), grant('22222222-2222-4222-8222-222222222222', 'share-2')] })
    : Response.json({ deleted: true }));
  revokeLinkedProviderShareGuests(controller => controller === peer);
  expect(linkedProviderShareAdmission(request(guest))).toBe(false);
  await vi.waitFor(() => expect(calls('DELETE', '/api/agent-net/grants/11111111-1111-4111-8111-111111111111')).toHaveLength(1));
  expect(calls('DELETE', '/api/agent-net/grants/22222222-2222-4222-8222-222222222222')).toHaveLength(0);

  // A share deleted from the owner's V1 list is no longer registered on Agent-Net.
  reconcileLinkedProviderShares(new Map([['share-1', new Set(['member-1'])]]));
  expect(calls('POST', '/provider-shares/linked/share-1/remove')).toHaveLength(0);
  reconcileLinkedProviderShares(new Map());
  // Until the service confirms the removal the record stays, admitting nobody and serving no attachments.
  expect(linkedProviderShareAdmission(request(guest))).toBe(false);
  expect(linkedProviderShareMediaTarget(peer)).toBeNull();
  await vi.waitFor(() => expect(calls('POST', '/api/agent-net/sharing/provider-shares/linked/share-1/remove')).toHaveLength(1));
  await vi.waitFor(() => expect(linkedProviderShareAdmission(request(guest))).toBeNull());
});

// Review #13268: the local record used to be deleted before the service removal, so an offline host or a failed request
// left the registration behind for good (each network holds at most 256). Unit; only Date is faked.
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
  // Not on Agent-Net at the moment: queued, nothing sent.
  state.active = false;
  reconcileLinkedProviderShares(new Map());
  expect(removals()).toBe(0);
  state.active = true;
  reconcileLinkedProviderShares(new Map());
  await vi.waitFor(() => expect(removals()).toBe(1));
  await settle();
  // The service failed: still queued (and admitting nobody); the next snapshot inside the window does not ask again.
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
  // Not moved yet: the share keeps its existing rule.
  expect(state.sessionRoute!(hostPeer)).toBe('primary');
  linkReceivedProviderShares(input);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('share:share-1', PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
    [{ version: 1, signingKey: keys!.signingKey, transportKey: keys!.transportKey }]);
  // The lease asks for exactly this V1 membership, with the key the host just registered.
  const [transport] = calls('POST', '/api/agent-net/sharing/transport');
  expect(JSON.parse(String((transport[1] as RequestInit).body))).toEqual({ kind: 'provider-share', resourceId: 'share-1', memberId: 'member-1',
    signingKey: keys!.signingKey, transportKey: keys!.transportKey });
  expect(state.sessionRoute!(hostPeer)).toBe(sockets[0]);
  // Another guest peer of the same share is not this computer's session.
  expect(state.sessionRoute!(providerShareGuestPeer('share-1', 'member-1', 'self-device'))).toBe('primary');

  // Attachments follow the same connection, bound to this share and member.
  sockets[0].target = { relayId: 'remote-host', transportKey: host.identity.transportKey, delegation: delegation! };
  // While this computer's control link to the sharer is still on Device Link, attachments stay there with it (review #13268).
  expect(linkedProviderShareMediaTarget(hostPeer)).toBeNull();
  setLinkedShareControlTransport(peer => peer === hostPeer);
  const media = linkedProviderShareMediaTarget(hostPeer);
  expect(media).toMatchObject({ recipient: 'remote-host', grantId: delegation!.id, slot: __testing.mediaSlot(route as never, 'share-1', 'member-1') });
  expect(linkedProviderShareMediaClient(media!.slot, route.networkId, hostPeer)?.delegation?.id).toBe(delegation!.id);
  expect(linkedProviderShareMediaClient(media!.slot, 'account:someone-else', hostPeer)).toBeNull();

  // Polls do not ask again once the share moved.
  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(1);
  // While the connection is down, sessions and attachments go back to Device Link together.
  sockets[0].close();
  expect(state.sessionRoute!(hostPeer)).toBeNull();
  expect(linkedProviderShareMediaTarget(hostPeer)).toBeNull();
  // A paused share forgets the move: its rule is the original one again, and nothing is retained on disk.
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
  // Let the reply settle (only Date is faked).
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(1);
  // A sub-minute presence flap cannot spam the sharer.
  vi.setSystemTime(Date.now() + 10_000);
  linkReceivedProviderShares({ ...input, received: [share({ hostOnline: false })] });
  linkReceivedProviderShares(input);
  expect(invoke).toHaveBeenCalledTimes(1);
  // After the 1-minute floor, an offline -> online restart clears the 30m cooldown immediately.
  vi.setSystemTime(Date.now() + 60_000);
  linkReceivedProviderShares({ ...input, received: [share({ hostOnline: false })] });
  linkReceivedProviderShares(input);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  // Without another restart, the 30-minute cooldown applies.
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

  // 1. Share host cooker02 registers the guest key and signs builder13 onto the guest's active lease.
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
  // Executor offline on Agent-Net -> returns null so V1 delegation handles that executor cleanly.
  state.executorCert.mockReturnValue(null);
  await expect(grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' }))
    .resolves.toBeNull();
  state.executorCert.mockReturnValue(execCert);
  const granted = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(granted).toMatchObject({ linkedShareAgentNet: true, generation: expect.any(String) });
  expect(savedGrant.executors).toEqual([expect.objectContaining({ generation: granted!.generation, certificate: execCert })]);

  // 2. Executor builder13 verifies the grant (even when directory push arrives slightly after delegate) without pinning V2 sharing routes, and handles media.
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

  // 3. Guest routes both cooker02 and approved executor builder13 onto the moved share's Agent-Net socket, while keeping unapproved executors on V1.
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
  // Before directory update lands on the guest socket, noting the allocated executor pins its session route immediately.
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

  // 4. Revocation removes only the Agent-Net executor grant and leaves V1 revocations untouched.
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
      () => Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }), // single rolling-deploy 404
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

    // Run through 3x 503 + 1x transient 404 + 1x 429 (5 consecutive failures > old MAX_LEASE_FAILURES=3).
    while (attempt < 5) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(attempt).toBe(5);
    // JoinedLink and seed must still be preserved on disk (never deleted or rotated).
    expect(state.files.get(vaultFile)).toBe(initialVault);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(new Set(seenKeys)).toEqual(new Set([registeredKey!.signingKey]));

    // During 429 Retry-After window (12s), wakeLinkedProviderShares must NOT bypass server Retry-After.
    wakeLinkedProviderShares('network-changed');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempt).toBe(5);

    // Once Retry-After elapses + wake, it recovers in place with the exact same key and opens the socket.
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
      // Single 404 has not yet deleted JoinedLink.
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

    // Agent-Net is still booting during the initial received-shares poll.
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

    // As soon as Agent-Net becomes ready, ensureLinkedProviderShares drives convergence immediately
    // without waiting for the next 60s poll, links share-2 after share-1's transient link-failed,
    // and retries share-1 after short backoff (~5s, not 30m).
    state.active = true;
    ensureLinkedProviderShares();
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(1); // share-2 linked immediately after share-1 transient failure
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

  // Relay closes with 4410 (e.g. brief pause/generation bump): socket stops without storming,
  // and next active poll revives it with the same JoinedLink.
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

  // Initial poll discovers the share while its host is offline (no cooldown recorded yet).
  linkReceivedProviderShares({ received: [share({ hostOnline: false })], confirmedShareIds: new Set(['share-1']), isAgentNetShare: () => false, invoke });
  expect(invoke).not.toHaveBeenCalled();

  // Host presence flips online: immediately starts linking without waiting for the next 60s poll.
  onPresence!({ deviceId: hostPeer, online: true });
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(state.sessionRoute!(hostPeer)).toBe(sockets[0]);
  stop();
});

// Unit: propagates 429 Retry-After as a non-wakeable cooldown and backs off on vault save failures without a 100ms hot loop.
it('preserves host 429 Retry-After across wakes and backs off on save failures without hot-looping', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const host = accountNetwork('remote-host', 'remote-owner');
    const route = { server: OFFICIAL, networkId: 'account:remote-owner', rootPublicKey: host.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
    const guestId = __testing.transportIdentity('share-1', 'A'.repeat(43));

    // 1. Host 429 Retry-After (45s) propagates through handleProviderShareAgentNetLink and resists wakeLinkedProviderShares.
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

    // 2. Switch to guest user and verify non-wakeable 429 cooldown + save() failure backoff.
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

    // Waking before Retry-After expires must NOT fire another registration.
    wakeLinkedProviderShares('network-changed');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Simulate vault save failure on the post-Retry-After attempt: must back off instead of looping every 100ms.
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

// 2026-12-01 F1-C: a 65-member / 119-device provider-share group hit the old 64-guest vault cap and silently
// evicted the earliest-registered active devices (breaking linkedProviderShareAdmission and grantLinkedProviderShareExecutor).
// Minimal failing inputs: 65th guest registration evicting guest 0; 513th guest evicting an active guest kept alive via admission.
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

  // Fill to the full 512-guest capacity with strictly increasing registration timestamps.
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
  // Both guest 0 and guest 64 (>64) remain admitted, and guest 0 can still receive executor grants.
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  expect(linkedProviderShareAdmission(request(g64, { scope: { memberId: 'member-064', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  const execGranted = await grantLinkedProviderShareExecutor({
    shareId: 'share-1', memberId: 'member-000', guestDeviceId: g0.deviceId, executorDeviceId: 'builder13',
  });
  expect(execGranted).toMatchObject({ linkedShareAgentNet: true });

  // Renewing within the 1h threshold refreshes in-memory recency without extra vault writes (sync or async).
  const writesBeforeRenew = state.writes;
  vi.setSystemTime(baseTime + 30 * 60_000);
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(state.writes).toBe(writesBeforeRenew);
  expect(state.asyncWrites).toBe(0);

  // Past 1h, renewing guest 0 schedules an async persist (0 sync writes on the admission hot path); another renewal within 5m cooldown does not trigger a second write.
  vi.setSystemTime(baseTime + 61 * 60_000);
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  expect(state.writes).toBe(writesBeforeRenew);
  await vi.waitFor(() => expect(state.asyncWrites).toBe(1));
  vi.setSystemTime(baseTime + 62 * 60_000);
  expect(linkedProviderShareAdmission(request(g64, { scope: { memberId: 'member-064', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(state.writes).toBe(writesBeforeRenew);
  expect(state.asyncWrites).toBe(1);

  // Restart reloads the encrypted vault and retains guest 0's persisted recency.
  __testing.reset();
  vi.setSystemTime(baseTime + 63 * 60_000);
  await expect(handleProviderShareAgentNetLink(
    providerShareGuestPeer('share-1', 'member-512', g512.deviceId),
    { version: 1, signingKey: g512.signingKey, transportKey: g512.transportKey },
  )).resolves.toHaveProperty('route');

  // Guest 0 (oldest registered, but kept alive via admission) stays admitted; guest 1 (least recently active) is evicted.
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

  // Clock rollback: consecutive registrations and activity touches during rollback use monotonic activity order,
  // so neither the first rollback guest nor an active guest touched during rollback is evicted on the next registration.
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
  // Touching the oldest remaining guest (guest 4) during rollback promotes it above untouched guest 5.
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

  // Persistence age is decoupled from monotonic LRU delta: g0 was saved ~2m below g515's stored `at`,
  // so renewing g0 during rollback promotes it in memory without immediate write, and renewing again 61m later
  // (while wall clock is still behind g515's stored `at`) flushes that promotion asynchronously to disk.
  const asyncWritesBeforeRollback = state.asyncWrites;
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(state.asyncWrites).toBe(asyncWritesBeforeRollback);
  vi.setSystemTime(baseTime + 60 * 60_000 + 1_000); // 61m after baseTime - 59_000, still behind baseTime + 63m
  expect(linkedProviderShareAdmission(request(g0, { scope: { memberId: 'member-000', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
  await vi.waitFor(() => expect(state.asyncWrites).toBe(asyncWritesBeforeRollback + 1));
});

// 2026-12-01 PR #14330 review (Greptile/Codex P1): multiple 512-guest shares with long IDs could push
// linked-shares-v1.enc past readVault()'s 2 MiB ceiling and make the whole vault unreadable after restart.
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
  // Build 8 shares * 512 guests with 120-char IDs (>2 MiB), then trim oldest guests from share-0 until within 200B of 2 MiB.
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
  // Registering a new large share+guest pushes total > 2 MiB; global LRU eviction must trim oldest guests so file stays <= 2 MiB.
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

  // Restart: readVault() must load the saved file cleanly and admit both the newcomer and the newest existing share's guest.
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

// 2026-12-01 PR #14330 review (Codex P2): if an async activity rename is in flight, and the user switches away and
// back to the same owner (creating a new State generation for the same vault file), no second async write may overlap
// on that vault path, and a synchronous revocation saved on State 2 must not be rolled back when State 1's rename resolves.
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

  // Switch away to owner-b (retiring State 1), then switch back to owner-a (creating State 2 for the same vault path):
  // State 2 must not start a second concurrent async write while State 1's rename is still in flight.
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

  // Reload owner-a from disk: revocation saved by State 2 must remain intact, and guest2 remains admitted.
  state.onAsyncRename = null;
  state.key = 'owner-a';
  __testing.reset();
  expect(linkedProviderShareAdmission(request(guest))).toBe(false);
  expect(linkedProviderShareAdmission(request(guest2, { scope: { memberId: 'member-2', guestSubject: 'guest-account', memberVersion: 1 } }))).toBe(true);
});

// 测试价值：覆盖执行机授权强优先的四个结构性修复：
// 1. 访客侧 hasLinkedProviderShareGuest 不因启动/重连瞬态 live.socket 缺失漏传 linkedShareExecutor，同时关开关或未迁移分享保持 false；
// 2. 宿主机侧并发多执行机分配复用已确认放行证缓存免除全量 GET /grants，CAS 冲突先定向 GET /grants/<id>，撤销与换钥严格失效缓存防绕过；
// 3. 执行机 waitLinkedProviderShareExecutorProof 由目录/委托事件即时唤醒，400ms 未到触发一次有界目录刷新；
// 4. 任一降级回 Device Link 路径输出脱敏分类告警，绝不泄露密钥或静默吞错。tier: unit。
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
  // Socket is still opening (live.socket === undefined): must still declare linkedShareExecutor.
  expect(hasLinkedProviderShareGuest('share-1')).toBe(true);
  noteLinkedProviderShareExecutor('share-1', 'builder13', Date.now() + 60_000);
  expect(isLinkedProviderShareConnecting(executorPeer)).toBe(true);
  // Once connected, pending flips false and sessionRoute resolves to the live socket.
  const firstSocket = new FakeSocket();
  resolveSocket(firstSocket);
  await vi.waitFor(() => expect(isLinkedProviderShareConnecting(executorPeer)).toBe(false));
  expect(state.sessionRoute!(executorPeer)).toBe(firstSocket);
  // A transient close preserves capability; the upstream reconnect backoff is not an active dial.
  firstSocket.emit('close', 1006);
  expect(hasLinkedProviderShareGuest('share-1')).toBe(true);
  expect(isLinkedProviderShareConnecting(executorPeer)).toBe(false);
  // Disabling Agent-Net or enabling encrypted-only immediately turns it off.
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
        // Simulate a concurrent renewal updating the server signature before this CAS lands.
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

  // Concurrent multi-executor allocations: cold miss does 1 full GET, second allocation hits cache with 0 extra GETs.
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

  // External CAS bump (GRANT_CHANGED): recovers via targeted GET /grants/<id> with 0 full GET /grants.
  injectCasConflictOnce = true;
  const g3 = await grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' });
  expect(g3).toMatchObject({ linkedShareAgentNet: true });
  expect(fullListGets).toBe(1);
  expect(targetedGets).toBe(1);

  // Revoke hits cache cleanly without full GET /grants.
  await expect(revokeLinkedProviderShareExecutor({
    shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId,
    executorDeviceId: 'builder13', generation: g3!.generation, linkedShareAgentNet: true,
  })).resolves.toBe(true);
  expect(fullListGets).toBe(1);

  // Key rotation invalidates cached delegation so an old-key delegation is never reused.
  const rotated = generateIdentity('guest-laptop');
  await handleProviderShareAgentNetLink(guestPeer, { version: 1, signingKey: rotated.signingKey, transportKey: rotated.transportKey });
  state.warn.mockClear();
  await expect(grantLinkedProviderShareExecutor({ shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' }))
    .resolves.toBeNull();
  expect(state.warn).toHaveBeenCalledWith(expect.stringContaining('reason=grant_missing'));
  expect(state.warn.mock.calls.flat().join(' ')).not.toContain(rotated.signingKey);

  // Member revocation blocks subsequent grants cleanly and logs redacted guest_unregistered.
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
  // Sign with owner private key via real grant flow helper isn't needed if we build via createDelegation + signature,
  // so reuse the real host grant helper by invoking grantLinkedProviderShareExecutor first.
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

  // Switch to executor context.
  state.key = 'exec-scope'; state.selfDeviceId = 'builder13';
  state.api = new AgentNetClient(OFFICIAL, execIdentity, execCert, ownerNet.rootPublicKey, undefined, { fetch: state.http });
  state.scopedTarget.mockReturnValue(null);

  // Case 1: immediate event wakeup at 5ms (before 400ms refresh timer).
  const fastWait = waitLinkedProviderShareExecutorProof(
    { shareId: 'share-1', memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'builder13' },
    granted!.generation,
  );
  await vi.advanceTimersByTimeAsync(5);
  state.scopedTarget.mockReturnValue({ relayId: 'guest:' + signed.id, transportKey: guest.transportKey, delegation: signed });
  for (const listener of [...state.delegationListeners]) listener();
  await expect(fastWait).resolves.toMatchObject({ active: true, generation: granted!.generation, proofId: signed.id });
  expect(state.refreshDirectory).not.toHaveBeenCalled();

  // Case 2: delayed push triggers ONE bounded refresh at 400ms, then wakes immediately when refresh lands.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：`linkReceivedProviderShares` 安装分享连接后，传给 `openScopedAgentNetAppSocket` 的 `guard`
 *   热路径回调必须以有界 `maxAgeMs > 0` 调用 `readDeviceLinkSettings`（避免每次 `scopedPeerTarget` 触发同步 `fs.statSync`），
 *   同时当 `agentNetEnabled` 关闭时仍立即抛出 `AGENT_NET_OWNER_CHANGED`。
 * - Bug／规则依据：线上 `CN-PWJZ-9JN8` / `CN-7DQH-VAEY` 性能报告中 `scopedPeerTarget -> guard -> readDeviceLinkSettings()`
 *   无缓存频繁同步 `statSync`。
 * - 现有覆盖缺口：原用例仅 mock 了无参 `readDeviceLinkSettings`，未约束热路径传入有界 `maxAgeMs` 与开关关闭即拒行为。
 * - 最小失败输入：安装已换线分享连接并调用捕获到的 `guard()`，检查 `readDeviceLinkSettings(false, maxAgeMs)` 参数及关闭开关后立即抛错。
 * - tier：unit（内存文件系统与桩连接）。
 */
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
