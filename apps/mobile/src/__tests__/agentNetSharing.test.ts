import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { identityFromSeed, issueCertificate, publicBytes, signature, verifyCertificate, verifyRequestProof, generateIdentity, createPrivateNetwork } from '../../../../packages/agent-net-relay/src/index.js';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';
import { RoutedDeviceLinkClient, sharedTaskHostPeer } from '@cindy/device-link';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { SelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
const fake = vi.hoisted(() => ({ storage: new Map<string, string>(), secure: new Map<string, string>(), http: vi.fn(), card: vi.fn(), member: vi.fn(),
  preferences: { ready: true, enabled: true, onlyEncrypted: false }, nativeAvailable: true, allowsLegacy: false,
  relay: null as Partial<SelfHostedRelayRoute> | null, liveEngines: 0, engineLimit: null as number | null }));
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
  isAgentNetOnlyRoute: (route: { agentNetOnly?: boolean } | null) => route?.agentNetOnly === true }));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: class {
  identity: ReturnType<typeof identityFromSeed>; assertCurrent: () => void; destroyed = false;
  constructor(options: { context: string; seed: string; deviceId: string }, guard: () => void) { this.identity = identityFromSeed(options.context, options.seed, options.deviceId); this.assertCurrent = guard; }
  static available() { return fake.nativeAvailable; }
  static async create(options: any, guard: () => void) {
    guard();
    if (fake.engineLimit !== null && fake.liveEngines >= fake.engineLimit) throw new Error('AGENT_NET_ENGINE_LIMIT');
    fake.liveEngines += 1;
    return new this(options, guard);
  }
  async sign(text: string) { this.assertCurrent(); return signature(this.identity.signingPrivateKey, text); }
  async random() { this.assertCurrent(); return randomBytes(18).toString('base64url'); }
  async destroy() { if (!this.destroyed) { this.destroyed = true; fake.liveEngines = Math.max(0, fake.liveEngines - 1); } }
} }));
import { bindMobileAgentNetSharing, joinMobileAgentNetSharedTask, markMobileAgentNetOrdinaryOwnedTaskClosed, mobileAgentNetSharedTaskTransportBlocker, mobileAgentNetSharedTaskTransportPolicy, requestMobileAgentNetSharedTask,
  setMobileAgentNetPrivateSharingSupport, stopMobileAgentNetSharing } from '@/device-link/agentNetSharing';
let receipt: NonNullable<ReturnType<typeof parseAgentNetSharingInvitation>>['receipt'];
const context = { deviceId: 'phone', apiFetch: fake.card };
const UNIT_CARD_SIGNATURE = 'unit-limited-card';
function unitIdentityCard() {
  const iat = Math.floor(Date.now() / 1000), exp = iat + 300;
  return { card: ['e30', Buffer.from(JSON.stringify({ iat, exp })).toString('base64url'), UNIT_CARD_SIGNATURE].join('.'),
    expiresAt: new Date(exp * 1000).toISOString() };
}
beforeEach(() => {
  setMobileAuthOwner('guest'); fake.storage.clear(); fake.secure.clear(); fake.http.mockReset(); fake.card.mockReset();
  fake.member.mockReturnValue(null);
  fake.preferences = { ready: true, enabled: true, onlyEncrypted: false };
  fake.nativeAvailable = true;
  fake.allowsLegacy = false;
  fake.relay = null;
  fake.liveEngines = 0;
  fake.engineLimit = null;
  setMobileAgentNetPrivateSharingSupport('', '', false);
  fake.card.mockImplementation(async () => unitIdentityCard());
  const { bootstrap } = createPrivateNetwork('Fixture', generateIdentity('host'));
  receipt = { v: 2, kind: 'shared-task', resourceId: 'private-task', invitation: 'A'.repeat(43), networkId: bootstrap.networkId,
    rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: 'host', region: 'global' };
  vi.stubGlobal('fetch', fake.http);
});
afterEach(() => { stopMobileAgentNetSharing(); setMobileAuthOwner(null); vi.unstubAllGlobals(); });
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

