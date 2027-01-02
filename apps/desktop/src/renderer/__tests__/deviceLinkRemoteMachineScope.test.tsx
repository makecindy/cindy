// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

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
  readCachedSessionList: vi.fn(async () => [
    {
      deviceId: 'cached-off',
      deviceName: 'cached-off',
      sessions: [{
        id: 'task-on-cached-off',
        title: 'Cached task',
        workingDir: null,
        model: 'gpt-x',
        status: 'active',
        agentKind: 'codex',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }],
    },
  ]),
  scheduleSessionListPersist: vi.fn(),
  sessionListOwnerTokensReady: () => true,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  remoteProjectsStore,
  useRemoteScheduleIndex,
} from '@/features/device-link/remoteProjectsStore';
import { useEffectiveSelectedMachineId } from '@/features/device-link/useMachineSwitcher';
import { removeDeviceLinkDevice } from '@/features/device-link/useDeviceLinkDeviceList';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  setSelectedMachineIdTransient,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';

const device = (deviceId: string, online: boolean): DeviceLinkDeviceView => ({
  deviceId,
  name: deviceId,
  platform: 'darwin',
  appVersion: null,
  lastSeenAt: null,
  online,
  remoteControlEnabled: online,
  busy: false,
  controlEnabled: true,
  isSelf: false,
});
const directory = [device('slow', true), device('healthy', true), device('cached-off', false)];

type Listener = (event: any) => void;
const listeners = new Map<string, Set<Listener>>();
const emit = (name: string, event: unknown) => {
  for (const listener of listeners.get(name) ?? []) listener(event);
};
const subscribe = vi.fn();
const invoke = vi.fn();
const getState = vi.fn();
const listDevices = vi.fn();

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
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
const renderWithSidebarSelection = () =>
  renderHook(() => {
    useDeviceLinkRemoteProjects();
    return useEffectiveSelectedMachineId();
  });

beforeAll(() => {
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
        const set = listeners.get(name) ?? new Set<Listener>();
        set.add(listener);
        listeners.set(name, set);
        return () => {
          set.delete(listener);
        };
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
        listDevices,
        unsubscribe: vi.fn(async () => {}),
      },
    },
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  subscribe.mockReset().mockResolvedValue({});
  invoke
    .mockReset()
    .mockImplementation(async (_peer, channel) =>
      channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [],
    );
  getState.mockReset().mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: [] });
  listDevices.mockReset().mockResolvedValue({ devices: directory });
});

afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
  vi.useRealTimers();
});

