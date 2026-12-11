import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const alert = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({ Alert: { alert } }));

import { DeviceLinkClient } from '@cindy/device-link';
import { ApiError } from '@/api/client';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import {
  MobileDeviceRejoinError,
  canRejoinRemovedMobileDevice,
  mobileAgentNetEnableFailureKey,
  mobileAgentNetRejoinFailureKey,
  mobileAgentNetFailureDiagnostic,
  prepareMobileAgentNetEnable,
  registerMobileDeviceRejoin,
  rejoinMobileDeviceForAgentNet,
  rejoinRemovedMobileDevice,
  restartMobileConnectionAfterRejoin,
  retryMobileAgentNetAfterRefusal,
  runMobileDeviceRejoin,
  type MobileDeviceRejoinPorts,
  type MobileDeviceRejoinResult,
} from '@/device-link/deviceRejoin';
import { i18n } from '@/i18n';

afterEach(() => { alert.mockReset(); setActiveSelfHostedRelay(null); });

// #15704: neither a raw server code nor an uppercase message is safe diagnostic data.
it.each([
  { error: Object.assign(new Error('private request'), { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', status: 403 }),
    key: 'relay.agentNet.approvalRequired', diagnostic: { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', status: 403 } },
  { error: Object.assign(new Error('private certificate'), { code: 'DEVICE_REVOKED', status: 401 }),
    key: 'relay.agentNet.identityRevoked', diagnostic: { code: 'DEVICE_REVOKED', status: 401 } },
  { error: Object.assign(new Error('PRIVATE_UPPERCASE_CREDENTIAL'), { code: 'PRIVATE_DEVICE_ID', status: 403 }),
    key: null, diagnostic: { code: 'FAILED', status: 403 } },
  { error: Object.assign(new Error('private token'), { status: Infinity }), key: null, diagnostic: { code: 'FAILED' } },
  { error: null, key: null, diagnostic: { code: 'FAILED' } },
])('projects only bounded diagnostic fields and known refusal messages: $diagnostic', ({ error, key, diagnostic }) => {
  expect(mobileAgentNetFailureDiagnostic(error)).toEqual(diagnostic);
  expect(mobileAgentNetEnableFailureKey(error)).toBe(key ?? 'relay.agentNet.failed');
  expect(mobileAgentNetRejoinFailureKey(error)).toBe(key ?? 'relay.agentNet.rejoinFailed');
});

const revocationKept = () => Object.assign(new Error('DEVICE_REENROLLMENT_REQUIRES_APPROVAL'),
  { status: 403, code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' });

function ports(overrides: Partial<MobileDeviceRejoinPorts> & { involved?: boolean; required?: boolean } = {}) {
  const calls: string[] = [];
  const value: MobileDeviceRejoinPorts = {
    rejoinDeviceLink: async () => { calls.push('device-link'); },
    agentNetInvolved: async () => overrides.involved ?? true,
    agentNetRequired: () => overrides.required ?? false,
    rejoinAgentNet: async () => { calls.push('agent-net'); },
    clearAgentNetRefusal: () => { calls.push('clear-refusal'); },
    restartConnection: () => { calls.push('restart'); },
    ...overrides,
  };
  return { calls, value };
}

it.each([
  { name: 'Agent-Net in use', involved: true, result: 'rejoined',
    calls: ['device-link', 'agent-net', 'clear-refusal', 'restart'] },
  { name: 'Agent-Net never used on this phone', involved: false, result: 'not-used', calls: ['device-link', 'restart'] },
  { name: 'relay that predates rejoin', involved: true, refuse: true, result: 'unavailable',
    calls: ['device-link', 'restart'] },
])('rejoins Device Link first, then Agent-Net, and rebuilds once: $name', async ({ involved, refuse, result, calls }) => {
  const fake = ports({ involved, ...(refuse ? { rejoinAgentNet: async () => { throw revocationKept(); } } : {}) });
  await expect(rejoinRemovedMobileDevice(fake.value)).resolves.toEqual({ agentNet: result });
  expect(fake.calls).toEqual(calls);
});

it('reports an old Device Link service and an Agent-Net-only phone on an old relay instead of failing silently', async () => {
  const oldService = ports({ rejoinDeviceLink: async () => { throw new ApiError('NOT_FOUND', 404, 'Not found'); } });
  await expect(rejoinRemovedMobileDevice(oldService.value)).rejects.toMatchObject({ code: 'DEVICE_REJOIN_UNSUPPORTED' });
  expect(oldService.calls).toEqual([]);

  const onlyEncrypted = ports({ required: true, rejoinAgentNet: async () => { throw revocationKept(); } });
  await expect(rejoinRemovedMobileDevice(onlyEncrypted.value)).rejects.toBeInstanceOf(MobileDeviceRejoinError);
  expect(onlyEncrypted.calls).toEqual(['device-link', 'restart']);
});

it('runs one attempt per tap and tells the person why it failed', async () => {
  await i18n.changeLanguage('zh-CN');
  let finish!: () => void;
  const handler = vi.fn(() => new Promise<{ agentNet: 'rejoined' }>((resolve) => { finish = () => resolve({ agentNet: 'rejoined' }); }));
  const dispose = registerMobileDeviceRejoin(handler);
  try {
    const first = runMobileDeviceRejoin();
    await runMobileDeviceRejoin();
    finish(); await first;
    expect(handler).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();

    handler.mockImplementationOnce(() => Promise.reject(new MobileDeviceRejoinError('DEVICE_REJOIN_UNSUPPORTED')));
    await runMobileDeviceRejoin();
    expect(alert).toHaveBeenCalledWith(i18n.t('deviceLink.rejoin.failedTitle'), i18n.t('deviceLink.rejoin.unsupported'));
  } finally { dispose(); }
});

it('offers rejoin only for this phone’s removal on the official network', () => {
  const removed = { kind: 'device-removed' as const, at: 0 };
  expect(canRejoinRemovedMobileDevice(removed)).toBe(true);
  expect(canRejoinRemovedMobileDevice({ kind: 'auth-failed', at: 0 })).toBe(false);
  setActiveSelfHostedRelay({ relayId: 'relay-1', name: 'Home', baseUrl: 'https://relay.example.test', credential: 'relay-credential', signing: null });
  expect(canRejoinRemovedMobileDevice(removed)).toBe(false);
});

const revoked = () => Object.assign(new Error('DEVICE_REVOKED'), { status: 401, code: 'DEVICE_REVOKED' });
const offline = () => Object.assign(new Error('AGENT_NET_NETWORK_ERROR'), { status: 0, code: 'AGENT_NET_NETWORK_ERROR' });

function enablePorts(input: { identity?: unknown[]; directory?: unknown[]; official?: boolean; listed?: boolean | null;
  rejoin?: MobileDeviceRejoinResult['agentNet'] }) {
  const calls: string[] = [];
  const identityFailures = [...(input.identity ?? [])], directoryFailures = [...(input.directory ?? [])];
  const step = (name: string, failures: unknown[]) => { calls.push(name); const failure = failures.shift(); if (failure) throw failure; };
  return {
    calls,
    value: {
      identity: async () => { step('identity', identityFailures); return 'identity'; },
      refreshDirectory: async () => { step('directory', directoryFailures); },
      hasLocalDirectory: async () => { calls.push('local-roster'); return true; },
      official: () => input.official ?? true,
      listed: async () => { calls.push('listed'); return input.listed === undefined ? true : input.listed; },
      rejoin: async () => { calls.push('rejoin'); return { agentNet: input.rejoin ?? 'rejoined' }; },
    },
  };
}

it.each([
  { name: 'the account device list does not have this phone', listed: false as const, calls: ['listed', 'rejoin', 'identity', 'directory'] },
  { name: 'the roster says this phone was removed', directory: [revoked()],
    calls: ['listed', 'identity', 'directory', 'rejoin', 'identity', 'directory'] },
  { name: 'renewing the certificate says it was removed', identity: [revoked()],
    calls: ['listed', 'identity', 'rejoin', 'identity', 'directory'] },
  { name: 'the device list cannot be read', listed: null, calls: ['listed', 'identity', 'directory'] },
  { name: 'offline with a stored roster', directory: [offline()], calls: ['listed', 'identity', 'directory', 'local-roster'] },
])('turning Agent-Net on: $name', async ({ identity, directory, listed, calls }) => {
  const fake = enablePorts({ identity, directory, listed });
  await expect(prepareMobileAgentNetEnable(fake.value)).resolves.toBeUndefined();
  expect(fake.calls).toEqual(calls);
});

it('keeps the switch off with the reason when a removed phone cannot come back on Agent-Net', async () => {
  await i18n.changeLanguage('zh-CN');
  const oldRelay = enablePorts({ directory: [revoked()], rejoin: 'unavailable' });
  const failure = await prepareMobileAgentNetEnable(oldRelay.value).catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: 'AGENT_NET_REJOIN_UNAVAILABLE' });
  expect(i18n.t(mobileAgentNetEnableFailureKey(failure))).toBe(i18n.t('deviceLink.rejoin.agentNetUnavailable'));

  const relay = enablePorts({ directory: [revoked()], official: false, listed: false });
  await expect(prepareMobileAgentNetEnable(relay.value)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
  expect(relay.calls).toEqual(['identity', 'directory']);
});

it('rejoins Agent-Net from the switch through the banner’s handler, one attempt at a time', async () => {
  let finish!: () => void;
  const handler = vi.fn((_options?: { agentNet?: boolean }) =>
    new Promise<MobileDeviceRejoinResult>((resolve) => { finish = () => resolve({ agentNet: 'rejoined' }); }));
  const dispose = registerMobileDeviceRejoin(handler);
  try {
    const first = rejoinMobileDeviceForAgentNet();
    expect(handler).toHaveBeenCalledWith({ agentNet: true, reconnect: false });
    await expect(rejoinMobileDeviceForAgentNet()).rejects.toThrow('DEVICE_REJOIN_BUSY');
    finish();
    await expect(first).resolves.toEqual({ agentNet: 'rejoined' });
  } finally { dispose(); }
  await expect(rejoinMobileDeviceForAgentNet()).rejects.toThrow('DEVICE_REJOIN_UNAVAILABLE');
});

it('retries Agent-Net after a refusal: rejoins, then rebuilds the running connection only once Agent-Net took the phone back', async () => {
  const logged: unknown[][] = [];
  setMobileDebugSink((_level, _scope, args) => { logged.push(args); });
  const handler = vi.fn(async (_options?: { agentNet?: boolean; reconnect?: boolean }) => ({ agentNet: 'rejoined' as const }));
  const dispose = registerMobileDeviceRejoin(handler);
  try {
    await expect(retryMobileAgentNetAfterRefusal()).resolves.toEqual({ agentNet: 'rejoined' });
    expect(handler).toHaveBeenCalledExactlyOnceWith({ agentNet: true, reconnect: true });
    expect(logged).toContainEqual(['agent-net rejoin after refusal', { agentNet: 'rejoined' }]);
  } finally { dispose(); setMobileDebugSink(undefined); }

  for (const [name, refuse, rejoined] of [['rejoined', false, true], ['relay keeps refusing', true, false]] as const) {
    const restarts: boolean[] = [];
    const fake = ports({ restartConnection: (value) => { restarts.push(value); },
      ...(refuse ? { rejoinAgentNet: async () => { throw revocationKept(); } } : {}) });
    await rejoinRemovedMobileDevice(fake.value);
    expect(restarts, name).toEqual([rejoined]);
  }
});

it.each([
  { name: 'running on Device Link after a refusal, Agent-Net took it back', remove: false, reconnect: true, connections: 2 },
  { name: 'stopped by 4410 (the banner’s 「重新加入」)', remove: true, reconnect: false, connections: 2 },
  { name: 'running, switch being turned on', remove: false, reconnect: false, connections: 1 },
])('brings the main connection back after 「重新加入」: $name', async ({ remove, reconnect, connections }) => {
  const sockets: EventEmitter[] = [];
  const client = new DeviceLinkClient({
    getWsUrl: () => 'wss://relay.example.test', getToken: async () => 'unit-marker',
    getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    createWebSocket: () => {
      const socket: EventEmitter = Object.assign(new EventEmitter(), { bufferedAmount: 0, send() {},
        close: (code = 1000) => { socket.emit('close', code, ''); } });
      sockets.push(socket);
      return socket as never;
    },
  });
  try {
    client.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1), { interval: 1 });
    sockets[0].emit('open');
    sockets[0].emit('message', JSON.stringify({ v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1,
      deviceId: 'phone', userId: 'unit-owner', capabilities: [] } }));
    await vi.waitFor(() => expect(client.getStatus()).toBe('online'), { interval: 1 });
    if (remove) {
      sockets[0].emit('close', 4410, 'device removed');
      expect(client.getStatus()).toBe('stopped');
    }
    restartMobileConnectionAfterRejoin(client, reconnect);
    if (connections > 1) await vi.waitFor(() => expect(sockets).toHaveLength(connections), { interval: 1 });
    else { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)); expect(sockets).toHaveLength(1); expect(client.getStatus()).toBe('online'); }
  } finally { client.stop(); }
});
