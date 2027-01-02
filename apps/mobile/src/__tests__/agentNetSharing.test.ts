import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createDelegation, identityFromSeed, signature, verifyRequestProof, generateIdentity, createPrivateNetwork, issueCertificate } from '../../../../packages/agent-net-relay/src/index.js';
import { AgentNetSharingTransport, AgentNetSocket, buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';
import { agentNetSharingSubject } from '@cindy/agent-net-protocol';
import { RoutedDeviceLinkClient, sharedTaskHostPeer } from '@cindy/device-link';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
const fake = vi.hoisted(() => ({ storage: new Map<string, string>(), secure: new Map<string, string>(), http: vi.fn(), card: vi.fn(), member: vi.fn(),
  destroy: vi.fn(),
  preferences: { ready: true, enabled: true, onlyEncrypted: false }, nativeAvailable: true, allowsLegacy: false,
  relay: null as { agentNetOnly?: boolean } | null }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => fake.storage.get(key) ?? null, setItem: async (key: string, value: string) => { fake.storage.set(key, value); },
} }));
vi.mock('@/auth/secureStorage', () => ({ getSecureItem: async (key: string) => fake.secure.get(key) ?? null,
  setSecureItem: async (key: string, value: string) => { fake.secure.set(key, value); } }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));
vi.mock('@/config/env', () => ({ AUTH_API_BASE_URL: 'https://auth.example.test', getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/device-link/agentNetIdentity', () => ({ currentMobileAgentNetIdentity: fake.member }));
vi.mock('@/device-link/agentNetPreferences', () => ({ getMobileAgentNetPreferences: () => fake.preferences,
  mobileAgentNetAllowsLegacy: () => fake.allowsLegacy, subscribeMobileAgentNetPreferences: () => () => {} }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => fake.relay,
  getSelfHostedRelayRouteGeneration: () => 0,
  isAgentNetOnlyRoute: (route: { agentNetOnly?: boolean } | null) => route?.agentNetOnly === true }));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: class {
  identity: ReturnType<typeof identityFromSeed>; assertCurrent: () => void;
  constructor(options: { context: string; seed: string; deviceId: string }, guard: () => void) { this.identity = identityFromSeed(options.context, options.seed, options.deviceId); this.assertCurrent = guard; }
  static available() { return fake.nativeAvailable; }
  static async create(options: any, guard: () => void) { guard(); return new this(options, guard); }
  async sign(text: string) { this.assertCurrent(); return signature(this.identity.signingPrivateKey, text); }
  async random() { this.assertCurrent(); return randomBytes(18).toString('base64url'); }
  async destroy() { fake.destroy(this.identity.deviceId); }
} }));
import { bindMobileAgentNetSharing, joinMobileAgentNetSharedTask, mobileAgentNetSharedTaskTransportBlocker, mobileAgentNetSharedTaskTransportPolicy, requestMobileAgentNetSharedTask,
  retryMobileAgentNetSharedTask, setMobileAgentNetPrivateSharingSupport, stopMobileAgentNetSharing } from '@/device-link/agentNetSharing';
