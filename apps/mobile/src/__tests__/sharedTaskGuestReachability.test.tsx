// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentNetSocket, type PeerChannel } from '@cindy/agent-net/portable';
import type { Delegation } from '@cindy/agent-net-protocol';
import { DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DeviceLinkClient, PROTOCOL_VERSION, sharedTaskHostPeer, type DeviceLinkClientOptions, type RoutedDeviceLinkClient } from '@cindy/device-link';

const guestLink = vi.hoisted(() => ({ connection: null as unknown }));
vi.mock('../device-link/agentNetSharing', async original => ({
  ...await original<typeof import('../device-link/agentNetSharing')>(),
  bindMobileAgentNetSharing: (client: RoutedDeviceLinkClient, options: DeviceLinkClientOptions) => {
    const connection = new DeviceLinkClient({ ...options, scopedPeersOnly: true, frameAuth: undefined, directRuntime: undefined,
      transportAllowed: () => true, getWsUrl: () => 'wss://relay.example.invalid', getToken: async () => 'guest',
      createWebSocket: () => openGuestSocket() });
    guestLink.connection = connection;
    return client.registerScopedConnection({ kind: 'shared-task', resourceId: 'task' }, connection);
  },
}));
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: null }));
vi.mock('../device-link/DirectLinkTransport', () => ({ DirectLinkTransport: () => null }));
vi.mock('../device-link/agentNetDefaultJoin', () => ({ joinMobileAgentNetByDefault: vi.fn(async () => undefined) }));
vi.mock('@/notifications/nativeNotifications', () => ({ default: {} }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: async () => undefined }));
vi.mock('@/notifications/backgroundWork', () => ({
  beginExpiringBackgroundWork: async () => ({ granted: false, budgetMs: 0, end: () => {} }),
  supportsExpiringBackgroundWork: () => false,
}));
const auth = vi.hoisted(() => ({
  isAuthenticated: true, deviceId: undefined as string | undefined, accountGeneration: 1, user: { id: 'guest-account' },
  getAccessToken: vi.fn(async () => 'test-token'), apiFetch: vi.fn(async () => ({ devices: [] })),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
const app = vi.hoisted(() => ({ state: 'active', change: (_next: string) => {} }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    get currentState() { return app.state; },
    addEventListener: (_event: string, listener: typeof app.change) => { app.change = listener; return { remove() {} }; },
  },
}));
vi.mock('expo-network', () => ({
  getNetworkStateAsync: async () => { throw new Error('native lookup unavailable'); }, addNetworkStateListener: () => ({ remove() {} }),
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null), setItemAsync: vi.fn(async () => {}), deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('expo-updates', () => ({ updateId: null, runtimeVersion: null, isEmbeddedLaunch: true }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}),
  getAllKeys: vi.fn(async () => []), multiRemove: vi.fn(async () => {}),
} }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
vi.mock('@/debug/visualMock', () => ({ prepareVisualMockDeviceLinkContext: vi.fn() }));
vi.mock('@/device-link/rnWebSocket', () => ({ createRnWebSocket: () => Object.assign(new EventEmitter(), { send() {}, close() {}, terminate() {} }) }));

import { setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { DeviceLinkProvider, useDeviceLink, type DeviceLinkContextValue } from '../device-link/DeviceLinkContext';
import { sharedTaskErrorKey } from '../device-link/sharedTaskCompatibility';
import { noteUserForegroundInteraction, resetAppForegroundStateForTests } from '../platform/appForegroundState';
import { resetDeviceResponsivenessTracking } from '../device-link/unresponsiveDevicesStore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const peer = sharedTaskHostPeer('task', 'm-host');
const net: { hostOnline: boolean; relayReachable: boolean; uplink: EventEmitter; requests: number[]; dials: Array<{ due: number; resolve(channel: PeerChannel): void; reject(error: Error): void }> } =
  { hostOnline: true, relayReachable: true, uplink: new EventEmitter(), requests: [], dials: [] };
let root: Root;
let context: DeviceLinkContextValue;

async function openGuestSocket(): Promise<AgentNetSocket> {
  const now = Date.now(), hour = 60 * 60_000;
  const certificate = { v: 2 as const, networkId: 'network', subject: 'owner', deviceId: 'm-host', signingKey: 'host-sign', transportKey: 'aG9zdA',
    role: 'owner' as const, issuedAt: now, expiresAt: now + 24 * hour, serial: 'host', signature: 'signed' };
  const delegation = { v: 2 as const, id: 'grant', kind: 'shared-task' as const, networkId: 'network', hostDeviceId: 'm-host', resourceId: 'task',
    guestDeviceId: 'a-phone', guestSigningKey: 'guest-sign', guestTransportKey: 'Z3Vlc3Q', issuedAt: now, expiresAt: now + hour,
    issuerCertificate: certificate, scope: { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 }, signature: 'signed' };
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.invalid', rootPublicKey: 'root', certificate, delegation,
      identity: { deviceId: 'a-phone', signingKey: 'guest-sign', transportKey: 'Z3Vlc3Q' },
      connect: async () => {
        if (!net.relayReachable) throw new Error('offline');
        const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, delegations: [delegation], devices: [] as object[],
          send() {}, presence() {}, onDatagram() {}, close() {} });
        Object.defineProperty(uplink, 'devices', { get: () => [{ certificate, name: 'Host', online: net.hostOnline, remoteControlEnabled: true, capabilities: [] }] });
        net.uplink = uplink;
        return uplink as never;
      },
    },
    userId: 'guest-account', scoped: true,
    bindings: {
      verifyCertificate: () => true, verifyDelegation: (_root, _value): _value is Delegation => true,
      createTransport: async () => ({ id: 'local', dial: {}, close: async () => undefined,
        connect: () => new Promise((resolve, reject) => { net.dials.push({ due: Date.now() + 3_000, resolve, reject }); }) }),
    },
  });
  const note = (text: string) => { if (['link-open', 'invoke'].includes(JSON.parse(text).kind)) net.requests.push(Date.now()); };
  const send = socket.send.bind(socket), sendGuarded = socket.sendGuarded.bind(socket);
  socket.send = (text, handoffOnClose) => { note(text); send(text, handoffOnClose); };
  socket.sendGuarded = (text, guard) => { note(text); sendGuarded(text, guard); };
  return socket;
}
const wait = async (ms: number) => {
  for (let passed = 0; passed < ms; passed += 500) {
    await act(async () => {
      for (const dial of net.dials.filter(({ due }) => due <= Date.now())) {
        net.dials.splice(net.dials.indexOf(dial), 1);
        dial.reject(new Error('NATIVE_CONNECT_TIMEOUT'));
      }
      await vi.advanceTimersByTimeAsync(500);
    });
  }
};
type Cause = 'the phone has no link' | 'the host does not answer' | 'the host is listed offline';
function apply(cause: Cause): void {
  if (cause === 'the phone has no link') { net.relayReachable = false; net.uplink.emit('close', 1006); }
  if (cause === 'the host is listed offline') { net.hostOnline = false; net.uplink.emit('directory'); }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  Object.assign(net, { hostOnline: true, relayReachable: true, requests: [], dials: [] });
  app.state = 'active';
  setMobileAuthOwner('guest-account');
  root = createRoot(document.createElement('div'));
  const Probe = () => { context = useDeviceLink(); return null; };
  await act(async () => root.render(createElement(DeviceLinkProvider, null, createElement(Probe))));
  for (let i = 0; i < 40 && (guestLink.connection as DeviceLinkClient | null)?.getStatus() !== 'online'; i++) await wait(500);
  expect((guestLink.connection as DeviceLinkClient).getStatus()).toBe('online');
});
afterEach(async () => {
  await act(async () => root.unmount());
  resetDeviceResponsivenessTracking();
  resetAppForegroundStateForTests();
  vi.useRealTimers();
});

