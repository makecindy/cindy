import { afterEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { certificatePayload, delegationPayload, type Delegation, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { decodeUtf8, fromBase64Url, toBase64Url, utf8 } from '@cindy/agent-net/portable';
import { BACKGROUND_STOP_GRACE_MS } from '@/device-link/backgroundConnection';
import { mobileRelayAuthCrypto as crypto } from '@/device-link/relayAuthCrypto';
import { mobileAgentNetDiscovery } from '@/device-link/agentNetLan';
import { agentNetNative } from '../../modules/cindy-agent-net/src';
import { verifyMobileAgentNetDelegation } from '@/device-link/agentNetProtocol';
import type { MobileAgentNetEngine } from '@/device-link/agentNetNative';
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

const bridge = vi.hoisted(() => ({
  listener: undefined as ((event: any) => void) | undefined,
  startLan: vi.fn(async (_port: number, _txt: string) => 'unit-lan-handle'), updateLan: vi.fn(async () => undefined),
  stopLan: vi.fn(async () => undefined), withdrawLan: vi.fn(async () => undefined), remove: vi.fn(),
}));
const appState = vi.hoisted(() => ({
  current: 'active' as 'active' | 'inactive' | 'background' | 'unknown',
  listeners: new Set<(state: 'active' | 'inactive' | 'background' | 'unknown') => void>(),
  remove: vi.fn(),
}));
vi.mock('@/platform/appForegroundState', () => ({
  getEffectiveAppState: () => appState.current,
  subscribeAppForegroundState: (listener: (state: 'active' | 'inactive' | 'background' | 'unknown') => void) => {
    appState.listeners.add(listener);
    return { remove: () => { appState.listeners.delete(listener); appState.remove(); } };
  },
}));
function emitAppState(next: 'active' | 'inactive' | 'background' | 'unknown') {
  appState.current = next;
  for (const listener of [...appState.listeners]) listener(next);
}
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: {
  startLan: bridge.startLan, updateLan: bridge.updateLan, stopLan: bridge.stopLan, withdrawLan: bridge.withdrawLan,
  addListener: (_event: string, listener: (event: any) => void) => { bridge.listener = listener; return { remove: bridge.remove }; },
} }));
const close: (() => void)[] = [];
afterEach(() => {
  close.splice(0).forEach(off => off());
  vi.useRealTimers();
  vi.resetAllMocks();
  bridge.listener = undefined;
  appState.current = 'active';
  appState.listeners.clear();
});
const seed = new Uint8Array(32).fill(17), root = new Uint8Array(32).fill(18);
const signingKey = toBase64Url(crypto.ed25519PublicKey(seed));
const plain = { v: 2 as const, networkId: 'unit-native-lan', subject: 'unit-member', deviceId: 'remote', signingKey,
  transportKey: toBase64Url(new Uint8Array(32).fill(19)), role: 'member' as const, issuedAt: Date.now() - 1000,
  expiresAt: Date.now() + 86_400_000, serial: 'unit-certificate' };