it('routes ordinary owner close POST to the listed Agent-Net origin with member auth and clears only the closed entry', async () => {
  const base = 'https://friend.example.test';
  const identity = generateIdentity(context.deviceId), { bootstrap } = createPrivateNetwork('Ordinary network', identity);
  const memberHeader = vi.fn(() => 'AgentNet unit-member-proof');
  fake.member.mockReturnValue({
    api: { base, certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey,
      header: memberHeader, request: async () => ({ origins: [] }) },
    signer: { identity, sign: async (payload: string) => signature(identity.signingPrivateKey, payload) },
  });
  const listPath = '/api/device-link/shared-tasks';
  const taskA = { sharedTaskId: 'owned-a', sessionId: 'session-a', hostDeviceId: 'deleted-host', ownerAccountId: 'guest' };
  const taskB = { sharedTaskId: 'owned-b', sessionId: 'session-b', hostDeviceId: 'other-host', ownerAccountId: 'guest' };
  const taskC = { sharedTaskId: 'owned-c', sessionId: 'session-c', hostDeviceId: 'retry-host', ownerAccountId: 'guest' };
  const legacy = vi.fn();
  let listed = [taskA, taskB];
  let failCloseOnce = false;
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/api/agent-net/sharing/shared-tasks') return Response.json({ sharedTasks: listed });
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toMatch(/^AgentNetIdentity /);
    expect(headers.get('x-agent-net-authorization')).toBe('AgentNet unit-member-proof');
    const id = pathname.slice('/api/agent-net/sharing/shared-tasks/'.length, -'/close'.length);
    if (id === taskC.sharedTaskId && failCloseOnce) {
      failCloseOnce = false;
      return Response.json({ error: { code: 'TEMPORARY_FAILURE' } }, { status: 500 });
    }
    return Response.json({ sharedTaskId: id, status: 'closed' });
  });

  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [taskA, taskB] });
  const persistedAfterList = [...fake.storage.entries()];
  fake.allowsLegacy = true;
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + taskA.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: taskA.sharedTaskId, status: 'closed' });
  expect(memberHeader).toHaveBeenCalledWith('POST', '/api/agent-net/sharing/shared-tasks/' + taskA.sharedTaskId + '/close', '{}');
  fake.allowsLegacy = false;
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + taskA.sharedTaskId, { method: 'GET' }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_ROUTE_REQUIRED');
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + taskA.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_ROUTE_REQUIRED');
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + taskB.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: taskB.sharedTaskId, status: 'closed' });
  expect(memberHeader).toHaveBeenCalledWith('POST', '/api/agent-net/sharing/shared-tasks/' + taskB.sharedTaskId + '/close', '{}');
  expect([...fake.storage.entries()]).toEqual(persistedAfterList);

  listed = [taskC];
  failCloseOnce = true;
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [taskC] });
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + taskC.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('TEMPORARY_FAILURE');
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + taskC.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: taskC.sharedTaskId, status: 'closed' });
  expect(legacy).not.toHaveBeenCalled();
  expect([...fake.storage.entries()]).toEqual(persistedAfterList);
});

