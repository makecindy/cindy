// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    isAuthenticated: true,
    deviceId: 'self',
    dataOwnerId: 'test-owner',
  }),
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  getDeviceCapabilitiesGeneration: () => 0,
  getInterestedDeviceCapabilityTargets: () => [],
  prefetchDeviceCapabilities: vi.fn(),
  evictDeviceCapabilities: vi.fn(),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  getInterestedDeviceProviderTargets: () => [],
  prefetchDeviceProviders: vi.fn(),
  evictDeviceProviders: vi.fn(() => 1),
  isDeviceProvidersGenerationCurrent: vi.fn(() => true),
}));
vi.mock('@/hooks/useGitSafetySettings', () => ({
  prefetchDeviceGitSafetySettings: vi.fn(),
  evictDeviceGitSafetySettings: vi.fn(),
}));
vi.mock('@/features/device-link/mirrorCacheClient', () => ({
  cancelSessionListPersist: vi.fn(),
  clearCachedDevice: vi.fn(),
  clearMirrorCacheAccountState: vi.fn(),
  readCachedSessionList: vi.fn(async () => []),
  scheduleSessionListPersist: vi.fn(),
  sessionListOwnerTokensReady: () => true,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { remoteProjectsStore, requestRemoteSessionStatus } from '@/features/device-link/remoteProjectsStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const SESSIONS_LIST = 'local-db:sessions:list';
const PROJECT_ALIASES = 'sidebar-settings:get-project-aliases';
const SUBSCRIBE = 'subscribe';
const FIVE_MINUTES = 5 * 60_000;
const UNTRUSTED = '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Untrusted transport mode';
const ENCRYPTED_ONLY = '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required';
const OLD_PEER = '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely';

const peers = ['old', 'healthy'].map((deviceId): DeviceLinkDeviceView => ({
  deviceId,
  name: deviceId,
  platform: 'darwin',
  appVersion: null,
  lastSeenAt: null,
  online: true,
  remoteControlEnabled: true,
  busy: false,
  controlEnabled: true,
  isSelf: false,
}));
type Listener = (event: any) => void;
let listeners: Record<string, Listener>;
const rejections = new Map<string, string>();
const pendingLists = new Map<string, Array<{ reject: (error: Error) => void }>>();
const holdLists = new Set<string>();
const subscribe = vi.fn();
const invoke = vi.fn();
const getState = vi.fn();

const rejectWith = (peer: string, channel: string, message: string) => {
  rejections.set(`${peer}\0${channel}`, message);
};
const rejectionFor = (peer: string, channel: string) => rejections.get(`${peer}\0${channel}`);
const traffic = (peer: string) => ({
  [SESSIONS_LIST]: invoke.mock.calls.filter(([p, c]) => p === peer && c === SESSIONS_LIST).length,
  [SUBSCRIBE]: subscribe.mock.calls.filter(([p]) => p === peer).length,
  [PROJECT_ALIASES]: invoke.mock.calls.filter(([p, c]) => p === peer && c === PROJECT_ALIASES).length,
});
const connected = () => remoteProjectsStore.getDeviceIds();
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function rejectHeldLists(peer: string, message: string) {
  const held = pendingLists.get(peer) ?? [];
  pendingLists.delete(peer);
  for (const pending of held) pending.reject(new Error(message));
}

beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('test-owner', 1);
  listeners = {};
  rejections.clear();
  pendingLists.clear();
  holdLists.clear();
  subscribe.mockReset().mockImplementation(async (peer: string) => {
    const message = rejectionFor(peer, SUBSCRIBE);
    if (message) throw new Error(message);
    return {};
  });
  invoke.mockReset().mockImplementation(async (peer: string, channel: string) => {
    if (channel === SESSIONS_LIST && holdLists.has(peer)) {
      return new Promise((_resolve, reject) => {
        pendingLists.set(peer, [...(pendingLists.get(peer) ?? []), { reject }]);
      });
    }
    const message = rejectionFor(peer, channel);
    if (message) throw new Error(message);
    return channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [];
  });
  getState.mockReset().mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: [] });
  const events = Object.fromEntries(
    [
      'onResponsivenessChanged',
      'onUntrustedTransportChanged',
      'onPresenceChanged',
      'onRemotePush',
      'onStatusChanged',
      'onAccessRevoked',
      'onControlTargetChanged',
      'onPeerLinkReset',
      'onPeerLinkReopened',
      'onDeviceDirectoryInvalidated',
    ].map((name) => [
      name,
      (listener: Listener) => {
        listeners[name] = listener;
        return () => {};
      },
    ]),
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink: {
        ...events,
        subscribe,
        invoke,
        getState,
        unsubscribe: vi.fn(async () => {}),
        listDevices: vi.fn(async () => ({ devices: peers })),
      },
    },
  });
});
afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

