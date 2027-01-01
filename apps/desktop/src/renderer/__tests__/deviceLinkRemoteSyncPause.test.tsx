// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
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

import { readAndSyncRemoteScheduleIndex } from '@/features/device-link/refreshRemoteSessions';
import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import { capturePeerUpstreamAttempt, noteAppReplyFailure, subscribeAppAnswered } from '@/features/device-link/remoteChannelBackoff';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { remoteProjectsStore, requestRemoteReseed, requestRemoteSessionActivityReplay, requestRemoteSessionStatus } from '@/features/device-link/remoteProjectsStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createRemoteReadBridge } from '../../preload/remoteReadBridge';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc';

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
      onWindowHiddenChange: (listener: Listener) => {
        listeners.hidden = listener;
        return () => { delete listeners.hidden; };
      },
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

const archivedReads = (peer = 'old') => invoke.mock.calls.filter(
  ([id, channel, args]) => id === peer && channel === SESSIONS_LIST && args[1] === 'archived',
).length;
const requestArchive = () => act(() => requestRemoteSessionStatus('old', 'archived'));

async function startArchive(role: 'main' | 'sidebar' = 'sidebar', failure = 'IPC_ERROR') {
  const hook = renderHook((active: boolean) => useDeviceLinkRemoteProjects(active, role), { initialProps: true });
  await settle();
  rejectWith('old', SESSIONS_LIST, failure);
  requestArchive();
  await advance(300);
  expect(archivedReads()).toBe(1);
  return hook;
}

describe('archived session retries follow the observing window', () => {
  it('parks a failed sidebar read for five minutes and catches up once on return', async () => {
    const { rerender } = await startArchive();
    rerender(false);
    const before = traffic('healthy');
    await advance(FIVE_MINUTES);
    expect(archivedReads() - 1).toBe(0);
    expect(traffic('healthy')).toEqual(before);
    expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(false);

    rejections.clear();
    rerender(true);
    rerender(false);
    rerender(true);
    await advance(1_000);
    expect(archivedReads()).toBe(2);
    expect(archivedReads('healthy')).toBe(0);
    expect(traffic('healthy')[SESSIONS_LIST]).toBeGreaterThan(before[SESSIONS_LIST]);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(2);
  });

  it('preserves five minutes of foreground backoff and healthy peer reconciliation', async () => {
    await startArchive();
    const before = traffic('healthy')[SESSIONS_LIST];
    await advance(FIVE_MINUTES);
    expect(archivedReads() - 1).toBe(12);
    expect(traffic('healthy')[SESSIONS_LIST] - before).toBe(4);
    expect(archivedReads('healthy')).toBe(0);
  });

  it('checks native hiding inside the debounce even when the document remains visible', async () => {
    await startArchive('main');
    await advance(2_100);
    expect(document.visibilityState).toBe('visible');
    act(() => listeners.hidden(true));
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(1);
    rejections.clear();
    act(() => listeners.hidden(false));
    await advance(300);
    expect(archivedReads()).toBe(2);
  });

  it('defers an in-flight failure until the document is visible again', async () => {
    await startArchive('main');
    holdLists.add('old');
    await advance(2_300);
    expect(archivedReads()).toBe(2);
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    const show = (state: DocumentVisibilityState) => act(() => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    try {
      show('hidden');
      holdLists.clear();
      rejectHeldLists('old', 'IPC_ERROR');
      await advance(FIVE_MINUTES);
      expect(archivedReads()).toBe(2);
      expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(false);
      rejections.clear();
      show('visible');
      await advance(300);
      expect(archivedReads()).toBe(3);
    } finally {
      visibility.mockRestore();
    }
  });

  it.each(['parked', 'debouncing', 'in-flight'])('discards a %s read when control is disabled', async (phase) => {
    const { rerender } = await startArchive();
    if (phase === 'in-flight') {
      holdLists.add('old');
      await advance(2_300);
      expect(archivedReads()).toBe(2);
    } else if (phase === 'debouncing') {
      requestArchive();
      await advance(100);
    }
    rerender(false);
    if (phase === 'parked') await advance(5_000);
    else expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(true);
    const before = archivedReads();
    holdLists.clear();
    rejections.clear();
    act(() => listeners.onControlTargetChanged({ deviceId: 'old', enabled: false, disabledControlDeviceIds: ['old'] }));
    act(() => listeners.onControlTargetChanged({ deviceId: 'old', enabled: true, disabledControlDeviceIds: [] }));
    await settle();
    rejectHeldLists('old', 'IPC_ERROR');
    await settle();
    expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(false);
    rerender(true);
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(before);
    expect(connected()).toContain('old');
    requestArchive();
    await advance(300);
    expect(archivedReads()).toBe(before + 1);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
  });

  it('keeps the original deadline through rapid visibility changes and preserves the next delay', async () => {
    const { rerender } = await startArchive();
    rerender(false);
    await advance(1_000);
    rerender(true);
    await advance(1_299);
    expect(archivedReads()).toBe(1);
    await advance(1);
    expect(archivedReads()).toBe(2);
    rerender(false);
    await advance(5_000);
    rerender(true);
    await advance(300);
    expect(archivedReads()).toBe(3);
    await advance(8_299);
    expect(archivedReads()).toBe(3);
    await advance(1);
    expect(archivedReads()).toBe(4);
  });

  it('lets a fresh request take over a parked retry, including a hide during its debounce', async () => {
    const { rerender } = await startArchive();
    await advance(2_100);
    rejections.clear();
    requestArchive();
    rerender(false);
    await advance(300);
    expect(archivedReads()).toBe(2);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
    rerender(true);
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(2);
  });

  it('parks short transient attempts without leaving loading set or advancing the backoff', async () => {
    const { rerender } = await startArchive('sidebar', '[DEVICE_LINK_BUSY]');
    rerender(false);
    await advance(1_000);
    expect(archivedReads()).toBe(1);
    expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(false);
    rejectWith('old', SESSIONS_LIST, 'IPC_ERROR');
    rerender(true);
    await advance(300);
    expect(archivedReads()).toBe(2);
    await advance(2_300);
    expect(archivedReads()).toBe(3);
  });

  it('keeps a stronger reseed queued behind a pending retry when the window hides', async () => {
    const { rerender } = await startArchive();
    holdLists.add('old');
    await advance(2_300);
    expect(archivedReads()).toBe(2);
    act(() => requestRemoteReseed('old', 'archived'));
    await advance(300);
    rerender(false);
    holdLists.clear();
    rejections.clear();
    rejectHeldLists('old', 'IPC_ERROR');
    await settle();
    expect(archivedReads()).toBe(3);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
  });

  it('does not bypass a policy pause or read in a hidden window on genuine recovery', async () => {
    const { rerender } = await startArchive('sidebar', ENCRYPTED_ONLY);
    rejections.clear();
    rerender(false);
    await advance(60_000);
    rerender(true);
    await advance(60_000);
    expect(archivedReads()).toBe(1);
    rerender(false);
    act(() => listeners.onResponsivenessChanged({ deviceId: 'old', unresponsive: false, recovered: true }));
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(1);
    rerender(true);
    await advance(300);
    expect(archivedReads()).toBe(2);
  });

  it.each(['owner', 'device', 'link'])('ignores late results across a change of %s', async (scope) => {
    const { rerender } = await startArchive();
    holdLists.add('old');
    await advance(2_300);
    expect(archivedReads()).toBe(2);
    rerender(false);
    holdLists.clear();
    rejections.clear();
    act(() => {
      if (scope === 'owner') setDataOwnerGeneration('next-owner', 2);
      else if (scope === 'device') {
        listeners.onPresenceChanged({ ...peers[0], deviceName: 'old', online: false });
        listeners.onPresenceChanged({ ...peers[0], deviceName: 'old' });
      } else {
        listeners.onStatusChanged({ status: 'connecting', directDataDeviceIds: [] });
        listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] });
      }
    });
    await settle();
    requestArchive();
    rejectHeldLists('old', ENCRYPTED_ONLY);
    await settle();
    expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(true);
    await advance(300);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
    rerender(true);
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(3);
  });

  it('releases the pending retry on unmount', async () => {
    const { unmount } = await startArchive();
    await advance(2_100);
    unmount();
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(1);
    expect(listeners.hidden).toBeUndefined();
  });

  it('waits for main window activity after idle', async () => {
    await startArchive('main');
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(13);
    await advance(FIVE_MINUTES);
    expect(archivedReads()).toBe(13);
    rejections.clear();
    act(() => { window.dispatchEvent(new Event('pointerdown')); });
    await advance(300);
    expect(archivedReads()).toBe(14);
  });
});