it('guards ordinary owner close against bad responses, identity conflicts, stale lists, and owner switches', async () => {
  const base = 'https://friend.example.test';
  const identity = generateIdentity(context.deviceId), { bootstrap } = createPrivateNetwork('Guarded network', identity);
  fake.member.mockReturnValue({
    api: { base, certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey,
      header: () => 'AgentNet unit-member-proof', request: async () => ({ origins: [] }) },
    signer: { identity, sign: async (payload: string) => signature(identity.signingPrivateKey, payload) },
  });
  const listPath = '/api/device-link/shared-tasks';
  const task = { sharedTaskId: 'owned-task', sessionId: 'session-1', hostDeviceId: 'host-1', ownerAccountId: 'guest' };
  const closePath = listPath + '/' + task.sharedTaskId + '/close';
  const detailPath = listPath + '/' + task.sharedTaskId;
  const legacy = vi.fn();

  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [task] }));
  await requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy);
  fake.http.mockResolvedValueOnce(Response.json({ sharedTaskId: 'other-task', status: 'closed' }));
  await expect(requestMobileAgentNetSharedTask(closePath, { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_ROUTE_CONFLICT');
  fake.http.mockResolvedValueOnce(Response.json({ sharedTaskId: task.sharedTaskId, status: 'active' }));
  await expect(requestMobileAgentNetSharedTask(closePath, { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_ROUTE_CONFLICT');

  const closeStarted = Promise.withResolvers<void>();
  const delayedClose = Promise.withResolvers<Response>();
  fake.http.mockImplementationOnce(async () => { closeStarted.resolve(); return delayedClose.promise; });
  const conflictingClose = requestMobileAgentNetSharedTask(closePath, { method: 'POST', body: {} }, context, legacy);
  await closeStarted.promise;
  const rotated = { ...task, sessionId: 'session-2' };
  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [rotated] }));
  await requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy);
  delayedClose.resolve(Response.json({ sharedTaskId: task.sharedTaskId, status: 'closed' }));
  await expect(conflictingClose).rejects.toThrow('AGENT_NET_SHARING_ROUTE_CONFLICT');
  fake.http.mockResolvedValueOnce(Response.json({ ...rotated, status: 'active' }));
  await expect(requestMobileAgentNetSharedTask(detailPath, { method: 'GET' }, context, legacy))
    .resolves.toEqual({ ...rotated, status: 'active' });

  const disappearedCloseStarted = Promise.withResolvers<void>();
  const delayedDisappearedClose = Promise.withResolvers<Response>();
  fake.http.mockImplementationOnce(async () => { disappearedCloseStarted.resolve(); return delayedDisappearedClose.promise; });
  const closing = requestMobileAgentNetSharedTask(closePath, { method: 'POST', body: {} }, context, legacy);
  await disappearedCloseStarted.promise;
  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [] }));
  await requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy);
  delayedDisappearedClose.resolve(Response.json({ sharedTaskId: task.sharedTaskId, status: 'closed' }));
  await expect(closing).resolves.toEqual({ sharedTaskId: task.sharedTaskId, status: 'closed' });

  const freshTask = { sharedTaskId: 'fresh-task', sessionId: 'fresh-session', hostDeviceId: 'host-2', ownerAccountId: 'guest' };
  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [rotated] }));
  await requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy);
  const staleListStarted = Promise.withResolvers<void>();
  const delayedStaleList = Promise.withResolvers<Response>();
  fake.http.mockImplementationOnce(async () => { staleListStarted.resolve(); return delayedStaleList.promise; });
  const staleList = requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy);
  await staleListStarted.promise;
  fake.http.mockResolvedValueOnce(Response.json({ sharedTaskId: rotated.sharedTaskId, status: 'closed' }));
  await expect(requestMobileAgentNetSharedTask(closePath, { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: rotated.sharedTaskId, status: 'closed' });
  delayedStaleList.resolve(Response.json({ sharedTasks: [rotated, freshTask] }));
  await expect(staleList).resolves.toMatchObject({ sharedTasks: [freshTask] });
  await expect(requestMobileAgentNetSharedTask(detailPath, { method: 'GET' }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_ROUTE_REQUIRED');
  fake.http.mockResolvedValueOnce(Response.json({ ...freshTask, status: 'active' }));
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + freshTask.sharedTaskId, { method: 'GET' }, context, legacy))
    .resolves.toEqual({ ...freshTask, status: 'active' });

  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [rotated] }));
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [rotated] });
  fake.http.mockResolvedValueOnce(Response.json({ ...rotated, status: 'active' }));
  await expect(requestMobileAgentNetSharedTask(detailPath, { method: 'GET' }, context, legacy))
    .resolves.toEqual({ ...rotated, status: 'active' });

  const olderStaleStarted = Promise.withResolvers<void>();
  const delayedOlderStale = Promise.withResolvers<Response>();
  fake.http.mockImplementationOnce(async () => { olderStaleStarted.resolve(); return delayedOlderStale.promise; });
  const olderStaleList = requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy);
  await olderStaleStarted.promise;
  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [rotated, freshTask] }));
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [rotated, freshTask] });
  fake.http.mockResolvedValueOnce(Response.json({ sharedTaskId: rotated.sharedTaskId, status: 'closed' }));
  await expect(requestMobileAgentNetSharedTask(closePath, { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: rotated.sharedTaskId, status: 'closed' });
  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [freshTask] }));
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [freshTask] });
  delayedOlderStale.resolve(Response.json({ sharedTasks: [rotated, freshTask] }));
  await expect(olderStaleList).resolves.toMatchObject({ sharedTasks: [freshTask] });
  await expect(requestMobileAgentNetSharedTask(detailPath, { method: 'GET' }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_ROUTE_REQUIRED');

  fake.http.mockResolvedValueOnce(Response.json({ sharedTasks: [rotated] }));
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [rotated] });

  const ownerCloseStarted = Promise.withResolvers<void>();
  const delayedOwnerClose = Promise.withResolvers<Response>();
  fake.http.mockImplementationOnce(async () => { ownerCloseStarted.resolve(); return delayedOwnerClose.promise; });
  const ownerPending = requestMobileAgentNetSharedTask(closePath, { method: 'POST', body: {} }, context, legacy);
  await ownerCloseStarted.promise;
  setMobileAuthOwner('different');
  delayedOwnerClose.resolve(Response.json({ sharedTaskId: rotated.sharedTaskId, status: 'closed' }));
  await expect(ownerPending).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
  expect(legacy).not.toHaveBeenCalled();
});