describe('untrusted transport pauses background session sync', () => {
  it.each(['trust', 'control'])('waits for both local control and trust when %s returns first', async (first) => {
    const settings = Promise.withResolvers<object>();
    getState.mockReturnValueOnce(settings.promise);
    renderHook(() => useDeviceLinkRemoteProjects());
    act(() => listeners.onPresenceChanged({ ...peers[0], deviceName: 'old' }));
    await settle();
    expect(traffic('old')[SUBSCRIBE]).toBe(0);
    settings.resolve({ linkStatus: 'online', disabledControlDeviceIds: ['old'], untrustedTransportDeviceIds: ['old'] });
    await settle();

    const trust = () => listeners.onUntrustedTransportChanged({ deviceId: 'old', untrusted: false });
    const enable = () => listeners.onControlTargetChanged({ deviceId: 'old', enabled: true, disabledControlDeviceIds: [] });
    act(first === 'trust' ? trust : enable);
    await advance(FIVE_MINUTES);
    expect(traffic('old')).toEqual({ [SESSIONS_LIST]: 0, [SUBSCRIBE]: 0, [PROJECT_ALIASES]: 0 });
    expect(connected()).toEqual(['healthy']);

    act(first === 'trust' ? enable : trust);
    await settle();
    expect(traffic('old')[SUBSCRIBE]).toBe(1);
    expect(connected()).toContain('old');
  });

  it('sends nothing to a peer reported untrusted at startup, and syncs once trust returns', async () => {
    getState.mockResolvedValue({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      untrustedTransportDeviceIds: ['old'],
    });
    for (const channel of [SESSIONS_LIST, PROJECT_ALIASES, SUBSCRIBE]) rejectWith('old', channel, UNTRUSTED);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    await advance(FIVE_MINUTES);

    expect(traffic('old')).toEqual({ [SESSIONS_LIST]: 0, [SUBSCRIBE]: 0, [PROJECT_ALIASES]: 0 });
    expect(connected()).toEqual(['healthy']);

    rejections.clear();
    act(() => listeners.onUntrustedTransportChanged({ deviceId: 'old', untrusted: false }));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    expect(traffic('old')[SESSIONS_LIST]).toBeGreaterThan(0);
  });

  it('stops the archived retry chain, periodic reconcile and recovery pass once a connected peer turns untrusted', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    for (const channel of [SESSIONS_LIST, PROJECT_ALIASES, SUBSCRIBE]) rejectWith('old', channel, UNTRUSTED);
    act(() => listeners.onUntrustedTransportChanged({ deviceId: 'old', untrusted: true }));
    act(() => requestRemoteSessionStatus('old', 'archived'));
    const before = traffic('old');
    const healthyBefore = traffic('healthy')[SESSIONS_LIST];
    await advance(FIVE_MINUTES);

    expect(traffic('old')).toEqual(before);
    expect(traffic('healthy')[SESSIONS_LIST]).toBeGreaterThan(healthyBefore);

    rejections.clear();
    act(() => listeners.onUntrustedTransportChanged({ deviceId: 'old', untrusted: false }));
    await settle();
    await advance(1_000);
    expect(traffic('old')[SESSIONS_LIST]).toBeGreaterThan(before[SESSIONS_LIST]);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
  });
});

describe('permanent rejection of the core session list', () => {
  it('tries at most once per pause window and resumes at once on genuine recovery', async () => {
    rejectWith('old', SESSIONS_LIST, ENCRYPTED_ONLY);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const first = traffic('old');
    expect(first[SESSIONS_LIST]).toBe(1);

    await advance(FIVE_MINUTES);
    expect(traffic('old')).toEqual(first);
    expect(connected()).toEqual(['healthy']);

    await advance(FIVE_MINUTES + 15_000);
    expect(traffic('old')[SESSIONS_LIST]).toBe(2);

    rejections.clear();
    act(() => listeners.onResponsivenessChanged({ deviceId: 'old', unresponsive: false, recovered: true }));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });

  it('keeps recovering a disconnected peer when the breaker closes without a recovery claim', async () => {
    rejectWith('old', SESSIONS_LIST, '[DEVICE_LINK_TIMEOUT] slow peer');
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    act(() => listeners.onResponsivenessChanged({ deviceId: 'old', unresponsive: true }));
    await advance(FIVE_MINUTES);
    rejections.clear();
    act(() => listeners.onResponsivenessChanged({ deviceId: 'old', unresponsive: false, recovered: false }));
    await advance(130_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });
});

describe('old peers that only lack optional channels', () => {
  it('keep listing sessions when subscribe and project aliases are not allowed', async () => {
    rejectWith('old', SUBSCRIBE, OLD_PEER);
    rejectWith('old', PROJECT_ALIASES, OLD_PEER);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    const before = traffic('old');
    const healthyBefore = traffic('healthy');

    await advance(FIVE_MINUTES);
    const oldReads = traffic('old')[SESSIONS_LIST] - before[SESSIONS_LIST];
    expect(oldReads).toBeGreaterThan(0);
    expect(oldReads).toBe(traffic('healthy')[SESSIONS_LIST] - healthyBefore[SESSIONS_LIST]);
    expect(traffic('old')[SUBSCRIBE]).toBe(1);

    act(() => requestRemoteSessionStatus('old', 'archived'));
    await advance(1_000);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });
});

describe('late rejections from an earlier identity', () => {
  it('cannot pause sync after trust has been re-established', async () => {
    holdLists.add('old');
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(pendingLists.get('old')).toHaveLength(1);

    holdLists.delete('old');
    act(() => listeners.onResponsivenessChanged({ deviceId: 'old', unresponsive: false, recovered: true }));
    rejectHeldLists('old', UNTRUSTED);
    await settle();
    await advance(1_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });

  it('cannot pause sync for a reconnected link', async () => {
    holdLists.add('old');
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(pendingLists.get('old')).toHaveLength(1);

    holdLists.delete('old');
    act(() => listeners.onStatusChanged({ status: 'connecting', directDataDeviceIds: [] }));
    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    rejectHeldLists('old', UNTRUSTED);
    await settle();
    await advance(1_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });

  it('cannot pause sync for the next account', async () => {
    holdLists.add('old');
    const first = renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(pendingLists.get('old')).toHaveLength(1);
    first.unmount();

    holdLists.delete('old');
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    rejectHeldLists('old', UNTRUSTED);
    await settle();

    await advance(2 * 60_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });
});