describe('periodic session refresh follows the sidebar effective machine selection', () => {
  it('holds a wider selection while hidden and lists only the final selection once on return', async () => {
    const visibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    onTestFinished(() => visibility('visible'));
    select([MACHINE_LOCAL]);
    renderWithSidebarSelection();
    await settle();
    await minutes(1);
    invoke.mockClear();

    act(() => visibility('hidden'));
    act(() => setSelectedMachineIdTransient(MACHINE_ALL));
    await settle();
    act(() => setSelectedMachineIdTransient(['healthy']));
    await settle();
    expect(lists('healthy')).toBe(0);
    expect(lists('slow')).toBe(0);

    act(() => visibility('visible'));
    await settle();
    expect(lists('healthy')).toBe(1);
    expect(lists('slow')).toBe(0);
  });

  it('does not re-list a peer disabled during a pause when polling resumes with all peers selected', async () => {
    select([MACHINE_LOCAL]);
    const { rerender } = renderHook((active: boolean) => useDeviceLinkRemoteProjects(active), { initialProps: true });
    await settle();
    await minutes(1);
    rerender(false);
    invoke.mockClear();
    act(() => emit('onControlTargetChanged', { deviceId: 'slow', enabled: false, disabledControlDeviceIds: ['slow'] }));
    await settle();
    act(() => setSelectedMachineIdTransient(MACHINE_ALL));
    await settle();
    expect(lists('healthy')).toBe(0);
    expect(lists('slow')).toBe(0);

    rerender(true);
    await settle();
    expect(lists('healthy')).toBe(1);
    expect(lists('slow')).toBe(0);
  });

  it('an offline cached machine as the only selection does not re-list the online peers', async () => {
    select(['cached-off']);
    const { result } = renderWithSidebarSelection();
    await settle();
    expect(result.current).toEqual(['cached-off']);
    expect(remoteProjectsStore.getDeviceIds().sort()).toEqual(['healthy', 'slow']);
    expect(lists('slow')).toBe(1);
    expect(lists('healthy')).toBe(1);

    invoke.mockClear();
    await minutes(4);
    expect(result.current).toEqual(['cached-off']);
    expect(lists('slow')).toBe(0);
    expect(lists('healthy')).toBe(0);
    expect(lists('cached-off')).toBe(0);
  });

  it('a removed machine shown as all keeps every peer fresh and later changes wake only newly shown peers', async () => {
    select(['removed-machine']);
    const { result } = renderWithSidebarSelection();
    await settle();
    expect(result.current).toBe(MACHINE_ALL);

    invoke.mockClear();
    await minutes(3);
    expect(lists('slow')).toBeGreaterThanOrEqual(2);
    expect(lists('healthy')).toBeGreaterThanOrEqual(2);

    invoke.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => setSelectedMachineIdTransient(['removed-machine', 'slow']));
    await settle();
    expect(result.current).toEqual(['slow']);
    expect(lists('slow')).toBe(0);
    expect(lists('healthy')).toBe(0);

    await minutes(3);
    expect(lists('slow')).toBeGreaterThanOrEqual(2);
    expect(lists('healthy')).toBe(0);

    invoke.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => setSelectedMachineIdTransient(['removed-machine', 'healthy', 'slow']));
    await settle();
    expect(result.current).toEqual(['healthy', 'slow']);
    expect(lists('healthy')).toBe(1);
    expect(lists('slow')).toBe(0);
  });

  it('a selection the sidebar cannot show falls back to refreshing every peer like the sidebar', async () => {
    listDevices.mockResolvedValue({
      devices: [...directory, { ...device('tablet', true), platform: 'harmonyos' }],
    });
    select(['tablet']);
    const { result } = renderWithSidebarSelection();
    await settle();
    expect(result.current).toBe(MACHINE_ALL);
    expect(remoteProjectsStore.getDeviceIds().sort()).toEqual(['healthy', 'slow', 'tablet']);

    invoke.mockClear();
    await minutes(3);
    expect(lists('slow')).toBeGreaterThanOrEqual(2);
    expect(lists('healthy')).toBeGreaterThanOrEqual(2);
  });

  it('widening from a single offline machine wakes the online peers right away', async () => {
    select(['cached-off']);
    const { result } = renderWithSidebarSelection();
    await settle();
    await minutes(2);
    invoke.mockClear();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => setSelectedMachineIdTransient(MACHINE_ALL));
    await settle();
    expect(result.current).toBe(MACHINE_ALL);
    expect(lists('slow')).toBe(1);
    expect(lists('healthy')).toBe(1);
  });

  it('re-renders and selection changes neither restart the sync nor re-read the directory', async () => {
    select([MACHINE_LOCAL]);
    const { rerender } = renderHook(() => useDeviceLinkRemoteProjects());
    await settle();
    const before = {
      getState: getState.mock.calls.length,
      listDevices: listDevices.mock.calls.length,
      subscribe: subscribe.mock.calls.length,
      onStatusChanged: listeners.get('onStatusChanged')?.size ?? 0,
    };

    for (const next of [[MACHINE_LOCAL, 'slow'], [MACHINE_LOCAL], MACHINE_ALL, [MACHINE_LOCAL]] as MachineSelection[]) {
      act(() => setSelectedMachineIdTransient(next));
      rerender();
      await settle();
    }

    expect({
      getState: getState.mock.calls.length,
      listDevices: listDevices.mock.calls.length,
      subscribe: subscribe.mock.calls.length,
      onStatusChanged: listeners.get('onStatusChanged')?.size ?? 0,
    }).toEqual(before);
  });

  it('revoking the only selected cached machine refreshes the peers the sidebar now shows right away', async () => {
    select(['cached-off']);
    const { result } = renderWithSidebarSelection();
    await settle();
    await minutes(2);
    invoke.mockClear();
    const directoryReads = listDevices.mock.calls.length;

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => emit('onAccessRevoked', { deviceId: 'healthy' }));
    await settle();
    expect(result.current).toEqual(['cached-off']);
    expect(lists('slow')).toBe(0);

    act(() => emit('onAccessRevoked', { deviceId: 'cached-off' }));
    await settle();
    expect(result.current).toBe(MACHINE_ALL);
    expect(lists('slow')).toBe(1);
    expect(lists('healthy')).toBe(0);
    expect(lists('cached-off')).toBe(0);
    expect(listDevices.mock.calls.length).toBe(directoryReads);

    invoke.mockClear();
    await settle();
    expect(lists('slow')).toBe(0);
  });

  it('removing the only selected cached machine refreshes the peers the sidebar now shows right away', async () => {
    select(['cached-off']);
    const { result } = renderWithSidebarSelection();
    await settle();
    await minutes(2);
    expect(result.current).toEqual(['cached-off']);
    invoke.mockClear();

    listDevices.mockResolvedValue({ devices: directory.filter((row) => row.deviceId !== 'cached-off') });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => removeDeviceLinkDevice('cached-off'));
    await settle();
    expect(result.current).toBe(MACHINE_ALL);
    expect(lists('slow')).toBe(1);
    expect(lists('healthy')).toBe(1);
    expect(lists('cached-off')).toBe(0);

    invoke.mockClear();
    await minutes(2);
    expect(lists('slow')).toBeGreaterThanOrEqual(1);
    expect(lists('slow')).toBeLessThanOrEqual(2);
  });

  it('a late directory reply after disabling the only selected peer refreshes the peers the sidebar now shows', async () => {
    select(['slow']);
    const { result } = renderWithSidebarSelection();
    await settle();
    await minutes(2);
    expect(result.current).toEqual(['slow']);
    invoke.mockClear();

    let releaseDirectory!: (value: { devices: DeviceLinkDeviceView[] }) => void;
    listDevices.mockReturnValueOnce(new Promise((resolve) => { releaseDirectory = resolve; }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => emit('onControlTargetChanged', { deviceId: 'slow', enabled: false, disabledControlDeviceIds: ['slow'] }));
    await settle();
    expect(remoteProjectsStore.hasDevice('slow')).toBe(false);
    expect(result.current).toEqual(['slow']);
    expect(lists('healthy')).toBe(0);

    const directoryReads = listDevices.mock.calls.length;
    act(() => releaseDirectory({
      devices: directory.map((row) => row.deviceId === 'slow' ? { ...row, controlEnabled: false } : row),
    }));
    await settle();
    expect(result.current).toBe(MACHINE_ALL);
    expect(lists('healthy')).toBe(1);
    expect(lists('slow')).toBe(0);
    expect(listDevices.mock.calls.length).toBe(directoryReads);
  });

  it('a directory change that leaves the sidebar scope unchanged does not refresh any peer', async () => {
    select(['slow']);
    const { result } = renderWithSidebarSelection();
    await settle();
    await minutes(2);
    invoke.mockClear();

    listDevices.mockResolvedValueOnce({
      devices: directory.map((row) => row.deviceId === 'healthy' ? { ...row, name: 'healthy renamed' } : row),
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    act(() => emit('onPresenceChanged', { deviceId: 'healthy', deviceName: 'healthy renamed', online: true, remoteControlEnabled: true }));
    await settle();
    expect(result.current).toEqual(['slow']);
    expect(lists('healthy')).toBe(0);
    expect(lists('slow')).toBe(0);
  });

  it('catches up a failed schedule event missed while hidden for a peer hidden by the selection', async () => {
    select([MACHINE_LOCAL]);
    setDataOwnerGeneration('test-owner', 1);
    onTestFinished(() => setDataOwnerGeneration(null));
    const { result } = renderHook(() => {
      useDeviceLinkRemoteProjects();
      return useRemoteScheduleIndex();
    });
    await settle();
    const visibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    onTestFinished(() => visibility('visible'));
    const failedRun = {
      runId: 'run-failed',
      scheduleId: 'schedule-1',
      scheduleName: 'Nightly',
      scheduleStatus: 'active',
      sessionId: 'task-on-slow',
      status: 'failed',
      firedAt: 1000,
      finishedAt: 2000,
      errorMsg: 'failed',
    };
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (peer: string, channel: string, ...rest: unknown[]) =>
      channel === 'maker:schedule:list-sidebar-index-runs'
        ? { runs: peer === 'slow' ? [failedRun] : [] }
        : base(peer, channel, ...rest));
    act(() => visibility('hidden'));
    act(() => emit('onRemotePush', {
      deviceId: 'slow',
      channel: 'maker:schedule:event',
      payload: {
        type: 'failed',
        scheduleId: 'schedule-1',
        runId: 'run-failed',
        sessionId: 'task-on-slow',
        error: 'failed',
      },
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    act(() => visibility('visible'));
    await settle();
    expect(result.current.get('task-on-slow')?.hasUnreadFailedRun).toBe(true);
  });

  it('stops watching directory changes once unmounted', async () => {
    select(['slow']);
    const { unmount } = renderWithSidebarSelection();
    await settle();
    await minutes(2);
    const sidebar = renderHook(() => useEffectiveSelectedMachineId());
    unmount();
    invoke.mockClear();

    listDevices.mockResolvedValueOnce({
      devices: directory.map((row) => row.deviceId === 'slow' ? { ...row, controlEnabled: false } : row),
    });
    act(() => emit('onControlTargetChanged', { deviceId: 'slow', enabled: false, disabledControlDeviceIds: ['slow'] }));
    await settle();
    expect(sidebar.result.current).toBe(MACHINE_ALL);
    expect(invoke).not.toHaveBeenCalled();
  });
});