it.each([
  ['the phone has no link', 'NOT_CONNECTED', 'sharedTask.connectionFailed', null],
  ['the host does not answer', 'NOT_CONNECTED', 'sharedTask.connectionFailed', null],
  ['the host is listed offline', 'DEVICE_OFFLINE', 'sharedTask.hostOffline', false],
] as const)('shows the shared task state that matches the cause when %s', async (cause, code, copy, availability) => {
  let error: unknown;
  await act(async () => { void context.openLink(peer).catch(reason => { error = reason; }); await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { apply(cause); });
  await wait(20_000);
  expect(error).toMatchObject({ code });
  expect(sharedTaskErrorKey(error)).toBe(copy);
  expect(context.getPresenceAvailability(peer)).toBe(availability);
});

it.each(['the phone has no link', 'the host does not answer'] as const)('stops showing the host as offline once %s', async cause => {
  const fail = async () => {
    let error: unknown;
    await act(async () => { void context.openLink(peer).catch(reason => { error = reason; }); await vi.advanceTimersByTimeAsync(0); });
    await wait(20_000);
    return error;
  };
  await act(async () => { apply('the host is listed offline'); });
  expect(await fail()).toMatchObject({ code: 'DEVICE_OFFLINE' });
  expect(context.getPresenceAvailability(peer)).toBe(false);
  await act(async () => { net.hostOnline = true; net.uplink.emit('directory'); apply(cause); });
  expect(await fail()).toMatchObject({ code: 'NOT_CONNECTED' });
  expect(context.getPresenceAvailability(peer)).toBe(null);
});

it('keeps showing a host that is listed offline as offline when the app moves to the background', async () => {
  const request = async () => {
    let error: unknown;
    await act(async () => { void context.openLink(peer).catch(reason => { error = reason; }); await vi.advanceTimersByTimeAsync(0); });
    await wait(20_000);
    return error;
  };
  await act(async () => { apply('the host is listed offline'); });
  expect(await request()).toMatchObject({ code: 'DEVICE_OFFLINE' });
  await act(async () => { app.state = 'background'; app.change('background'); });
  await wait(60_000);
  expect(await request()).toMatchObject({ code: 'NOT_CONNECTED' });
  expect(context.getPresenceAvailability(peer)).toBe(false);
});

it('stops showing the host as offline when the app is in use although the system still reports it in the background', async () => {
  const request = async () => {
    let error: unknown;
    await act(async () => { void context.openLink(peer).catch(reason => { error = reason; }); await vi.advanceTimersByTimeAsync(0); });
    await wait(20_000);
    return error;
  };
  await act(async () => { apply('the host is listed offline'); });
  expect(await request()).toMatchObject({ code: 'DEVICE_OFFLINE' });
  await act(async () => { app.state = 'background'; app.change('background'); });
  await wait(1_000);
  await act(async () => { expect(noteUserForegroundInteraction('touch')).toBe(true); });
  await act(async () => { net.hostOnline = true; net.uplink.emit('directory'); apply('the host does not answer'); });
  expect(await request()).toMatchObject({ code: 'NOT_CONNECTED' });
  expect(app.state).toBe('background');
  expect(context.getPresenceAvailability(peer)).toBe(null);
});

it.each(['the phone has no link', 'the host does not answer'] as const)('keeps retrying an open shared task at a bounded rate while %s', async cause => {
  await act(async () => { apply(cause); });
  await act(async () => { void context.openLink(peer).catch(() => undefined); void context.subscribe('screen', peer, ['session:task']).catch(() => undefined); });
  await wait(10_000);
  await act(async () => { app.state = 'background'; app.change('background'); });
  await wait(1_000);
  await act(async () => { app.state = 'active'; app.change('active'); });
  await wait(10 * 60_000);
  const settled = net.requests.filter(at => at >= Date.now() - 5 * 60_000);
  const gaps = settled.slice(1).map((at, index) => at - settled[index]!);
  expect(settled.length).toBeGreaterThanOrEqual(5);
  expect(settled.length).toBeLessThanOrEqual(10);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(30_000);
  expect(net.requests.length).toBeLessThanOrEqual(30);
});

it('shows the host as offline when it goes offline before confirming a message that was already written', async () => {
  const receive: Array<(bytes: Uint8Array) => void> = [], drops: Array<() => void> = [], written: string[] = [];
  const channel: PeerChannel = {
    remoteId: Buffer.from('aG9zdA', 'base64url').toString('hex'), path: () => 'relay', close() {},
    onData: handler => { receive.push(handler); }, onClose: handler => { drops.push(handler); },
    onStreamReset: handler => { drops.push(() => handler([])); },
    send(bytes) {
      const frame = JSON.parse(Buffer.from(bytes.subarray(4)).toString()) as { kind: string; id?: string };
      written.push(frame.kind);
      if (frame.kind !== 'link-open') return;
      const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, id: frame.id, dst: 'a-phone', kind: 'link-accept',
        sharedTask: { sharedTaskId: 'task', target: { role: 'guest', memberId: 'member' } },
        payload: { appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'host-stream' } }));
      const head = Buffer.alloc(4); head.writeUInt32BE(body.length);
      queueMicrotask(() => { for (const deliver of receive) deliver(Buffer.concat([head, body])); });
    },
  };
  let error: unknown;
  await act(async () => { void context.openLink(peer).catch(() => undefined); await vi.advanceTimersByTimeAsync(10); });
  await act(async () => { net.dials.splice(0).at(-1)!.resolve(channel); await vi.advanceTimersByTimeAsync(10); });
  await act(async () => {
    void context.invoke(peer, 'maker:input:enqueue', ['session', { clientId: 'one' }]).catch(reason => { error = reason; });
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(written).toContain('invoke');
  await act(async () => { for (const drop of drops) drop(); apply('the host is listed offline'); });
  await wait(60_000);
  expect(error).toMatchObject({ code: 'NOT_CONNECTED', inFlight: true });
  expect(context.getPresenceAvailability(peer)).toBe(false);
});
