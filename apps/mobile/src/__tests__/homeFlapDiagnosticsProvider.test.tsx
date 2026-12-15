// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvokePayload, InvokeResultPayload, LinkAcceptPayload, PresenceSnapshot } from '@cindy/device-link';
import { DeviceLinkProvider, useDeviceLink, type DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import { homeFlapDiagnostics } from '@/device-link/homeFlapDiagnostics';

const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  accountGeneration: 0,
  user: { id: 'test-account' },
  getAccessToken: vi.fn(async () => 'test-token'),
  apiFetch: vi.fn(async (): Promise<unknown> => ({ devices: [] })),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('expo-network', () => ({ getNetworkStateAsync: vi.fn(async () => ({ isConnected: true })), addNetworkStateListener: () => ({ remove() {} }) }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null), setItemAsync: vi.fn(async () => {}), deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}),
  getAllKeys: vi.fn(async () => []), multiRemove: vi.fn(async () => {}),
} }));
vi.mock('@/device-link/DirectLinkTransport', () => ({ DirectLinkTransport: () => null }));
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: null }));
vi.mock('@/notifications/nativeNotifications', () => ({ default: {} }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: async () => undefined }));
vi.mock('expo-updates', () => ({ updateId: null, runtimeVersion: null, isEmbeddedLaunch: true }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@/device-link/rnWebSocket', () => ({ createRnWebSocket: vi.fn() }));
const debug = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugEnabled: () => true, mobileDebugLog: debug.log }));
vi.mock('@/debug/visualMock', () => ({ prepareVisualMockDeviceLinkContext: vi.fn() }));

const transport = vi.hoisted(() => {
  type PresenceListener = (snap: PresenceSnapshot) => void;
  type PathListener = (change: { deviceId: string; path: string }) => void;
  class Client {
    invoke = vi.fn(async (_device: string, _request: InvokePayload): Promise<InvokeResultPayload> => ({ ok: true, result: [] }));
    openLink = vi.fn(async (): Promise<LinkAcceptPayload> => ({ appVersion: 'test', allowlistHash: 'test' }));
    retainedDirect = new Set<string>();
    presence: PresenceListener = () => {};
    path: PathListener = () => {};
    noteRemoteControlEnabled = vi.fn();
    noteRemoteControlDisabled = vi.fn();
    start = vi.fn();
    stop = vi.fn();
    connectNow = vi.fn();
    notifyNetworkChanged = vi.fn();
    getStatus = () => 'online';
    hasOnlineConnection = () => true;
    connectionFor() { return this; }
    hasServerCapability = () => false;
    isOutboundExplicitlyClosed = () => false;
    isLinkReady = () => true;
    needsLinkRecovery = () => false;
    hasPendingRequestsTo = () => false;
    onStatusChange = () => () => {};
    onPresenceChanged(listener: PresenceListener) { this.presence = listener; return () => {}; }
    onPeerTransportReset = () => () => {};
    onPeerPathChanged(listener: PathListener) { this.path = listener; return () => {}; }
    hasOfflineDirectPath = (deviceId: string) => this.retainedDirect.has(deviceId);
    peekOfflineDirectPath = (deviceId: string) => this.retainedDirect.has(deviceId);
    onConnectionIssue = () => () => {};
    onFrame = () => () => {};
    onReliableFrameBeforeLink = () => () => {};
    onSeparateCrossAccountStatus = () => () => {};
    onSeparateCrossAccountIssue = () => () => {};
    onScopedConnectionStatus = () => () => {};
    crossAccountConnection() { return this; }
    connectAllNow() {}
  }
  return { Client, clients: [] as Client[] };
});
vi.mock('@cindy/device-link', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cindy/device-link')>(),
  RoutedDeviceLinkClient: class extends transport.Client {
    constructor() { super(); transport.clients.push(this); }
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const RELAY_DEVICE = 'aaaaaaaa-relay-device';
const DIRECTORY_DEVICE = 'bbbbbbbb-directory-device';
const RETAINED_DEVICE = 'cccccccc-retained-device';
const DEVICE_NAME = 'Private Computer Name';

let root: Root;
let context: DeviceLinkContextValue;
function Probe() {
  context = useDeviceLink();
  return null;
}

function snapshot(deviceId: string, online: boolean, remoteControlEnabled = true): PresenceSnapshot {
  return { deviceId, online, remoteControlEnabled, deviceName: DEVICE_NAME, platform: 'win32', appVersion: '1.0.0', busy: false, lastSeenAt: 1 };
}

function records(message: string): Record<string, unknown>[] {
  return debug.log.mock.calls
    .filter(([, , text]) => text === message)
    .map(([, , , payload]) => payload as Record<string, unknown>);
}

async function push(snap: PresenceSnapshot) {
  await act(async () => transport.clients[0].presence(snap));
}

async function passOfflineGrace() {
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
}

beforeEach(async () => {
  auth.accountGeneration += 1;
  auth.apiFetch.mockImplementation(async () => ({ devices: [] }));
  transport.clients.length = 0;
  homeFlapDiagnostics.reset();
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(DeviceLinkProvider, null, createElement(Probe))));
  debug.log.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
});