function verifyCertifiedCloseRequest(
  url: string,
  init: RequestInit,
  expected: { networkId: string; rootPublicKey: string; accountId: string; deviceId: string },
): Response {
  const headers = new Headers(init.headers);
  const memberHeader = headers.get('x-agent-net-authorization');
  if (!memberHeader?.startsWith('AgentNet ')) {
    return Response.json({ error: { code: 'MEMBER_PROOF_REQUIRED' } }, { status: 401 });
  }
  const parsed = JSON.parse(Buffer.from(memberHeader.slice('AgentNet '.length), 'base64url').toString('utf8')) as {
    certificate?: unknown;
    proof?: unknown;
  };
  if (
    !verifyCertificate(expected.rootPublicKey, parsed.certificate)
    || parsed.certificate.networkId !== expected.networkId
    || parsed.certificate.subject !== expected.accountId
    || parsed.certificate.deviceId !== expected.deviceId
    || !verifyRequestProof(parsed.certificate.signingKey, parsed.proof, String(init.method ?? 'POST'), new URL(url).pathname, String(init.body ?? ''), Date.now())
  ) {
    return Response.json({ error: { code: 'PERMISSION_DENIED' } }, { status: 403 });
  }
  const id = new URL(url).pathname.slice('/api/agent-net/sharing/shared-tasks/'.length, -'/close'.length);
  return Response.json({ sharedTaskId: id, status: 'closed' });
}

