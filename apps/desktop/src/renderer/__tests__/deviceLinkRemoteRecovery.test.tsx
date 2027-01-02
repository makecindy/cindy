// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from '@cindy/device-link';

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
import { remoteProjectsStore, useRemoteRunningScheduleRows } from '@/features/device-link/remoteProjectsStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { getTaskRead } from '@/features/device-link/remoteTaskReads';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { prefetchDeviceProviders, evictDeviceProviders } from '@/hooks/useDeviceProviders';
import { prefetchDeviceCapabilities, evictDeviceCapabilities } from '@/hooks/useAgentCapabilities';
import { MODEL_CATALOG_TARGET_ACCESS_REVOKED, probeModelCatalogTransportReady } from '@/lib/invokeModelCatalog';
import { prefetchDeviceGitSafetySettings } from '@/hooks/useGitSafetySettings';
import { clearCachedDevice, readCachedSessionList } from '@/features/device-link/mirrorCacheClient';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resetRemoteDataOwnerPushFence } from '@/lib/remoteDataOwnerPushFence';
import { registerActiveViewedSession, registerViewedSessionSource } from '@/lib/sessionAttentionStore';
import { useSelectedMachinePlaceholder } from '@/features/device-link/useMachineSwitcher';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  setSelectedMachineIdTransient,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';

