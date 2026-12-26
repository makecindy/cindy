import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { identityFromSeed, issueCertificate, publicBytes, signature, verifyCertificate, verifyRequestProof, generateIdentity, createPrivateNetwork } from '../../../../packages/agent-net-relay/src/index.js';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';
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
  getSelfHostedRelayRouteGeneration: () => 0,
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
import { joinMobileAgentNetSharedTask, markMobileAgentNetOrdinaryOwnedTaskClosed, requestMobileAgentNetSharedTask,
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

function useMemberAt(base: string) {
  const identity = generateIdentity(context.deviceId), { bootstrap } = createPrivateNetwork('Transport network', identity);
  const header = vi.fn(() => 'AgentNet unit-member-proof');
  fake.member.mockReturnValue({
    api: { base, certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey, header, request: async () => ({ origins: [] }) },
    signer: { identity, sign: async (payload: string) => signature(identity.signingPrivateKey, payload) },
  });
  return { header, rootPublicKey: bootstrap.rootPublicKey };
}

it.each([false, true])('refuses cleartext non-loopback sharing for an active member before any card, proof, or request (private sharing: %s)', async (privateSharing) => {
  const base = 'http://relay.example.test';
  const { header, rootPublicKey } = useMemberAt(base);
  setMobileAgentNetPrivateSharingSupport(base, rootPublicKey, privateSharing);
  const legacy = vi.fn();
  await expect(requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
  expect(fake.http).not.toHaveBeenCalled();
  expect(fake.card).not.toHaveBeenCalled();
  expect(header).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each(['https://relay.example.test', 'http://localhost:4100', 'http://127.0.0.1:4100', 'http://[::1]:4100'])('keeps listing with member proof on the allowed transport %s', async (base) => {
  const { header } = useMemberAt(base);
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  fake.http.mockImplementation(async () => Response.json({ sharedTasks: [task] }));
  await expect(requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, vi.fn()))
    .resolves.toMatchObject({ sharedTasks: [task] });
  expect(fake.http.mock.calls.map(([url]) => url)).toEqual([base + '/api/agent-net/sharing/shared-tasks']);
  expect(header).toHaveBeenCalledWith('GET', '/api/agent-net/sharing/shared-tasks', '');
});

it.each(['https://relay.example.test', 'http://localhost:4100'])('closes an owned task with member proof on the allowed transport %s', async (base) => {
  useMemberAt(base);
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  fake.http.mockImplementation(async (url: string) => Response.json(url.endsWith('/close')
    ? { sharedTaskId: task.sharedTaskId, status: 'closed' } : { sharedTasks: [task] }));
  const legacy = vi.fn();
  await requestMobileAgentNetSharedTask('/api/device-link/shared-tasks', { method: 'GET' }, context, legacy);
  await expect(requestMobileAgentNetSharedTask('/api/device-link/shared-tasks/owned-task/close', { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: task.sharedTaskId, status: 'closed' });
  expect(legacy).not.toHaveBeenCalled();
});

function rememberOrigin(origin: { server: string; networkId: string; rootPublicKey: string }) {
  const suffix = createHash('sha256').update(JSON.stringify([getMobileAuthOwner().accountKey, context.deviceId])).digest('hex');
  fake.storage.set('cindy.agent-net.sharing.v2.' + suffix, JSON.stringify({ version: 2, routes: [], origins: [{ ...origin, region: 'global' }] }));
  return origin;
}
function storeOfficialMembership(server: string) {
  const rootKey = generateKeyPairSync('ed25519').privateKey, rootPublicKey = publicBytes(rootKey);
  const networkId = 'account:guest', seed = randomBytes(32).toString('base64url');
  const slot = createHash('sha256')
    .update(JSON.stringify(['cindy-agent-net/mobile-official-vault/2', getMobileAuthOwner().accountKey, server])).digest('hex');
  const certificate = issueCertificate(rootKey, { networkId, subject: 'guest', identity: identityFromSeed(slot, seed, context.deviceId), role: 'member' });
  fake.secure.set('cindy.agent-net.official.v2.' + slot, JSON.stringify({ version: 2, seed, rootPublicKey, certificate }));
  return { server, networkId, rootPublicKey };
}
function useSelfHostedRelay(server: string, agentNetOnly: boolean) {
  const rootKey = generateKeyPairSync('ed25519').privateKey, rootPublicKey = publicBytes(rootKey);
  const relayId = 'home-relay', networkId = 'private:' + relayId, seed = randomBytes(32).toString('base64url');
  const certificate = issueCertificate(rootKey, { networkId, subject: 'guest', identity: identityFromSeed(relayId, seed, context.deviceId), role: 'member' });
  fake.relay = { relayId, name: 'Home', baseUrl: server, credential: agentNetOnly ? null : 'unit-credential', ...(agentNetOnly ? { agentNetOnly: true } : {}),
    signing: { deviceId: context.deviceId, ownerPublicKey: rootPublicKey, seed, agentNet: { version: 2, networkId, rootPublicKey, certificate } } };
  return { server, networkId, rootPublicKey };
}
const ORIGIN = 'https://origin.example.test';
const disabled = { ready: true, enabled: false, onlyEncrypted: false };

it.each([
  { state: 'preferences are not ready', preferences: { ...disabled, ready: false, enabled: true }, prepare: () => { storeAndRemember(); } },
  { state: 'disabled with a stored official membership', preferences: disabled, prepare: () => { storeAndRemember(); } },
  { state: 'disabled with an ordinary self-hosted relay', preferences: disabled, prepare: () => { rememberOrigin(useSelfHostedRelay(ORIGIN, false)); } },
  { state: 'not ready with an Agent-Net-only relay', preferences: { ...disabled, ready: false }, prepare: () => { rememberOrigin(useSelfHostedRelay(ORIGIN, true)); } },
  { state: 'disabled with an Agent-Net-only relay but an official task origin', preferences: disabled,
    prepare: () => { useSelfHostedRelay('https://home.example.test', true); storeAndRemember(); } },
  { state: 'disabled with a lingering active identity', preferences: disabled, prepare: () => { useMemberAt(ORIGIN); } },
])('hands close to the host without reading or issuing membership proof when $state', async ({ preferences, prepare }) => {
  prepare();
  fake.preferences = preferences;
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  fake.http.mockImplementation(async (url: string) => Response.json(url.endsWith('/close') ? { sharedTaskId: task.sharedTaskId, status: 'closed' }
    : url.endsWith('/' + task.sharedTaskId) ? { ...task, status: 'active' } : { sharedTasks: [task] }));
  const legacy = vi.fn(), path = '/api/device-link/shared-tasks';
  await expect(requestMobileAgentNetSharedTask(path, { method: 'GET' }, context, legacy)).resolves.toMatchObject({ sharedTasks: [task] });
  const header = fake.member()?.api.header;
  header?.mockClear();
  const requests = fake.http.mock.calls.length, cards = fake.card.mock.calls.length, engines = fake.liveEngines;
  const secureReads = vi.spyOn(fake.secure, 'get');
  await expect(requestMobileAgentNetSharedTask(path + '/owned-task/close', { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
  expect(secureReads).not.toHaveBeenCalled();
  secureReads.mockRestore();
  expect(fake.http).toHaveBeenCalledTimes(requests);
  expect(fake.card).toHaveBeenCalledTimes(cards);
  expect(fake.liveEngines).toBe(engines);
  if (header) expect(header).not.toHaveBeenCalled();
  await expect(requestMobileAgentNetSharedTask(path + '/owned-task', { method: 'GET' }, context, legacy)).resolves.toEqual({ ...task, status: 'active' });
  expect(legacy).not.toHaveBeenCalled();
});
function storeAndRemember() { rememberOrigin(storeOfficialMembership(ORIGIN)); }

it('keeps certified close on the matching Agent-Net-only relay while the preference is disabled', async () => {
  const origin = rememberOrigin(useSelfHostedRelay(ORIGIN, true));
  fake.preferences = disabled;
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  fake.http.mockImplementation(async (url: string, init: RequestInit) => url.endsWith('/close')
    ? verifyCertifiedCloseRequest(url, init, { ...origin, accountId: 'guest', deviceId: context.deviceId }) : Response.json({ sharedTasks: [task] }));
  const legacy = vi.fn(), path = '/api/device-link/shared-tasks';
  await requestMobileAgentNetSharedTask(path, { method: 'GET' }, context, legacy);
  await expect(requestMobileAgentNetSharedTask(path + '/owned-task/close', { method: 'POST', body: {} }, context, legacy))
    .resolves.toEqual({ sharedTaskId: task.sharedTaskId, status: 'closed' });
  expect(legacy).not.toHaveBeenCalled();
});

it('stops before the close request when the Agent-Net-only relay changes while its proof is being prepared', async () => {
  rememberOrigin(useSelfHostedRelay(ORIGIN, true));
  fake.preferences = disabled;
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  fake.http.mockImplementation(async () => Response.json({ sharedTasks: [task] }));
  const legacy = vi.fn(), path = '/api/device-link/shared-tasks';
  await requestMobileAgentNetSharedTask(path, { method: 'GET' }, context, legacy);
  const requests = fake.http.mock.calls.length, engines = fake.liveEngines;
  const { MobileAgentNetEngine } = await import('@/device-link/agentNetNative');
  const create = MobileAgentNetEngine.create.bind(MobileAgentNetEngine);
  const preparing = vi.spyOn(MobileAgentNetEngine, 'create').mockImplementationOnce(async (options, guard) => {
    const engine = await create(options, guard);
    fake.relay = null;
    return engine;
  });
  await expect(requestMobileAgentNetSharedTask(path + '/owned-task/close', { method: 'POST', body: {} }, context, legacy))
    .rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
  expect(preparing).toHaveBeenCalledTimes(1);
  preparing.mockRestore();
  expect(fake.http).toHaveBeenCalledTimes(requests);
  expect(fake.liveEngines).toBe(engines);
});

const relayChanges = [
  { change: 'removed', apply: () => { fake.relay = null; } },
  { change: 'replaced at another address', apply: () => { useSelfHostedRelay('https://replacement.example.test', true); } },
  { change: 'replaced at the same address', apply: () => { useSelfHostedRelay(ORIGIN, true); } },
];
const closeStages = [
  { stage: 'the identity card is fetched', signatures: 1 },
  { stage: 'the request is signed', signatures: 1 },
  { stage: 'the member proof is signed', signatures: 2 },
  { stage: 'the request is about to be dispatched', signatures: 2 },
];
async function prepareRelayClose() {
  rememberOrigin(useSelfHostedRelay(ORIGIN, true));
  fake.preferences = disabled;
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  fake.http.mockImplementation(async (url: string) => Response.json(url.endsWith('/close')
    ? { sharedTaskId: task.sharedTaskId, status: 'closed' } : { sharedTasks: [task] }));
  const legacy = vi.fn(), path = '/api/device-link/shared-tasks';
  await requestMobileAgentNetSharedTask(path, { method: 'GET' }, context, legacy);
  return { legacy, close: (signal?: AbortSignal) =>
    requestMobileAgentNetSharedTask(path + '/owned-task/close', { method: 'POST', body: {}, signal }, context, legacy) };
}

it.each(relayChanges.flatMap(change => closeStages.map(stage => ({ ...change, ...stage }))))(
  'never dispatches a disabled-preference close when the relay is $change while $stage', async ({ apply, stage, signatures }) => {
    const { legacy, close } = await prepareRelayClose();
    const requests = fake.http.mock.calls.length, engines = fake.liveEngines;
    const { MobileAgentNetEngine } = await import('@/device-link/agentNetNative');
    const sign = MobileAgentNetEngine.prototype.sign;
    let signed = 0;
    const signing = vi.spyOn(MobileAgentNetEngine.prototype, 'sign').mockImplementation(async function (this: typeof MobileAgentNetEngine.prototype, text: string) {
      signed += 1;
      const value = await sign.call(this, text);
      if (stage === 'the request is signed' && signed === 1 || stage === 'the member proof is signed' && signed === 2) apply();
      return value;
    });
    if (stage === 'the identity card is fetched') fake.card.mockImplementationOnce(async () => { apply(); return unitIdentityCard(); });
    const signal = stage === 'the request is about to be dispatched' ? { get aborted() { apply(); return false; },
      addEventListener: () => {}, removeEventListener: () => {} } as unknown as AbortSignal : undefined;
    try {
      await expect(close(signal)).rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
    } finally { signing.mockRestore(); }
    expect(fake.http).toHaveBeenCalledTimes(requests);
    expect(signed).toBe(signatures);
    expect(fake.liveEngines).toBe(engines);
    expect(legacy).not.toHaveBeenCalled();
  });

it('keeps a confirmed close when the relay is removed after dispatch', async () => {
  const { legacy, close } = await prepareRelayClose();
  fake.http.mockImplementationOnce(async () => {
    fake.relay = null;
    return Response.json({ sharedTaskId: 'owned-task', status: 'closed' });
  });
  await expect(close()).resolves.toEqual({ sharedTaskId: 'owned-task', status: 'closed' });
  expect(legacy).not.toHaveBeenCalled();
});

async function prepareActiveRelayClose() {
  const origin = useSelfHostedRelay(ORIGIN, true);
  const header = vi.fn(async (_method: string, _path: string, _body: string) => 'AgentNet unit-member-proof');
  const identity = generateIdentity(context.deviceId);
  fake.member.mockReturnValue({
    api: { base: ORIGIN, certificate: fake.relay!.signing!.agentNet!.certificate, rootPublicKey: origin.rootPublicKey, header, request: async () => ({ origins: [] }) },
    signer: { identity, sign: async (payload: string) => signature(identity.signingPrivateKey, payload) },
  });
  fake.preferences = disabled;
  const task = { sharedTaskId: 'owned-task', sessionId: 'session', hostDeviceId: 'host', ownerAccountId: 'guest' };
  fake.http.mockImplementation(async (url: string) => Response.json(url.endsWith('/close') ? { sharedTaskId: task.sharedTaskId, status: 'closed' }
    : url.endsWith('/' + task.sharedTaskId) ? { ...task, status: 'active' } : { sharedTasks: [task] }));
  const legacy = vi.fn(), path = '/api/device-link/shared-tasks';
  await requestMobileAgentNetSharedTask(path, { method: 'GET' }, context, legacy);
  return { legacy, header, task, path, request: (method: string, resource: string, signal?: AbortSignal) =>
    requestMobileAgentNetSharedTask(path + resource, { method, ...(method === 'POST' ? { body: {} } : {}), signal }, context, legacy) };
}
const changeAtDispatch = (apply: () => void) => ({ get aborted() { apply(); return false; },
  addEventListener: () => {}, removeEventListener: () => {} }) as unknown as AbortSignal;

it.each(relayChanges.flatMap(change => ['just after the member proof', 'at dispatch'].map(stage => ({ ...change, stage }))))(
  'never dispatches an active-identity close when the relay is $change $stage', async ({ apply, stage }) => {
    const { legacy, header, request } = await prepareActiveRelayClose();
    const requests = fake.http.mock.calls.length, cards = fake.card.mock.calls.length, engines = fake.liveEngines;
    if (stage === 'just after the member proof') header.mockImplementationOnce(async () => { queueMicrotask(apply); return 'AgentNet unit-member-proof'; });
    await expect(request('POST', '/owned-task/close', stage === 'at dispatch' ? changeAtDispatch(apply) : undefined))
      .rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
    expect(header).toHaveBeenCalledWith('POST', '/api/agent-net/sharing/shared-tasks/owned-task/close', '{}');
    expect(fake.http).toHaveBeenCalledTimes(requests);
    expect(fake.card).toHaveBeenCalledTimes(cards);
    expect(fake.liveEngines).toBe(engines);
    expect(legacy).not.toHaveBeenCalled();
  });

it('keeps the guard on each overlapping active-identity close', async () => {
  const { request } = await prepareActiveRelayClose();
  const firstSent = Promise.withResolvers<void>(), firstReply = Promise.withResolvers<Response>();
  fake.http.mockImplementationOnce(async () => { firstSent.resolve(); return firstReply.promise; });
  const first = request('POST', '/owned-task/close');
  await firstSent.promise;
  const requests = fake.http.mock.calls.length;
  await expect(request('POST', '/owned-task/close', changeAtDispatch(() => { fake.relay = null; }))).rejects.toThrow('AGENT_NET_SHARING_HOST_REQUIRED');
  expect(fake.http).toHaveBeenCalledTimes(requests);
  firstReply.resolve(Response.json({ sharedTaskId: 'owned-task', status: 'closed' }));
  await expect(first).resolves.toEqual({ sharedTaskId: 'owned-task', status: 'closed' });
});

it('leaves active-identity success, reads, and enabled-preference closes on their existing path', async () => {
  const { header, request, task } = await prepareActiveRelayClose();
  const cards = fake.card.mock.calls.length, engines = fake.liveEngines;
  await expect(request('GET', '/owned-task', changeAtDispatch(() => { fake.relay = null; }))).resolves.toEqual({ ...task, status: 'active' });
  fake.preferences = { ...disabled, enabled: true };
  await expect(request('POST', '/owned-task/close')).resolves.toEqual({ sharedTaskId: 'owned-task', status: 'closed' });
  expect(header).toHaveBeenCalledWith('POST', '/api/agent-net/sharing/shared-tasks/owned-task/close', '{}');
  expect(fake.card).toHaveBeenCalledTimes(cards);
  expect(fake.liveEngines).toBe(engines);
});

it('keeps a confirmed active-identity close when the relay is removed after dispatch', async () => {
  const { request } = await prepareActiveRelayClose();
  fake.http.mockImplementationOnce(async () => {
    fake.relay = null;
    return Response.json({ sharedTaskId: 'owned-task', status: 'closed' });
  });
  await expect(request('POST', '/owned-task/close')).resolves.toEqual({ sharedTaskId: 'owned-task', status: 'closed' });
});