it('uses stored official membership to pass certified close on another origin without leaking the active network proof', async () => {
  const officialBase = 'https://friend.example.test';
  const officialRootKey = generateKeyPairSync('ed25519').privateKey;
  const officialRootPublicKey = publicBytes(officialRootKey);
  const officialNetworkId = 'account:guest';
  const officialSeed = randomBytes(32).toString('base64url');
  const owner = getMobileAuthOwner();
  const slot = createHash('sha256')
    .update(JSON.stringify(['cindy-agent-net/mobile-official-vault/2', owner.accountKey, officialBase]))
    .digest('hex');
  const officialIdentity = identityFromSeed(slot, officialSeed, context.deviceId);
  const officialCert = issueCertificate(officialRootKey, {
    networkId: officialNetworkId,
    subject: 'guest',
    identity: officialIdentity,
    role: 'member',
  });
  fake.secure.set(
    'cindy.agent-net.official.v2.' + slot,
    JSON.stringify({ version: 2, seed: officialSeed, rootPublicKey: officialRootPublicKey, certificate: officialCert }),
  );
  receipt = { ...receipt, networkId: officialNetworkId, rootPublicKey: officialRootPublicKey };
  fake.http.mockResolvedValueOnce(admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);

  const otherIdentity = generateIdentity(context.deviceId), { bootstrap } = createPrivateNetwork('Other network', otherIdentity);
  const otherHeader = vi.fn(() => 'AgentNet other-network-proof');
  fake.member.mockReturnValue({
    api: { base: 'https://other.example.test', certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey,
      header: otherHeader, request: async () => ({ origins: [] }) },
    signer: { identity: otherIdentity, sign: async (payload: string) => signature(otherIdentity.signingPrivateKey, payload) },
  });
  const listPath = '/api/device-link/shared-tasks';
  const task = { sharedTaskId: 'origin-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  const legacy = vi.fn();
  let closeAttempts = 0;
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/agent-net/sharing/shared-tasks') {
      return Response.json({ sharedTasks: parsed.origin === officialBase ? [task] : [] });
    }
    expect(url).toBe(officialBase + '/api/agent-net/sharing/shared-tasks/origin-task/close');
    closeAttempts += 1;
    return verifyCertifiedCloseRequest(url, init, {
      networkId: officialNetworkId,
      rootPublicKey: officialRootPublicKey,
      accountId: 'guest',
      deviceId: context.deviceId,
    });
  });
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [task] });
  otherHeader.mockClear();
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + task.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: task.sharedTaskId, status: 'closed' });
  expect(closeAttempts).toBe(1);
  expect(otherHeader).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it('uses stored self-hosted membership to pass certified close when runtime identity is inactive', async () => {
  const relayBase = 'https://friend.example.test';
  const relayId = 'home-relay';
  const relaySeed = randomBytes(32).toString('base64url');
  const relayIdentity = identityFromSeed(relayId, relaySeed, context.deviceId);
  const relayRootKey = generateKeyPairSync('ed25519').privateKey;
  const relayRootPublicKey = publicBytes(relayRootKey);
  const relayNetworkId = 'private:' + relayId;
  const relayCert = issueCertificate(relayRootKey, {
    networkId: relayNetworkId,
    subject: 'guest',
    identity: relayIdentity,
    role: 'member',
  });
  fake.relay = {
    relayId,
    name: 'Home',
    baseUrl: relayBase,
    credential: null,
    agentNetOnly: true,
    signing: {
      deviceId: context.deviceId,
      ownerPublicKey: relayRootPublicKey,
      seed: relaySeed,
      agentNet: { version: 2, networkId: relayNetworkId, rootPublicKey: relayRootPublicKey, certificate: relayCert },
    },
  };
  receipt = { ...receipt, networkId: relayNetworkId, rootPublicKey: relayRootPublicKey };
  fake.http.mockResolvedValueOnce(admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const listPath = '/api/device-link/shared-tasks';
  const task = { sharedTaskId: 'self-hosted-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  const legacy = vi.fn();
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/agent-net/sharing/shared-tasks') {
      return Response.json({ sharedTasks: [task] });
    }
    expect(url).toBe(relayBase + '/api/agent-net/sharing/shared-tasks/self-hosted-task/close');
    return verifyCertifiedCloseRequest(url, init, {
      networkId: relayNetworkId,
      rootPublicKey: relayRootPublicKey,
      accountId: 'guest',
      deviceId: context.deviceId,
    });
  });
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [task] });
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + task.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: task.sharedTaskId, status: 'closed' });
  expect(legacy).not.toHaveBeenCalled();
});