describe('untrusted transport pauses background session sync', () => {
  it('replays activity via the sessions subscription without reloading lists or resuming a paused peer', async () => {
    getState.mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: [], untrustedTransportDeviceIds: ['old'] });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const before = traffic('healthy');
    act(() => {
      requestRemoteSessionActivityReplay('old');
      requestRemoteSessionActivityReplay('healthy');
    });
    await settle();
    expect(traffic('old')[SUBSCRIBE]).toBe(0);
    expect(traffic('healthy')).toEqual({ ...before, [SUBSCRIBE]: before[SUBSCRIBE] + 1 });
    expect(subscribe).toHaveBeenLastCalledWith('healthy', ['sessions']);
  });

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

  it('ask a peer without project names once per link instead of every reconcile, and again after it upgrades', async () => {
    const events = new EventEmitter();
    const bridge = createRemoteReadBridge({
      invoke: async (_method: string, payload: { deviceId: string; channel: string; args: unknown[] }) =>
        invoke(payload.deviceId, payload.channel, payload.args),
      on: events.on.bind(events),
    });
    Object.assign(window.electronAPI.deviceLink, { invoke: bridge.invoke });
    rejectWith('old', PROJECT_ALIASES, `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${PROJECT_ALIASES}' not allowed remotely`);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const before = traffic('old');
    const healthyBefore = traffic('healthy');

    await advance(FIVE_MINUTES);
    const healthyAliasReads = traffic('healthy')[PROJECT_ALIASES] - healthyBefore[PROJECT_ALIASES];
    expect(healthyAliasReads).toBeGreaterThanOrEqual(4);
    expect(traffic('old')[PROJECT_ALIASES]).toBe(1);
    expect(traffic('old')[SESSIONS_LIST] - before[SESSIONS_LIST])
      .toBe(traffic('healthy')[SESSIONS_LIST] - healthyBefore[SESSIONS_LIST]);

    rejections.delete(`old\0${PROJECT_ALIASES}`);
    events.emit(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {}, {
      deviceId: 'old', online: true, remoteControlEnabled: true, appVersion: 'with-project-names',
    });
    act(() => { window.dispatchEvent(new Event('pointerdown')); });
    const resumedAt = { old: traffic('old')[PROJECT_ALIASES], healthy: traffic('healthy')[PROJECT_ALIASES] };
    await advance(3 * 60_000);
    expect(traffic('old')[PROJECT_ALIASES] - resumedAt.old)
      .toBe(traffic('healthy')[PROJECT_ALIASES] - resumedAt.healthy);
    expect(traffic('old')[PROJECT_ALIASES] - resumedAt.old).toBeGreaterThanOrEqual(2);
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

describe('steady peer upstream disconnect single-probe short-circuit', () => {
  const RECENT_WORKDIRS = 'local-db:recent-workdirs:list';
  const SCHEDULE_INDEX = 'maker:schedule:list-sidebar-index-runs';
  const UPSTREAM_DISCONNECTED = "Error invoking remote method 'device-link:invoke': Error: CINDY_UPSTREAM_DISCONNECTED";
  const SUBSCRIBE_UPSTREAM_DISCONNECTED = "Error invoking remote method 'device-link:subscribe': Error: CINDY_UPSTREAM_DISCONNECTED";
  const DAEMON_STOPPED = "Error invoking remote method 'device-link:invoke': Error: REMOTE_DAEMON_STOPPED";
  const APP_UPGRADING = "Error invoking remote method 'device-link:invoke': Error: CINDY_APP_UPGRADING";

  const fullTraffic = (peer: string) => ({
    ...traffic(peer),
    [RECENT_WORKDIRS]: invoke.mock.calls.filter(([p, c]) => p === peer && c === RECENT_WORKDIRS).length,
    [SCHEDULE_INDEX]: invoke.mock.calls.filter(([p, c]) => p === peer && c === SCHEDULE_INDEX).length,
  });

  const rejectAllUpstream = (peer: string, subscribeErr: string, invokeErr: string) => {
    rejectWith(peer, SUBSCRIBE, subscribeErr);
    for (const channel of [SESSIONS_LIST, PROJECT_ALIASES, RECENT_WORKDIRS, SCHEDULE_INDEX, 'maker:schedule:list']) {
      rejectWith(peer, channel, invokeErr);
    }
  };

  it.each([
    { label: 'CINDY_UPSTREAM_DISCONNECTED', subErr: SUBSCRIBE_UPSTREAM_DISCONNECTED, invErr: UPSTREAM_DISCONNECTED },
    { label: 'REMOTE_DAEMON_STOPPED', subErr: DAEMON_STOPPED, invErr: DAEMON_STOPPED },
  ])('short-circuits bootstrap and recovery fan-out on $label to one subscribe probe per cycle and recovers in full', async ({ subErr, invErr }) => {
    rejectAllUpstream('old', subErr, invErr);
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();

    expect(fullTraffic('old')).toEqual({
      [SUBSCRIBE]: 1,
      [SESSIONS_LIST]: 0,
      [PROJECT_ALIASES]: 0,
      [RECENT_WORKDIRS]: 0,
      [SCHEDULE_INDEX]: 0,
    });
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().has('old')).toBe(false);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(true);
    expect(connected()).toEqual(['healthy']);

    const healthyBefore = fullTraffic('healthy');
    await advance(10 * 60_000);
    const duringOutage = fullTraffic('old');
    expect(duringOutage[SUBSCRIBE]).toBeGreaterThanOrEqual(4);
    expect(duringOutage[SUBSCRIBE]).toBeLessThanOrEqual(11);
    expect(duringOutage[SESSIONS_LIST]).toBe(0);
    expect(duringOutage[PROJECT_ALIASES]).toBe(0);
    expect(duringOutage[RECENT_WORKDIRS]).toBe(0);
    expect(duringOutage[SCHEDULE_INDEX]).toBe(0);
    expect(fullTraffic('healthy')[SESSIONS_LIST]).toBeGreaterThan(healthyBefore[SESSIONS_LIST]);
    expect(fullTraffic('healthy')[PROJECT_ALIASES]).toBeGreaterThan(healthyBefore[PROJECT_ALIASES]);

    rejections.clear();
    await advance(130_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);
    const recovered = fullTraffic('old');
    expect(recovered[SUBSCRIBE]).toBeGreaterThan(duringOutage[SUBSCRIBE]);
    expect(recovered[PROJECT_ALIASES]).toBeGreaterThanOrEqual(1);
    expect(recovered[SESSIONS_LIST]).toBeGreaterThanOrEqual(1);
    expect(recovered[RECENT_WORKDIRS]).toBeGreaterThanOrEqual(1);
    expect(recovered[SCHEDULE_INDEX]).toBeGreaterThanOrEqual(1);
  });

  it('resumes parked archive reads when an interactive schedule read recovers before the next probe', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    requestArchive();
    await advance(300);
    expect(archivedReads()).toBe(1);
    const probes = fullTraffic('old')[SUBSCRIBE];

    rejections.clear();
    await act(async () => { await readAndSyncRemoteScheduleIndex('old'); });
    await advance(500);
    expect(fullTraffic('old')[SUBSCRIBE]).toBe(probes);
    expect(archivedReads()).toBe(2);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
  });

  it('parks archived retries after the first steady upstream disconnect instead of repeating sessions list until peer recovers', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    act(() => requestRemoteSessionStatus('old', 'archived'));
    await advance(300);
    expect(archivedReads('old')).toBe(1);
    expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(false);

    const afterFirst = fullTraffic('old');
    await advance(10 * 60_000);
    expect(archivedReads('old')).toBe(1);
    expect(fullTraffic('old')[SESSIONS_LIST]).toBe(afterFirst[SESSIONS_LIST]);
    expect(fullTraffic('old')[SUBSCRIBE]).toBeGreaterThan(afterFirst[SUBSCRIBE]);

    rejections.clear();
    await advance(130_000);
    expect(archivedReads('old')).toBe(2);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
    expect(fullTraffic('old')[SESSIONS_LIST]).toBeGreaterThan(afterFirst[SESSIONS_LIST]);
  });

  it('does not call sessions list for an archived request made while already in single-probe state and loads it after recovery', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    await advance(70_000);
    const beforeArchive = fullTraffic('old');
    act(() => requestRemoteSessionStatus('old', 'archived'));
    await advance(300);
    expect(fullTraffic('old')[SESSIONS_LIST]).toBe(beforeArchive[SESSIONS_LIST]);
    expect(remoteProjectsStore.isSessionStatusLoading('old', 'archived')).toBe(false);

    await advance(10 * 60_000);
    expect(fullTraffic('old')[SESSIONS_LIST]).toBe(beforeArchive[SESSIONS_LIST]);

    rejections.clear();
    await advance(130_000);
    expect(archivedReads('old')).toBe(1);
    expect(remoteProjectsStore.hasLoadedSessionStatus('old', 'archived')).toBe(true);
  });

  it('transitions a connected peer to single-probe mode on CINDY_UPSTREAM_DISCONNECTED and restores all sync channels once back', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    const initialOld = fullTraffic('old');
    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);

    await advance(70_000);
    const afterDetect = fullTraffic('old');
    expect(afterDetect[SESSIONS_LIST] - initialOld[SESSIONS_LIST]).toBe(1);

    const healthyBefore = fullTraffic('healthy');
    await advance(8 * 60_000);
    const afterOutage = fullTraffic('old');
    expect(afterOutage[SUBSCRIBE] - afterDetect[SUBSCRIBE]).toBeGreaterThanOrEqual(4);
    expect(afterOutage[SUBSCRIBE] - afterDetect[SUBSCRIBE]).toBeLessThanOrEqual(10);
    expect(afterOutage[SESSIONS_LIST]).toBe(afterDetect[SESSIONS_LIST]);
    expect(afterOutage[PROJECT_ALIASES]).toBe(afterDetect[PROJECT_ALIASES]);
    expect(afterOutage[RECENT_WORKDIRS]).toBe(afterDetect[RECENT_WORKDIRS]);
    expect(afterOutage[SCHEDULE_INDEX]).toBe(afterDetect[SCHEDULE_INDEX]);
    expect(fullTraffic('healthy')[SESSIONS_LIST]).toBeGreaterThan(healthyBefore[SESSIONS_LIST]);

    rejections.clear();
    await advance(130_000);
    const afterRecovery = fullTraffic('old');
    expect(afterRecovery[SUBSCRIBE]).toBeGreaterThan(afterOutage[SUBSCRIBE]);
    expect(afterRecovery[PROJECT_ALIASES]).toBeGreaterThan(afterOutage[PROJECT_ALIASES]);
    expect(afterRecovery[RECENT_WORKDIRS]).toBeGreaterThan(afterOutage[RECENT_WORKDIRS]);
    expect(afterRecovery[SESSIONS_LIST]).toBeGreaterThan(afterOutage[SESSIONS_LIST]);
    expect(afterRecovery[SCHEDULE_INDEX]).toBeGreaterThan(afterOutage[SCHEDULE_INDEX]);
  });

  it('keeps single-probe short-circuit if a half-open probe times out and recovers immediately on peer link reopen', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    await advance(70_000);
    const afterDetect = fullTraffic('old');

    rejectWith('old', SUBSCRIBE, '[DEVICE_LINK_TIMEOUT] probe timed out');
    await advance(30_000);
    const afterProbeTimeout = fullTraffic('old');
    expect(afterProbeTimeout[SUBSCRIBE]).toBeGreaterThan(afterDetect[SUBSCRIBE]);
    expect(afterProbeTimeout[SESSIONS_LIST]).toBe(afterDetect[SESSIONS_LIST]);
    expect(afterProbeTimeout[PROJECT_ALIASES]).toBe(afterDetect[PROJECT_ALIASES]);

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
    await settle();
    const afterFailedReopen = fullTraffic('old');
    expect(afterFailedReopen[SUBSCRIBE]).toBe(afterProbeTimeout[SUBSCRIBE] + 1);
    expect(afterFailedReopen[SESSIONS_LIST]).toBe(afterProbeTimeout[SESSIONS_LIST]);
    expect(afterFailedReopen[PROJECT_ALIASES]).toBe(afterProbeTimeout[PROJECT_ALIASES]);
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().has('old')).toBe(false);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);

    rejections.clear();
    const healthyBeforeReopen = fullTraffic('healthy');
    act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
    await settle();
    const afterReopen = fullTraffic('old');
    expect(afterReopen[SUBSCRIBE]).toBeGreaterThan(afterFailedReopen[SUBSCRIBE]);
    expect(afterReopen[SESSIONS_LIST]).toBeGreaterThan(afterFailedReopen[SESSIONS_LIST]);
    expect(afterReopen[PROJECT_ALIASES]).toBeGreaterThan(afterFailedReopen[PROJECT_ALIASES]);
    expect(afterReopen[RECENT_WORKDIRS]).toBeGreaterThan(afterFailedReopen[RECENT_WORKDIRS]);
    expect(afterReopen[SCHEDULE_INDEX]).toBeGreaterThan(afterFailedReopen[SCHEDULE_INDEX]);
    expect(fullTraffic('healthy')[SESSIONS_LIST]).toBe(healthyBeforeReopen[SESSIONS_LIST]);
  });

  it('keeps single-probe short-circuit in full recovery when a half-open subscribe probe times out', async () => {
    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(fullTraffic('old')[SUBSCRIBE]).toBe(1);
    expect(fullTraffic('old')[SESSIONS_LIST]).toBe(0);
    expect(fullTraffic('old')[PROJECT_ALIASES]).toBe(0);

    rejectWith('old', SUBSCRIBE, '[DEVICE_LINK_TIMEOUT] probe timed out');
    await advance(5 * 60_000);
    const duringTimeout = fullTraffic('old');
    expect(duringTimeout[SUBSCRIBE]).toBeGreaterThanOrEqual(4);
    expect(duringTimeout[SESSIONS_LIST]).toBe(0);
    expect(duringTimeout[PROJECT_ALIASES]).toBe(0);
    expect(duringTimeout[RECENT_WORKDIRS]).toBe(0);
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().has('old')).toBe(false);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(true);

    rejections.clear();
    await advance(130_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    expect(fullTraffic('old')[SESSIONS_LIST]).toBeGreaterThanOrEqual(1);
    expect(fullTraffic('old')[PROJECT_ALIASES]).toBeGreaterThanOrEqual(1);
  });

  it.each([
    {
      label: 'responsiveness recovery',
      fire: () => listeners.onResponsivenessChanged({ deviceId: 'old', unresponsive: false, recovered: true }),
    },
    {
      label: 'untrusted transport recovery',
      fire: () => listeners.onUntrustedTransportChanged({ deviceId: 'old', untrusted: false }),
    },
  ])('probes a connected single-probe peer once on $label without bootstrap flashes or fan-out, then recovers in full', async ({ fire }) => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    await advance(70_000);
    const afterDetect = fullTraffic('old');

    rejectWith('old', SUBSCRIBE, '[DEVICE_LINK_TIMEOUT] probe timed out');
    act(() => fire());
    await settle();
    const afterTimedOutProbe = fullTraffic('old');
    expect(afterTimedOutProbe[SUBSCRIBE]).toBe(afterDetect[SUBSCRIBE] + 1);
    expect(afterTimedOutProbe[SESSIONS_LIST]).toBe(afterDetect[SESSIONS_LIST]);
    expect(afterTimedOutProbe[PROJECT_ALIASES]).toBe(afterDetect[PROJECT_ALIASES]);
    expect(afterTimedOutProbe[RECENT_WORKDIRS]).toBe(afterDetect[RECENT_WORKDIRS]);
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().has('old')).toBe(false);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);

    await advance(5 * 60_000);
    const duringOutage = fullTraffic('old');
    expect(duringOutage[SESSIONS_LIST]).toBe(afterDetect[SESSIONS_LIST]);
    expect(duringOutage[PROJECT_ALIASES]).toBe(afterDetect[PROJECT_ALIASES]);

    rejections.clear();
    act(() => fire());
    await settle();
    const afterRecovery = fullTraffic('old');
    expect(afterRecovery[SUBSCRIBE]).toBeGreaterThan(duringOutage[SUBSCRIBE]);
    expect(afterRecovery[SESSIONS_LIST]).toBeGreaterThan(duringOutage[SESSIONS_LIST]);
    expect(afterRecovery[PROJECT_ALIASES]).toBeGreaterThan(duringOutage[PROJECT_ALIASES]);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);
  });

  it('replays a peer link reopen that lands while the half-open probe is still in flight', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    await advance(70_000);
    const afterDetect = fullTraffic('old');

    const realSubscribe = subscribe.getMockImplementation()!;
    let failHeldProbe: ((error: Error) => void) | null = null;
    subscribe.mockImplementation((peer: string, ...rest: unknown[]) => {
      if (peer === 'old' && !failHeldProbe) {
        return new Promise((_resolve, reject) => {
          failHeldProbe = reject;
        });
      }
      return realSubscribe(peer, ...rest);
    });
    for (let i = 0; i < 40 && !failHeldProbe; i += 1) await advance(10_000);
    expect(failHeldProbe).not.toBeNull();
    const beforeReopen = fullTraffic('old');

    rejections.clear();
    act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
    await settle();
    expect(fullTraffic('old')[SUBSCRIBE]).toBe(beforeReopen[SUBSCRIBE]);

    failHeldProbe!(new Error(SUBSCRIBE_UPSTREAM_DISCONNECTED));
    await settle();
    const afterReplay = fullTraffic('old');
    expect(afterReplay[SUBSCRIBE]).toBe(beforeReopen[SUBSCRIBE] + 1);
    expect(afterReplay[SESSIONS_LIST]).toBeGreaterThan(afterDetect[SESSIONS_LIST]);
    expect(afterReplay[PROJECT_ALIASES]).toBeGreaterThan(afterDetect[PROJECT_ALIASES]);
    expect(afterReplay[RECENT_WORKDIRS]).toBeGreaterThan(afterDetect[RECENT_WORKDIRS]);
  });

  it('defers connected-peer reopen recovery while hidden and syncs in full once visible again', async () => {
    const { rerender } = renderHook(
      (active: boolean) => useDeviceLinkRemoteProjects(active, 'sidebar'),
      { initialProps: true },
    );
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    await advance(70_000);
    const afterDetect = fullTraffic('old');

    rerender(false);
    rejections.clear();
    act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
    await advance(FIVE_MINUTES);
    expect(fullTraffic('old')).toEqual(afterDetect);

    rerender(true);
    await settle();
    const afterVisible = fullTraffic('old');
    expect(afterVisible[SUBSCRIBE]).toBeGreaterThan(afterDetect[SUBSCRIBE]);
    expect(afterVisible[PROJECT_ALIASES]).toBeGreaterThan(afterDetect[PROJECT_ALIASES]);
    expect(afterVisible[RECENT_WORKDIRS]).toBeGreaterThan(afterDetect[RECENT_WORKDIRS]);
    expect(afterVisible[SESSIONS_LIST]).toBeGreaterThan(afterDetect[SESSIONS_LIST]);
    expect(afterVisible[SCHEDULE_INDEX]).toBeGreaterThan(afterDetect[SCHEDULE_INDEX]);
  });

  it('queues a fresh recovery read when a stale pre-probe session list is still in flight', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', SUBSCRIBE_UPSTREAM_DISCONNECTED, UPSTREAM_DISCONNECTED);
    await advance(70_000);
    const afterDetect = fullTraffic('old');

    holdLists.add('old');
    act(() => requestRemoteReseed('old', 'active'));
    await advance(300);
    expect(pendingLists.get('old')).toHaveLength(1);

    holdLists.delete('old');
    rejections.clear();
    act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
    await settle();
    rejectHeldLists('old', UPSTREAM_DISCONNECTED);
    await settle();

    const afterRecovery = fullTraffic('old');
    expect(afterRecovery[SUBSCRIBE]).toBeGreaterThan(afterDetect[SUBSCRIBE]);
    expect(afterRecovery[SESSIONS_LIST]).toBe(afterDetect[SESSIONS_LIST] + 2);
    expect(afterRecovery[SCHEDULE_INDEX]).toBeGreaterThan(afterDetect[SCHEDULE_INDEX]);
  });

  it('ignores a late CINDY_UPSTREAM_DISCONNECTED rejection that arrives after a newer recovery succeeds', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    holdLists.add('old');
    await advance(70_000);
    expect(pendingLists.get('old')).toHaveLength(1);

    holdLists.delete('old');
    act(() => listeners.onRemotePush({
      deviceId: 'old',
      channel: 'local-db:sessions:patched',
      payload: { sessionId: 's1', patch: {} },
    }));
    rejectHeldLists('old', UPSTREAM_DISCONNECTED);
    await settle();

    const afterLateReject = fullTraffic('old');
    await advance(70_000);
    const afterNextCycle = fullTraffic('old');
    expect(afterNextCycle[SUBSCRIBE]).toBe(afterLateReject[SUBSCRIBE]);
    expect(afterNextCycle[SESSIONS_LIST]).toBeGreaterThan(afterLateReject[SESSIONS_LIST]);
    expect(afterNextCycle[PROJECT_ALIASES]).toBeGreaterThan(afterLateReject[PROJECT_ALIASES]);
  });

  it.each([
    ['keeps', 'before', true],
    ['clears', 'after', false],
  ])('%s a pending app failure when the rejected subscribe was sent %s it', async (_outcome, when, pending) => {
    holdLists.add('healthy');
    const closed = () => noteAppReplyFailure('healthy', new Error('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED'), capturePeerUpstreamAttempt('healthy'));
    let reject: (error: Error) => void = () => {};
    subscribe.mockImplementation((peer: string) => peer === 'healthy'
      ? new Promise((_resolve, fail) => { reject = fail; })
      : Promise.resolve({}));
    if (when === 'after') closed();
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(subscribe.mock.calls.some(([peer]) => peer === 'healthy')).toBe(true);
    if (when === 'before') closed();
    expect(appNotRunningDevicesStore.isUnconfirmed('healthy')).toBe(true);
    const answered = vi.fn();
    const stopListening = subscribeAppAnswered(answered);
    await act(async () => { reject(new Error(OLD_PEER)); });
    stopListening();
    const stillPending = appNotRunningDevicesStore.isUnconfirmed('healthy');
    holdLists.clear();
    rejectHeldLists('healthy', 'IPC_ERROR');
    await advance(30_000);
    appNotRunningDevicesStore.clearAll();
    expect(stillPending).toBe(pending);
    expect(answered).not.toHaveBeenCalled();
  });

  it.each([
    ['its app sends a catalog change', {}, false, 1],
    ['this computer itself expires the catalog', { providerContinuity: { stale: true, remainingMs: 0 } }, true, 0],
  ])('only a push from the app counts as an answer: %s', async (_name, payload, pending, answers) => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    noteAppReplyFailure('healthy', new Error('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED'), capturePeerUpstreamAttempt('healthy'));
    const answered = vi.fn();
    const stopListening = subscribeAppAnswered(answered);
    act(() => listeners.onRemotePush({ deviceId: 'healthy', channel: 'maker:provider:changed', payload }));
    stopListening();
    const stillPending = appNotRunningDevicesStore.isUnconfirmed('healthy');
    await settle();
    appNotRunningDevicesStore.clearAll();
    expect(stillPending).toBe(pending);
    expect(answered).toHaveBeenCalledTimes(answers);
  });

  it('ignores a late subscribe CINDY_UPSTREAM_DISCONNECTED rejection after reconnect recovery', async () => {
    const heldSubscribe = Promise.withResolvers<object>();
    let firstOldSubscribe = true;
    subscribe.mockImplementation(async (peer: string) => {
      if (peer === 'old' && firstOldSubscribe) {
        firstOldSubscribe = false;
        return heldSubscribe.promise;
      }
      return {};
    });

    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'old')).toHaveLength(1);

    act(() => listeners.onPresenceChanged({ ...peers[0], deviceName: 'old', online: false }));
    act(() => listeners.onPresenceChanged({ ...peers[0], deviceName: 'old', online: true }));
    heldSubscribe.reject(new Error(SUBSCRIBE_UPSTREAM_DISCONNECTED));
    await settle();

    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);
    const afterReconnect = fullTraffic('old');
    await advance(70_000);
    expect(fullTraffic('old')[SUBSCRIBE]).toBe(afterReconnect[SUBSCRIBE]);
    expect(fullTraffic('old')[SESSIONS_LIST]).toBeGreaterThan(afterReconnect[SESSIONS_LIST]);
  });

  it('keeps transient retry and bootstrap fan-out intact for CINDY_APP_UPGRADING', async () => {
    let oldSubscribeCalls = 0;
    let oldListCalls = 0;
    subscribe.mockImplementation(async (peer: string) => {
      if (peer === 'old' && ++oldSubscribeCalls === 1) throw new Error(APP_UPGRADING);
      return {};
    });
    invoke.mockImplementation(async (peer: string, channel: string) => {
      if (peer === 'old' && channel === SESSIONS_LIST && ++oldListCalls === 1) {
        throw new Error(APP_UPGRADING);
      }
      return channel === SCHEDULE_INDEX ? { runs: [] } : [];
    });

    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await advance(1_000);

    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    expect(oldListCalls).toBe(2);
    expect(fullTraffic('old')[PROJECT_ALIASES]).toBeGreaterThanOrEqual(1);
  });

  it('short-circuits prolonged CINDY_APP_UPGRADING during bootstrap to single-probe subscribe without project-aliases or sessions fan-out and recovers in full', async () => {
    rejectAllUpstream('old', APP_UPGRADING, APP_UPGRADING);
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await advance(1_000);

    expect(fullTraffic('old')).toEqual({
      [SUBSCRIBE]: 2,
      [SESSIONS_LIST]: 0,
      [PROJECT_ALIASES]: 0,
      [RECENT_WORKDIRS]: 0,
      [SCHEDULE_INDEX]: 0,
    });
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(true);
    expect(connected()).toEqual(['healthy']);

    const healthyBefore = fullTraffic('healthy');
    await advance(10 * 60_000);
    const duringOutage = fullTraffic('old');
    expect(duringOutage[SUBSCRIBE]).toBeGreaterThanOrEqual(5);
    expect(duringOutage[SUBSCRIBE]).toBeLessThanOrEqual(12);
    expect(duringOutage[PROJECT_ALIASES]).toBe(0);
    expect(duringOutage[SESSIONS_LIST]).toBe(0);
    expect(duringOutage[RECENT_WORKDIRS]).toBe(0);
    expect(duringOutage[SCHEDULE_INDEX]).toBe(0);
    expect(fullTraffic('healthy')[PROJECT_ALIASES]).toBeGreaterThan(healthyBefore[PROJECT_ALIASES]);

    rejections.clear();
    act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);
    const recovered = fullTraffic('old');
    expect(recovered[PROJECT_ALIASES]).toBeGreaterThanOrEqual(1);
    expect(recovered[SESSIONS_LIST]).toBeGreaterThanOrEqual(1);
    expect(recovered[RECENT_WORKDIRS]).toBeGreaterThanOrEqual(1);
  });

  it('transitions a connected peer to single-probe mode after prolonged CINDY_APP_UPGRADING exhausts inner retries and restores full sync once upgraded', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    rejectAllUpstream('old', APP_UPGRADING, APP_UPGRADING);
    await advance(80_000);
    const afterTransition = fullTraffic('old');

    await advance(8 * 60_000);
    const duringProlonged = fullTraffic('old');
    expect(duringProlonged[SUBSCRIBE] - afterTransition[SUBSCRIBE]).toBeGreaterThanOrEqual(3);
    expect(duringProlonged[SUBSCRIBE] - afterTransition[SUBSCRIBE]).toBeLessThanOrEqual(10);
    expect(duringProlonged[PROJECT_ALIASES]).toBe(afterTransition[PROJECT_ALIASES]);
    expect(duringProlonged[SESSIONS_LIST]).toBe(afterTransition[SESSIONS_LIST]);
    expect(duringProlonged[RECENT_WORKDIRS]).toBe(afterTransition[RECENT_WORKDIRS]);
    expect(duringProlonged[SCHEDULE_INDEX]).toBe(afterTransition[SCHEDULE_INDEX]);

    rejections.clear();
    await advance(130_000);
    const recovered = fullTraffic('old');
    expect(recovered[PROJECT_ALIASES]).toBeGreaterThan(duringProlonged[PROJECT_ALIASES]);
    expect(recovered[SESSIONS_LIST]).toBeGreaterThan(duringProlonged[SESSIONS_LIST]);
    expect(recovered[RECENT_WORKDIRS]).toBeGreaterThan(duringProlonged[RECENT_WORKDIRS]);
    expect(recovered[SCHEDULE_INDEX]).toBeGreaterThan(duringProlonged[SCHEDULE_INDEX]);
  });

  it.each([
    ['low jitter', 0],
    ['high jitter', 1],
  ] as const)(
    'immediately clears CINDY_APP_UPGRADING single-probe state on onPeerLinkReopened for both connected and unconnected peers, and recovers within 30s without reopen (%s)',
    async (_label, randomValue) => {
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(randomValue);
      try {
        rejectAllUpstream('old', APP_UPGRADING, APP_UPGRADING);
        renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
        await advance(1_000);
        expect(connected()).toEqual(['healthy']);
        expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(true);

        await advance(8_000);
        rejections.clear();
        act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
        await settle();
        expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
        expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);

        rejectAllUpstream('old', APP_UPGRADING, APP_UPGRADING);
        await advance(80_000);
        const beforeReopen = fullTraffic('old');

        await advance(5_000);
        rejections.clear();
        act(() => listeners.onPeerLinkReopened({ deviceId: 'old' }));
        await settle();
        const afterImmediateReopen = fullTraffic('old');
        expect(afterImmediateReopen[SUBSCRIBE]).toBeGreaterThan(beforeReopen[SUBSCRIBE]);
        expect(afterImmediateReopen[PROJECT_ALIASES]).toBeGreaterThan(beforeReopen[PROJECT_ALIASES]);
        expect(afterImmediateReopen[SESSIONS_LIST]).toBeGreaterThan(beforeReopen[SESSIONS_LIST]);
        expect(afterImmediateReopen[RECENT_WORKDIRS]).toBeGreaterThan(beforeReopen[RECENT_WORKDIRS]);

        rejectAllUpstream('old', APP_UPGRADING, APP_UPGRADING);
        await advance(65_000);
        const beforeFallbackRecovery = fullTraffic('old');
        await advance(12_000);
        rejections.clear();
        await advance(20_000);
        if (randomValue === 1) {
          expect(fullTraffic('old')[PROJECT_ALIASES]).toBe(beforeFallbackRecovery[PROJECT_ALIASES]);
          await advance(15_000);
        }
        const afterFallbackRecovery = fullTraffic('old');
        expect(afterFallbackRecovery[PROJECT_ALIASES]).toBeGreaterThan(beforeFallbackRecovery[PROJECT_ALIASES]);
        expect(afterFallbackRecovery[SESSIONS_LIST]).toBeGreaterThan(beforeFallbackRecovery[SESSIONS_LIST]);
      } finally {
        randomSpy.mockRestore();
      }
    },
  );
});