let receipt: NonNullable<ReturnType<typeof parseAgentNetSharingInvitation>>['receipt'];
let networkOwner: ReturnType<typeof generateIdentity>;
let networkBootstrap: ReturnType<typeof createPrivateNetwork>['bootstrap'];
const context = { deviceId: 'phone', apiFetch: fake.card };
const UNIT_CARD_SIGNATURE = 'unit-limited-card';
function unitIdentityCard() {
  const iat = Math.floor(Date.now() / 1000), exp = iat + 300;
  return { card: ['e30', Buffer.from(JSON.stringify({ iat, exp })).toString('base64url'), UNIT_CARD_SIGNATURE].join('.'),
    expiresAt: new Date(exp * 1000).toISOString() };
}
beforeEach(() => {
  setMobileAuthOwner('guest'); fake.storage.clear(); fake.secure.clear(); fake.http.mockReset(); fake.card.mockReset(); fake.destroy.mockReset();
  fake.member.mockReturnValue(null);
  fake.preferences = { ready: true, enabled: true, onlyEncrypted: false };
  fake.nativeAvailable = true;
  fake.allowsLegacy = false;
  fake.relay = null;
  setMobileAgentNetPrivateSharingSupport('', '', false);
  fake.card.mockImplementation(async () => unitIdentityCard());
  networkOwner = generateIdentity('host');
  const { bootstrap } = createPrivateNetwork('Fixture', networkOwner);
  networkBootstrap = bootstrap;
  receipt = { v: 2, kind: 'shared-task', resourceId: 'private-task', invitation: 'A'.repeat(43), networkId: bootstrap.networkId,
    rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: 'host', region: 'global' };
  vi.stubGlobal('fetch', fake.http);
});
afterEach(() => { stopMobileAgentNetSharing(); setMobileAuthOwner(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const link = () => buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
const admitted = () => Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
const book = () => JSON.parse([...fake.storage.values()][0]);

it('keeps the legacy book readable after saving a v3 admission', async () => {
  fake.http.mockImplementation(async () => admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const legacy = [...fake.storage.entries()][0];
  receipt = { ...receipt, v: 3, resourceId: 'private-v3-task' };
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  expect(fake.storage.get(legacy[0])).toBe(legacy[1]);
  expect([...fake.storage.values()].map(value => JSON.parse(value).routes[0].v)).toEqual([2, 3]);
  stopMobileAgentNetSharing();
  await expect(joinMobileAgentNetSharedTask(link(), 'Guest', context)).resolves.toMatchObject({ sharedTaskId: receipt.resourceId });
});

it('lists a paired desktop’s sharing as owned and rejects its own invitation', async () => {
  const base = 'https://friend.example.test';
  const identity = generateIdentity(context.deviceId), { bootstrap } = createPrivateNetwork('Paired device', identity);
  receipt = { ...receipt, v: 3, networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey };
  fake.member.mockReturnValue({
    api: { base, certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey,
      header: () => 'AgentNet unit-member-proof', request: async () => ({ origins: [] }) },
    signer: { identity, sign: async (payload: string) => signature(identity.signingPrivateKey, payload) },
  });
  setMobileAgentNetPrivateSharingSupport(base, bootstrap.rootPublicKey, true);
  const task = { sharedTaskId: receipt.resourceId, hostDeviceId: receipt.hostDeviceId, ownerAccountId: bootstrap.ownerCertificate.subject };
  fake.http.mockImplementation(async (url: string, options: RequestInit) => {
    if (url.endsWith('/private-sharing/shared-tasks/' + task.sharedTaskId)) {
      expect(new Headers(options.headers).get('x-agent-net-authorization')).toBe('AgentNet unit-member-proof');
      return Response.json({ ...task, status: 'active' });
    }
    if (!url.endsWith('/private-sharing/shared-tasks')) return Response.json({ sharedTasks: [] });
    expect(new Headers(options.headers).get('x-agent-net-authorization')).toBe('AgentNet unit-member-proof');
    return Response.json({ sharedTasks: [task] });
  });
  await expect(requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn()))
    .resolves.toMatchObject({ sharedTasks: [{ sharedTaskId: receipt.resourceId, ownerAccountId: 'guest' }] });
  const legacy = vi.fn();
  await expect(requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/' + task.sharedTaskId, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTaskId: task.sharedTaskId, hostDeviceId: task.hostDeviceId, ownerAccountId: 'guest', status: 'active' });
  await expect(requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/' + task.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
  expect(legacy).not.toHaveBeenCalled();
  await expect(joinMobileAgentNetSharedTask(link(), 'Guest', context)).rejects.toMatchObject({ code: 'SHARED_TASK_SELF_JOIN' });
  expect(fake.http.mock.calls.some(([url]) => String(url).endsWith('/join'))).toBe(false);
});

it('uses the latest ordinary owner list source for the same shared-task detail GET', async () => {
  fake.allowsLegacy = true;
  fake.http.mockResolvedValueOnce(admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const persisted = [...fake.storage.entries()];
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: '设备', ownerAccountId: 'guest' };
  const listPath = '/api/device-link/shared-tasks';
  const detailPath = listPath + '/' + task.sharedTaskId;
  const get = { method: 'GET' };
  let agentNetRows = [task], legacyRows: typeof agentNetRows = [];
  let detail = { ...task, status: 'active' };
  const legacy = vi.fn(async () => ({ sharedTasks: legacyRows }));
  fake.http.mockImplementation(async (url: string) => {
    expect(new URL(url).pathname).toMatch(/^\/api\/agent-net\/sharing\/shared-tasks(?:\/owned-task)?$/);
    return Response.json(url.endsWith('/' + task.sharedTaskId) ? detail : { sharedTasks: agentNetRows });
  });

  await expect(requestMobileAgentNetSharedTask(listPath, get, context, legacy)).resolves.toMatchObject({ sharedTasks: [task] });
  await expect(requestMobileAgentNetSharedTask(detailPath, get, context, legacy)).resolves.toEqual(detail);
  detail = { ...detail, sessionId: 'different-session' };
  await expect(requestMobileAgentNetSharedTask(detailPath, get, context, legacy)).rejects.toThrow('AGENT_NET_SHARING_ROUTE_CONFLICT');
  await expect(requestMobileAgentNetSharedTask(detailPath + '/invites', get, context, legacy)).resolves.toBeNull();
  await expect(requestMobileAgentNetSharedTask(detailPath + '/invites', { method: 'POST', body: {} }, context, legacy)).resolves.toBeNull();
  await expect(requestMobileAgentNetSharedTask(detailPath + '/close', get, context, legacy)).resolves.toBeNull();
  expect(legacy).toHaveBeenCalledTimes(1);

  agentNetRows = []; legacyRows = [task];
  await expect(requestMobileAgentNetSharedTask(listPath, get, context, legacy)).resolves.toMatchObject({ sharedTasks: [task] });
  const calls = fake.http.mock.calls.length;
  await expect(requestMobileAgentNetSharedTask(detailPath, get, context, legacy)).resolves.toBeNull();
  await expect(requestMobileAgentNetSharedTask(detailPath + '/close', { method: 'POST', body: {} }, context, legacy)).resolves.toBeNull();
  expect(fake.http).toHaveBeenCalledTimes(calls);
  expect([...fake.storage.entries()]).toEqual(persisted);
});

it.each([
  { refresh: 'a host change', changes: { hostDeviceId: 'new-host' }, reversedLists: false },
  { refresh: 'a session change', changes: { sessionId: 'new-session' }, reversedLists: false },
  { refresh: 'an unchanged identity', changes: {}, reversedLists: false },
  { refresh: 'a session change with reversed list replies', changes: { sessionId: 'new-session' }, reversedLists: true },
])('checks the in-flight ordinary owner detail after $refresh', async ({ changes, reversedLists }) => {
  fake.http.mockResolvedValueOnce(admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  const refreshed = { ...task, ...changes };
  const detail = { ...task, status: 'active' };
  const listPath = '/api/device-link/shared-tasks';
  const detailPath = listPath + '/' + task.sharedTaskId;
  const get = { method: 'GET' };
  const legacy = vi.fn();
  const detailStarted = Promise.withResolvers<void>();
  const delayedDetail = Promise.withResolvers<Response>();
  const listStarted = Promise.withResolvers<void>();
  const delayedList = Promise.withResolvers<Response>();
  let listReads = 0, detailReads = 0;
  fake.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/' + task.sharedTaskId)) {
      if (++detailReads !== 1) return Response.json({ ...refreshed, status: 'active' });
      detailStarted.resolve();
      return delayedDetail.promise;
    }
    expect(url).toMatch(/\/api\/agent-net\/sharing\/shared-tasks$/);
    if (++listReads === 1) return Response.json({ sharedTasks: [task] });
    if (listReads === 2 && reversedLists) {
      listStarted.resolve();
      return delayedList.promise;
    }
    return Response.json({ sharedTasks: [refreshed] });
  });

  await requestMobileAgentNetSharedTask(listPath, get, context, legacy);
  const pending = requestMobileAgentNetSharedTask(detailPath, get, context, legacy);
  await detailStarted.promise;
  const olderList = reversedLists ? requestMobileAgentNetSharedTask(listPath, get, context, legacy) : null;
  if (olderList) await listStarted.promise;
  await expect(requestMobileAgentNetSharedTask(listPath, get, context, legacy)).resolves.toMatchObject({ sharedTasks: [refreshed] });
  if (olderList) {
    delayedList.resolve(Response.json({ sharedTasks: [task] }));
    await expect(olderList).resolves.toMatchObject({ sharedTasks: [task] });
  }
  delayedDetail.resolve(Response.json(detail));
  if (refreshed.hostDeviceId === task.hostDeviceId && refreshed.sessionId === task.sessionId) {
    await expect(pending).resolves.toEqual(detail);
  } else {
    await expect(pending).rejects.toThrow('AGENT_NET_SHARING_ROUTE_CONFLICT');
  }
  await expect(requestMobileAgentNetSharedTask(detailPath, get, context, legacy)).resolves.toEqual({ ...refreshed, status: 'active' });
  expect(legacy).not.toHaveBeenCalled();
});

it('recovers a cross-region guest even when the remote owner has the same raw account ID', async () => {
  receipt.region = 'cn'; fake.http.mockResolvedValueOnce(admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [{ sharedTaskId: 'recovered-task', hostDeviceId: 'host', ownerAccountId: 'guest' }] }));
  fake.http.mockResolvedValueOnce(Response.json({ status: 'active', guests: [{ accountId: 'x:global:guest', memberId: 'recovered-member' }] }));
  const legacy = vi.fn();
  await expect(requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [{ sharedTaskId: 'recovered-task' }], unavailableSharedTaskIds: [] });
  expect(book().routes.find((r: any) => r.resourceId === 'recovered-task')).toMatchObject({ memberId: 'recovered-member', region: 'cn' });
  expect(legacy).not.toHaveBeenCalled();
});
it('does not reuse a previous guest listing after departure and readmission to the same task', async () => {
  const row = { sharedTaskId: receipt.resourceId, sessionId: 'previous-session', hostDeviceId: 'host', ownerAccountId: 'remote-owner', title: 'Previous', revision: 1 };
  let page: Record<string, unknown> = { sharedTasks: [row] };
  fake.http.mockImplementation(async (url: string) => url.endsWith('/join') ? admitted() : Response.json(page));
  const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  await expect(list()).resolves.toMatchObject({ sharedTasks: [row] });
  await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/private-task/leave', { method: 'POST', body: {} }, context, vi.fn());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  page = { sharedTasks: [], authorityIncomplete: true };
  await expect(list()).resolves.toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [receipt.resourceId] });
  expect(book().routes[0].retired).toBe(false);
});
it.each([
  { late: 'the previous listing', lists: true },
  { late: 'a listing without the task', lists: false },
])('ignores $late that arrives after a quick departure and readmission to the same task', async ({ lists }) => {
  const row = { sharedTaskId: receipt.resourceId, sessionId: 'previous-session', hostDeviceId: 'host', ownerAccountId: 'remote-owner', title: 'Previous', revision: 1 };
  let page: Record<string, unknown> = { sharedTasks: [row] };
  let held: PromiseWithResolvers<Response> | null = null;
  const started = Promise.withResolvers<void>();
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith('/join')) return admitted();
    if (url.endsWith('/leave')) return Response.json({});
    if (held && (init.method ?? 'GET') === 'GET' && url.endsWith('/sharing/shared-tasks')) {
      const pending = held; held = null; started.resolve(); return pending.promise;
    }
    return Response.json(page);
  });
  const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn()) as
    Promise<{ sharedTasks: unknown[]; unavailableSharedTaskIds: string[] }>;
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
    getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
  const primary = new RoutedDeviceLinkClient(options), stop = bindMobileAgentNetSharing(primary, options, context);
  const peer = sharedTaskHostPeer(receipt.resourceId, 'host');
  try {
    await expect(list()).resolves.toMatchObject({ sharedTasks: [row] });
    const response = Promise.withResolvers<Response>();
    held = response;
    const late = list();
    await started.promise;
    await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/private-task/leave', { method: 'POST', body: {} }, context, vi.fn());
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const readmitted = book().routes[0];
    expect(readmitted).toMatchObject({ memberId: 'guest-member', retired: false });
    await vi.waitFor(() => expect(primary.connectionFor(peer)).not.toBe(primary), { interval: 1 });
    const halt = vi.spyOn(primary.connectionFor(peer), 'stop');
    response.resolve(Response.json({ sharedTasks: lists ? [row] : [] }));
    await late;
    expect(halt).not.toHaveBeenCalled();
    expect(book().routes[0]).toEqual(readmitted);

    page = { sharedTasks: [], authorityIncomplete: true };
    await expect(list()).resolves.toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [receipt.resourceId] });
    expect(halt).not.toHaveBeenCalled();

    const current = { ...row, sessionId: 'current-session', title: 'Current' };
    page = { sharedTasks: [current] };
    await expect(list()).resolves.toMatchObject({ sharedTasks: [current] });
    page = { sharedTasks: [], authorityIncomplete: true };
    await expect(list()).resolves.toMatchObject({ sharedTasks: [current], unavailableSharedTaskIds: [receipt.resourceId] });
    page = { sharedTasks: [] };
    await expect(list()).resolves.toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [] });
    expect(halt).toHaveBeenCalled();
  } finally { stop(); }
});
it.each([
  { late: 'an older listing of the task', lists: true },
  { late: 'an older listing without the task', lists: false },
])('ignores $late that arrives after a newer listing of the same admission', async ({ lists }) => {
  const older = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: 'host', ownerAccountId: 'remote-owner', title: 'Older', revision: 1 };
  const newer = { ...older, title: 'Newer', revision: 2 };
  let page: Record<string, unknown> = { sharedTasks: [older] };
  const held: PromiseWithResolvers<Response>[] = [];
  let hold = false;
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith('/join')) return admitted();
    if (hold && (init.method ?? 'GET') === 'GET' && url.endsWith('/sharing/shared-tasks')) {
      const pending = Promise.withResolvers<Response>(); held.push(pending); return pending.promise;
    }
    return Response.json(page);
  });
  const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn()) as
    Promise<{ sharedTasks: unknown[]; unavailableSharedTaskIds: string[] }>;
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
    getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
  const primary = new RoutedDeviceLinkClient(options), stop = bindMobileAgentNetSharing(primary, options, context);
  const peer = sharedTaskHostPeer(receipt.resourceId, 'host');
  try {
    await expect(list()).resolves.toMatchObject({ sharedTasks: [older] });
    await vi.waitFor(() => expect(primary.connectionFor(peer)).not.toBe(primary), { interval: 1 });
    const halt = vi.spyOn(primary.connectionFor(peer), 'stop');
    hold = true;
    const first = list();
    await vi.waitFor(() => expect(held).toHaveLength(1), { interval: 1 });
    const second = list();
    await vi.waitFor(() => expect(held).toHaveLength(2), { interval: 1 });
    hold = false;
    held[1].resolve(Response.json({ sharedTasks: [newer] }));
    await expect(second).resolves.toMatchObject({ sharedTasks: [newer] });
    held[0].resolve(Response.json({ sharedTasks: lists ? [older] : [] }));
    await first;
    expect(halt).not.toHaveBeenCalled();

    page = { sharedTasks: [], unavailableSharedTaskIds: [receipt.resourceId] };
    await expect(list()).resolves.toMatchObject({ sharedTasks: [newer], unavailableSharedTaskIds: [receipt.resourceId] });
    expect(halt).not.toHaveBeenCalled();
  } finally { stop(); }
});
it('only retains an unlisted guest peer while its own origin is incomplete and has not confirmed removal', async () => {
  let page: Record<string, unknown> = { sharedTasks: [], unavailableSharedTaskIds: [receipt.resourceId] };
  fake.http.mockImplementation(async (url: string) => url.endsWith('/join') ? admitted() : Response.json(page));
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());
  const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
  await expect(list()).resolves.toMatchObject({ sharedTasks: [], pendingGuestPeers: new Set([peer]), authorityIncomplete: true });
  page = { sharedTasks: [], authorityIncomplete: true };
  await expect(list()).resolves.toMatchObject({ sharedTasks: [], pendingGuestPeers: new Set([peer]) });
  page = { sharedTasks: [], unavailableSharedTaskIds: ['another-task'] };
  await expect(list()).resolves.not.toHaveProperty('pendingGuestPeers');
  page = { sharedTasks: [], authorityIncomplete: true };
  await expect(list()).resolves.not.toHaveProperty('pendingGuestPeers');
});