it('requires host close for another origin without local membership and suppresses stale lists after host close', async () => {
  fake.http.mockResolvedValueOnce(admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const otherIdentity = generateIdentity(context.deviceId), { bootstrap } = createPrivateNetwork('Other network', otherIdentity);
  const otherHeader = vi.fn(() => 'AgentNet other-network-proof');
  fake.member.mockReturnValue({
    api: { base: 'https://other.example.test', certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey,
      header: otherHeader, request: async () => ({ origins: [] }) },
    signer: { identity: otherIdentity, sign: async (payload: string) => signature(otherIdentity.signingPrivateKey, payload) },
  });
  const listPath = '/api/device-link/shared-tasks';
  const task = { sharedTaskId: 'origin-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  const legacy = vi.fn();
  const staleListStarted = Promise.withResolvers<void>();
  const delayedStaleList = Promise.withResolvers<Response>();
  let listCount = 0;
  let closeHttpCalls = 0;
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/agent-net/sharing/shared-tasks') {
      if (parsed.origin !== 'https://friend.example.test') return Response.json({ sharedTasks: [] });
      listCount += 1;
      if (listCount === 2) {
        staleListStarted.resolve();
        return delayedStaleList.promise;
      }
      return Response.json({ sharedTasks: [task] });
    }
    if (parsed.pathname === '/api/agent-net/sharing/shared-tasks/origin-task') {
      return Response.json({ ...task, status: 'active' });
    }
    closeHttpCalls += 1;
    return verifyCertifiedCloseRequest(url, init, {
      networkId: receipt.networkId,
      rootPublicKey: receipt.rootPublicKey,
      accountId: 'guest',
      deviceId: context.deviceId,
    });
  });
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [task] });
  otherHeader.mockClear();
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + task.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
  expect(closeHttpCalls).toBe(0);
  expect(otherHeader).not.toHaveBeenCalled();
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + task.sharedTaskId, { method: 'GET' }, context, legacy))
    .resolves.toEqual({ ...task, status: 'active' });

  const staleList = requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy);
  await staleListStarted.promise;
  markMobileAgentNetOrdinaryOwnedTaskClosed(task);
  delayedStaleList.resolve(Response.json({ sharedTasks: [task] }));
  await expect(staleList).resolves.toMatchObject({ sharedTasks: [] });
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + task.sharedTaskId, { method: 'GET' }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_ROUTE_REQUIRED');
  expect(legacy).not.toHaveBeenCalled();
});