describe('peer listed online but not reachable', () => {
  const DIAL_MS = 10_000;
  const NOT_REACHED = 'peer is listed online but could not be reached yet';
  const LOCAL_LINK_DOWN = 'not connected to relay';
  const ipcFailure = (message: string) =>
    new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_NOT_CONNECTED] ${message}`);
  const total = (peer: string) =>
    subscribe.mock.calls.filter(([id]) => id === peer).length
    + invoke.mock.calls.filter(([id]) => id === peer).length;
  const announce = () => act(() => listeners.onPresenceChanged({
    deviceId: 'old', deviceName: 'old', online: true, remoteControlEnabled: true,
  }));
  const advanceUntil = async (reached: () => boolean, limitMs = 180_000) => {
    for (let waited = 0; !reached(); waited += 1_000) {
      if (waited >= limitMs) throw new Error(`not reached within ${limitMs} ms of simulated time`);
      await advance(1_000);
    }
  };
  const advanceToNextProbe = async () => {
    const probes = traffic('old')[SUBSCRIBE];
    await advanceUntil(() => traffic('old')[SUBSCRIBE] > probes);
    return probes;
  };
  let failure: string | null;

  beforeEach(() => {
    vi.useFakeTimers();
    failure = NOT_REACHED;
    const answer = subscribe.getMockImplementation()!;
    const read = invoke.getMockImplementation()!;
    const dial = async () => {
      if (failure === null) return;
      const error = ipcFailure(failure);
      await new Promise((_resolve, reject) => { setTimeout(() => reject(error), DIAL_MS); });
    };
    subscribe.mockImplementation(async (peer: string, ...rest: unknown[]) => {
      if (peer === 'old') await dial();
      return answer(peer, ...rest);
    });
    invoke.mockImplementation(async (peer: string, ...rest: unknown[]) => {
      if (peer === 'old') await dial();
      return read(peer, ...rest);
    });
  });

  it.each([NOT_REACHED, `${NOT_REACHED} (request not sent)`])(
    'sends one probe per recovery round while every dial fails with "%s"',
    async (message) => {
      failure = message;
      renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
      await settle();
      await advance(10 * 60_000);

      expect(total('old')).toBe(traffic('old')[SUBSCRIBE]);
      expect(total('old')).toBeGreaterThanOrEqual(4);
      expect(total('old')).toBeLessThanOrEqual(11);
      await advanceUntil(() => remoteProjectsStore.getBootstrapFailedDeviceIds().has('old'));
      expect(connected()).toEqual(['healthy']);
      expect(traffic('healthy')[SESSIONS_LIST]).toBeGreaterThan(1);
    },
  );

  it('loads in full as soon as the peer announces itself instead of waiting for the next round', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    await advance(5 * 60_000);
    expect(connected()).toEqual(['healthy']);

    failure = null;
    announce();
    await advance(1_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().has('old')).toBe(false);
  });

  it('tries again in the same round when the announcement lands while a failing probe is in flight', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    await advance(5 * 60_000);
    const probes = await advanceToNextProbe();
    expect(connected()).toEqual(['healthy']);

    failure = null;
    announce();
    await advance(DIAL_MS + 1_000);
    expect(traffic('old')[SUBSCRIBE]).toBe(probes + 2);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });

  it('refreshes an already loaded peer as soon as it announces itself again', async () => {
    failure = null;
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));

    failure = NOT_REACHED;
    await advance(10 * 60_000);
    const lists = traffic('old')[SESSIONS_LIST];
    await advanceToNextProbe();
    await advance(DIAL_MS + 1_000);
    expect(traffic('old')[SESSIONS_LIST]).toBe(lists);

    failure = null;
    announce();
    await advance(1_000);
    expect(traffic('old')[SESSIONS_LIST]).toBe(lists + 1);
  });

  it('spends one extra probe on announcements that land while a loaded peer is being probed', async () => {
    failure = null;
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    failure = NOT_REACHED;
    await advance(10 * 60_000);
    const probes = await advanceToNextProbe();

    announce();
    announce();
    await advance(2 * DIAL_MS + 5_000);
    expect(traffic('old')[SUBSCRIBE]).toBe(probes + 2);
  });

  it.each([
    { state: 'not loaded yet', loaded: false },
    { state: 'already loaded', loaded: true },
  ])('waits until it is shown again when hidden before the announcement lands mid-probe ($state)', async ({ loaded }) => {
    if (loaded) failure = null;
    const { rerender } = renderHook(
      (active: boolean) => useDeviceLinkRemoteProjects(active, 'sidebar'),
      { initialProps: true },
    );
    await settle();
    expect(connected().includes('old')).toBe(loaded);
    failure = NOT_REACHED;
    await advance(10 * 60_000);
    const probes = await advanceToNextProbe();
    const lists = traffic('old')[SESSIONS_LIST];

    rerender(false);
    announce();
    failure = null;
    await advance(FIVE_MINUTES);
    expect(traffic('old')[SUBSCRIBE]).toBe(probes + 1);
    expect(traffic('old')[SESSIONS_LIST]).toBe(lists);

    rerender(true);
    await advanceUntil(() => traffic('old')[SESSIONS_LIST] > lists, 15_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });

  it('recovers by itself when no announcement arrives', async () => {
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    await advance(5 * 60_000);

    failure = null;
    await advance(150_000);
    expect(connected()).toEqual(expect.arrayContaining(['old', 'healthy']));
  });

  it('keeps the full retry when the local link is what failed', async () => {
    failure = LOCAL_LINK_DOWN;
    renderHook(() => useDeviceLinkRemoteProjects(true, 'sidebar'));
    await settle();
    await advance(2 * 60_000);
    expect(traffic('old')[SESSIONS_LIST]).toBeGreaterThan(1);
  });
});