const peers = ['slow', 'healthy'].map((deviceId): DeviceLinkDeviceView => ({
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
const subscribe = vi.fn();
const invoke = vi.fn();
const getState = vi.fn();
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
const control = (enabled: boolean) =>
  listeners.onControlTargetChanged({
    deviceId: 'slow',
    enabled,
    disabledControlDeviceIds: enabled ? [] : ['slow'],
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(prefetchDeviceGitSafetySettings).mockReset();
  listeners = {};
  subscribe.mockReset().mockResolvedValue({});
  invoke
    .mockReset()
    .mockImplementation(async (_peer, channel) =>
      channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [],
    );
  getState.mockReset().mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: [] });
  const events = Object.fromEntries(
    [
      'onResponsivenessChanged',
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
  revokedDevicesStore.clearAll();
  vi.useRealTimers();
});

describe('multi-device recovery lifecycle', () => {
  it('clears the mirror for a standalone refresh even if its caller only awaits completion', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    vi.mocked(clearCachedDevice).mockClear();
    const at = getTaskRead('slow', 'active')?.lastSuccessAt;
    invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] mention DEVICE_LINK_ACCESS_REVOKED_ELSEWHERE'));
    await act(async () => { await refreshRemoteDeviceSessions('slow', undefined, { maxAttempts: 1 }); });
    const failed = getTaskRead('slow', 'active');
    expect(failed).toMatchObject({ failure: 'timeout', lastSuccessAt: at, recoveredAt: null });
    expect(clearCachedDevice).not.toHaveBeenCalled();
    const batch = deferred<unknown>();
    invoke.mockResolvedValueOnce([]).mockResolvedValueOnce({
      ok: true, sessions: [{ id: 'routine', source: 'bot', status: 'active', companion: { id: 'bot', role: 'routine' } }],
    }).mockReturnValueOnce(batch.promise);
    const refresh = refreshRemoteDeviceSessions('slow');
    await settle();
    expect(invoke).toHaveBeenLastCalledWith('slow', 'local-db:sessions:get-many', [['routine']]);
    expect(getTaskRead('slow', 'active')).toBe(failed);
    batch.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] denied'));
    await act(async () => { await refresh; });
    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    expect(clearCachedDevice).toHaveBeenCalledExactlyOnceWith('slow');
    expect(getTaskRead('slow', 'active')).toBeUndefined();
  });

  it.each(['list', 'history', 'batch'])('evicts the active peer on a %s rejection without a push', async (stage) => {
    vi.mocked(clearCachedDevice).mockClear();
    const pending = deferred<unknown>();
    const started = vi.fn();
    invoke.mockImplementation(async (peer, channel) => {
      if (peer === 'slow') {
        if ((stage === 'list' && channel === 'local-db:sessions:list') ||
            (stage === 'history' && channel === 'local-db:history:query') ||
            (stage === 'batch' && channel === 'local-db:sessions:get-many')) {
          if (started.mock.calls.length) throw new Error('[DEVICE_LINK_TIMEOUT] rerun');
          started();
          return pending.promise;
        }
        if (channel === 'local-db:history:query') return {
          ok: true, sessions: [{ id: 'routine', source: 'bot', status: 'active', companion: { id: 'bot', role: 'routine' } }],
        };
      }
      return channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [];
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(started).toHaveBeenCalledOnce();
    const second = refreshRemoteDeviceSessions('slow', 'slow', { maxAttempts: 1 });
    pending.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] denied'));
    await settle();
    expect(await second).toBe('revoked');
    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    expect(getTaskRead('slow', 'active')).toBeUndefined();
    expect(clearCachedDevice).toHaveBeenCalledWith('slow');
    expect(clearCachedDevice).not.toHaveBeenCalledWith('healthy');
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
  });

  it.each(['offline', 'reauthorized'])('fences delayed device denial while %s', async (state) => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const pending = deferred<unknown>();
    invoke.mockReturnValueOnce(pending.promise);
    const refresh = refreshRemoteDeviceSessions('slow');
    if (state === 'offline') {
      act(() => listeners.onPeerLinkReset({ deviceId: 'slow', offline: true }));
    } else {
      act(() => control(false));
      act(() => control(true));
    }
    await settle();
    vi.mocked(clearCachedDevice).mockClear();
    pending.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] delayed'));
    await settle();
    if (state === 'offline') {
      expect(await refresh).toBe('revoked');
      expect(clearCachedDevice).toHaveBeenCalledExactlyOnceWith('slow');
      expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
      expect(getTaskRead('slow', 'active')).toBeUndefined();
    } else {
      expect(await refresh).toBe('superseded');
      expect(clearCachedDevice).not.toHaveBeenCalled();
      expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
      expect(getTaskRead('slow', 'active')?.failure).toBeNull();
    }
    expect(revokedDevicesStore.has('slow')).toBe(state === 'offline');
  });

  it('preserves a subscription failure until a validated list arrives after reconnect', async () => {
    const list = deferred<unknown>();
    subscribe.mockImplementation(async (id: string) => {
      if (id === 'slow') throw new Error('CINDY_UPSTREAM_DISCONNECTED');
    });
    invoke.mockImplementation(async (peer, channel) => {
      if (peer === 'slow' && channel === 'local-db:sessions:list') return list.promise;
      return channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [];
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(getTaskRead('slow', 'active')).toMatchObject({ failure: 'disconnected', lastSuccessAt: null });
    expect(getTaskRead('healthy', 'active')?.failure).toBeNull();
    subscribe.mockResolvedValue({});
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await settle();
    expect(getTaskRead('slow', 'active')?.recoveredAt).toBeNull();
    list.resolve([]);
    await settle();
    expect(getTaskRead('slow', 'active')).toMatchObject({ failure: null, recoveredAt: expect.any(Number) });
  });

  it('clears read evidence and cached tasks on revocation, even with a pending reply', async () => {
    const pending = deferred<unknown>();
    invoke.mockImplementation(async (peer, channel) => {
      if (peer === 'slow' && channel === 'local-db:sessions:list') return pending.promise;
      return channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [];
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(getTaskRead('healthy', 'active')?.lastSuccessAt).toEqual(expect.any(Number));
    act(() => listeners.onAccessRevoked({ deviceId: 'healthy' }));
    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    pending.resolve([]);
    await settle();
    for (const peer of peers) {
      expect(getTaskRead(peer.deviceId, 'active')).toBeUndefined();
      expect(remoteProjectsStore.hasDevice(peer.deviceId)).toBe(false);
      expect(clearCachedDevice).toHaveBeenCalledWith(peer.deviceId);
    }
  });

  it.each(['DEVICE_LINK_TIMEOUT', 'DEVICE_LINK_ACCESS_REVOKED'])(
    'ignores a previous account’s pending %s for the same peer', async (code) => {
      setDataOwnerGeneration('owner-a');
      onTestFinished(() => setDataOwnerGeneration(null));
      const pending = deferred<unknown>();
      invoke.mockImplementation(async (peer, channel) => {
        if (channel === 'local-db:sessions:list') {
          if (peer === 'slow') return pending.promise;
          throw new Error('unknown');
        }
        return [];
      });
      renderHook(() => useDeviceLinkRemoteProjects());
      await settle();
      expect(getTaskRead('healthy', 'active')?.failure).toBe('unknown');
      invoke.mockImplementation(async (_peer, channel) =>
        channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : []);
      act(() => setDataOwnerGeneration('owner-b'));
      await settle();
      pending.reject(new Error(`[${code}] old owner`));
      await settle();
      for (const peer of peers) {
        expect(getTaskRead(peer.deviceId, 'active')).toMatchObject({
          lastSuccessAt: expect.any(Number), failure: null, recoveredAt: null,
        });
      }
    },
  );

  it.each(['success', 'failure'])('settles the first project catalog on %s after the task list settles', async (outcome) => {
    setDataOwnerGeneration('catalog-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    const pending = deferred<unknown>();
    invoke.mockImplementation(async (peer, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      if (peer === 'slow' && channel === 'local-db:recent-workdirs:list') return pending.promise;
      return [];
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().has('slow')).toBe(false);
    expect(remoteProjectsStore.getRecentWorkdirs().has('slow')).toBe(false);
    expect([...remoteProjectsStore.getInitialRecentWorkdirsLoading().keys()]).toEqual(['slow']);

    if (outcome === 'success') {
      pending.resolve([{ path: '/empty-project', lastUsedAt: '2026-12-01T00:00:00.000Z' }]);
    } else {
      pending.reject(new Error('catalog unavailable'));
    }
    await settle();
    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')?.[0]?.path)
      .toBe(outcome === 'success' ? '/empty-project' : undefined);
    expect(remoteProjectsStore.getInitialRecentWorkdirsLoading().size).toBe(0);
  });
  it('tracks empty projects through bootstrap, coalesced changes, and revocation', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => {
      resetRemoteDataOwnerPushFence('slow');
      setDataOwnerGeneration(null);
    });
    const project = { path: '/projects/test', lastUsedAt: '2026-12-01T00:00:00.000Z' };
    const reconnectedProject = { ...project, path: '/projects/while-offline' };
    const pending = deferred<unknown>();
    let nextRead: unknown = [];
    const reads = vi.fn(() => nextRead);
    invoke.mockImplementation(async (peer, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      if (peer === 'slow' && channel === 'local-db:recent-workdirs:list') return reads();
      return [];
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.getDeviceSessions('slow')).toEqual([]);
    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(1);

    const publish = (dataOwnerId: string) => listeners.onRemotePush({
      deviceId: 'slow', channel: RECENT_WORKDIRS_CHANGED_CHANNEL, payload: {},
      ownerStamp: { dataOwnerId, ownerGeneration: 1 },
    });
    act(() => publish('other-owner'));
    await settle();
    expect(reads).toHaveBeenCalledTimes(1);

    nextRead = [project];
    act(() => publish('test-owner'));
    await settle();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')).toEqual([project]);

    nextRead = pending.promise;
    act(() => {
      publish('test-owner');
      publish('test-owner');
      publish('test-owner');
    });
    expect(reads).toHaveBeenCalledTimes(3);
    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')).toEqual([project]);
    nextRead = [];
    pending.resolve([project]);
    await settle();
    expect(reads).toHaveBeenCalledTimes(4);
    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')).toEqual([]);

    act(() => listeners.onPeerLinkReset({ deviceId: 'slow', offline: true }));
    nextRead = [reconnectedProject];
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await settle();
    expect(reads).toHaveBeenCalledTimes(5);
    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')).toEqual([reconnectedProject]);

    const afterRevoke = deferred<unknown>();
    nextRead = afterRevoke.promise;
    act(() => {
      publish('test-owner');
      listeners.onAccessRevoked({ deviceId: 'slow' });
    });
    afterRevoke.resolve([project]);
    await settle();
    expect(remoteProjectsStore.getRecentWorkdirs().has('slow')).toBe(false);
    expect(remoteProjectsStore.getRecentWorkdirs().has('healthy')).toBe(true);
  });

  it('refreshes the catalog after reopening a link that still appears connected', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    const project = { path: '/projects/after-reopen', lastUsedAt: '2026-12-01T00:00:00.000Z' };
    let rows: typeof project[] = [];
    invoke.mockImplementation(async (peer, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      return peer === 'slow' && channel === 'local-db:recent-workdirs:list' ? rows : [];
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')).toEqual([]);
    invoke.mockClear();

    act(() => listeners.onPeerLinkReset({ deviceId: 'slow' }));
    rows = [project];
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await settle();

    expect(remoteProjectsStore.getRecentWorkdirs().get('slow')).toEqual([project]);
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list'))
      .toEqual([['slow', 'local-db:recent-workdirs:list', []]]);
    expect(invoke.mock.calls.some(([, channel]) => channel === 'local-db:sessions:list')).toBe(false);
  });

  it.each([
    { taskCount: 0, offlinePlaceholder: 'offline' },
    { taskCount: 1, offlinePlaceholder: null },
  ])('projects a selected peer with $taskCount tasks across presence changes', async ({ taskCount, offlinePlaceholder }) => {
    const api = window.electronAPI.deviceLink;
    let online = true;
    const tasks = taskCount === 0 ? [] : [{
      id: 'synthetic-task',
      title: 'Synthetic task',
      workingDir: null,
      model: 'gpt-x',
      status: 'active',
      agentKind: 'codex',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }];
    invoke.mockImplementation(async (peer, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      return peer === 'slow' && channel === 'local-db:sessions:list' ? tasks : [];
    });
    const presence = new Set<Listener>();
    vi.mocked(api.listDevices).mockImplementation(async () => ({
      devices: peers.map((peer) => ({
        ...peer,
        online: peer.deviceId === 'slow' ? online : true,
        platform: 'darwin',
        appVersion: 'test',
        lastSeenAt: null,
        busy: false,
        controlEnabled: true,
      })),
    }));
    api.onPresenceChanged = (listener) => {
      presence.add(listener);
      return () => { presence.delete(listener); };
    };

    setSelectedMachineIdTransient(['slow']);
    onTestFinished(() => setSelectedMachineIdTransient(MACHINE_ALL));
    const { result } = renderHook(() => {
      useDeviceLinkRemoteProjects();
      return useSelectedMachinePlaceholder();
    });
    await settle();
    const listRequests = () => invoke.mock.calls.filter(
      ([peer, channel]) => peer === 'slow' && channel === 'local-db:sessions:list',
    );
    expect(listRequests()).toHaveLength(1);
    expect(remoteProjectsStore.getDeviceList()).toContainEqual(expect.objectContaining({
      deviceId: 'slow', sessionCount: taskCount, connected: true,
    }));
    expect(result.current).toBeNull();

    const setPresence = (next: boolean) => act(() => {
      online = next;
      for (const listener of presence) {
        listener({ deviceId: 'slow', deviceName: 'slow', online, remoteControlEnabled: true });
      }
    });
    vi.mocked(evictDeviceProviders).mockClear();
    vi.mocked(evictDeviceCapabilities).mockClear();
    setPresence(false);
    await settle();
    expect(result.current).toBe(offlinePlaceholder);
    expect(evictDeviceProviders).toHaveBeenLastCalledWith('slow', { retainDisplaySnapshot: true, keepIdle: true });
    expect(evictDeviceCapabilities).toHaveBeenLastCalledWith('slow', { retainDisplaySnapshot: true, keepIdle: true });
    expect(remoteProjectsStore.getDeviceSessions('slow').map((task) => task.id)).toEqual(
      tasks.map((task) => task.id),
    );
    expect(listRequests()).toHaveLength(1);

    const reopenedSidebar = renderHook(() => useSelectedMachinePlaceholder());
    expect(reopenedSidebar.result.current).toBe(offlinePlaceholder);

    setPresence(true);
    await settle();
    expect(listRequests()).toHaveLength(2);
    expect(remoteProjectsStore.getDeviceList()).toContainEqual(expect.objectContaining({
      deviceId: 'slow', sessionCount: taskCount, connected: true,
    }));
    expect(result.current).toBeNull();

    vi.mocked(evictDeviceProviders).mockClear();
    vi.mocked(evictDeviceCapabilities).mockClear();
    act(() => {
      for (const listener of presence) {
        listener({ deviceId: 'slow', deviceName: 'slow', online: true, remoteControlEnabled: false });
      }
    });
    await settle();
    expect(evictDeviceProviders).toHaveBeenLastCalledWith('slow', { keepIdle: true });
    expect(evictDeviceCapabilities).toHaveBeenLastCalledWith('slow', { keepIdle: true });
  });

  it.each(['maker:agents:changed', 'provider-group:changed', 'maker:provider:changed'])(
    'refreshes the affected catalog on %s without reopening a retired target', async (channel) => {
      setDataOwnerGeneration('test-owner', 1);
      onTestFinished(() => setDataOwnerGeneration(null));
      renderHook(() => useDeviceLinkRemoteProjects());
      await settle();
      vi.mocked(prefetchDeviceProviders).mockClear();
      vi.mocked(prefetchDeviceCapabilities).mockClear();
      vi.mocked(evictDeviceProviders).mockClear();
      act(() => listeners.onRemotePush({ deviceId: 'healthy', channel, payload: {} }));
      await settle();
      expect(prefetchDeviceProviders).toHaveBeenCalledExactlyOnceWith('healthy');
      expect(prefetchDeviceCapabilities).toHaveBeenCalledExactlyOnceWith('healthy');

      vi.mocked(prefetchDeviceProviders).mockClear();
      vi.mocked(prefetchDeviceCapabilities).mockClear();
      act(() => listeners.onRemotePush({ deviceId: 'healthy', channel,
        payload: { providerContinuity: { stale: true, remainingMs: 0 } } }));
      await settle();
      expect(evictDeviceProviders).toHaveBeenLastCalledWith('healthy', { retainDisplaySnapshot: false, keepIdle: true });
      expect(prefetchDeviceProviders).not.toHaveBeenCalled();
      expect(prefetchDeviceCapabilities).not.toHaveBeenCalled();
    },
  );

  it('late catalog completion cannot clear a newer revocation', async () => {
    const old = deferred<void>();
    vi.mocked(prefetchDeviceGitSafetySettings).mockImplementation((peer) =>
      peer === 'slow' ? old.promise : Promise.resolve(),
    );
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(prefetchDeviceGitSafetySettings).toHaveBeenCalledWith('slow');
    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    expect(revokedDevicesStore.has('slow')).toBe(true);
    old.resolve();
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
  });

  it('slow subscription does not delay a healthy peer, and disable cancels queued bootstrap', async () => {
    const slow = deferred<object>();
    subscribe.mockImplementation((peer: string) =>
      peer === 'slow' ? slow.promise : Promise.resolve({}),
    );
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    act(() =>
      listeners.onResponsivenessChanged({ deviceId: 'slow', unresponsive: false, recovered: true }),
    );
    act(() => control(false));
    slow.resolve({});
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(1);
    expect(invoke.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(0);
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
  });

  it('clearing failure state does not bootstrap, but genuine recovery does', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    subscribe.mockClear();
    act(() =>
      listeners.onResponsivenessChanged({
        deviceId: 'slow',
        unresponsive: false,
        recovered: false,
      }),
    );
    await settle();
    expect(subscribe).not.toHaveBeenCalled();
    act(() =>
      listeners.onResponsivenessChanged({ deviceId: 'slow', unresponsive: false, recovered: true }),
    );
    await settle();
    expect(subscribe).toHaveBeenCalledExactlyOnceWith('slow', ['sessions']);
  });

  it('transient sessions subscribe failure is retried by the periodic reconcile', async () => {
    subscribe.mockImplementation((peer: string) =>
      peer === 'slow' && subscribe.mock.calls.filter(([p]) => p === 'slow').length === 1
        ? Promise.reject(new Error('[DEVICE_LINK_BUSY] request expired before socket write'))
        : Promise.resolve({}),
    );
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(1);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(2);
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'healthy')).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(2);
  });

  async function startPendingResubscribe() {
    const retry = deferred<object>();
    let slowCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    subscribe.mockImplementation((peer: string) => {
      if (peer !== 'slow') return Promise.resolve({});
      slowCalls += 1;
      if (slowCalls === 1) {
        return Promise.reject(new Error('[DEVICE_LINK_BUSY] request expired before socket write'));
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const pending = slowCalls === 2 ? retry.promise : Promise.resolve({});
      return pending.finally(() => {
        inFlight -= 1;
      });
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(2);
    return { retry, maxInFlight: () => maxInFlight };
  }

  it('a late resubscribe revocation cannot remove a device that re-entered', async () => {
    const { retry } = await startPendingResubscribe();
    act(() => control(false));
    act(() => control(true));
    await settle();
    retry.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] old connection'));
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(3);
  });

  it('a bootstrap requested during resubscribe waits instead of subscribing concurrently', async () => {
    const { retry, maxInFlight } = await startPendingResubscribe();
    act(() =>
      listeners.onResponsivenessChanged({ deviceId: 'slow', unresponsive: false, recovered: true }),
    );
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(2);
    retry.resolve({});
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(3);
    expect(maxInFlight()).toBe(1);
  });

  it('unsupported sessions subscribe is not retried', async () => {
    subscribe.mockImplementation((peer: string) =>
      peer === 'slow'
        ? Promise.reject(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old peer'))
        : Promise.resolve({}),
    );
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(1);
  });

  it.each(['cache', 'settings'])('excludes disabled shards with an incomplete directory when %s arrives first', async (first) => {
    const cache = deferred<Awaited<ReturnType<typeof readCachedSessionList>>>();
    const settings = deferred<object>();
    vi.mocked(readCachedSessionList).mockReturnValueOnce(cache.promise);
    getState.mockReturnValueOnce(settings.promise);
    vi.mocked(window.electronAPI.deviceLink.listDevices).mockResolvedValue({
      devices: [], stale: first === 'cache', partial: first === 'settings',
    } as never);
    vi.mocked(clearCachedDevice).mockClear();
    const hydrate = vi.spyOn(remoteProjectsStore, 'hydrateFromCache');
    onTestFinished(() => hydrate.mockRestore());
    renderHook(() => useDeviceLinkRemoteProjects());
    const resolveCache = () => cache.resolve(peers.map(({ deviceId }) => ({
      deviceId, deviceName: deviceId, sessions: [{ id: deviceId }],
    })) as never);
    const resolveSettings = () => settings.resolve({ linkStatus: 'online', disabledControlDeviceIds: ['slow'] });
    if (first === 'cache') resolveCache();
    else resolveSettings();
    await settle();
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    if (first === 'cache') resolveSettings();
    else resolveCache();
    await settle();
    expect(hydrate.mock.calls.flatMap(([rows]) => rows.map(row => row.deviceId))).toEqual(['healthy']);
    expect(remoteProjectsStore.getAllDeviceIds()).toEqual(['healthy']);
    expect(clearCachedDevice).toHaveBeenCalledWith('slow');
    expect(clearCachedDevice).not.toHaveBeenCalledWith('healthy');
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('does not let early presence start a disabled bootstrap before local settings arrive', async () => {
    const settings = deferred<object>();
    getState.mockReturnValueOnce(settings.promise);
    renderHook(() => useDeviceLinkRemoteProjects());
    act(() => listeners.onPresenceChanged({ ...peers[0], deviceName: 'slow' }));
    await settle();
    expect(subscribe).not.toHaveBeenCalled();
    settings.resolve({ linkStatus: 'online', disabledControlDeviceIds: ['slow'] });
    await settle();
    expect(subscribe.mock.calls.map(([id]) => id)).toEqual(['healthy']);
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('stops a locally denied bootstrap before reads and resumes only on enable', async () => {
    subscribe.mockRejectedValueOnce(new Error('[DEVICE_LINK_CONTROL_DISABLED] disabled'));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    act(() => listeners.onPresenceChanged({ ...peers[0], deviceName: 'slow' }));
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(1);
    expect(invoke.mock.calls.some(([peer]) => peer === 'slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
    act(() => control(true));
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(2);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

  it('late initial settings cannot undo a disable notification', async () => {
    const initial = deferred<object>();
    getState.mockReturnValue(initial.promise);
    renderHook(() => useDeviceLinkRemoteProjects());
    act(() => control(false));
    initial.resolve({ linkStatus: 'online', disabledControlDeviceIds: [] });
    await settle();
    expect(subscribe.mock.calls.map(([peer]) => peer)).toEqual(['healthy']);
  });

  it('disable/re-enable waits for the old subscription and rejects its late revocation', async () => {
    const old = deferred<object>();
    subscribe.mockImplementationOnce(() => old.promise);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    act(() => control(false));
    act(() => control(true));
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(1);
    old.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] old connection'));
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(2);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
  });
  it('applies remote run bindings and settlements ahead of a late schedule snapshot', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    const snapshot = deferred<unknown>();
    invoke.mockImplementation(async (peer, channel) => {
      if (channel !== 'maker:schedule:list-sidebar-index-runs') return [];
      return peer === 'healthy' ? snapshot.promise : { runs: [] };
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    const rows = renderHook(() => useRemoteRunningScheduleRows());
    await settle();
    const push = (type: string, runId: string) => act(() => listeners.onRemotePush({
      deviceId: 'healthy', channel: 'maker:schedule:event',
      payload: { type, scheduleId: 'job', runId, sessionId: 'task' },
    }));
    push('session-bound', 'first');
    expect([...rows.result.current]).toEqual(['healthy:task']);
    push('completed', 'first');
    expect(rows.result.current.size).toBe(0);
    push('session-bound', 'second');
    snapshot.resolve({ runs: [], inflightPolicies: [
      { runId: 'first', sessionId: 'task', silenced: true },
      { runId: 'third', sessionId: 'restored', silenced: true },
    ] });
    await settle();
    expect(rows.result.current).toEqual(new Set(['healthy:task', 'healthy:restored']));
    push('failed', 'second');
    expect([...rows.result.current]).toEqual(['healthy:restored']);
    act(() => remoteProjectsStore.markDeviceDisconnected('healthy'));
    push('session-bound', 'late');
    expect(rows.result.current.size).toBe(0);
  });

  it('coalesces a remote schedule event burst into one index read after a quiet period', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const indexReads = () =>
      invoke.mock.calls.filter(([peer, channel]) => peer === 'healthy' && channel === 'maker:schedule:list-sidebar-index-runs');
    invoke.mockClear();
    const event = (type: string, runId: string) =>
      act(() =>
        listeners.onRemotePush({
          deviceId: 'healthy',
          channel: 'maker:schedule:event',
          payload: { type, scheduleId: 's1', runId, sessionId: '' },
        }),
      );
    event('fired', 'r1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    event('skipped', 'r1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(indexReads()).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(indexReads()).toHaveLength(1);

    invoke.mockClear();
    for (let i = 0; i < 6; i++) {
      event(i % 2 ? 'skipped' : 'fired', `r${i}`);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
    }
    expect(indexReads()).toHaveLength(1);
  });

  it('patches nextFireAt with zero index reads on modern peers across >=2 60s skip ticks while keeping bounded legacy reads, dropped-frame, and failure recovery', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    let healthyNextFireAt = 60_000;
    let slowNextFireAt = 60_000;
    let healthyFailed = false;
    let pendingHealthyIndex: ReturnType<typeof deferred<unknown>> | undefined;
    const sessionRow = (id: string) => ({
      id,
      title: `Task ${id}`,
      workingDir: null,
      model: 'gpt-x',
      status: 'active',
      agentKind: 'codex',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    invoke.mockImplementation(async (peer: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        return peer === 'healthy'
          ? [sessionRow('s-healthy'), sessionRow('s-other')]
          : [sessionRow('s-slow')];
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        if (peer === 'healthy' && pendingHealthyIndex) return pendingHealthyIndex.promise;
        const nextFireAt = peer === 'healthy' ? healthyNextFireAt : slowNextFireAt;
        const runs: Array<Record<string, unknown>> = [
          {
            runId: 'r-seed',
            scheduleId: 's1',
            scheduleName: 'PR Watch',
            scheduleStatus: 'active',
            sessionId: peer === 'healthy' ? 's-healthy' : 's-slow',
            status: 'success',
            firedAt: 1_000,
            finishedAt: 1_050,
            readAt: 1_050,
            nextFireAt,
          },
        ];
        if (peer === 'healthy' && healthyFailed) {
          runs.push({
            runId: 'r-fail',
            scheduleId: 's1',
            scheduleName: 'PR Watch',
            scheduleStatus: 'active',
            sessionId: 's-healthy',
            status: 'failed',
            firedAt: 180_000,
            finishedAt: 180_030,
            errorMsg: 'check error',
            nextFireAt,
          });
        }
        return { runs };
      }
      return [];
    });

    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBe(60_000);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-slow')?.nextFireAt).toBe(60_000);

    const indexReads = (peer: string) =>
      invoke.mock.calls.filter(
        ([p, ch]) => p === peer && ch === 'maker:schedule:list-sidebar-index-runs',
      ).length;
    invoke.mockClear();

    for (const [idx, firedAt] of [60_000, 120_000].entries()) {
      const runId = `r-tick-${idx + 1}`;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
      healthyNextFireAt = firedAt + 60_000;
      slowNextFireAt = firedAt + 60_000;

      act(() => {
        listeners.onRemotePush({
          deviceId: 'healthy',
          channel: 'maker:schedule:event',
          payload: { type: 'fired', scheduleId: 's1', runId },
        });
        listeners.onRemotePush({
          deviceId: 'healthy',
          channel: 'maker:schedule:event',
          payload: {
            type: 'skipped',
            scheduleId: 's1',
            runId,
            sessionId: '',
            lastFiredAt: firedAt,
            lastFinishedAt: firedAt + 20,
            nextFireAt: healthyNextFireAt,
            preRunCheckSucceeded: true,
          },
        });
        listeners.onRemotePush({
          deviceId: 'slow',
          channel: 'maker:schedule:event',
          payload: { type: 'fired', scheduleId: 's1', runId },
        });
        listeners.onRemotePush({
          deviceId: 'slow',
          channel: 'maker:schedule:event',
          payload: { type: 'skipped', scheduleId: 's1', runId, sessionId: '' },
        });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      act(() => {
        listeners.onRemotePush({
          deviceId: 'healthy',
          channel: 'maker:schedule:event',
          payload: { type: 'changed', scheduleId: 's1', skippedRunId: runId },
        });
        listeners.onRemotePush({
          deviceId: 'slow',
          channel: 'maker:schedule:event',
          payload: { type: 'changed', scheduleId: 's1' },
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50_000);
      });
    }

    expect(indexReads('healthy')).toBe(0);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBe(180_000);
    expect(indexReads('slow')).toBeGreaterThanOrEqual(2);
    expect(indexReads('slow')).toBeLessThanOrEqual(4);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-slow')?.nextFireAt).toBe(180_000);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    healthyNextFireAt = 240_000;
    act(() =>
      listeners.onRemotePush({
        deviceId: 'healthy',
        channel: 'maker:schedule:event',
        payload: { type: 'fired', scheduleId: 's1', runId: 'r-drop' },
      }),
    );
    act(() =>
      listeners.onRemotePush({
        deviceId: 'healthy',
        channel: 'maker:schedule:event',
        payload: { type: 'changed', scheduleId: 's1', skippedRunId: 'r-drop' },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexReads('healthy')).toBe(1);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBe(240_000);

    healthyFailed = true;
    healthyNextFireAt = 300_000;
    act(() =>
      listeners.onRemotePush({
        deviceId: 'healthy',
        channel: 'maker:schedule:event',
        payload: { type: 'failed', scheduleId: 's1', runId: 'r-fail', sessionId: '' },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.hasFailedRun).toBe(true);
    const readsBeforeRecovery = indexReads('healthy');

    healthyFailed = false;
    healthyNextFireAt = 360_000;
    act(() =>
      listeners.onRemotePush({
        deviceId: 'healthy',
        channel: 'maker:schedule:event',
        payload: {
          type: 'skipped',
          scheduleId: 's1',
          runId: 'r-rec',
          sessionId: '',
          lastFiredAt: 300_000,
          lastFinishedAt: 300_020,
          nextFireAt: 360_000,
          preRunCheckSucceeded: true,
        },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexReads('healthy')).toBe(readsBeforeRecovery + 1);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.hasFailedRun).toBe(false);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBe(360_000);

    const beforeLateRead = indexReads('healthy');
    const lateIndex = deferred<unknown>();
    pendingHealthyIndex = lateIndex;
    const pushHealthySchedule = (payload: object) =>
      act(() => listeners.onRemotePush({ deviceId: 'healthy', channel: 'maker:schedule:event', payload }));
    pushHealthySchedule({ type: 'fired', scheduleId: 's1', runId: 'r-late-index' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexReads('healthy')).toBe(beforeLateRead + 1);
    pushHealthySchedule({
      type: 'skipped', scheduleId: 's1', runId: 'r-late-index', sessionId: '',
      lastFinishedAt: 372_000, nextFireAt: 420_000, preRunCheckSucceeded: true,
    });
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBe(420_000);
    pendingHealthyIndex = undefined;
    lateIndex.resolve({ runs: [
      {
        runId: 'r-seed', scheduleId: 's1', scheduleName: 'PR Watch', scheduleStatus: 'active',
        sessionId: 's-healthy', status: 'success', firedAt: 1_000,
      },
      {
        runId: 'r-other', scheduleId: 's2', scheduleName: 'Another watch', scheduleStatus: 'active',
        sessionId: 's-other', status: 'success', firedAt: 2_000, nextFireAt: 500_000,
      },
    ] });
    await settle();
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBe(420_000);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-other')?.nextFireAt).toBe(500_000);
    pushHealthySchedule({ type: 'changed', scheduleId: 's1', skippedRunId: 'r-late-index' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexReads('healthy')).toBe(beforeLateRead + 1);

    const nextIndex = deferred<unknown>();
    pendingHealthyIndex = nextIndex;
    pushHealthySchedule({ type: 'changed', scheduleId: 's2' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexReads('healthy')).toBe(beforeLateRead + 2);
    pushHealthySchedule({
      type: 'skipped', scheduleId: 's1', runId: 'r-follow-up', sessionId: '',
      lastFinishedAt: 421_000, nextFireAt: 480_000, preRunCheckSucceeded: true,
    });
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBe(480_000);
    pushHealthySchedule({ type: 'fired', scheduleId: 's1', runId: 'r-newer' });
    pendingHealthyIndex = undefined;
    nextIndex.resolve({ runs: [{
      runId: 'r-newer', scheduleId: 's1', scheduleName: 'PR Watch', scheduleStatus: 'active',
      sessionId: 's-healthy', status: 'running', firedAt: 480_000,
    }] });
    await settle();
    expect(remoteProjectsStore.getSessionScheduleInfo('s-healthy')?.nextFireAt).toBeUndefined();
  });

  it('reloads and clears failure when a non-primary failed schedule on a multi-schedule remote session recovers', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    let failedActive = true;
    let failedNextFireAt = 100_000;
    const sessionRow = (id: string) => ({
      id,
      title: `Task ${id}`,
      workingDir: null,
      model: 'gpt-x',
      status: 'active',
      agentKind: 'codex',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    invoke.mockImplementation(async (peer: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return peer === 'healthy' ? [sessionRow('s-multi')] : [];
      if (channel === 'maker:schedule:list-sidebar-index-runs' && peer === 'healthy') {
        const runs: Array<Record<string, unknown>> = [
          ...(failedActive ? [{
            runId: 'r-fail-a',
            scheduleId: 'sched-a',
            scheduleName: 'Gate A',
            scheduleStatus: 'active',
            sessionId: 's-multi',
            status: 'failed',
            firedAt: 10_000,
            finishedAt: 10_050,
            nextFireAt: failedNextFireAt,
            errorMsg: 'pre-run hook failed',
          }] : []),
          {
            runId: 'r-ok-b',
            scheduleId: 'sched-b',
            scheduleName: 'Watch B',
            scheduleStatus: 'active',
            sessionId: 's-multi',
            status: 'success',
            firedAt: 20_000,
            finishedAt: 20_050,
            readAt: 20_050,
            nextFireAt: 200_000,
          },
        ];
        return { runs };
      }
      return [];
    });

    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const initial = remoteProjectsStore.getSessionScheduleInfo('s-multi');
    expect(initial?.scheduleId).toBe('sched-b');
    expect(initial?.latestFailedRun?.scheduleId).toBe('sched-a');
    expect(initial?.failedScheduleIds).toEqual(['sched-a']);

    const indexReads = () => invoke.mock.calls.filter(
      ([peer, ch]) => peer === 'healthy' && ch === 'maker:schedule:list-sidebar-index-runs',
    ).length;
    invoke.mockClear();

    failedNextFireAt = 160_000;
    act(() => listeners.onRemotePush({
      deviceId: 'healthy',
      channel: 'maker:schedule:event',
      payload: {
        type: 'skipped',
        scheduleId: 'sched-a',
        runId: 'r-backoff-a',
        sessionId: '',
        lastFiredAt: 100_000,
        lastFinishedAt: 100_020,
        nextFireAt: failedNextFireAt,
      },
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexReads()).toBe(0);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-multi')?.latestFailedRun?.nextFireAt).toBe(160_000);

    const pendingIndex = remoteProjectsStore.beginDeviceScheduleIndexRead('healthy');
    act(() => {
      remoteProjectsStore.patchDeviceScheduleTiming('healthy', {
        scheduleId: 'sched-a', lastFinishedAt: 100_020, nextFireAt: 160_000,
      });
      pendingIndex.commit(new Map([['s-multi', {
        ...initial!,
        latestFailedRun: {
          ...initial!.latestFailedRun!,
          runId: 'r-new-fail-a', firedAt: 120_000, finishedAt: 120_050, nextFireAt: 210_000,
        },
      }]]));
      pendingIndex.release();
    });
    expect(remoteProjectsStore.getSessionScheduleInfo('s-multi')?.latestFailedRun?.nextFireAt).toBe(210_000);

    failedActive = false;
    failedNextFireAt = 220_000;
    act(() => listeners.onRemotePush({
      deviceId: 'healthy',
      channel: 'maker:schedule:event',
      payload: {
        type: 'skipped',
        scheduleId: 'sched-a',
        runId: 'r-recover-a',
        sessionId: '',
        lastFiredAt: 160_000,
        lastFinishedAt: 160_020,
        nextFireAt: failedNextFireAt,
        preRunCheckSucceeded: true,
      },
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexReads()).toBe(1);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-multi')?.hasFailedRun).toBe(false);
    expect(remoteProjectsStore.getSessionScheduleInfo('s-multi')?.latestFailedRun).toBeUndefined();
  });

  it('re-reads the run index on the periodic reconcile only every 5 minutes or after skipped events', async () => {
    vi.setSystemTime(Date.now() + 10 * 60_000);
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const reads = (channel: string) =>
      invoke.mock.calls.filter(([peer, ch]) => peer === 'healthy' && ch === channel).length;
    const minute = async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
    };
    invoke.mockClear();
    for (let i = 0; i < 4; i++) await minute();
    expect(reads('local-db:sessions:list')).toBeGreaterThanOrEqual(3);
    expect(reads('maker:schedule:list-sidebar-index-runs')).toBe(0);
    await minute();
    await minute();
    expect(reads('maker:schedule:list-sidebar-index-runs')).toBe(1);

    const visibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    onTestFinished(() => visibility('visible'));
    act(() => visibility('hidden'));
    act(() =>
      listeners.onRemotePush({
        deviceId: 'healthy',
        channel: 'maker:schedule:event',
        payload: { type: 'fired', scheduleId: 's1', runId: 'r9' },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    invoke.mockClear();
    act(() => visibility('visible'));
    await settle();
    expect(reads('maker:schedule:list-sidebar-index-runs')).toBe(1);
  });

  it('counts only successful index reads and keeps events skipped during an in-flight read', async () => {
    vi.setSystemTime(Date.now() + 20 * 60_000);
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    const visibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    onTestFinished(() => visibility('visible'));
    const missedEvent = (runId: string) =>
      act(() =>
        listeners.onRemotePush({
          deviceId: 'healthy',
          channel: 'maker:schedule:event',
          payload: { type: 'fired', scheduleId: 's1', runId },
        }),
      );
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const indexReads = () =>
      invoke.mock.calls.filter(([peer, ch]) => peer === 'healthy' && ch === 'maker:schedule:list-sidebar-index-runs').length;

    act(() => visibility('hidden'));
    missedEvent('r1');
    invoke.mockImplementation(async (_peer, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') throw new Error('[DEVICE_LINK_TIMEOUT] index');
      return [];
    });
    invoke.mockClear();
    act(() => visibility('visible'));
    await settle();
    expect(indexReads()).toBe(1);
    const index = deferred<unknown>();
    invoke.mockImplementation(async (_peer, channel) =>
      channel === 'maker:schedule:list-sidebar-index-runs' ? index.promise : []);
    invoke.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(70_000);
    });
    expect(indexReads()).toBe(1);

    act(() => visibility('hidden'));
    missedEvent('r2');
    index.resolve({ runs: [] });
    await settle();
    invoke.mockImplementation(async (_peer, channel) =>
      channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : []);
    invoke.mockClear();
    act(() => visibility('visible'));
    await settle();
    expect(indexReads()).toBe(1);
  });
});

describe('wake-from-sleep recovery', () => {
  const listDevices = () => window.electronAPI.deviceLink.listDevices as ReturnType<typeof vi.fn>;
  const healthyCalls = () => ({
    subscribe: subscribe.mock.calls.filter(([peer]) => peer === 'healthy').length,
    list: invoke.mock.calls.filter(([peer, channel]) => peer === 'healthy' && channel === 'local-db:sessions:list').length,
  });
  const connected = () => remoteProjectsStore.getDeviceIds();
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  it('a stale directory reporting a reachable device offline does not strand it after wake', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['slow', 'healthy']));

    act(() => listeners.onStatusChanged({ status: 'connecting' }));
    await advance(20_000);
    expect(connected()).toEqual([]);

    listDevices().mockResolvedValueOnce({
      devices: [{ ...peers[0], online: false }, peers[1]],
      stale: true,
    });
    act(() => listeners.onStatusChanged({ status: 'online' }));
    await settle();
    act(() => listeners.onStatusChanged({
      status: 'online', directDataDeviceIds: ['slow'], dataPathChangedDeviceId: 'slow',
    }));
    await advance(30_000);

    expect(connected()).toEqual(expect.arrayContaining(['slow', 'healthy']));
  });

  it('a reachable device dropped by an offline report recovers through a retried directory read', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const before = healthyCalls();

    act(() => listeners.onPresenceChanged({
      deviceId: 'slow', deviceName: 'slow', online: false, remoteControlEnabled: false,
    }));
    await settle();
    expect(connected()).not.toContain('slow');

    listDevices().mockClear();
    listDevices()
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] directory unavailable'))
      .mockResolvedValue({ devices: peers });
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await advance(10_000);

    expect(connected()).toContain('slow');
    const reads = listDevices().mock.calls.length;
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(reads).toBeLessThanOrEqual(3);
    await advance(120_000);
    expect(listDevices().mock.calls.length).toBe(reads);
    expect(healthyCalls().subscribe).toBe(before.subscribe);
  });

  it('recoveries of several dropped devices share one in-flight directory read', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    for (const deviceId of ['slow', 'healthy']) {
      act(() => listeners.onPresenceChanged({ deviceId, deviceName: deviceId, online: false, remoteControlEnabled: false }));
    }
    await settle();
    expect(connected()).toEqual([]);

    const directory = deferred<{ devices: typeof peers }>();
    listDevices().mockClear();
    listDevices().mockReturnValue(directory.promise);
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await advance(2_000);
    act(() => listeners.onPeerLinkReopened({ deviceId: 'healthy' }));
    await advance(2_000);
    expect(listDevices()).toHaveBeenCalledTimes(1);

    directory.resolve({ devices: peers });
    await settle();
    expect(connected()).toEqual(expect.arrayContaining(['slow', 'healthy']));
  });

  it.each([
    { kind: 'an unavailable peer', failure: '[DEVICE_LINK_UNAVAILABLE] not yet', maxLists: 10, recoveryMs: 130_000 },
    { kind: 'a permanent channel rejection', failure: '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not yet', maxLists: 1, recoveryMs: 4 * 60_000 + 130_000 },
  ])('a failed bootstrap is completed without user activity, with bounded retries, after $kind', async ({ failure, maxLists, recoveryMs }) => {
    let slowAvailable = false;
    invoke.mockImplementation(async (peer, channel) => {
      if (peer === 'slow' && channel === 'local-db:sessions:list' && !slowAvailable) {
        throw new Error(failure);
      }
      return channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [];
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(connected()).toEqual(['healthy']);
    const slowLists = () =>
      invoke.mock.calls.filter(([peer, channel]) => peer === 'slow' && channel === 'local-db:sessions:list').length;

    await advance(6 * 60_000);
    expect(slowLists()).toBeLessThanOrEqual(maxLists);

    slowAvailable = true;
    await advance(recoveryMs);
    expect(connected()).toEqual(expect.arrayContaining(['slow', 'healthy']));
  });
});

describe('stale device directory', () => {
  const stalePeers = () => peers.map((peer) => ({ ...peer, online: false }));

  it('keeps an online peer in the sync list when the directory only has a stale snapshot', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    let stale = false;
    listDevices.mockImplementation(async () => (stale
      ? { devices: stalePeers(), stale: true }
      : { devices: peers }));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);

    stale = true;
    act(() => listeners.onStatusChanged({ status: 'connecting', directDataDeviceIds: [] }));
    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();

    invoke.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(
      invoke.mock.calls.filter(([peer, channel]) => peer === 'healthy' && channel === 'local-db:sessions:list'),
    ).not.toHaveLength(0);
  });

  it('re-reads the directory with backoff until a fresh directory arrives', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    let stale = true;
    listDevices.mockImplementation(async () => (stale
      ? { devices: stalePeers(), stale: true }
      : { devices: peers }));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const initial = listDevices.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial + 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial + 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial + 2);

    stale = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    const afterFresh = listDevices.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(listDevices.mock.calls.length).toBe(afterFresh);
  });

  it('stops re-reading the directory once it is authoritatively invalidated', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    listDevices.mockRejectedValue(new Error('forbidden'));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const initial = listDevices.mock.calls.length;
    expect(initial).toBeGreaterThan(0);

    act(() => listeners.onDeviceDirectoryInvalidated({}));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial);
  });

  it('stops re-reading the directory when listDevices fails with a terminal IPC error', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    listDevices.mockRejectedValue(
      new Error("Error invoking remote method 'deviceLink:listDevices': Error: [NOT_FOUND] directory gone"),
    );
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const initial = listDevices.mock.calls.length;
    expect(initial).toBeGreaterThan(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial);

    act(() => listeners.onStatusChanged({ status: 'connecting', directDataDeviceIds: [] }));
    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();
    expect(listDevices.mock.calls.length).toBeGreaterThan(initial);
  });

  it('retries the state probe without reading the directory while the link status is unknown', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    listDevices.mockRejectedValue(new Error('directory unavailable'));
    getState.mockRejectedValue(new Error('getState unavailable'));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(listDevices).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(getState.mock.calls.length).toBeGreaterThan(1);
    expect(listDevices).not.toHaveBeenCalled();

    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(1);
  });

  it('settles a cold-cache device the stale snapshot reports as offline', async () => {
    vi.mocked(readCachedSessionList).mockImplementation(async () => ([
      { deviceId: 'cached', deviceName: 'cached', sessions: [{ id: 's-cached' }] },
    ]) as never);
    onTestFinished(() => {
      vi.mocked(readCachedSessionList).mockImplementation(async () => []);
    });
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    listDevices.mockImplementation(async () => ({
      devices: [{ deviceId: 'cached', name: 'cached', online: false, remoteControlEnabled: false, isSelf: false }],
      stale: true,
    }));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const status = () => remoteProjectsStore.getDeviceSessions('cached')[0]?.deviceLinkConnectionStatus;
    expect(status()).toBe('disconnected');
  });

  it('waits for the server retry deadline before re-reading a rate-limited directory', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    const deadline = Date.now() + 30_000;
    listDevices.mockImplementation(async () => ({
      devices: stalePeers(), stale: true, retryAtMs: deadline,
    }));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const initial = listDevices.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial + 1);
  });

  it('chunks a retry deadline beyond the 32-bit timer limit instead of tight-looping', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    const deadline = Date.now() + 3_000_000_000;
    listDevices.mockImplementation(async () => ({
      devices: stalePeers(), stale: true, retryAtMs: deadline,
    }));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const delays = setTimeoutSpy.mock.calls
      .map((call) => call[1])
      .filter((value): value is number => typeof value === 'number');
    expect(delays.length).toBeGreaterThan(0);
    expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
    const initial = listDevices.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000_000);
    });
    expect(listDevices.mock.calls.length).toBe(initial);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    });
    expect(listDevices.mock.calls.length).toBe(initial);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(listDevices.mock.calls.length).toBe(initial + 1);
  });

  it('clears the server retry deadline when the relay stops', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    const deadline = Date.now() + 60_000;
    listDevices.mockImplementation(async () => ({
      devices: stalePeers(), stale: true, retryAtMs: deadline,
    }));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();

    act(() => listeners.onStatusChanged({ status: 'stopped', directDataDeviceIds: [] }));
    listDevices.mockImplementation(async () => {
      throw new Error('relay unavailable');
    });
    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();
    const afterOnline = listDevices.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(listDevices.mock.calls.length).toBe(afterOnline + 1);
  });

  it('keeps a healthy peer unaware of a silent peer and a throttled directory', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    const deadline = Date.now() + 30_000;
    let stale = false;
    listDevices.mockImplementation(async () => (stale
      ? { devices: stalePeers(), stale: true, retryAtMs: deadline }
      : { devices: peers }));

    subscribe.mockImplementation((peer: string) =>
      peer === 'slow' ? new Promise(() => {}) : Promise.resolve({}));

    const row = (id: string) => ({
      id,
      title: `t-${id}`,
      workingDir: null,
      model: 'gpt-x',
      status: 'active',
      agentKind: 'codex',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const inflight = deferred<unknown[]>();
    let healthyReads = 0;
    invoke.mockImplementation(async (peer: string, channel: string) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      if (peer !== 'healthy' || channel !== 'local-db:sessions:list') return [];
      healthyReads += 1;
      if (healthyReads === 1) return [row('s-healthy')];
      return inflight.promise;
    });

    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.getDeviceSessions('healthy').map((session) => session.id)).toEqual(['s-healthy']);

    stale = true;
    act(() => listeners.onStatusChanged({ status: 'connecting', directDataDeviceIds: [] }));
    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();

    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
    expect(remoteProjectsStore.getDeviceSessions('healthy').map((session) => session.id)).toEqual(['s-healthy']);

    const readsAfterFlap = listDevices.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(listDevices.mock.calls.length).toBe(readsAfterFlap);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(listDevices.mock.calls.length).toBe(readsAfterFlap + 1);

    expect(remoteProjectsStore.getDeviceSessions('healthy').map((session) => session.id)).toEqual(['s-healthy']);
    inflight.resolve([row('s-healthy-2')]);
    await settle();
    expect(
      remoteProjectsStore.getDeviceSessions('healthy').map((session) => session.id),
    ).toEqual(['s-healthy-2']);
    expect(remoteProjectsStore.getDeviceSessions('healthy')[0].deviceLinkConnectionStatus).toBe('connected');

    invoke.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(
      invoke.mock.calls.filter(([peer, channel]) => peer === 'healthy' && channel === 'local-db:sessions:list'),
    ).not.toHaveLength(0);
  });});

describe('explicit machine selection', () => {
  const lists = (peer: string) =>
    invoke.mock.calls.filter(([p, channel]) => p === peer && channel === 'local-db:sessions:list').length;
  const minutes = async (count: number) => {
    for (let i = 0; i < count; i++) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }
  };
  const select = (selection: MachineSelection) => {
    setSelectedMachineIdTransient(selection);
    onTestFinished(() => setSelectedMachineIdTransient(MACHINE_ALL));
  };

  it('bootstraps every peer once but stops re-listing peers hidden by a local-only selection', async () => {
    select([MACHINE_LOCAL]);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(lists('slow')).toBe(1);
    expect(lists('healthy')).toBe(1);
    expect(remoteProjectsStore.getDeviceIds().sort()).toEqual(['healthy', 'slow']);

    invoke.mockClear();
    await minutes(4);
    expect(lists('slow')).toBe(0);
    expect(lists('healthy')).toBe(0);
  });

  it('keeps re-listing a selected peer while skipping the hidden one', async () => {
    select([MACHINE_LOCAL, 'healthy']);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    invoke.mockClear();
    await minutes(3);
    expect(lists('healthy')).toBeGreaterThanOrEqual(2);
    expect(lists('slow')).toBe(0);
  });

  it.each([
    { label: 'that peer', next: [MACHINE_LOCAL, 'slow'] as MachineSelection },
    { label: 'all machines', next: MACHINE_ALL as MachineSelection },
  ])('refreshes a hidden peer right away when the selection widens to $label', async ({ next }) => {
    select([MACHINE_LOCAL]);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    await minutes(2);
    invoke.mockClear();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => setSelectedMachineIdTransient(next));
    await settle();
    expect(lists('slow')).toBe(1);

    invoke.mockClear();
    await minutes(2);
    expect(lists('slow')).toBeGreaterThanOrEqual(1);
  });

  it('does not refresh peers when the selection only narrows', async () => {
    select(MACHINE_ALL);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    invoke.mockClear();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => setSelectedMachineIdTransient([MACHINE_LOCAL, 'healthy']));
    await settle();
    expect(lists('healthy')).toBe(0);
    expect(lists('slow')).toBe(0);
  });

  it('keeps re-listing a hidden peer while one of its tasks is open in this window', async () => {
    const owner = { dataOwnerId: 'test-owner', generation: 1 };
    setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
    onTestFinished(() => setDataOwnerGeneration(null));
    select([MACHINE_LOCAL]);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();

    const closeTask = registerViewedSessionSource('task-on-slow', null, owner, {
      deviceId: 'slow',
    });
    const closeHiddenPane = registerViewedSessionSource('task-on-healthy', null, owner, {
      deviceId: 'healthy',
      visible: false,
    });
    onTestFinished(closeHiddenPane);
    invoke.mockClear();
    await minutes(3);
    expect(lists('slow')).toBeGreaterThanOrEqual(2);
    expect(lists('healthy')).toBe(0);

    closeTask();
    invoke.mockClear();
    await minutes(3);
    expect(lists('slow')).toBe(0);
  });

  it('keeps re-listing a hidden peer while this window shows it as the active task', async () => {
    select([MACHINE_LOCAL]);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const release = registerActiveViewedSession('task-on-slow', 'slow');
    onTestFinished(release);
    invoke.mockClear();
    await minutes(3);
    expect(lists('slow')).toBeGreaterThanOrEqual(2);
    expect(lists('healthy')).toBe(0);
  });

  it('still retries a failed sessions subscription for a hidden peer', async () => {
    select([MACHINE_LOCAL]);
    subscribe.mockImplementation((peer: string) =>
      peer === 'slow' && subscribe.mock.calls.filter(([p]) => p === 'slow').length === 1
        ? Promise.reject(new Error('[DEVICE_LINK_BUSY] request expired before socket write'))
        : Promise.resolve({}),
    );
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(2);
    invoke.mockClear();
    await minutes(3);
    expect(lists('slow')).toBe(0);
  });
});

describe('late cold-start cache hydrate', () => {
  it.each([
    { standby: true, immediately: 'disconnected', afterGrace: 'disconnected' },
    { standby: false, immediately: 'connecting', afterGrace: 'disconnected' },
  ] as const)('settles cached shards when standby=$standby', async ({ standby, immediately, afterGrace }) => {
    const cache = deferred<Array<{ deviceId: string; deviceName: string; sessions: never[] }>>();
    vi.mocked(readCachedSessionList).mockImplementation(() => cache.promise as never);
    onTestFinished(() => { vi.mocked(readCachedSessionList).mockImplementation(async () => []); });
    getState.mockResolvedValue({
      linkStatus: 'stopped', remoteControlEnabled: true, standby, disabledControlDeviceIds: [],
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    cache.resolve([{ deviceId: 'slow', deviceName: 'slow', sessions: [{ id: 's-1' }] as never[] }]);
    await settle();
    const status = () => remoteProjectsStore.getDeviceSessions('slow')[0]?.deviceLinkConnectionStatus;
    expect(status()).toBe(immediately);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(status()).toBe(afterGrace);
  });

  it('skips initial and control-target listDevices when getState reports stopped and recovers on online', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    getState.mockResolvedValue({
      linkStatus: 'stopped',
      remoteControlEnabled: false,
      standby: false,
      disabledControlDeviceIds: [],
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(listDevices).not.toHaveBeenCalled();

    act(() => control(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(listDevices).not.toHaveBeenCalled();

    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(1);
  });

  it('treats PERMISSION_DENIED as terminal without retrying and ignores stale rejections after online recovery', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    const stale = deferred<{ devices: typeof peers }>();
    listDevices
      .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ devices: peers });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(listDevices).toHaveBeenCalledTimes(1);

    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(2);

    act(() => listeners.onStatusChanged({ status: 'stopped', directDataDeviceIds: [] }));
    act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(3);

    stale.reject(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'));
    await settle();

    act(() => control(true));
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(4);
  });

  it('completes an in-flight directory discovery across peer-only data-path and duplicate online status pushes', async () => {
    const listDevices = window.electronAPI.deviceLink.listDevices as unknown as ReturnType<typeof vi.fn>;
    const pending = deferred<{ devices: typeof peers }>();
    listDevices.mockReturnValueOnce(pending.promise);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(1);

    act(() => {
      listeners.onStatusChanged({
        status: 'online',
        directDataDeviceIds: ['slow'],
        dataPathChangedDeviceId: 'slow',
      });
      listeners.onStatusChanged({ status: 'online', directDataDeviceIds: ['slow'] });
    });
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(1);

    pending.resolve({ devices: peers });
    await settle();
    expect(remoteProjectsStore.getDeviceIds().sort()).toEqual(['healthy', 'slow']);
  });

  it.each(['stopped', 'online'] as const)('retires the previous account before discovering a %s link', async (status) => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    const listDevices = vi.mocked(window.electronAPI.deviceLink.listDevices);
    const previous = deferred<Awaited<ReturnType<typeof listDevices>>>();
    listDevices.mockResolvedValueOnce({ devices: [peers[0]] });
    listDevices.mockReturnValueOnce(previous.promise);
    listDevices.mockResolvedValue({ devices: [peers[1]] });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.getDeviceIds()).toEqual(['slow']);
    act(() => control(true));
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(2);

    getState.mockResolvedValueOnce({ linkStatus: status, disabledControlDeviceIds: [] });
    act(() => setDataOwnerGeneration('next-owner', 2));
    expect(remoteProjectsStore.getAllDeviceIds()).toEqual([]);
    expect(window.electronAPI.deviceLink.unsubscribe).toHaveBeenCalledWith('slow', ['sessions']);
    await settle();
    expect(listDevices).toHaveBeenCalledTimes(status === 'stopped' ? 2 : 3);
    previous.resolve({ devices: [peers[0]] });
    await settle();
    expect(remoteProjectsStore.getAllDeviceIds()).toEqual(status === 'stopped' ? [] : ['healthy']);
  });

  it.each(['probe', 'status'] as const)('recovers a transient account probe failure via %s', async (recovery) => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    const listDevices = vi.mocked(window.electronAPI.deviceLink.listDevices);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    getState.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] state unavailable'));
    act(() => setDataOwnerGeneration('next-owner', 2));
    await settle();
    expect(remoteProjectsStore.getAllDeviceIds()).toEqual([]);
    expect(listDevices).toHaveBeenCalledTimes(1);

    if (recovery === 'status') {
      act(() => listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] }));
    }
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(getState).toHaveBeenCalledTimes(recovery === 'status' ? 2 : 3);
    expect(listDevices).toHaveBeenCalledTimes(2);
    await settle();
    expect(remoteProjectsStore.getDeviceIds().sort()).toEqual(['healthy', 'slow']);
  });

  it('does not retry a denied state probe or keep retrying after sign-out', async () => {
    setDataOwnerGeneration('test-owner', 1);
    const listDevices = vi.mocked(window.electronAPI.deviceLink.listDevices);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    getState.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'));
    act(() => setDataOwnerGeneration('next-owner', 2));
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(getState).toHaveBeenCalledTimes(2);
    expect(listDevices).toHaveBeenCalledTimes(1);

    getState.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] state unavailable'));
    act(() => setDataOwnerGeneration('third-owner', 3));
    await settle();
    act(() => setDataOwnerGeneration(null, 4));
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(getState).toHaveBeenCalledTimes(3);
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getAllDeviceIds()).toEqual([]);
  });

  it('settles revoked catalog targets with access-revoked error and clears revokedDevicesStore before catalog prefetches on recovery', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();

    vi.mocked(evictDeviceProviders).mockClear();
    vi.mocked(evictDeviceCapabilities).mockClear();
    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(evictDeviceProviders).toHaveBeenCalledWith('slow', {
      keepIdle: true,
      error: MODEL_CATALOG_TARGET_ACCESS_REVOKED,
      routedScope: 'task',
    });
    expect(evictDeviceCapabilities).toHaveBeenCalledWith('slow', {
      keepIdle: true,
      error: MODEL_CATALOG_TARGET_ACCESS_REVOKED,
      routedScope: 'task',
    });

    const revokedAtPrefetch: Array<{ kind: string; revoked: boolean }> = [];
    vi.mocked(prefetchDeviceCapabilities).mockImplementation((peer) => {
      if (peer === 'slow') revokedAtPrefetch.push({ kind: 'capabilities', revoked: revokedDevicesStore.has(peer) });
      return Promise.resolve();
    });
    vi.mocked(prefetchDeviceProviders).mockImplementation((peer) => {
      if (peer === 'slow') revokedAtPrefetch.push({ kind: 'providers', revoked: revokedDevicesStore.has(peer) });
      return Promise.resolve(null);
    });
    onTestFinished(() => {
      vi.mocked(prefetchDeviceCapabilities).mockReset();
      vi.mocked(prefetchDeviceProviders).mockReset();
    });

    getState.mockResolvedValue({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    expect(revokedAtPrefetch).toEqual([
      { kind: 'capabilities', revoked: false },
      { kind: 'providers', revoked: false },
    ]);
  });

  it('hydrates initial getState revokedByRemoteDeviceIds without re-revoking a peer reopened before the snapshot resolves', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));

    const initialState = deferred<{
      linkStatus: 'online';
      disabledControlDeviceIds: string[];
      revokedByRemoteDeviceIds: string[];
    }>();
    const pendingList = deferred<{ devices: DeviceLinkDeviceView[] }>();
    getState.mockReturnValueOnce(initialState.promise);
    vi.mocked(window.electronAPI.deviceLink.listDevices).mockReturnValueOnce(pendingList.promise);
    subscribe.mockImplementation(async (peer: string) => {
      if (peer === 'slow') throw new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked');
      return {};
    });
    renderHook(() => useDeviceLinkRemoteProjects());

    act(() => listeners.onPeerLinkReopened({ deviceId: 'healthy' }));
    initialState.resolve({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: ['slow', 'healthy'],
    });
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(revokedDevicesStore.has('healthy')).toBe(false);

    pendingList.resolve({ devices: peers });
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(revokedDevicesStore.has('healthy')).toBe(false);
    expect(invoke.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(0);
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
  });

  it('reconciles an explicitly reopened revoked peer via getState with per-peer dirty re-probe', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();

    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(true);
    subscribe.mockClear();

    const firstProbe = deferred<{ linkStatus: 'online'; disabledControlDeviceIds: string[]; revokedByRemoteDeviceIds: string[] }>();
    const secondProbe = deferred<{ linkStatus: 'online'; disabledControlDeviceIds: string[]; revokedByRemoteDeviceIds: string[] }>();
    getState
      .mockReturnValueOnce(firstProbe.promise)
      .mockReturnValueOnce(secondProbe.promise);

    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    firstProbe.resolve({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: ['slow'],
    });
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(0);

    secondProbe.resolve({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    expect(subscribe.mock.calls.filter(([peer]) => peer === 'slow')).toHaveLength(1);
  });

  it('ignores pre-stop initial getState revocations after stopped to online restart', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));

    const preStopState = deferred<{
      linkStatus: 'online';
      disabledControlDeviceIds: string[];
      revokedByRemoteDeviceIds: string[];
    }>();
    getState.mockReturnValueOnce(preStopState.promise);
    renderHook(() => useDeviceLinkRemoteProjects());

    act(() => {
      listeners.onStatusChanged({ status: 'stopped', directDataDeviceIds: [] });
      listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] });
    });
    preStopState.resolve({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: ['slow'],
    });
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    act(() => listeners.onPresenceChanged({ ...peers[0], deviceName: 'slow' }));
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

  it('retires a hanging pre-stop revocation recovery probe on stopped so post-restart reopen recovers immediately', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();

    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(true);

    const hangingPreStopProbe = deferred<{
      linkStatus: 'online';
      disabledControlDeviceIds: string[];
      revokedByRemoteDeviceIds: string[];
    }>();
    const freshPostRestartProbe = deferred<{
      linkStatus: 'online';
      disabledControlDeviceIds: string[];
      revokedByRemoteDeviceIds: string[];
    }>();
    getState
      .mockReturnValueOnce(hangingPreStopProbe.promise)
      .mockReturnValueOnce(freshPostRestartProbe.promise);

    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await settle();

    act(() => {
      listeners.onStatusChanged({ status: 'stopped', directDataDeviceIds: [] });
      listeners.onStatusChanged({ status: 'online', directDataDeviceIds: [] });
    });
    await settle();

    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(true);

    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    freshPostRestartProbe.resolve({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: [],
    });
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);

    hangingPreStopProbe.resolve({
      linkStatus: 'online',
      disabledControlDeviceIds: [],
      revokedByRemoteDeviceIds: ['slow'],
    });
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

  it('reseeds a revoked peer when another consumer clears revokedDevicesStore and recovers on reopen even if the first reseed fails', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();

    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);

    const hangingProbe = deferred<{
      linkStatus: 'online';
      disabledControlDeviceIds: string[];
      revokedByRemoteDeviceIds: string[];
    }>();
    getState.mockReturnValueOnce(hangingProbe.promise);
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));

    const listDevices = vi.mocked(window.electronAPI.deviceLink.listDevices);
    listDevices.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] transient directory error'));

    act(() => revokedDevicesStore.clearRevoked('slow'));
    await settle();
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);

    hangingProbe.reject(new Error('[DEVICE_LINK_TIMEOUT] probe failed'));
    await settle();

    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

  it('keeps the pending reseed marker when a presence update arrives while the peer is still revoked', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();

    act(() => listeners.onAccessRevoked({ deviceId: 'slow' }));
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(true);

    subscribe.mockClear();
    const pendingSubscribe = deferred<object>();
    subscribe.mockImplementation((peer: string) =>
      peer === 'slow' ? pendingSubscribe.promise : Promise.resolve({}));
    act(() => listeners.onPresenceChanged({ ...peers.find((p) => p.deviceId === 'slow')! }));
    await settle();
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);

    act(() => revokedDevicesStore.clearRevoked('slow'));
    await settle();
    subscribe.mockImplementation(async () => ({}));
    pendingSubscribe.resolve({});
    await settle();

    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

});