it('falls back to host close when a stored official credential is revoked by the origin server', async () => {
  const officialBase = 'https://friend.example.test';
  const officialRootKey = generateKeyPairSync('ed25519').privateKey;
  const officialRootPublicKey = publicBytes(officialRootKey);
  const officialNetworkId = 'account:guest';
  const officialSeed = randomBytes(32).toString('base64url');
  const owner = getMobileAuthOwner();
  const slot = createHash('sha256')
    .update(JSON.stringify(['cindy-agent-net/mobile-official-vault/2', owner.accountKey, officialBase]))
    .digest('hex');
  const officialIdentity = identityFromSeed(slot, officialSeed, context.deviceId);
  const officialCert = issueCertificate(officialRootKey, {
    networkId: officialNetworkId,
    subject: 'guest',
    identity: officialIdentity,
    role: 'member',
  });
  fake.secure.set(
    'cindy.agent-net.official.v2.' + slot,
    JSON.stringify({ version: 2, seed: officialSeed, rootPublicKey: officialRootPublicKey, certificate: officialCert }),
  );
  receipt = { ...receipt, networkId: officialNetworkId, rootPublicKey: officialRootPublicKey };
  fake.http.mockResolvedValueOnce(admitted());
  await joinMobileAgentNetSharedTask(link(), 'Guest', context);
  const listPath = '/api/device-link/shared-tasks';
  const task = { sharedTaskId: 'revoked-origin-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  const legacy = vi.fn();
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/agent-net/sharing/shared-tasks') {
      return Response.json({ sharedTasks: [task] });
    }
    expect(new Headers(init.headers).get('x-agent-net-authorization')).toMatch(/^AgentNet /);
    return Response.json({ error: { code: 'DEVICE_REVOKED' } }, { status: 401 });
  });
  await expect(requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy))
    .resolves.toMatchObject({ sharedTasks: [task] });
  await expect(requestMobileAgentNetSharedTask(listPath + '/' + task.sharedTaskId + '/close', { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
  expect(legacy).not.toHaveBeenCalled();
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

it('releases stored-origin close native engines so closing across 8 remembered origins stays within the 16-engine cap', async () => {
  fake.engineLimit = 16;
  const owner = getMobileAuthOwner();
  const originsByServer = new Map<string, { rootPublicKey: string; networkId: string; task: { sharedTaskId: string; sessionId: string; hostDeviceId: string; ownerAccountId: string } }>();
  const savedOrigins: Array<{ server: string; networkId: string; rootPublicKey: string; region: 'global' }> = [];

  for (let i = 0; i < 8; i++) {
    const server = `https://origin-${i}.example.test`;
    const rootKey = generateKeyPairSync('ed25519').privateKey;
    const rootPublicKey = publicBytes(rootKey);
    const networkId = `account:guest-${i}`;
    const seed = randomBytes(32).toString('base64url');
    const slot = createHash('sha256')
      .update(JSON.stringify(['cindy-agent-net/mobile-official-vault/2', owner.accountKey, server]))
      .digest('hex');
    const identity = identityFromSeed(slot, seed, context.deviceId);
    const cert = issueCertificate(rootKey, { networkId, subject: 'guest', identity, role: 'member' });
    fake.secure.set(
      'cindy.agent-net.official.v2.' + slot,
      JSON.stringify({ version: 2, seed, rootPublicKey, certificate: cert }),
    );
    savedOrigins.push({ server, networkId, rootPublicKey, region: 'global' });
    originsByServer.set(server, {
      rootPublicKey,
      networkId,
      task: { sharedTaskId: `origin-task-${i}`, sessionId: `session-${i}`, hostDeviceId: `host-${i}`, ownerAccountId: 'guest' },
    });
  }

  const suffix = createHash('sha256').update(JSON.stringify([owner.accountKey, context.deviceId])).digest('hex');
  fake.storage.set('cindy.agent-net.sharing.v2.' + suffix, JSON.stringify({ version: 2, routes: [], origins: savedOrigins }));

  const closedIds: string[] = [];
  fake.http.mockImplementation(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const entry = originsByServer.get(parsed.origin);
    expect(entry).toBeDefined();
    if (parsed.pathname === '/api/agent-net/sharing/shared-tasks') {
      return Response.json({ sharedTasks: [entry!.task] });
    }
    const verified = verifyCertifiedCloseRequest(url, init, {
      networkId: entry!.networkId,
      rootPublicKey: entry!.rootPublicKey,
      accountId: 'guest',
      deviceId: context.deviceId,
    });
    expect(verified.status).toBe(200);
    closedIds.push(entry!.task.sharedTaskId);
    return verified;
  });

  const listPath = '/api/device-link/shared-tasks';
  const legacy = vi.fn();
  const listed = await requestMobileAgentNetSharedTask(listPath, { method: 'GET' }, context, legacy) as { sharedTasks: Array<{ sharedTaskId: string }> };
  expect(listed.sharedTasks).toHaveLength(8);
  const enginesAfterList = fake.liveEngines;
  expect(enginesAfterList).toBe(8);

  for (let i = 0; i < 8; i++) {
    await expect(
      requestMobileAgentNetSharedTask(`${listPath}/origin-task-${i}/close`, { method: 'POST', body: {} }, context, legacy),
    ).resolves.toEqual({ sharedTaskId: `origin-task-${i}`, status: 'closed' });
    expect(fake.liveEngines).toBe(enginesAfterList);
  }
  expect(closedIds).toHaveLength(8);
  expect(legacy).not.toHaveBeenCalled();
  stopMobileAgentNetSharing();
  expect(fake.liveEngines).toBe(0);
});