it('keeps a joined guest task listed as unavailable while its origin returns an incomplete list, and parks it once a complete list omits it', async () => {
  const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: 'host', ownerAccountId: 'remote-owner', title: 'Partial', revision: 1 };
  let page: Record<string, unknown> = { sharedTasks: [row] };
  fake.http.mockImplementation(async (url: string) => url.endsWith('/join') ? admitted() : Response.json(page));
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
    getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
  const primary = new RoutedDeviceLinkClient(options), stop = bindMobileAgentNetSharing(primary, options, context);
  const peer = sharedTaskHostPeer(receipt.resourceId, 'host');
  try {
    await vi.waitFor(() => expect(primary.connectionFor(peer)).not.toBe(primary), { interval: 1 });
    const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn()) as
      Promise<{ sharedTasks: unknown[]; unavailableSharedTaskIds: string[]; authorityIncomplete?: true }>;
    await expect(list()).resolves.toMatchObject({ sharedTasks: [row], unavailableSharedTaskIds: [] });
    const halt = vi.spyOn(primary.connectionFor(peer), 'stop');

    page = { sharedTasks: [], unavailableSharedTaskIds: [receipt.resourceId] };
    await expect(list()).resolves.toMatchObject({ sharedTasks: [row], unavailableSharedTaskIds: [receipt.resourceId] });
    expect(halt).not.toHaveBeenCalled();

    page = { sharedTasks: [], unavailableSharedTaskIds: ['elsewhere-task'], authorityIncomplete: true };
    const partial = await list();
    expect(partial.authorityIncomplete).toBe(true);
    expect(partial.sharedTasks).toEqual([row]);
    expect(new Set(partial.unavailableSharedTaskIds)).toEqual(new Set([receipt.resourceId, 'elsewhere-task']));
    expect(halt).not.toHaveBeenCalled();
    expect(book().routes[0]).toMatchObject({ memberId: 'guest-member', retired: false });

    page = { sharedTasks: [] };
    const complete = await list();
    expect(complete).toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [] });
    expect(complete.authorityIncomplete).toBeUndefined();
    expect(halt).toHaveBeenCalled();
  } finally { stop(); }
});
it('joins and pins an invited private task without official enrollment or account token disclosure', async () => {
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://friend.example.test/api/agent-net/sharing/shared-tasks/join');
    const authorization = new Headers(init.headers).get('authorization')!; expect(authorization).toMatch(/^AgentNetIdentity /);
    const value = JSON.parse(Buffer.from(authorization.slice('AgentNetIdentity '.length), 'base64url').toString());
    expect(value.card.endsWith('.' + UNIT_CARD_SIGNATURE)).toBe(true); expect(verifyRequestProof(value.signingKey, value.proof, 'POST', new URL(url).pathname, String(init.body), Date.now())).toBe(true);
    return admitted();
  });
  await expect(joinMobileAgentNetSharedTask(link(), 'Guest', context)).resolves.toMatchObject({ memberId: 'guest-member' });
  expect(book().routes[0]).toMatchObject({ server: 'https://friend.example.test', rootPublicKey: receipt.rootPublicKey });
  expect(JSON.stringify(book())).not.toContain(receipt.invitation); expect(JSON.stringify(book())).not.toContain(UNIT_CARD_SIGNATURE);
  expect([...fake.secure.values()].every(value => /^[A-Za-z0-9_-]{43}$/.test(value))).toBe(true);
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
    getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
  const primary = new RoutedDeviceLinkClient(options), stop = bindMobileAgentNetSharing(primary, options, context);
  await vi.waitFor(() => expect(primary.connectionFor(sharedTaskHostPeer(receipt.resourceId, 'host'))).not.toBe(primary), { interval: 1 }); stop();
});
it('retires a departed scope and creates a new secure transport seed on re-admission', async () => {
  fake.http.mockImplementation(async (url: string) => url.endsWith('/join') ? admitted() : Response.json({}));
  await joinMobileAgentNetSharedTask(link(), 'Guest', context); const before = book().routes[0].seedId;
  await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/private-task/leave', { method: 'POST', body: {} }, context, async () => { throw new Error('NO_LEGACY'); });
  expect(book().routes[0].retired).toBe(true);
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  expect(book().routes[0].seedId).not.toBe(before); expect(book().routes[0].retired).toBe(false);
});
it('rejects a conflicting root before contacting it and rejects a late success after an account switch', async () => {
  fake.http.mockImplementation(async () => admitted()); await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const old = receipt.rootPublicKey; receipt = { ...receipt, rootPublicKey: createPrivateNetwork('Other', generateIdentity('other')).bootstrap.rootPublicKey };
  await expect(joinMobileAgentNetSharedTask(link(), 'Guest', context)).rejects.toThrow('ROUTE_CONFLICT'); expect(fake.http).toHaveBeenCalledOnce();
  receipt = { ...receipt, rootPublicKey: old, resourceId: 'other-task' };
  let finish!: (response: Response) => void; fake.http.mockImplementation(() => new Promise<Response>(resolve => { finish = resolve; }));
  const pending = joinMobileAgentNetSharedTask(link(), 'Guest', context);
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 1 });
  setMobileAuthOwner('different'); finish(admitted()); await expect(pending).rejects.toThrow();
  expect(book().routes.map((r: any) => r.resourceId)).toEqual(['private-task']);
});
it('reports transport channel blockers for Agent-Net and legacy shared tasks', async () => {
  fake.http.mockImplementation(async () => admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  expect(mobileAgentNetSharedTaskTransportBlocker('private-task')).toBeNull();
  fake.preferences = { ready: true, enabled: false, onlyEncrypted: false };
  expect(mobileAgentNetSharedTaskTransportBlocker('private-task')).toBe('agent-net-disabled');
  fake.nativeAvailable = false;
  expect(mobileAgentNetSharedTaskTransportBlocker('private-task')).toBe('agent-net-update-required');
  fake.nativeAvailable = true;
  fake.preferences = { ready: true, enabled: true, onlyEncrypted: true };
  expect(mobileAgentNetSharedTaskTransportBlocker('private-task')).toBeNull();
  expect(mobileAgentNetSharedTaskTransportBlocker('legacy-task')).toBe('only-encrypted-blocks-legacy');
  expect(mobileAgentNetSharedTaskTransportBlocker('legacy-task', { isOwner: true })).toBeNull();
  expect(mobileAgentNetSharedTaskTransportPolicy()).toEqual({ relayEnforcesAgentNet: false, onlyEncrypted: true });
  fake.preferences = { ready: true, enabled: true, onlyEncrypted: false };
  fake.relay = { agentNetOnly: true };
  expect(mobileAgentNetSharedTaskTransportBlocker('legacy-task')).toBe('relay-blocks-legacy');
  expect(mobileAgentNetSharedTaskTransportBlocker('legacy-task', { isOwner: true })).toBeNull();
  expect(mobileAgentNetSharedTaskTransportPolicy()).toEqual({ relayEnforcesAgentNet: true, onlyEncrypted: false });
  fake.preferences = { ready: true, enabled: true, onlyEncrypted: true };
  expect(mobileAgentNetSharedTaskTransportBlocker('legacy-task')).toBe('relay-blocks-legacy');
});
it('rebuilds a 4410 shared-task guest connection once listed active, cleans up old live resources, and parks without reviving once omitted', async () => {
  const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
    ownerAccountId: 'remote-owner', title: 'Revive', revision: 1 };
  let page: Record<string, unknown> = { sharedTasks: [row] };
  let delegationCount = 0;
  fake.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/join')) return admitted();
    if (url.endsWith('/sharing/transport')) {
      delegationCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      const guest = { deviceId: context.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } as typeof networkOwner;
      const delegation = createDelegation(networkOwner, networkBootstrap.ownerCertificate, {
        kind: 'shared-task',
        resourceId: receipt.resourceId,
        guest,
        scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('guest', 'global', 'global'), memberVersion: 1 },
      });
      return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
        certificate: networkBootstrap.ownerCertificate, delegation });
    }
    return Response.json(page);
  });
  const openedSockets: Array<EventEmitter & { readyState: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }> = [];
  const openSocketSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      useSessions: vi.fn(),
      replaceClient: vi.fn(async () => undefined),
      send: vi.fn((raw: string) => {
        const frame = JSON.parse(raw);
        if (frame.kind === 'hello') {
          queueMicrotask(() => socket.emit('message', JSON.stringify({
            v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: context.deviceId, userId: 'guest', capabilities: ['shared-task-v1'] },
          })));
        }
      }),
      close: vi.fn((code = 1000, reason = '') => {
        if (socket.readyState === 3) return;
        socket.readyState = 3;
        socket.emit('close', code, reason);
      }),
      terminate: vi.fn(() => { socket.close(); }),
    });
    openedSockets.push(socket);
    return socket as unknown as AgentNetSocket;
  });
  const leaseCloseSpy = vi.spyOn(AgentNetSharingTransport.prototype, 'close');
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
    getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
  const primary = new RoutedDeviceLinkClient(options), stop = bindMobileAgentNetSharing(primary, options, context);
  const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
  const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());
  try {
    await vi.waitFor(() => expect(primary.connectionFor(peer)).not.toBe(primary), { interval: 1 });
    primary.start();
    await vi.waitFor(() => expect(openedSockets).toHaveLength(1), { interval: 1 });
    const dead = primary.connectionFor(peer);
    const firstSocket = openedSockets[0];
    firstSocket.emit('close', 4410, 'device removed');
    await vi.waitFor(() => expect(dead.getConnectionIssue()?.kind).toBe('device-removed'), { interval: 1 });
    expect(dead.getStatus()).toBe('stopped');

    const destroyCallsBefore = fake.destroy.mock.calls.length;
    page = { sharedTasks: [], authorityIncomplete: true };
    await list();
    expect(primary.connectionFor(peer)).toBe(dead);
    expect(leaseCloseSpy).not.toHaveBeenCalled();
    expect(firstSocket.close).not.toHaveBeenCalled();
    expect(openSocketSpy).toHaveBeenCalledTimes(1);

    page = { sharedTasks: [row] };
    await list();
    const rebuilt = primary.connectionFor(peer);
    expect(rebuilt).not.toBe(dead);
    expect(rebuilt).not.toBe(primary);
    expect(rebuilt.getConnectionIssue()).toBeNull();
    expect(leaseCloseSpy).toHaveBeenCalledTimes(1);
    expect(firstSocket.close).toHaveBeenCalledTimes(1);
    expect(fake.destroy.mock.calls.length).toBeGreaterThan(destroyCallsBefore);
    await vi.waitFor(() => expect(openedSockets).toHaveLength(2), { interval: 1 });
    expect(delegationCount).toBe(2);

    const secondSocket = openedSockets[1];
    secondSocket.emit('close', 4410, 'device removed');
    await vi.waitFor(() => expect(rebuilt.getConnectionIssue()?.kind).toBe('device-removed'), { interval: 1 });

    page = { sharedTasks: [] };
    await list();
    expect(primary.connectionFor(peer)).toBe(rebuilt);
    expect(primary.connectionFor(peer).getStatus()).toBe('stopped');
    expect(leaseCloseSpy).toHaveBeenCalledTimes(2);
    expect(secondSocket.close).toHaveBeenCalledTimes(1);
    expect(openSocketSpy).toHaveBeenCalledTimes(2);
  } finally {
    primary.stop();
    stop();
  }
});
it('defers reviving a 4410 shared-task guest connection until an active server Retry-After expires', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Revive 429', revision: 1 };
    fake.http.mockImplementation(async (url: string) => {
      if (url.endsWith('/join')) return admitted();
      if (url.endsWith('/sharing/transport')) return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
      return Response.json({ sharedTasks: [row] });
    });
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
    const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());
    const transportCalls = () => fake.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    await vi.advanceTimersByTimeAsync(10);
    expect(primary.connectionFor(peer)).not.toBe(primary);

    fake.http.mockClear();
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(1);

    const dead = primary.connectionFor(peer);
    dead.stop();
    (dead as unknown as { setConnectionIssue(issue: unknown): void }).setConnectionIssue({ kind: 'device-removed', closeCode: 4410, at: Date.now() });

    await vi.advanceTimersByTimeAsync(30_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    expect(primary.connectionFor(peer)).toBe(dead);
    expect(transportCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(160_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    const rebuilt = primary.connectionFor(peer);
    expect(rebuilt).not.toBe(dead);
    expect(rebuilt).not.toBe(primary);
    expect(rebuilt.getConnectionIssue()).toBeNull();
    expect(transportCalls()).toBe(2);
  } finally {
    primary?.stop();
    stop?.();
  }
});
it('preserves an active server Retry-After across omission parking and relisting', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Parked 429', revision: 1 };
    let page: Record<string, unknown> = { sharedTasks: [row] };
    fake.http.mockImplementation(async (url: string) => {
      if (url.endsWith('/join')) return admitted();
      if (url.endsWith('/sharing/transport')) return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
      return Response.json(page);
    });
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
    const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());
    const transportCalls = () => fake.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    await vi.advanceTimersByTimeAsync(10);
    fake.http.mockClear();
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(1);
    const initial = primary.connectionFor(peer);

    page = { sharedTasks: [] };
    await list();
    expect(initial.getStatus()).toBe('stopped');

    await vi.advanceTimersByTimeAsync(30_000);
    page = { sharedTasks: [row] };
    await list();
    await vi.advanceTimersByTimeAsync(10);
    expect(primary.connectionFor(peer)).toBe(initial);
    expect(transportCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(160_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    const rebuilt = primary.connectionFor(peer);
    expect(rebuilt).not.toBe(initial);
    expect(rebuilt).not.toBe(primary);
    expect(transportCalls()).toBe(2);
  } finally {
    primary?.stop();
    stop?.();
  }
});
it('defers 4410 revival after a 429 during delegation renewal and ignores stale transport rejections from superseded connections', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Renew 429', revision: 1 };
    let transportAttempt = 0;
    let deferredTransport: PromiseWithResolvers<Response> | null = null;
    const readyDelegation = (init?: RequestInit, lifetimeMs = 65_000) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const guest = { deviceId: context.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } as typeof networkOwner;
      const delegation = createDelegation(networkOwner, networkBootstrap.ownerCertificate, {
        kind: 'shared-task',
        resourceId: receipt.resourceId,
        guest,
        lifetimeMs,
        scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('guest', 'global', 'global'), memberVersion: 1 },
      });
      return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
        certificate: networkBootstrap.ownerCertificate, delegation });
    };
    fake.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/join')) return admitted();
      if (url.endsWith('/sharing/transport')) {
        transportAttempt += 1;
        if (transportAttempt === 1) return readyDelegation(init, 65_000);
        if (transportAttempt === 2) return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
        if (transportAttempt === 3) {
          deferredTransport = Promise.withResolvers<Response>();
          return deferredTransport.promise;
        }
        return readyDelegation(init, 300_000);
      }
      return Response.json({ sharedTasks: [row] });
    });
    const openedSockets: Array<EventEmitter & { readyState: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }> = [];
    vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        useSessions: vi.fn(),
        replaceClient: vi.fn(async () => undefined),
        send: vi.fn((raw: string) => {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({
              v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: context.deviceId, userId: 'guest', capabilities: ['shared-task-v1'] },
            })));
          }
        }),
        close: vi.fn((code = 1000, reason = '') => {
          if (socket.readyState === 3) return;
          socket.readyState = 3;
          socket.emit('close', code, reason);
        }),
        terminate: vi.fn(() => { socket.close(); }),
      });
      openedSockets.push(socket);
      return socket as unknown as AgentNetSocket;
    });
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
    const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());

    await vi.advanceTimersByTimeAsync(10);
    primary.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(transportAttempt).toBe(1);
    expect(openedSockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_100);
    expect(transportAttempt).toBe(2);

    const dead = primary.connectionFor(peer);
    openedSockets[0].emit('close', 4410, 'device removed');
    await vi.advanceTimersByTimeAsync(10);
    expect(dead.getConnectionIssue()?.kind).toBe('device-removed');

    await vi.advanceTimersByTimeAsync(30_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    expect(primary.connectionFor(peer)).toBe(dead);
    expect(transportAttempt).toBe(2);

    await vi.advanceTimersByTimeAsync(160_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    const superseded = primary.connectionFor(peer);
    expect(superseded).not.toBe(dead);
    expect(transportAttempt).toBe(3);
    expect(deferredTransport).not.toBeNull();

    superseded.stop();
    (superseded as unknown as { setConnectionIssue(issue: unknown): void }).setConnectionIssue({ kind: 'device-removed', closeCode: 4410, at: Date.now() });
    await list();
    await vi.advanceTimersByTimeAsync(20);
    const active = primary.connectionFor(peer);
    expect(active).not.toBe(superseded);
    expect(transportAttempt).toBe(4);
    expect(openedSockets).toHaveLength(2);

    deferredTransport!.resolve(Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '300' } }));
    await vi.advanceTimersByTimeAsync(10);

    openedSockets[1].emit('close', 4410, 'device removed');
    await vi.advanceTimersByTimeAsync(10);
    expect(active.getConnectionIssue()?.kind).toBe('device-removed');
    await list();
    await vi.advanceTimersByTimeAsync(20);
    const recovered = primary.connectionFor(peer);
    expect(recovered).not.toBe(active);
    expect(recovered).not.toBe(primary);
    expect(recovered.getConnectionIssue()).toBeNull();
    expect(transportAttempt).toBe(5);
  } finally {
    primary?.stop();
    stop?.();
  }
});
it('retains a 429 Retry-After from an in-flight renewal that settles after a 4410 socket close without rescheduling renewal', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Renew After 4410', revision: 1 };
    let transportAttempt = 0;
    let pendingRenew: PromiseWithResolvers<Response> | null = null;
    const readyDelegation = (init?: RequestInit, lifetimeMs = 65_000) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const guest = { deviceId: context.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } as typeof networkOwner;
      const delegation = createDelegation(networkOwner, networkBootstrap.ownerCertificate, {
        kind: 'shared-task',
        resourceId: receipt.resourceId,
        guest,
        lifetimeMs,
        scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('guest', 'global', 'global'), memberVersion: 1 },
      });
      return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
        certificate: networkBootstrap.ownerCertificate, delegation });
    };
    fake.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/join')) return admitted();
      if (url.endsWith('/sharing/transport')) {
        transportAttempt += 1;
        if (transportAttempt === 1) return readyDelegation(init, 65_000);
        if (transportAttempt === 2) {
          pendingRenew = Promise.withResolvers<Response>();
          return pendingRenew.promise;
        }
        return readyDelegation(init, 300_000);
      }
      return Response.json({ sharedTasks: [row] });
    });
    const openedSockets: Array<EventEmitter & { readyState: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }> = [];
    vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        useSessions: vi.fn(),
        replaceClient: vi.fn(async () => undefined),
        send: vi.fn((raw: string) => {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({
              v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: context.deviceId, userId: 'guest', capabilities: ['shared-task-v1'] },
            })));
          }
        }),
        close: vi.fn((code = 1000, reason = '') => {
          if (socket.readyState === 3) return;
          socket.readyState = 3;
          socket.emit('close', code, reason);
        }),
        terminate: vi.fn(() => { socket.close(); }),
      });
      openedSockets.push(socket);
      return socket as unknown as AgentNetSocket;
    });
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
    const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());

    await vi.advanceTimersByTimeAsync(10);
    primary.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(transportAttempt).toBe(1);
    expect(openedSockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_100);
    expect(transportAttempt).toBe(2);
    expect(pendingRenew).not.toBeNull();

    const dead = primary.connectionFor(peer);
    openedSockets[0].emit('close', 4410, 'device removed');
    await vi.advanceTimersByTimeAsync(10);
    expect(dead.getConnectionIssue()?.kind).toBe('device-removed');

    pendingRenew!.resolve(Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } }));
    await vi.advanceTimersByTimeAsync(10);

    await vi.advanceTimersByTimeAsync(30_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    expect(primary.connectionFor(peer)).toBe(dead);
    expect(transportAttempt).toBe(2);

    await vi.advanceTimersByTimeAsync(160_000);
    expect(transportAttempt).toBe(2);

    await list();
    await vi.advanceTimersByTimeAsync(20);
    const rebuilt = primary.connectionFor(peer);
    expect(rebuilt).not.toBe(dead);
    expect(rebuilt).not.toBe(primary);
    expect(rebuilt.getConnectionIssue()).toBeNull();
    expect(transportAttempt).toBe(3);
    expect(openedSockets).toHaveLength(2);
  } finally {
    primary?.stop();
    stop?.();
  }
});

