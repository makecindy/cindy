import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ native: true, base: '', undecided: true, relay: null as null | { signing: { agentNet?: { certificate?: object } } },
  list: vi.fn(), ensure: vi.fn(), directory: vi.fn(), cache: vi.fn(async () => undefined), setPreferences: vi.fn() }));
vi.mock('@/config/env', () => ({ getOfficialAgentNetApiBaseUrl: () => fake.base,
  getOfficialDeviceLinkApiBaseUrl: () => 'https://relay.example.test' }));
vi.mock('@/api/client', () => ({ apiFetchRaw: fake.list }));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: { available: () => fake.native } }));
vi.mock('@/device-link/agentNetDirectoryCache', () => ({ writeMobileAgentNetDirectory: fake.cache }));
vi.mock('@/device-link/agentNetIdentity', () => ({ ensureMobileAgentNetIdentity: fake.ensure,
  mobileAgentNetIdentityScope: (deviceId: string) => deviceId }));
vi.mock('@/device-link/agentNetPreferences', () => ({ getMobileAgentNetPreferences: () => ({ undecided: fake.undecided }),
  setMobileAgentNetPreferences: fake.setPreferences }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => fake.relay,
  getSelfHostedRelayRouteGeneration: () => 0 }));

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { DEFAULT_JOIN_IDLE_POLL_MS, DEFAULT_JOIN_IDLE_WAIT_MS, DEFAULT_JOIN_RETRY_MIN_MS, joinMobileAgentNetByDefault,
  resetMobileAgentNetDefaultJoin } from '@/device-link/agentNetDefaultJoin';

const connection = { current: true, idle: true };
const join = () => joinMobileAgentNetByDefault({
  enrollment: { deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' },
  isCurrent: () => connection.current, isIdle: () => connection.idle,
});
const refusal = (code: string) => Object.assign(new Error(code), { status: 403, code });

beforeEach(() => {
  vi.useFakeTimers();
  fake.native = true; fake.base = 'https://agent-net.example.test'; fake.undecided = true; fake.relay = null;
  connection.current = true; connection.idle = true;
  fake.list.mockReset().mockResolvedValue({ devices: [{ deviceId: 'phone' }, { deviceId: 'desktop' }] });
  fake.directory.mockReset().mockResolvedValue([]); fake.cache.mockClear();
  fake.ensure.mockReset().mockResolvedValue({ api: { directory: fake.directory } });
  fake.setPreferences.mockReset().mockImplementation(async () => { fake.undecided = false; });
  resetMobileAgentNetDefaultJoin();
  setMobileAuthOwner('unit-default-join');
});
afterEach(() => { vi.useRealTimers(); setMobileAuthOwner(null); });

it('turns Agent-Net on once a listed phone has joined and read the directory', async () => {
  await join();
  expect(fake.directory).toHaveBeenCalledTimes(1);
  expect(fake.setPreferences).toHaveBeenCalledExactlyOnceWith({ enabled: true });
});

it.each([
  ['a choice was already saved', () => { fake.undecided = false; }],
  ['the installed app has no native engine', () => { fake.native = false; }],
  ['the account region has no Agent-Net service', () => { fake.base = ''; }],
  ['the self-hosted relay has no Agent-Net membership', () => { fake.relay = { signing: {} }; }],
])('sends nothing and changes nothing when %s', async (_reason, arrange) => {
  arrange();
  await join();
  expect(fake.list).not.toHaveBeenCalled();
  expect(fake.ensure).not.toHaveBeenCalled();
  expect(fake.setPreferences).not.toHaveBeenCalled();
});

it('does not enroll a phone the account list lacks, and tries again on a later connection', async () => {
  fake.list.mockResolvedValue({ devices: [{ deviceId: 'desktop' }] });
  await join();
  expect(fake.ensure).not.toHaveBeenCalled();
  expect(fake.setPreferences).not.toHaveBeenCalled();
  fake.list.mockResolvedValue({ devices: [{ deviceId: 'phone' }] });
  await join();
  expect(fake.list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(DEFAULT_JOIN_RETRY_MIN_MS);
  await join();
  expect(fake.setPreferences).toHaveBeenCalledExactlyOnceWith({ enabled: true });
});

it('stays on Device Link while the Agent-Net service is unreachable', async () => {
  fake.ensure.mockRejectedValue(Object.assign(new Error('AGENT_NET_NETWORK_ERROR'), { status: 0, code: 'AGENT_NET_NETWORK_ERROR' }));
  await expect(join()).resolves.toBeUndefined();
  expect(fake.setPreferences).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(DEFAULT_JOIN_RETRY_MIN_MS);
  await join();
  expect(fake.ensure).toHaveBeenCalledTimes(2);
});

it.each(['DEVICE_REVOKED', 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'])('stops asking after the service answers %s', async code => {
  fake.ensure.mockRejectedValue(refusal(code));
  await join();
  await vi.advanceTimersByTimeAsync(DEFAULT_JOIN_RETRY_MIN_MS);
  await join();
  expect(fake.ensure).toHaveBeenCalledTimes(1);
  expect(fake.setPreferences).not.toHaveBeenCalled();
});

it('waits for work in progress before switching and leaves a busy connection alone', async () => {
  connection.idle = false;
  const waiting = join();
  await vi.advanceTimersByTimeAsync(DEFAULT_JOIN_IDLE_POLL_MS);
  expect(fake.setPreferences).not.toHaveBeenCalled();
  connection.idle = true;
  await vi.advanceTimersByTimeAsync(DEFAULT_JOIN_IDLE_POLL_MS);
  await waiting;
  expect(fake.setPreferences).toHaveBeenCalledTimes(1);

  fake.undecided = true; fake.setPreferences.mockClear(); connection.idle = false; resetMobileAgentNetDefaultJoin();
  const busy = join();
  await vi.advanceTimersByTimeAsync(DEFAULT_JOIN_IDLE_WAIT_MS + DEFAULT_JOIN_IDLE_POLL_MS);
  await busy;
  expect(fake.setPreferences).not.toHaveBeenCalled();
});

it.each([
  ['the account changes', () => setMobileAuthOwner('another-account')],
  ['the person uses the switch first', () => { fake.undecided = false; }],
  ['the connection is replaced', () => { connection.current = false; }],
])('drops the result when %s while joining', async (_reason, interrupt) => {
  fake.ensure.mockImplementation(async () => { interrupt(); return { api: { directory: fake.directory } }; });
  await join();
  expect(fake.cache).not.toHaveBeenCalled();
  expect(fake.setPreferences).not.toHaveBeenCalled();
});