describe('home flap diagnostics on the real device-link provider', () => {
  it('records a relay presence push and the offline mark that follows the grace period', async () => {
    await push(snapshot(RELAY_DEVICE, true));
    await push(snapshot(RELAY_DEVICE, false));

    expect(records('presence verdict')).toEqual([
      expect.objectContaining({ d: 'aaaaaaaa', source: 'relay-push', change: 'unknown->available' }),
      expect.objectContaining({ d: 'aaaaaaaa', source: 'relay-push', change: 'available->unavailable', verdict: 'offline' }),
    ]);
    expect(records('device group marked offline')).toEqual([]);

    await passOfflineGrace();

    expect(records('device group marked offline')).toEqual([
      expect.objectContaining({ d: 'aaaaaaaa', reason: 'offline-grace-expired', cause: 'relay-push' }),
    ]);
    expect(records('device group wiped')).toEqual([]);
  });

  it('names the directory field that switched remote control off and wiped the group', async () => {
    await push(snapshot(DIRECTORY_DEVICE, true));
    auth.apiFetch.mockImplementation(async () => ({ devices: [{
      deviceId: DIRECTORY_DEVICE, name: DEVICE_NAME, platform: 'win32', app: 'cindy', appVersion: '1.0.0',
      online: true, remoteControlEnabled: false, isSelf: false, lastSeenAt: new Date(1).toISOString(),
    }] }));

    await act(async () => { await context.readDeviceList({ fresh: true }); });

    expect(records('device directory merged')).toContainEqual({ devices: ['bbbbbbbb dir=10 directory=10'] });
    expect(records('presence verdict')).toContainEqual(expect.objectContaining({
      d: 'bbbbbbbb', source: 'device-directory', change: 'available->unavailable', controlOff: true, verdict: 'disabled',
    }));
    expect(records('device group wiped')).toEqual([
      expect.objectContaining({ d: 'bbbbbbbb', reason: 'control-off:device-directory', cause: 'device-directory' }),
    ]);
  });

  it('marks the offline verdict a retained direct peer reports for itself after its direct path closes', async () => {
    const client = transport.clients[0];
    client.retainedDirect.add(RETAINED_DEVICE);
    await push(snapshot(RETAINED_DEVICE, false));
    expect(records('presence verdict')).toContainEqual(expect.objectContaining({
      d: 'cccccccc', source: 'relay-push', change: 'unknown->available', retainedDirect: 'false->true',
    }));

    client.retainedDirect.delete(RETAINED_DEVICE);
    await act(async () => client.path({ deviceId: RETAINED_DEVICE, path: 'relay' }));

    expect(records('peer path changed')).toContainEqual({ d: 'cccccccc', path: 'relay', action: 'synthetic-offline', retainedOffline: true });
    expect(records('presence verdict')).toContainEqual(expect.objectContaining({
      d: 'cccccccc', source: 'direct-path-closed', change: 'available->unavailable',
      retainedDirect: 'true->false', retainedPeerSynthetic: true, verdict: 'offline',
    }));

    await passOfflineGrace();

    expect(records('device group marked offline')).toEqual([
      expect.objectContaining({ d: 'cccccccc', cause: 'direct-path-closed', retainedPeerSynthetic: true }),
    ]);
  });

  it('keeps device names and full device IDs out of every record', async () => {
    await push(snapshot(RELAY_DEVICE, true));
    await push(snapshot(RELAY_DEVICE, false));
    await passOfflineGrace();

    const written = JSON.stringify(debug.log.mock.calls);
    expect(written).not.toContain(DEVICE_NAME);
    expect(written).not.toContain(RELAY_DEVICE);
  });
});
