import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { identityFromSeed, signature, verifyRequestProof, generateIdentity, createPrivateNetwork } from '../../../../packages/agent-net-relay/src/index.js';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';
import { RoutedDeviceLinkClient, sharedTaskHostPeer } from '@cindy/device-link';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
const fake = vi.hoisted(() => ({ storage: new Map<string, string>(), secure: new Map<string, string>(), http: vi.fn(), card: vi.fn(), member: vi.fn(),
  preferences: { ready: true, enabled: true, onlyEncrypted: false }, nativeAvailable: true, relay: null as { agentNetOnly?: boolean } | null }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => fake.storage.get(key) ?? null, setItem: async (key: string, value: string) => { fake.storage.set(key, value); },
} }));
vi.mock('@/auth/secureStorage', () => ({ getSecureItem: async (key: string) => fake.secure.get(key) ?? null,
  setSecureItem: async (key: string, value: string) => { fake.secure.set(key, value); } }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));
vi.mock('@/config/env', () => ({ AUTH_API_BASE_URL: 'https://auth.example.test', getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/device-link/agentNetIdentity', () => ({ currentMobileAgentNetIdentity: fake.member }));
vi.mock('@/device-link/agentNetPreferences', () => ({ getMobileAgentNetPreferences: () => fake.preferences,
  mobileAgentNetAllowsLegacy: () => false, subscribeMobileAgentNetPreferences: () => () => {} }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => fake.relay,
  isAgentNetOnlyRoute: (route: { agentNetOnly?: boolean } | null) => route?.agentNetOnly === true }));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: class {
  identity: ReturnType<typeof identityFromSeed>; assertCurrent: () => void;
  constructor(options: { context: string; seed: string; deviceId: string }, guard: () => void) { this.identity = identityFromSeed(options.context, options.seed, options.deviceId); this.assertCurrent = guard; }
  static available() { return fake.nativeAvailable; }
  static async create(options: any, guard: () => void) { guard(); return new this(options, guard); }
  async sign(text: string) { this.assertCurrent(); return signature(this.identity.signingPrivateKey, text); }
  async random() { this.assertCurrent(); return randomBytes(18).toString('base64url'); }
  async destroy() {}
} }));
import { bindMobileAgentNetSharing, joinMobileAgentNetSharedTask, mobileAgentNetSharedTaskTransportBlocker, mobileAgentNetSharedTaskTransportPolicy, requestMobileAgentNetSharedTask,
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
  fake.relay = null;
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
  expect(legacy).not.toHaveBeenCalled();
  await expect(joinMobileAgentNetSharedTask(link(), 'Guest', context)).rejects.toMatchObject({ code: 'SHARED_TASK_SELF_JOIN' });
  expect(fake.http.mock.calls.some(([url]) => String(url).endsWith('/join'))).toBe(false);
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