it('re-acquires fresh delegation on 4408/401 instead of reusing cached prepareLive api and parks after 3 auth rejections', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    let transportAttempt = 0;
    const grants: Array<{ id: string; expiresAt: number }> = [];
    const readyDelegation = (init?: RequestInit) => {
      transportAttempt += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      const guest = { deviceId: context.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } as typeof networkOwner;
      const delegation = createDelegation(networkOwner, networkBootstrap.ownerCertificate, {
        kind: 'shared-task',
        resourceId: receipt.resourceId,
        guest,
        now: Date.now(),
        lifetimeMs: 300_000,
        scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('guest', 'global', 'global'), memberVersion: 1 },
      });
      grants.push({ id: delegation.id, expiresAt: delegation.expiresAt });
      return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
        certificate: networkBootstrap.ownerCertificate, delegation });
    };
    fake.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/join')) return admitted();
      if (url.endsWith('/sharing/transport')) return readyDelegation(init);
      return Response.json({ sharedTasks: [] });
    });

    let openAttempt = 0;
    let firstRelayClosed: ((code: number, serverReason?: string, localReason?: string, grant?: { id: string; expiresAt: number }) => void) | undefined;
    let firstSocket: (EventEmitter & { readyState: number; bufferedAmount: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }) | null = null;
    vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async (opts) => {
      openAttempt += 1;
      if (openAttempt === 1) {
        firstRelayClosed = opts.onRelayClosed;
        const socket = Object.assign(new EventEmitter(), {
          readyState: 1,
          bufferedAmount: 0,
          useSessions: vi.fn(),
          replaceClient: vi.fn(async () => undefined),
          send: vi.fn((raw: string) => {
            const frame = JSON.parse(raw);
            if (frame.kind === 'hello') {
              queueMicrotask(() => socket.emit('message', JSON.stringify({
                v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: context.deviceId, userId: 'guest', capabilities: ['shared-task-v1'] },
              })));
            }
          }),
          close: vi.fn((code = 1000, reason = '') => {
            if (socket.readyState === 3) return;
            socket.readyState = 3;
            socket.emit('close', code, reason);
          }),
          terminate: vi.fn(() => { socket.close(); }),
        });
        firstSocket = socket;
        return socket as unknown as AgentNetSocket;
      }
      const grant = opts.client.delegation ? { id: opts.client.delegation.id, expiresAt: opts.client.delegation.expiresAt } : undefined;
      opts.onRelayClosed?.(4401, 'access revoked', 'AGENT_NET_UPGRADE_401', grant);
      throw new Error('AGENT_NET_UPGRADE_401');
    });

    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    primary.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(transportAttempt).toBe(1);
    expect(openAttempt).toBe(1);

    firstRelayClosed?.(4408, 'credential expired', undefined, grants[0]);
    firstSocket!.readyState = 3;
    firstSocket!.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transportAttempt).toBe(2);
    expect(openAttempt).toBe(2);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(transportAttempt).toBe(3);
    expect(openAttempt).toBe(3);

    await vi.advanceTimersByTimeAsync(80_000);
    expect(transportAttempt).toBe(4);
    expect(openAttempt).toBe(4);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(transportAttempt).toBe(4);
    expect(openAttempt).toBe(4);
  } finally {
    primary?.stop();
    stop?.();
  }
});