describe('revoked peer verification', () => {
  const peer = { ...peers[0]!, deviceName: 'slow' };
  const calls = () => subscribe.mock.calls.filter(([id]) => id === 'slow').length;
  const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const revoked = () => listeners.onAccessRevoked({ deviceId: 'slow' });
  const presence = () => listeners.onPresenceChanged(peer);
  const reload = { linkStatus: 'online', disabledControlDeviceIds: [], revokedByRemoteDeviceIds: ['slow'] };
  const timeout = new Error('[DEVICE_LINK_TIMEOUT] timeout');
  beforeEach(() => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
  });

  it.each([0, 1])('retries reload verification using the newer online directory after an offline presence (jitter %s)', async random => {
    const jitter = vi.spyOn(Math, 'random').mockReturnValue(random);
    onTestFinished(() => jitter.mockRestore());
    const state = deferred<typeof reload>();
    getState.mockReturnValueOnce(state.promise);
    subscribe.mockRejectedValueOnce(timeout);
    renderHook(() => useDeviceLinkRemoteProjects());
    act(() => listeners.onPresenceChanged({ ...peer, online: false }));
    state.resolve(reload);
    await settle();
    expect(calls()).toBe(1);
    expect(revokedDevicesStore.has('slow')).toBe(true);
    await tick(20_000);
    expect(calls()).toBe(2);
    expect(revokedDevicesStore.has('slow')).toBe(false);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

  it('bounds retries per connection and verifies again from only a fresh online directory', async () => {
    getState.mockResolvedValueOnce(reload);
    subscribe.mockImplementation(async id => {
      if (id === 'slow') throw timeout;
      return {};
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    await tick(600_000);
    expect(calls()).toBe(4);
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
    subscribe.mockResolvedValue({});
    act(() => {
      listeners.onStatusChanged({ status: 'connecting' });
      listeners.onStatusChanged({ status: 'online' });
    });
    await tick(90_000);
    expect(calls()).toBe(5);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    expect(revokedDevicesStore.has('slow')).toBe(false);
  });

  it('does not refill exhausted retries from repeated presence or unrelated reseeds', async () => {
    getState.mockResolvedValueOnce(reload);
    subscribe.mockImplementation(async id => {
      if (id === 'slow') throw timeout;
      return {};
    });
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    await tick(600_000);
    for (let i = 0; i < 8; i++) act(presence);
    act(() => listeners.onControlTargetChanged({ deviceId: 'other', enabled: true, disabledControlDeviceIds: [] }));
    await tick(600_000);
    expect(calls()).toBe(4);
    expect(remoteProjectsStore.hasDevice('healthy')).toBe(true);
  });

  it('does not let a late online directory override a newer offline push or reuse a cancelled watch', async () => {
    const directory = deferred<{ devices: DeviceLinkDeviceView[] }>();
    getState.mockResolvedValueOnce(reload);
    vi.mocked(window.electronAPI.deviceLink.listDevices).mockReturnValueOnce(directory.promise);
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    act(() => listeners.onPresenceChanged({ ...peer, online: false }));
    directory.resolve({ devices: peers });
    await settle();
    expect(calls()).toBe(0);
    const pending = deferred<object>();
    subscribe.mockReturnValueOnce(pending.promise);
    act(presence);
    await settle();
    expect(calls()).toBe(1);
    act(() => control(false));
    pending.resolve({});
    await settle();
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    expect(revokedDevicesStore.has('slow')).toBe(true);
    act(() => control(true));
    await settle();
    expect(calls()).toBe(2);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

  it('reuses the probe acknowledgment when link reopen is broadcast before subscribe resolves', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    subscribe.mockClear();
    const pending = deferred<object>();
    subscribe.mockReturnValueOnce(pending.promise);
    act(() => { revoked(); presence(); });
    await settle();
    act(() => listeners.onPeerLinkReopened({ deviceId: 'slow' }));
    await settle();
    pending.resolve({});
    await settle();
    expect(calls()).toBe(1);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    expect(revokedDevicesStore.has('slow')).toBe(false);
  });

  it.each(['grant', 'deny'])('ignores a late %s across cleared and recreated revocations', async outcome => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const first = deferred<object>();
    const second = deferred<object>();
    subscribe.mockClear();
    subscribe.mockImplementation(id => id !== 'slow' ? Promise.resolve({}) : calls() === 1 ? first.promise : second.promise);
    act(() => { revoked(); presence(); });
    await settle();
    expect(calls()).toBe(1);
    act(() => {
      revokedDevicesStore.clearRevoked('slow');
      revoked();
      presence();
    });
    await settle();
    expect(calls()).toBe(2);
    if (outcome === 'grant') first.resolve({});
    else first.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] stale'));
    await settle();
    expect(revokedDevicesStore.has('slow')).toBe(true);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    second.resolve({});
    await settle();
    expect(calls()).toBe(2);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
    expect(revokedDevicesStore.has('slow')).toBe(false);
  });

  it('coalesces restore signals across denial broadcasts without polling or reacting to metadata', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    act(presence);
    act(revoked);
    subscribe.mockClear();
    subscribe.mockImplementationOnce(async () => {
      revoked();
      throw new Error('[DEVICE_LINK_ACCESS_REVOKED] denied');
    });
    for (let i = 0; i < 20; ++i) {
      act(() => listeners.onPresenceChanged({ ...peer, busy: i % 2 === 0 }));
      await settle();
    }
    expect(calls()).toBe(0);
    act(presence);
    await settle();
    expect(calls()).toBe(1);
    await tick(600_000);
    expect(calls()).toBe(1);
    subscribe.mockImplementationOnce(async () => {
      revoked();
      presence();
      throw new Error('[DEVICE_LINK_ACCESS_REVOKED] denied');
    });
    act(presence);
    await settle();
    expect(calls()).toBe(2);
    await tick(30_000);
    expect(calls()).toBe(2);
    await tick(330_000);
    expect(calls()).toBe(3);
    expect(remoteProjectsStore.hasDevice('slow')).toBe(true);
  });

  it('invalidates a stale in-flight transport probe on direct data-path recovery and relay online transition', async () => {
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    onTestFinished(() => {
      vi.mocked(prefetchDeviceProviders).mockReset();
    });

    const probeResults: Array<{ peer: string; status: string }> = [];
    vi.mocked(prefetchDeviceProviders).mockImplementation(async (peer) => {
      const status = await probeModelCatalogTransportReady(window.electronAPI.deviceLink, peer);
      probeResults.push({ peer, status });
      return null;
    });

    renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    expect(remoteProjectsStore.getDeviceIds()).toEqual(expect.arrayContaining(['slow', 'healthy']));

    act(() => listeners.onStatusChanged({ status: 'connecting', directDataDeviceIds: [] }));
    await settle();
    expect(remoteProjectsStore.getDeviceIds()).toEqual([]);
    probeResults.length = 0;

    const staleDirectProbe = deferred<{
      linkStatus: 'connecting';
      directDataDeviceIds: string[];
      disabledControlDeviceIds: string[];
    }>();
    getState.mockReturnValueOnce(staleDirectProbe.promise);
    const externalDirectRead = probeModelCatalogTransportReady(window.electronAPI.deviceLink, 'slow');

    getState.mockResolvedValueOnce({
      linkStatus: 'connecting',
      directDataDeviceIds: ['slow'],
      disabledControlDeviceIds: [],
    });
    act(() => listeners.onStatusChanged({
      status: 'connecting',
      directDataDeviceIds: ['slow'],
      dataPathChangedDeviceId: 'slow',
    }));
    await settle();
    staleDirectProbe.resolve({
      linkStatus: 'connecting',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
    });
    expect(await externalDirectRead).toBe('not-connected');
    expect(probeResults).toEqual([{ peer: 'slow', status: 'ready' }]);

    probeResults.length = 0;
    const staleOnlineProbe = deferred<{
      linkStatus: 'connecting';
      directDataDeviceIds: string[];
      disabledControlDeviceIds: string[];
    }>();
    getState.mockReturnValueOnce(staleOnlineProbe.promise);
    const externalOnlineRead = probeModelCatalogTransportReady(window.electronAPI.deviceLink, 'healthy');

    getState.mockResolvedValueOnce({
      linkStatus: 'online',
      directDataDeviceIds: ['slow'],
      disabledControlDeviceIds: [],
    });
    act(() => listeners.onStatusChanged({
      status: 'online',
      directDataDeviceIds: ['slow'],
    }));
    await settle();
    staleOnlineProbe.resolve({
      linkStatus: 'connecting',
      directDataDeviceIds: [],
      disabledControlDeviceIds: [],
    });
    expect(await externalOnlineRead).toBe('not-connected');
    expect(probeResults).toEqual([
      { peer: 'slow', status: 'ready' },
      { peer: 'healthy', status: 'ready' },
    ]);
  });
});