const certificate: DeviceCertificate = { ...plain, signature: toBase64Url(crypto.ed25519Sign(root, utf8(certificatePayload(plain)))) };
it('verifies the host delegation and rejects changed membership, expiry and an unrelated root', () => {
  const unsigned: Omit<Delegation, 'signature'> = { v: 2, id: 'unit-grant', kind: 'shared-task',
    networkId: plain.networkId, hostDeviceId: plain.deviceId, resourceId: 'unit-task', guestDeviceId: 'unit-guest',
    guestSigningKey: toBase64Url(crypto.ed25519PublicKey(new Uint8Array(32).fill(21))),
    guestTransportKey: toBase64Url(new Uint8Array(32).fill(22)), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
    issuerCertificate: certificate, scope: { memberId: 'unit-member', guestSubject: 'global:unit-guest', memberVersion: 1 } };
  const grant = { ...unsigned, signature: toBase64Url(crypto.ed25519Sign(seed, utf8(delegationPayload(unsigned)))) };
  const trusted = toBase64Url(crypto.ed25519PublicKey(root));
  expect(verifyMobileAgentNetDelegation(trusted, grant)).toBe(true);
  expect(verifyMobileAgentNetDelegation(trusted, { ...grant, scope: { ...grant.scope!, memberVersion: 2 } })).toBe(false);
  expect(verifyMobileAgentNetDelegation(trusted, grant, grant.expiresAt)).toBe(false);
  expect(verifyMobileAgentNetDelegation(plain.signingKey, grant)).toBe(false);
});
function start(guard = () => undefined, random = async () => 'A'.repeat(43), paired = true) {
  const peers = new Map<string, 'offline' | 'online' | 'direct'>(paired ? [['remote', 'offline']] : []);
  const onCandidate = vi.fn();
  const sign = vi.fn(async (text: string) => toBase64Url(crypto.ed25519Sign(seed, utf8(text))));
  const signer = { identity: { deviceId: 'local', signingKey, transportKey: toBase64Url(new Uint8Array(32).fill(20)) },
    random, sign } as unknown as MobileAgentNetEngine;
  const discovery = mobileAgentNetDiscovery({ networkId: plain.networkId, port: 3333, peers: () => new Map(peers),
    certificateFor: device => device === 'remote' && peers.has(device) ? certificate : undefined, onCandidate }, signer, guard);
  close.push(discovery.close); discovery.start(); return { discovery, onCandidate, sign, peers };
}
function event(patch: object = {}) {
  const b = { v: 2, network: plain.networkId, device: 'remote', key: plain.transportKey, port: 4444,
    at: Date.now(), nonce: 'B'.repeat(16), ...patch };
  const payload = JSON.stringify(['cindy-agent-net-lan/2', b.network, b.device, b.key, b.port, b.at, b.nonce]);
  const raw = toBase64Url(utf8(JSON.stringify({ ...b, signature: toBase64Url(crypto.ed25519Sign(seed, utf8(payload))) })));
  const txt: Record<string, string> = {};
  for (let i = 0; i * 200 < raw.length; i++) txt['b' + i] = raw.slice(i * 200, (i + 1) * 200);
  return { id: 'unit-lan-handle', port: 4444, addresses: ['198.51.100.1', '192.168.20.3'], txt };
}
it('accepts a signed paired device once and rejects unknown, expired and wrong-key beacons', async () => {
  const fixture = start();
  await vi.waitFor(() => expect(bridge.startLan).toHaveBeenCalled(), { interval: 1, timeout: 80 });
  await Promise.resolve();
  for (const patch of [{ device: 'unknown' }, { at: Date.now() - 16_000 }, { key: 'A'.repeat(43) }]) bridge.listener!(event(patch));
  expect(fixture.onCandidate).not.toHaveBeenCalled();
  bridge.listener!(event()); bridge.listener!(event());
  expect(fixture.onCandidate).toHaveBeenCalledTimes(1);
  expect(fixture.onCandidate).toHaveBeenCalledWith('remote', { address: '192.168.20.3', port: 4444 });
});
it.each(['closed', 'owner-changed'] as const)('stops a native handle which finishes starting after %s', async reason => {
  let finish!: (id: string) => void, current = true;
  bridge.startLan.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const fixture = start(() => { if (!current) throw new Error('OWNER_CHANGED'); });
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 1, timeout: 80 });
  if (reason === 'closed') fixture.discovery.close(); else current = false;
  finish('late-native-handle');
  await vi.waitFor(() => expect(bridge.stopLan).toHaveBeenCalledWith('late-native-handle'), { interval: 1, timeout: 80 });
});
it('withdraws each short advertisement while browsing, signs fresh retries and pauses all work in background', async () => {
  vi.useFakeTimers();
  let seq = 0;
  bridge.startLan.mockImplementation(async () => `lan-handle-${++seq}`);
  const fixture = start();
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(1);
  expect(fixture.sign).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(fixture.sign).toHaveBeenCalledTimes(1);
  expect(bridge.updateLan).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(bridge.withdrawLan).toHaveBeenCalledWith('lan-handle-1');
  expect(bridge.stopLan).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(7_000);
  expect(fixture.sign).toHaveBeenCalledTimes(2);
  expect(bridge.updateLan).toHaveBeenCalledTimes(1);
  expect(bridge.updateLan).toHaveBeenLastCalledWith('lan-handle-1', expect.any(String));

  emitAppState('background');
  expect(bridge.stopLan).toHaveBeenCalledTimes(1);
  expect(bridge.stopLan).toHaveBeenCalledWith('lan-handle-1');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fixture.sign).toHaveBeenCalledTimes(2);
  expect(bridge.updateLan).toHaveBeenCalledTimes(1);

  emitAppState('active');
  emitAppState('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(2);
  expect(fixture.sign).toHaveBeenCalledTimes(3);

  await vi.advanceTimersByTimeAsync(15_000);
  expect(fixture.sign).toHaveBeenCalledTimes(4);
  expect(bridge.updateLan).toHaveBeenCalledTimes(2);
  expect(bridge.updateLan).toHaveBeenLastCalledWith('lan-handle-2', expect.any(String));

  emitAppState('inactive');
  expect(bridge.stopLan).toHaveBeenCalledTimes(2);
  expect(bridge.stopLan).toHaveBeenLastCalledWith('lan-handle-2');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fixture.sign).toHaveBeenCalledTimes(4);

  fixture.discovery.close();
  expect(appState.remove).toHaveBeenCalledTimes(1);
  expect(appState.listeners.size).toBe(0);
  emitAppState('active');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(bridge.startLan).toHaveBeenCalledTimes(2);
  expect(fixture.sign).toHaveBeenCalledTimes(4);
});
it('stays silent alone and on direct paths, wakes on pairing, network changes and direct loss', async () => {
  vi.useFakeTimers();
  const { peers, discovery, sign } = start(undefined, undefined, false);
  discovery.networkChanged!();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(sign).not.toHaveBeenCalled();
  peers.set('remote', 'offline');
  discovery.syncPeers!();
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(1);
  peers.set('remote', 'direct');
  discovery.syncPeers!();
  expect(bridge.withdrawLan).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(sign).toHaveBeenCalledTimes(1);
  discovery.networkChanged!();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sign).toHaveBeenCalledTimes(2);
  peers.set('remote', 'online');
  discovery.syncPeers!();
  await vi.advanceTimersByTimeAsync(0);
  expect(sign).toHaveBeenCalledTimes(3);
  peers.clear();
  discovery.syncPeers!();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(bridge.updateLan).toHaveBeenCalledTimes(2);
  expect(bridge.stopLan).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  peers.set('remote', 'offline');
  discovery.syncPeers!();
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(2);
});
it.each([true, false])('continues browsing after a window and rate limits legacy replies with native withdrawal %s', async supported => {
  vi.useFakeTimers();
  if (!supported) agentNetNative!.withdrawLan = undefined;
  try {
    const { onCandidate, sign } = start();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(bridge.withdrawLan).toHaveBeenCalledTimes(supported ? 1 : 0);
    bridge.listener!(event({ at: Date.now() - 16_000 }));
    bridge.listener!(event({ device: 'stranger' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(sign).toHaveBeenCalledTimes(1);
    bridge.listener!(event());
    bridge.listener!(event());
    bridge.listener!(event({ nonce: 'C'.repeat(16) }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onCandidate).toHaveBeenCalledTimes(2);
    expect(bridge.updateLan).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(JSON.parse(sign.mock.calls[1][0])[5]).toBe(Date.now());
  } finally { agentNetNative!.withdrawLan = bridge.withdrawLan; }
});
it('does not spend reply cooldown while the phone is already advertising', async () => {
  vi.useFakeTimers();
  const { onCandidate } = start();
  await vi.advanceTimersByTimeAsync(7_900);
  bridge.listener!(event());
  await vi.advanceTimersByTimeAsync(500);
  expect(bridge.updateLan).not.toHaveBeenCalled();
  bridge.listener!(event({ nonce: 'D'.repeat(16) }));
  await vi.advanceTimersByTimeAsync(0);
  expect(onCandidate).toHaveBeenCalledTimes(2);
  expect(bridge.updateLan).toHaveBeenCalledTimes(1);
});
it('keeps the reply available if the native update was not submitted', async () => {
  vi.useFakeTimers();
  start();
  await vi.advanceTimersByTimeAsync(9_000);
  agentNetNative!.updateLan = undefined;
  try {
    bridge.listener!(event());
    await vi.advanceTimersByTimeAsync(9_000);
    expect(bridge.updateLan).not.toHaveBeenCalled();
  } finally { agentNetNative!.updateLan = bridge.updateLan; }
  bridge.listener!(event({ nonce: 'E'.repeat(16) }));
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.updateLan).toHaveBeenCalledTimes(1);
});
it('uses the rebound port once when the network changes and discards pending work in background', async () => {
  vi.useFakeTimers();
  const { discovery, sign } = start();
  await vi.advanceTimersByTimeAsync(9_000);
  discovery.networkChanged!();
  await vi.advanceTimersByTimeAsync(100);
  discovery.updatePort!(42000);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(sign.mock.calls.map(([text]) => JSON.parse(text)[4])).toEqual([3333, 42000]);
  discovery.networkChanged!();
  emitAppState('background');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sign).toHaveBeenCalledTimes(2);
});
it('does not publish a late signature after the last peer is revoked', async () => {
  vi.useFakeTimers();
  const { discovery, peers, sign } = start();
  let finish!: (signature: string) => void;
  sign.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(0);
  peers.clear();
  discovery.syncPeers!();
  finish('late');
  await vi.advanceTimersByTimeAsync(300_000);
  expect(bridge.startLan).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it('defers LAN start until active when started in background', async () => {
  vi.useFakeTimers();
  appState.current = 'background';
  bridge.startLan.mockResolvedValue('fg-handle');
  const fixture = start();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(bridge.startLan).not.toHaveBeenCalled();
  expect(fixture.sign).not.toHaveBeenCalled();

  emitAppState('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(1);
  expect(fixture.sign).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(15_000);
  expect(fixture.sign).toHaveBeenCalledTimes(2);
  expect(bridge.updateLan).toHaveBeenCalledTimes(1);
  fixture.discovery.close();
  expect(appState.remove).toHaveBeenCalledTimes(1);
});
it('stops an in-flight startLan handle if backgrounded before it resolves and ignores stale refresh signing', async () => {
  vi.useFakeTimers();
  let finishFirst!: (id: string) => void;
  bridge.startLan
    .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
    .mockResolvedValueOnce('second-handle');
  const fixture = start();
  await vi.advanceTimersByTimeAsync(0);
  expect(finishFirst).toBeTypeOf('function');

  emitAppState('background');
  finishFirst('stale-bg-handle');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(bridge.stopLan).toHaveBeenCalledWith('stale-bg-handle');
  expect(bridge.updateLan).not.toHaveBeenCalled();

  let finishSign!: (sig: string) => void;
  fixture.sign.mockImplementationOnce(async text => toBase64Url(crypto.ed25519Sign(seed, utf8(text))));
  fixture.sign.mockImplementationOnce(() => new Promise(resolve => { finishSign = resolve; }));
  emitAppState('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(15_000);
  expect(finishSign).toBeTypeOf('function');
  emitAppState('background');
  finishSign('late-signature');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(bridge.updateLan).not.toHaveBeenCalled();
  expect(bridge.stopLan).toHaveBeenCalledWith('second-handle');

  emitAppState('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(bridge.updateLan).toHaveBeenCalledTimes(1);
});
it('stops Android discovery immediately and coalesces rapid returns without a background timer', async () => {
  vi.useFakeTimers();
  const { discovery, sign } = start();
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 3; i++) {
    emitAppState('background');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    emitAppState('active');
    await vi.advanceTimersByTimeAsync(200);
  }
  expect(sign).toHaveBeenCalledTimes(1);
  expect(bridge.stopLan).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(BACKGROUND_STOP_GRACE_MS - 1200);
  expect(bridge.startLan).toHaveBeenCalledTimes(2);
  emitAppState('background');
  emitAppState('active');
  discovery.close();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sign).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
it('advertises the latest bound port in both the service and signed record across pause and rebind', async () => {
  vi.useFakeTimers();
  const { discovery, sign } = start();
  await vi.advanceTimersByTimeAsync(0);
  emitAppState('background');
  discovery.updatePort!(4100);
  discovery.updatePort!(4200);
  await vi.advanceTimersByTimeAsync(5000);
  expect(sign).toHaveBeenCalledTimes(1);
  emitAppState('active');
  await vi.advanceTimersByTimeAsync(0);
  discovery.updatePort!(4200);
  discovery.updatePort!(0);
  expect(bridge.stopLan).toHaveBeenCalledTimes(1);
  discovery.updatePort!(4300);
  await vi.advanceTimersByTimeAsync(BACKGROUND_STOP_GRACE_MS);
  expect(bridge.startLan.mock.calls.map(([port, raw]) => {
    const record = JSON.parse(decodeUtf8(fromBase64Url(Object.values(JSON.parse(raw)).join(''))));
    return [port, record.port];
  })).toEqual([[3333, 3333], [4200, 4200], [4300, 4300]]);
  expect(sign.mock.calls.map(([text]) => JSON.parse(text)[4])).toEqual([3333, 4200, 4300]);
});
it('retries a failed native start on the next activation without retrying while idle', async () => {
  vi.useFakeTimers();
  bridge.startLan.mockRejectedValueOnce(new Error('unavailable'));
  start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(bridge.startLan).toHaveBeenCalledTimes(1);
  emitAppState('background');
  emitAppState('active');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(bridge.updateLan).toHaveBeenCalledWith('unit-lan-handle', expect.any(String));
});
it.each(['event', 'snapshot'])('cancels pending signing on background %s and can resume', async source => {
  vi.useFakeTimers();
  let finish!: (nonce: string) => void;
  const random = vi.fn(async () => 'B'.repeat(43))
    .mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  const { sign } = start(undefined, random);
  if (source === 'event') emitAppState('background');
  else appState.current = 'background';
  finish('A'.repeat(43));
  await vi.advanceTimersByTimeAsync(0);
  expect(sign).not.toHaveBeenCalled();
  emitAppState('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.startLan).toHaveBeenCalledTimes(1);
});