it('blocks concurrent Mobile parked detail responses from bypassing 30m cooldown, enforces 30m->60m probing, fences stale detail self-heal against leave, and honors Retry-After on re-join', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const guestSubject = agentNetSharingSubject('guest', 'global', 'global');
    const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Mobile Cooldown', status: 'active', revision: 1 };
    let transportAttempt = 0;
    let transportMode: '404' | '429' = '404';
    let holdDetails = false;
    let detailMemberId = 'guest-member';
    const detailGates: Array<PromiseWithResolvers<Response>> = [];
    fake.http.mockImplementation(async (url: string) => {
      if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: false });
      if (url.endsWith('/leave')) return Response.json({ left: true });
      if (url.endsWith('/sharing/transport')) {
        transportAttempt += 1;
        if (transportMode === '429') return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      if (url.endsWith('/shared-tasks/' + receipt.resourceId)) {
        if (holdDetails) {
          const gate = Promise.withResolvers<Response>();
          detailGates.push(gate);
          return gate.promise;
        }
        return Response.json({
          ...row,
          guests: [{ accountId: guestSubject, memberId: detailMemberId, version: 1, deviceIds: [context.deviceId], displayName: 'Guest', joinedAt: 1 }],
        });
      }
      return Response.json({ sharedTasks: [row] });
    });

    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn());

    await vi.advanceTimersByTimeAsync(10);
    primary.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(transportAttempt).toBe(1);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(transportAttempt).toBe(2);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(transportAttempt).toBe(3);

    holdDetails = true;
    const listA = list();
    const listB = list();
    await vi.advanceTimersByTimeAsync(10);
    expect(detailGates).toHaveLength(2);

    const makeDetailResponse = (memberId = detailMemberId) => Response.json({
      ...row,
      guests: [{ accountId: guestSubject, memberId, version: 1, deviceIds: [context.deviceId], displayName: 'Guest', joinedAt: 1 }],
    });
    detailGates[0]!.resolve(makeDetailResponse());
    await listA;
    await vi.advanceTimersByTimeAsync(10);
    expect(transportAttempt).toBe(3);

    detailGates[1]!.resolve(makeDetailResponse());
    await listB;
    await vi.advanceTimersByTimeAsync(10);
    expect(transportAttempt).toBe(3);

    holdDetails = false;
    const detailCallsBefore = fake.http.mock.calls.filter(([url]) => String(url).endsWith('/shared-tasks/' + receipt.resourceId)).length;
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    expect(fake.http.mock.calls.filter(([url]) => String(url).endsWith('/shared-tasks/' + receipt.resourceId)).length).toBe(detailCallsBefore);
    expect(transportAttempt).toBe(3);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportAttempt).toBe(4);

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    await list();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportAttempt).toBe(4);

    transportMode = '429';
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    await vi.advanceTimersByTimeAsync(10);
    expect(transportAttempt).toBe(5);

    transportMode = '404';
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    await vi.advanceTimersByTimeAsync(10);
    expect(transportAttempt).toBe(5);

    await vi.advanceTimersByTimeAsync(179_000);
    expect(transportAttempt).toBe(5);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transportAttempt).toBe(6);

    await vi.advanceTimersByTimeAsync(65_000);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(transportAttempt).toBe(8);

    holdDetails = true;
    detailGates.length = 0;
    const raceList = list();
    await vi.advanceTimersByTimeAsync(10);
    expect(detailGates).toHaveLength(1);
    await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/' + receipt.resourceId + '/leave', { method: 'POST' }, context, vi.fn());
    detailGates[0]!.resolve(makeDetailResponse('guest-member-stale-heal'));
    await raceList;
    await vi.advanceTimersByTimeAsync(10);
    expect(book().routes[0].retired).toBe(true);
    expect(book().routes[0].memberId).toBe('guest-member');
  } finally {
    primary?.stop();
    stop?.();
  }
});
it('keeps joined guest tasks listed while one origin list request fails and falls back to the pending peer after restart', async () => {
  const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
    ownerAccountId: 'remote-owner', title: 'Rejected origin', revision: 1 };
  const secondReceipt = { ...receipt, resourceId: 'other-origin-task', networkId: 'private:other',
    rootPublicKey: createPrivateNetwork('Other fixture', generateIdentity('other-host')).bootstrap.rootPublicKey };
  const otherRow = { sharedTaskId: secondReceipt.resourceId, sessionId: 'other-session', hostDeviceId: secondReceipt.hostDeviceId,
    ownerAccountId: 'other-owner', title: 'Other origin', revision: 1 };
  let fail = false;
  fake.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) {
      return Response.json({ sharedTaskId: url.startsWith('https://other.example.test') ? secondReceipt.resourceId : receipt.resourceId,
        memberId: 'guest-member', status: 'joined', created: true });
    }
    if (url.startsWith('https://friend.example.test') && url.endsWith('/sharing/shared-tasks')) {
      if (fail) throw new Error('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
      return Response.json({ sharedTasks: [row] });
    }
    if (url.startsWith('https://other.example.test') && url.endsWith('/sharing/shared-tasks')) {
      return Response.json({ sharedTasks: [otherRow] });
    }
    return Response.json({ sharedTasks: [] });
  });
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  await joinMobileAgentNetSharedTask(buildAgentNetSharingInvitation(secondReceipt, 'https://other.example.test'), 'Guest', context);
  const list = () => requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn()) as
    Promise<{ sharedTasks: { sharedTaskId: string }[]; unavailableSharedTaskIds: string[]; authorityIncomplete?: true; pendingGuestPeers?: Set<string> }>;
  const first = await list();
  expect(new Set(first.sharedTasks.map(task => task.sharedTaskId))).toEqual(new Set([receipt.resourceId, secondReceipt.resourceId]));
  fail = true;
  const retained = await list();
  expect(retained.authorityIncomplete).toBe(true);
  expect(new Set(retained.sharedTasks.map(task => task.sharedTaskId))).toEqual(new Set([receipt.resourceId, secondReceipt.resourceId]));
  expect(retained.unavailableSharedTaskIds).toContain(receipt.resourceId);
  expect(retained.pendingGuestPeers).toBeUndefined();
  expect(book().routes.find((r: { resourceId: string }) => r.resourceId === receipt.resourceId)?.retired).toBe(false);
  stopMobileAgentNetSharing();
  const pending = await list();
  expect(pending.authorityIncomplete).toBe(true);
  expect(pending.sharedTasks.map(task => task.sharedTaskId)).toEqual([secondReceipt.resourceId]);
  expect(pending.pendingGuestPeers).toEqual(new Set([sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId)]));
});
it('honors an active server Retry-After after leaving and rejoining a shared task', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const row = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Rejoin 429', revision: 1 };
    let transportCalls = 0;
    fake.http.mockImplementation(async (url: string) => {
      if (url.endsWith('/join')) return admitted();
      if (url.endsWith('/leave')) return Response.json({ left: true });
      if (url.endsWith('/sharing/transport')) {
        transportCalls += 1;
        return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
      }
      return Response.json({ sharedTasks: [row] });
    });
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    await vi.advanceTimersByTimeAsync(10);
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(1);

    await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/' + receipt.resourceId + '/leave', { method: 'POST' }, context, vi.fn());
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(170_000);
    expect(transportCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(transportCalls).toBe(2);
  } finally {
    primary?.stop();
    stop?.();
  }
});
it.each([
  { scenario: 'one hour Retry-After', retryAfter: '3600', rollback: 'none' as const },
  { scenario: 'clock rollback before rejoin', retryAfter: '180', rollback: 'before' as const },
  { scenario: 'clock rollback after rejoin', retryAfter: '180', rollback: 'after' as const },
])('caps and tracks the shared task Retry-After across leaving and rejoining ($scenario)', async ({ retryAfter, rollback }) => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    let transportAttempt = 0;
    fake.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/join')) return admitted();
      if (url.endsWith('/leave')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'left' });
      if (!url.endsWith('/sharing/transport')) throw new Error('Unexpected request');
      transportAttempt += 1;
      if (transportAttempt === 1) return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': retryAfter } });
      const body = JSON.parse(String(init?.body ?? '{}'));
      const guest = { deviceId: context.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } as typeof networkOwner;
      const delegation = createDelegation(networkOwner, networkBootstrap.ownerCertificate, {
        kind: 'shared-task', resourceId: receipt.resourceId, guest,
        scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('guest', 'global', 'global'), memberVersion: 1 },
      });
      return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
        certificate: networkBootstrap.ownerCertificate, delegation });
    });
    vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1, bufferedAmount: 0, useSessions: vi.fn(), replaceClient: vi.fn(async () => undefined),
        send: vi.fn((raw: string) => {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') queueMicrotask(() => socket.emit('message', JSON.stringify({
            v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: context.deviceId, userId: 'guest', capabilities: ['shared-task-v1'] },
          })));
        }),
        close: vi.fn((code = 1000, reason = '') => {
          if (socket.readyState === 3) return;
          socket.readyState = 3; socket.emit('close', code, reason);
        }),
        terminate: vi.fn(() => { socket.close(); }),
      });
      return socket as unknown as AgentNetSocket;
    });
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
    await vi.advanceTimersByTimeAsync(10);
    primary.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(transportAttempt).toBe(1);

    await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/' + receipt.resourceId + '/leave', { method: 'POST' }, context, vi.fn());
    expect(book().routes[0].retired).toBe(true);
    if (rollback === 'before') vi.setSystemTime(Date.now() - 3_600_000);
    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    await vi.advanceTimersByTimeAsync(10);
    expect(transportAttempt).toBe(1);
    if (rollback === 'after') vi.setSystemTime(Date.now() - 3_600_000);
    if (retryAfter === '3600') {
      await vi.advanceTimersByTimeAsync(599_000);
      expect(transportAttempt).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
    } else {
      await vi.advanceTimersByTimeAsync(181_000);
    }
    expect(transportAttempt).toBe(2);
    expect(primary.connectionFor(peer).getConnectionIssue()).toBeNull();
  } finally {
    primary?.stop();
    stop?.();
  }
});

it('backs off mobile sharing connections on repeated AGENT_NET_SHARING_HOST_UNAVAILABLE and preserves half-open probes while primary is offline', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    let transportCalls = 0;
    let requestCounter = 0;
    let hostAvailable = false;
    fake.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: false });
      if (url.endsWith('/sharing/transport')) {
        transportCalls += 1;
        requestCounter += 1;
        if (hostAvailable) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const guest = { deviceId: context.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } as typeof networkOwner;
          const delegation = createDelegation(networkOwner, networkBootstrap.ownerCertificate, {
            kind: 'shared-task', resourceId: receipt.resourceId, guest,
            scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('guest', 'global', 'global'), memberVersion: 1 },
          });
          return Response.json({
            id: delegation.id, status: 'ready', networkId: receipt.networkId,
            rootPublicKey: receipt.rootPublicKey, certificate: networkBootstrap.ownerCertificate, delegation,
          });
        }
        return Response.json({
          id: `pending-${requestCounter}`, status: 'pending', networkId: receipt.networkId,
          rootPublicKey: receipt.rootPublicKey, certificate: networkBootstrap.ownerCertificate,
        });
      }
      if (url.endsWith('/sharing/transport/status')) {
        return Response.json({
          id: `pending-${requestCounter}`, status: 'pending', networkId: receipt.networkId,
          rootPublicKey: receipt.rootPublicKey, certificate: networkBootstrap.ownerCertificate,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const openSocketSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1, bufferedAmount: 0, useSessions: vi.fn(), replaceClient: vi.fn(async () => undefined),
        send: vi.fn((raw: string) => {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') queueMicrotask(() => socket.emit('message', JSON.stringify({
            v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: context.deviceId, userId: 'guest', capabilities: ['shared-task-v1'] },
          })));
          if (frame.kind === 'ping') queueMicrotask(() => socket.emit('message', JSON.stringify({
            v: 1, kind: 'pong', id: frame.id, payload: frame.payload,
          })));
        }),
        close: vi.fn((code = 1000, reason = '') => {
          if (socket.readyState === 3) return;
          socket.readyState = 3; socket.emit('close', code, reason);
        }),
        terminate: vi.fn(() => { socket.close(); }),
      });
      setTimeout(() => socket.emit('open'), 0);
      return socket as unknown as AgentNetSocket;
    });

    await joinMobileAgentNetSharedTask(link(), 'Guest', context);
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);

    await vi.advanceTimersByTimeAsync(10);
    primary.start();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(transportCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(transportCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(transportCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(90_000);
    expect(transportCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(160_000);
    expect(transportCalls).toBe(4);

    await vi.advanceTimersByTimeAsync(340_000);
    expect(transportCalls).toBe(5);

    await vi.advanceTimersByTimeAsync(19 * 60_000);
    expect(transportCalls).toBe(6);

    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(transportCalls).toBe(6);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(transportCalls).toBe(7);

    await vi.advanceTimersByTimeAsync(50 * 60_000);
    expect(transportCalls).toBe(7);

    hostAvailable = true;
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(transportCalls).toBe(8);
    expect(openSocketSpy).toHaveBeenCalledTimes(1);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
  } finally {
    primary?.stop();
    stop?.();
  }
});

describe('early shared-task retry requested by the user', () => {
  type HostMode = 'pending' | 'ready' | 'forbidden' | 'unauthorized' | 'rate-limited' | 'network' | 'card-offline' | 'gateway-html' | 'gateway-wait';
  const MINUTE = 60_000;
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  afterEach(() => { primary?.stop(); stop?.(); primary = undefined; stop = undefined; });

  async function offlineTasks(ids: string[], hosts = 1) {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const owners = Array.from({ length: hosts }, (_, index) => generateIdentity('retry-host-' + index));
    const { root, bootstrap } = createPrivateNetwork('Early retry', owners[0]);
    const certificates = owners.map((identity, index) => index === 0 ? bootstrap.ownerCertificate
      : issueCertificate(root, { identity, networkId: bootstrap.networkId, subject: 'member-' + index, role: 'member' }));
    const control = { mode: 'pending' as HostMode, calls: [] as { id: string; at: number }[], hold: undefined as Promise<void> | undefined };
    const receipts = ids.map((resourceId, index) => ({ ...receipt, resourceId, networkId: bootstrap.networkId,
      rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: owners[index % hosts].deviceId }));
    fake.card.mockImplementation(async () => {
      if (control.mode !== 'card-offline') return unitIdentityCard();
      control.calls.push({ id: 'identity-card', at: Date.now() });
      throw new TypeError('Network request failed');
    });
    let joining = '';
    fake.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (pathname.endsWith('/leave')) return Response.json({});
      if (pathname.endsWith('/join')) return Response.json({ sharedTaskId: joining, memberId: 'member-' + joining, status: 'joined', created: true });
      if (pathname.endsWith('/sharing/shared-tasks')) return Response.json({ sharedTasks: receipts.map(item => ({
        sharedTaskId: item.resourceId, hostDeviceId: item.hostDeviceId, sessionId: 'session', ownerAccountId: 'owner', status: 'active' })) });
      const pending = { id: 'pending', status: 'pending', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey };
      if (pathname.endsWith('/sharing/transport/status')) return Response.json({ ...pending, id: body.id, certificate: certificates[Number(String(body.id).split('-')[1])] });
      if (!pathname.endsWith('/sharing/transport')) throw new Error('Unexpected request: ' + pathname);
      const host = ids.indexOf(body.resourceId) % hosts, certificate = certificates[host], mode = control.mode;
      control.calls.push({ id: body.resourceId, at: Date.now() });
      await control.hold;
      if (mode === 'card-offline') throw new Error('Transport must not be reached without an identity card');
      if (mode === 'network') throw new TypeError('Network request failed');
      if (mode === 'gateway-html') return new Response('<html>Bad gateway</html>', { status: 502 });
      if (mode === 'gateway-wait') return new Response('<html>Unavailable</html>', { status: 503, headers: { 'retry-after': '300' } });
      if (mode === 'forbidden') return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
      if (mode === 'unauthorized') return Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 });
      if (mode === 'rate-limited') return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '300' } });
      if (mode === 'pending') return Response.json({ ...pending, id: 'pending-' + host, certificate });
      const guest = { deviceId: context.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } as (typeof owners)[number];
      const delegation = createDelegation(owners[host], certificate, { kind: 'shared-task', resourceId: body.resourceId, guest,
        scope: { memberId: 'member-' + body.resourceId, guestSubject: agentNetSharingSubject('guest', 'global', 'global'), memberVersion: 1 },
        now: Date.now() });
      return Response.json({ ...pending, id: delegation.id, status: 'ready', certificate, delegation });
    });
    const openSocket = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1, bufferedAmount: 0, useSessions: vi.fn(), replaceClient: vi.fn(async () => undefined),
        send: vi.fn((raw: string) => {
          const frame = JSON.parse(raw);
          const reply = frame.kind === 'hello' ? { v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: context.deviceId, userId: 'guest', capabilities: ['shared-task-v1'] } }
            : frame.kind === 'ping' ? { v: 1, kind: 'pong', id: frame.id, payload: frame.payload } : null;
          if (reply) queueMicrotask(() => socket.emit('message', JSON.stringify(reply)));
        }),
        close: vi.fn((code = 1000, reason = '') => {
          if (socket.readyState === 3) return;
          socket.readyState = 3; socket.emit('close', code, reason);
        }),
        terminate: vi.fn(() => { socket.close(); }),
      });
      setTimeout(() => socket.emit('open'), 0);
      return socket as unknown as AgentNetSocket;
    });
    for (const item of receipts) {
      joining = item.resourceId;
      await joinMobileAgentNetSharedTask(buildAgentNetSharingInvitation(item, 'https://friend.example.test'), 'Guest', context);
    }
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); },
      getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }) };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindMobileAgentNetSharing(primary, options, context);
    await vi.advanceTimersByTimeAsync(10);
    primary.start();
    const peer = (index = 0) => sharedTaskHostPeer(receipts[index].resourceId, receipts[index].hostDeviceId);
    const status = (index = 0) => primary!.connectionFor(peer(index)).getStatus();
    const reachLongestWait = async () => {
      await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
      const before = control.calls.length;
      while (control.calls.length < before + ids.length) await vi.advanceTimersByTimeAsync(1_000);
      const last = control.calls.at(-1)!.at;
      await vi.advanceTimersByTimeAsync(MINUTE);
      control.calls.length = 0;
      return last;
    };
    return { control, receipts, peer, status, reachLongestWait, openSocket };
  }

  const retry = async (sharedTaskId?: string) => {
    const result = retryMobileAgentNetSharedTask(sharedTaskId);
    await vi.advanceTimersByTimeAsync(9_000);
    return result;
  };

  it('keeps the 60-minute wait while nothing but list reads and reconnects happen', async () => {
    const f = await offlineTasks(['open-task']);
    await f.reachLongestWait();
    f.control.mode = 'ready';
    for (let round = 0; round < 5; round += 1) {
      await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn(async () => ({ sharedTasks: [] })));
      primary!.openLink(f.peer(), {}).catch(() => undefined);
      primary!.connectAllNow('foreground', { overrideCongestionCooldown: true });
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(f.control.calls).toHaveLength(0);
    expect(f.status()).not.toBe('online');
  });

  it.each([['opens the task', 'open-task'], ['refreshes the list', undefined]] as const)('recovers at once when the user %s', async (_name, target) => {
    const f = await offlineTasks(['open-task']);
    await f.reachLongestWait();
    f.control.mode = 'ready';
    await expect(retry(target)).resolves.toBe(true);
    expect(f.control.calls).toHaveLength(1);
    expect(f.status()).toBe('online');
  });

  it('merges clicks and tasks of one host into one attempt per minute without holding back another host', async () => {
    const f = await offlineTasks(['host-a-1', 'host-b-1', 'host-a-2'], 2);
    await f.reachLongestWait();
    await Promise.all([retry('host-a-1'), retry('host-a-1'), retry('host-a-2'), retry()]);
    expect(f.control.calls.map(call => call.id).sort()).toEqual(['host-a-1', 'host-b-1']);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(retry('host-a-2')).resolves.toBe(false);
    expect(f.control.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(retry('host-a-2')).resolves.toBe(true);
    expect(f.control.calls.slice(2).map(call => call.id)).toEqual(['host-a-2']);
  });

  it('lets the user open another task of a host right after an early attempt was authorized', async () => {
    const f = await offlineTasks(['first-task', 'second-task']);
    await f.reachLongestWait();
    f.control.mode = 'ready';
    await expect(retry()).resolves.toBe(true);
    const first = f.control.calls[0].id === 'first-task' ? 0 : 1;
    expect([f.status(first), f.control.calls.length]).toEqual(['online', 1]);
    await expect(retry(f.receipts[1 - first].resourceId)).resolves.toBe(true);
    expect(f.status(1 - first)).toBe('online');
  });

  it.each(['pending', 'network', 'card-offline', 'gateway-html'] as const)('keeps the waiting step and the scheduled retry after a failed early attempt (%s)', async mode => {
    const f = await offlineTasks(['failed-probe']);
    const scheduled = await f.reachLongestWait() + 60 * MINUTE;
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    f.control.mode = mode;
    await expect(retry('failed-probe')).resolves.toBe(true);
    expect(f.control.calls).toHaveLength(1);
    f.control.mode = 'pending';
    await vi.advanceTimersByTimeAsync(scheduled - Date.now() - 1_000);
    expect(f.control.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    expect(f.control.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    expect(f.control.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(f.control.calls).toHaveLength(3);
  });

  it('does not move to a longer wait because of a failed early attempt', async () => {
    const f = await offlineTasks(['climbing-task']);
    while (f.control.calls.length < 4) await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(retry('climbing-task')).resolves.toBe(true);
    expect(f.control.calls).toHaveLength(5);
    while (f.control.calls.length < 7) await vi.advanceTimersByTimeAsync(1_000);
    const waited = (f.control.calls[6].at - f.control.calls[5].at) / MINUTE;
    expect(waited).toBeGreaterThanOrEqual(15);
    expect(waited).toBeLessThan(25);
  });

  it.each(['network', 'card-offline', 'gateway-html'] as const)('lets the user retry again a minute after a connection failure (%s)', async mode => {
    const f = await offlineTasks(['flaky-task']);
    await f.reachLongestWait();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    f.control.mode = mode;
    await expect(retry('flaky-task')).resolves.toBe(true);
    f.control.mode = 'ready';
    await expect(retry('flaky-task')).resolves.toBe(false);
    expect(f.control.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(retry('flaky-task')).resolves.toBe(true);
    expect(f.status()).toBe('online');
  });

  it.each(['forbidden', 'unauthorized', 'rate-limited', 'gateway-wait'] as const)('keeps the cooldown after an explicit %s answer', async mode => {
    const f = await offlineTasks(['refused-task']);
    await f.reachLongestWait();
    f.control.mode = mode;
    await retry('refused-task');
    expect(f.control.calls).toHaveLength(1);
    f.control.mode = 'ready';
    await vi.advanceTimersByTimeAsync(mode === 'forbidden' ? 40_000 : 2 * MINUTE);
    const calls = f.control.calls.length;
    await expect(retry('refused-task')).resolves.toBe(false);
    expect(f.control.calls).toHaveLength(calls);
    expect(f.status()).not.toBe('online');
  });

  it.each(['leave', 'account', 'unbind'] as const)('does not reconnect from a late grant after %s during the attempt', async change => {
    const f = await offlineTasks(['closing-task']);
    await f.reachLongestWait();
    f.control.mode = 'ready';
    let release!: () => void;
    f.control.hold = new Promise(resolve => { release = resolve; });
    const attempt = retryMobileAgentNetSharedTask('closing-task');
    await vi.advanceTimersByTimeAsync(100);
    expect(f.control.calls).toHaveLength(1);
    if (change === 'leave') await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/closing-task/leave', { method: 'POST' }, context, vi.fn());
    else if (change === 'account') setMobileAuthOwner('someone-else');
    else stop!();
    release();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await attempt;
    expect(f.openSocket).not.toHaveBeenCalled();
    await expect(retry('closing-task')).resolves.toBe(false);
    expect(f.control.calls).toHaveLength(1);
  });
});
