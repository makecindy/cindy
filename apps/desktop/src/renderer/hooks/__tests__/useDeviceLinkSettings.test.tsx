// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration, __testing as ownerTesting } from '@/contexts/dataOwnerGeneration';
import { useDeviceLinkSettings } from '../useDeviceLinkSettings';

const translate = vi.hoisted(() => (key: string) => key);
const effects = vi.hoisted(() => ({ removeDevice: vi.fn(), info: vi.fn(), loading: vi.fn(() => 'pending'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: { removeDevice: effects.removeDevice } }));
vi.mock('@/lib/toast', () => ({ toast: { info: effects.info, loading: effects.loading, dismiss: effects.dismiss, success: effects.success, error: effects.error } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  vi.clearAllMocks();
});

describe('useDeviceLinkSettings ownership state', () => {
  it('keeps a revocation pending until the target confirms it', async () => {
    const done = deferred<void>();
    Object.assign(window, { electronAPI: { deviceLink: { revoke: () => done.promise } } });
    const { result } = renderHook(() => useDeviceLinkSettings(false));
    let operation: Promise<void>;
    act(() => { operation = result.current.revoke('phone'); });
    expect(effects.loading).toHaveBeenCalledWith('localAgent.revoking');
    expect(effects.success).not.toHaveBeenCalled();
    await act(async () => { done.resolve(); await operation; });
    expect(effects.dismiss).toHaveBeenCalledWith('pending');
    expect(effects.success).toHaveBeenCalledWith('settings.remoteControl.toast.revoked');
  });

  it('keeps the saved switch and retries only database confirmation', async () => {
    const setEnabled = vi.fn<typeof window.electronAPI.deviceLink.setEnabled>().mockResolvedValue({ remoteControlEnabled: true, pending: true, confirmationId: 'original' });
    const confirmMemberSettings = vi.fn<typeof window.electronAPI.deviceLink.confirmMemberSettings>().mockResolvedValue({ pending: false });
    Object.assign(window, { electronAPI: { deviceLink: { setEnabled, confirmMemberSettings } } });
    const { result } = renderHook(() => useDeviceLinkSettings(false));
    await act(() => result.current.setEnabled(true));
    expect(result.current.enabled).toBe(true);
    expect(effects.info).toHaveBeenCalledWith('settings.remoteControl.toast.databasePending', expect.anything());
    expect(effects.success).not.toHaveBeenCalled();
    await act(() => effects.info.mock.calls[0][1].action.onClick());
    expect(setEnabled).toHaveBeenCalledTimes(1);
    expect(confirmMemberSettings.mock.calls).toEqual([['original']]);
    expect(effects.success).toHaveBeenCalledWith('settings.devices.toast.enabled');
  });

  it('keeps a newer ownership push when the initial getState snapshot resolves late', async () => {
    type State = Awaited<ReturnType<typeof window.electronAPI.deviceLink.getState>>;
    const state = deferred<State>();
    let controlledChanged:
      ((payload: { controllers: { deviceId: string; name: string }[] }) => void) | undefined;
    let enabledChanged: ((payload: { remoteControlEnabled: boolean }) => void) | undefined;
    let ownershipChanged: ((payload: { standby: boolean }) => void) | undefined;
    const off = vi.fn();
    const subscribe = vi.fn(() => off);
    const api = {
      getState: vi.fn(() => state.promise),
      listDevices: vi.fn(async () => ({ devices: [] })),
      onOwnershipChanged: vi.fn((callback: (payload: { standby: boolean }) => void) => {
        ownershipChanged = callback;
        return off;
      }),
      onControlEnabledChanged: (callback: typeof enabledChanged) => { enabledChanged = callback; return off; },
      onPresenceChanged: subscribe,
      onStatusChanged: subscribe,
      onConnectionIssue: subscribe,
      onControlledState: vi.fn((callback: typeof controlledChanged) => {
        controlledChanged = callback;
        return off;
      }),
      onControlTargetChanged: subscribe,
    };
    (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = {
      deviceLink: api,
    };

    const { result, unmount } = renderHook(() => useDeviceLinkSettings());

    expect(api.onOwnershipChanged.mock.invocationCallOrder[0]).toBeLessThan(
      api.getState.mock.invocationCallOrder[0],
    );
    act(() => ownershipChanged?.({ standby: true }));
    act(() => enabledChanged?.({ remoteControlEnabled: true }));
    expect(result.current.enabled).toBe(true);
    expect(result.current.standby).toBe(true);
    act(() => controlledChanged?.({ controllers: [{ deviceId: 'mac', name: 'MacBook' }] }));

    await act(async () => {
      state.resolve({
        remoteControlEnabled: false,
        keepAwake: false,
        linkStatus: 'online',
        connectionIssue: null,
        standby: false,
        controlledBy: [
          { deviceId: 'mac', name: 'MacBook' },
          { deviceId: 'phone', name: 'Phone' },
        ],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        unresponsiveDeviceIds: [],
      });
      await state.promise;
    });

    expect(result.current.standby).toBe(true);
    expect(result.current.controlledBy).toEqual([{ deviceId: 'mac', name: 'MacBook' }]);
    expect(result.current.enabled).toBe(true);
    act(() => enabledChanged?.({ remoteControlEnabled: false }));
    expect(result.current.enabled).toBe(false);
    unmount();
  });
});

describe('useDeviceLinkSettings device control toggles', () => {
  type ToggleResult = Awaited<ReturnType<typeof window.electronAPI.deviceLink.setDeviceControlEnabled>>;
  type TargetChanged = Parameters<typeof window.electronAPI.deviceLink.onControlTargetChanged>[0];

  async function setup(listOnly = false) {
    const calls: ReturnType<typeof deferred<ToggleResult>>[] = [];
    let targetChanged!: TargetChanged;
    const subscribe = () => () => {};
    const setDeviceControlEnabled = vi.fn(() => {
      const call = deferred<ToggleResult>();
      calls.push(call);
      return call.promise;
    });
    Object.assign(window, { electronAPI: { deviceLink: {
      getState: vi.fn().mockRejectedValue(new Error('not ready')).mockImplementationOnce(async () => {
        if (listOnly) throw new Error('not ready');
        return {
          remoteControlEnabled: true, keepAwake: false, linkStatus: 'online', connectionIssue: null, standby: false,
          controlledBy: [], revokedControllers: [], disabledControlDeviceIds: [], unresponsiveDeviceIds: [],
        };
      }),
      listDevices: async () => ({ devices: [{ deviceId: 'mac', name: 'Mac', controlEnabled: true, isSelf: false }] }),
      setDeviceControlEnabled,
      onOwnershipChanged: subscribe, onControlEnabledChanged: subscribe, onPresenceChanged: subscribe,
      onStatusChanged: subscribe, onConnectionIssue: subscribe, onControlledState: subscribe,
      onControlTargetChanged: (callback: TargetChanged) => { targetChanged = callback; return () => {}; },
    } } });
    const view = renderHook(({ active }) => useDeviceLinkSettings(active), { initialProps: { active: true } });
    await waitFor(() => expect(view.result.current.devices).toHaveLength(1));
    const toggle = (enabled: boolean) => {
      let done!: Promise<void>;
      act(() => { done = view.result.current.setDeviceControlEnabled('mac', enabled); });
      return done;
    };
    const saved = (enabled: boolean): ToggleResult =>
      ({ deviceId: 'mac', enabled, disabledControlDeviceIds: enabled ? [] : ['mac'] });
    const shown = () => ({
      disabled: view.result.current.disabledControlDeviceIds,
      controlEnabled: view.result.current.devices?.[0].controlEnabled,
    });
    return { ...view, calls, toggle, saved, shown, setDeviceControlEnabled, push: (value: ToggleResult) => targetChanged(value) };
  }

  it.each([
    { listOnly: false, succeeds: false },
    { listOnly: true, succeeds: false },
    { listOnly: false, succeeds: true },
  ])('reopens during a save when getState fails: listOnly=$listOnly succeeds=$succeeds', async ({ listOnly, succeeds }) => {
    const f = await setup(listOnly);
    const done = f.toggle(false);
    f.rerender({ active: false });
    await act(async () => { f.rerender({ active: true }); });
    expect(window.electronAPI.deviceLink.getState).toHaveBeenCalledTimes(2);
    const pending = f.shown();
    await act(async () => {
      if (succeeds) f.calls[0].resolve(f.saved(false));
      else f.calls[0].reject(new Error('busy'));
      await done;
    });
    expect(f.shown()).toEqual(succeeds
      ? { disabled: ['mac'], controlEnabled: false }
      : { disabled: [], controlEnabled: true });
    expect(pending).toEqual({ disabled: ['mac'], controlEnabled: false });
    f.unmount();
  });

  it('keeps a confirmed save when the list requested on reopen answers late', async () => {
    const f = await setup();
    const oldList = await window.electronAPI.deviceLink.listDevices();
    const delayed = deferred<typeof oldList>();
    vi.spyOn(window.electronAPI.deviceLink, 'listDevices').mockReturnValueOnce(delayed.promise);
    const done = f.toggle(false);
    f.rerender({ active: false });
    f.rerender({ active: true });
    await act(async () => { f.calls[0].resolve(f.saved(false)); await done; });
    await act(async () => { delayed.resolve(oldList); });
    expect(f.shown()).toEqual({ disabled: ['mac'], controlEnabled: false });
    f.unmount();
  });

  it('keeps the second toggle visible while the first save reports back', async () => {
    const f = await setup();
    const first = f.toggle(false);
    expect(f.shown()).toEqual({ disabled: ['mac'], controlEnabled: false });
    const second = f.toggle(true);
    expect(f.shown()).toEqual({ disabled: [], controlEnabled: true });
    expect(f.setDeviceControlEnabled.mock.calls).toEqual([['mac', false], ['mac', true]]);

    act(() => f.push(f.saved(false)));
    expect(f.shown()).toEqual({ disabled: [], controlEnabled: true });
    await act(async () => { f.calls[0].resolve(f.saved(false)); await first; });
    expect(f.shown()).toEqual({ disabled: [], controlEnabled: true });

    act(() => f.push(f.saved(true)));
    await act(async () => { f.calls[1].resolve(f.saved(true)); await second; });
    expect(f.shown()).toEqual({ disabled: [], controlEnabled: true });
    act(() => f.push(f.saved(false)));
    expect(f.shown()).toEqual({ disabled: ['mac'], controlEnabled: false });
    f.unmount();
  });

  it.each([
    { firstSaved: false, expected: { disabled: [], controlEnabled: true } },
    { firstSaved: true, expected: { disabled: ['mac'], controlEnabled: false } },
  ])('returns to the saved value when the second toggle fails: firstSaved=$firstSaved', async ({ firstSaved, expected }) => {
    const f = await setup();
    const first = f.toggle(false);
    const second = f.toggle(true);
    await act(async () => {
      if (firstSaved) f.calls[0].resolve(f.saved(false));
      else f.calls[0].reject(new Error('busy'));
      await first;
    });
    await act(async () => { f.calls[1].reject(new Error('busy')); await second; });
    expect(f.shown()).toEqual(expected);
    f.unmount();
  });

  it('applies or rolls back a single toggle', async () => {
    const f = await setup();
    const saved = f.toggle(false);
    await act(async () => { f.calls[0].resolve(f.saved(false)); await saved; });
    expect(f.shown()).toEqual({ disabled: ['mac'], controlEnabled: false });
    const failed = f.toggle(true);
    expect(f.shown()).toEqual({ disabled: [], controlEnabled: true });
    await act(async () => { f.calls[1].reject(new Error('busy')); await failed; });
    expect(f.shown()).toEqual({ disabled: ['mac'], controlEnabled: false });
    f.unmount();
  });
});

describe('useDeviceLinkSettings deletion', () => {
  it.each(['refused', 'wrong-device', 'error', 'deleted'] as const)('clears cached remote sessions only on confirmed success: %s', async outcome => {
    const deleteDevice = outcome === 'error' ? vi.fn().mockRejectedValue(new Error('offline'))
      : vi.fn().mockResolvedValue({ deviceId: outcome === 'wrong-device' ? 'other' : 'target', deleted: outcome !== 'refused' });
    const api = { deleteDevice };
    (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = { deviceLink: api };
    const { result, unmount } = renderHook(() => useDeviceLinkSettings(false));
    let deleted = false;
    await act(async () => { deleted = await result.current.remove('target'); });
    expect(deleted).toBe(outcome === 'deleted');
    if (deleted) {
      expect(effects.removeDevice).toHaveBeenCalledWith('target');
      expect(effects.success).toHaveBeenCalledWith('settings.devices.toast.deleted');
    } else {
      expect(effects.removeDevice).not.toHaveBeenCalled();
      expect(effects.error).toHaveBeenCalledWith('settings.devices.toast.deleteFailed');
    }
    unmount();
  });

  it.each(['rename', 'delete'] as const)('refreshes actual state after a partial %s failure without claiming success', async op => {
    const subscribe = vi.fn(() => vi.fn());
    const listed = (name: string) => ({ devices: [{ deviceId: 'target', name, platform: 'darwin',
      appVersion: null, lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true,
      controlEnabled: true, isSelf: false }] });
    const api = {
      getState: vi.fn(() => new Promise<never>(() => {})),
      listDevices: vi.fn().mockResolvedValueOnce(listed('before')).mockResolvedValue(listed(op === 'rename' ? 'after' : 'before')),
      renameDevice: vi.fn().mockRejectedValue(new Error('[INTERNAL] legacy write failed')),
      deleteDevice: vi.fn().mockRejectedValue(new Error('[INTERNAL] legacy write failed')),
      onOwnershipChanged: subscribe, onPresenceChanged: subscribe, onStatusChanged: subscribe,
      onConnectionIssue: subscribe, onControlledState: subscribe, onControlTargetChanged: subscribe,
    };
    (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = { deviceLink: api };
    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    await waitFor(() => expect(result.current.devices?.[0]?.name).toBe('before'));
    await act(async () => {
      if (op === 'rename') await result.current.rename('target', 'after');
      else expect(await result.current.remove('target')).toBe(false);
    });
    expect(api.listDevices).toHaveBeenCalledTimes(2);
    expect(result.current.devices?.[0]?.name).toBe(op === 'rename' ? 'after' : 'before');
    expect(effects.error).toHaveBeenCalledWith(`settings.devices.toast.${op === 'rename' ? 'renameFailed' : 'deleteFailed'}`);
    expect(effects.success).not.toHaveBeenCalled();
    expect(effects.removeDevice).not.toHaveBeenCalled();
    unmount();
  });

  async function removeAfterOnlineRejection(
    onlineBefore: boolean,
    refreshed: 'offline' | 'online' | 'gone' | 'fails' | 'never returns' | 'gone after the timeout',
    afterRemove?: (devices: () => unknown[] | null) => Promise<void>,
  ) {
    const off = vi.fn();
    const subscribe = vi.fn(() => off);
    const listed = (online: boolean) => ({
      devices: [{ deviceId: 'target', name: 'MacBook', platform: 'darwin', appVersion: null, lastSeenAt: null,
        online, busy: false, remoteControlEnabled: false, controlEnabled: true, isSelf: false }],
    });
    const listDevices = vi.fn().mockResolvedValueOnce(listed(onlineBefore));
    if (refreshed === 'fails') listDevices.mockRejectedValue(new Error('[INTERNAL] list failed'));
    else if (refreshed === 'never returns') listDevices.mockReturnValue(new Promise<never>(() => {}));
    else if (refreshed === 'gone') listDevices.mockResolvedValue({ devices: [] });
    else if (refreshed === 'gone after the timeout') listDevices.mockReturnValue(late.promise);
    else listDevices.mockResolvedValue(listed(refreshed === 'online'));
    const api = {
      getState: vi.fn(() => new Promise<never>(() => {})),
      listDevices,
      deleteDevice: vi.fn().mockRejectedValue(new Error('[ALREADY_EXISTS] device is online')),
      onOwnershipChanged: subscribe,
      onPresenceChanged: subscribe,
      onStatusChanged: subscribe,
      onConnectionIssue: subscribe,
      onControlledState: subscribe,
      onControlTargetChanged: subscribe,
    };
    (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = { deviceLink: api };
    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    await waitFor(() => expect(result.current.devices).toHaveLength(1));

    vi.useFakeTimers();
    let deleted: boolean | undefined;
    try {
      await act(async () => {
        const removing = result.current.remove('target').then((value) => { deleted = value; });
        await vi.advanceTimersByTimeAsync(60_000);
        await removing;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(api.listDevices).toHaveBeenCalledTimes(2);
    await afterRemove?.(() => result.current.devices);
    unmount();
    return deleted;
  }
  const late = deferred<{ devices: never[] }>();

  it.each([
    [false, 'offline', 'settings.devices.toast.deleteRejectedWhileOffline'],
    [true, 'online', 'settings.devices.toast.deleteOnline'],
    [false, 'online', 'settings.devices.toast.deleteOnline'],
    [true, 'offline', 'settings.devices.toast.deleteRejectedWhileOffline'],
    [false, 'fails', 'settings.devices.toast.deleteOnline'],
    [false, 'never returns', 'settings.devices.toast.deleteRejectedWhileOffline'],
    [true, 'never returns', 'settings.devices.toast.deleteOnline'],
  ] as const)('explains an online rejection by the refreshed list (online before: %s, refresh: %s)', async (onlineBefore, refreshed, message) => {
    expect(await removeAfterOnlineRejection(onlineBefore, refreshed)).toBe(false);
    expect(effects.error).toHaveBeenCalledWith(message);
    expect(effects.removeDevice).not.toHaveBeenCalled();
  });

  it('ignores a refresh that answers after the timeout so the row stays with the open dialog', async () => {
    const deleted = await removeAfterOnlineRejection(false, 'gone after the timeout', async (devices) => {
      await act(async () => { late.resolve({ devices: [] }); });
      expect(devices()).toHaveLength(1);
    });
    expect(deleted).toBe(false);
    expect(effects.error).toHaveBeenCalledWith('settings.devices.toast.deleteRejectedWhileOffline');
    expect(effects.removeDevice).not.toHaveBeenCalled();
  });

  it('reports a failure, not a deletion, when the refreshed list happens to miss the device', async () => {
    expect(await removeAfterOnlineRejection(false, 'gone')).toBe(false);
    expect(effects.error).toHaveBeenCalledWith('settings.devices.toast.deleteFailed');
    expect(effects.success).not.toHaveBeenCalled();
    expect(effects.removeDevice).not.toHaveBeenCalled();
  });

  it('keeps a newer refresh that answers after the rejected refresh timed out', async () => {
    const subscribe = vi.fn(() => vi.fn());
    const device = (online: boolean, name = 'MacBook') => ({ deviceId: 'target', name, platform: 'darwin', appVersion: null,
      lastSeenAt: null, online, busy: false, remoteControlEnabled: false, controlEnabled: true, isSelf: false });
    const newer = deferred<{ devices: ReturnType<typeof device>[] }>();
    const listDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [device(false)] })
      .mockReturnValueOnce(new Promise<never>(() => {}))
      .mockReturnValueOnce(newer.promise);
    const api = {
      getState: vi.fn(() => new Promise<never>(() => {})),
      listDevices,
      deleteDevice: vi.fn().mockRejectedValue(new Error('[ALREADY_EXISTS] device is online')),
      onOwnershipChanged: subscribe, onPresenceChanged: subscribe, onStatusChanged: subscribe,
      onConnectionIssue: subscribe, onControlledState: subscribe, onControlTargetChanged: subscribe,
    };
    (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = { deviceLink: api };
    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    await waitFor(() => expect(result.current.devices).toHaveLength(1));

    vi.useFakeTimers();
    try {
      await act(async () => {
        const removing = result.current.remove('target');
        await vi.advanceTimersByTimeAsync(1_000);
        void result.current.refresh();
        await vi.advanceTimersByTimeAsync(60_000);
        await removing;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(effects.error).toHaveBeenCalledWith('settings.devices.toast.deleteFailed');
    await act(async () => { newer.resolve({ devices: [device(true, 'Renamed')] }); });
    expect(result.current.devices?.[0]).toMatchObject({ name: 'Renamed', online: true });
    unmount();
  });

  it('preserves cached devices across active=false close/reopen without flashing empty, and clears on owner switch', async () => {
    setDataOwnerGeneration('owner-a', 1);
    try {
      const subscribe = vi.fn(() => vi.fn());
      const device = (name: string) => ({
        deviceId: 'mac-1',
        name,
        platform: 'darwin',
        appVersion: '0.1.155',
        lastSeenAt: null,
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      });
      const secondLoad = deferred<{ devices: ReturnType<typeof device>[] }>();
      const api = {
        getState: vi.fn(async () => ({
          remoteControlEnabled: true,
          keepAwake: false,
          linkStatus: 'online' as const,
          connectionIssue: null,
          standby: false,
          controlledBy: [],
          revokedControllers: [],
          disabledControlDeviceIds: [],
          unresponsiveDeviceIds: [],
        })),
        listDevices: vi.fn()
          .mockResolvedValueOnce({ devices: [device('Studio Mac')] })
          .mockReturnValueOnce(secondLoad.promise),
        onOwnershipChanged: subscribe,
        onControlEnabledChanged: subscribe,
        onPresenceChanged: subscribe,
        onStatusChanged: subscribe,
        onConnectionIssue: subscribe,
        onControlledState: subscribe,
        onControlTargetChanged: subscribe,
      };
      (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = { deviceLink: api };

      const { result, rerender, unmount } = renderHook(
        ({ active }: { active: boolean }) => useDeviceLinkSettings(active),
        { initialProps: { active: true } },
      );
      await waitFor(() => expect(result.current.devices?.[0]?.name).toBe('Studio Mac'));
      expect(result.current.enabled).toBe(true);

      rerender({ active: false });
      expect(result.current.devices?.[0]?.name).toBe('Studio Mac');

      rerender({ active: true });
      expect(result.current.devices?.[0]?.name).toBe('Studio Mac');
      expect(result.current.enabled).toBe(true);

      await act(async () => {
        secondLoad.resolve({ devices: [device('Studio Mac Renamed')] });
        await secondLoad.promise;
      });
      expect(result.current.devices?.[0]?.name).toBe('Studio Mac Renamed');

      const ownerBLoad = deferred<{ devices: ReturnType<typeof device>[] }>();
      api.listDevices.mockReturnValueOnce(ownerBLoad.promise);
      api.getState.mockResolvedValueOnce({
        remoteControlEnabled: false,
        keepAwake: false,
        linkStatus: 'online' as const,
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        unresponsiveDeviceIds: [],
      });
      act(() => setDataOwnerGeneration('owner-b', 2));
      expect(result.current.devices).toBeNull();
      expect(result.current.enabled).toBe(false);

      await act(async () => {
        ownerBLoad.resolve({ devices: [device('Owner B Mac')] });
        await ownerBLoad.promise;
      });
      expect(result.current.devices?.[0]?.name).toBe('Owner B Mac');
      unmount();
    } finally {
      ownerTesting.reset();
    }
  });

  it('does not corrupt cached enabled/revoked state when listDevices settles before getState or across stopped -> online', async () => {
    setDataOwnerGeneration('owner-a', 1);
    try {
      let statusCb: ((p: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
      const makeDevice = (name: string) => ({
        deviceId: 'mac-self',
        name,
        platform: 'darwin',
        appVersion: '0.1.155',
        lastSeenAt: null,
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: true,
      });
      const slowState = deferred<{
        remoteControlEnabled: boolean;
        linkStatus: 'stopped' | 'connecting' | 'online';
        controlledBy: never[];
        revokedControllers: string[];
        disabledControlDeviceIds: string[];
      }>();
      const getState = vi.fn().mockReturnValueOnce(slowState.promise).mockResolvedValue({
        remoteControlEnabled: true,
        linkStatus: 'online',
        controlledBy: [],
        revokedControllers: ['peer-revoked'],
        disabledControlDeviceIds: [],
      });
      const listDevices = vi.fn().mockResolvedValue({
        devices: [makeDevice('Studio Mac')],
      });
      (window as unknown as { electronAPI: { deviceLink: unknown } }).electronAPI = {
        deviceLink: {
          getState,
          listDevices,
          onOwnershipChanged: () => () => {},
          onControlEnabledChanged: () => () => {},
          onControlledState: () => () => {},
          onPresenceChanged: () => () => {},
          onStatusChanged: (cb: (p: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusCb = cb;
            return () => { statusCb = undefined; };
          },
          onConnectionIssue: () => () => {},
          onControlTargetChanged: () => () => {},
        },
      };

      const { result, rerender, unmount } = renderHook(({ active }) => useDeviceLinkSettings(active), {
        initialProps: { active: true },
      });

      await waitFor(() => expect(result.current.devices).toHaveLength(1));
      await act(async () => {
        slowState.resolve({
          remoteControlEnabled: true,
          linkStatus: 'online',
          controlledBy: [],
          revokedControllers: ['peer-revoked'],
          disabledControlDeviceIds: [],
        });
        await slowState.promise;
      });
      expect(result.current.enabled).toBe(true);
      expect(result.current.revokedControllers).toEqual(['peer-revoked']);

      act(() => statusCb?.({ status: 'stopped' }));
      act(() => statusCb?.({ status: 'online' }));
      await waitFor(() => expect(getState).toHaveBeenCalledTimes(2));

      rerender({ active: false });
      rerender({ active: true });
      expect(result.current.enabled).toBe(true);
      expect(result.current.revokedControllers).toEqual(['peer-revoked']);
      unmount();
    } finally {
      ownerTesting.reset();
    }
  });

  it('stops 30s polling and presence refreshes after stopped or PERMISSION_DENIED and recovers on online without stale poisoning', async () => {
    vi.useFakeTimers();
    setDataOwnerGeneration('owner-a', 1);
    try {
      let presenceCb: (() => void) | undefined;
      let statusCb: ((p: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
      const staleDenied = deferred<{ devices: DeviceLinkDeviceView[] }>();
      let rejectStaleDenied!: (err: Error) => void;
      const staleDeniedPromise = new Promise<{ devices: DeviceLinkDeviceView[] }>((_resolve, reject) => {
        rejectStaleDenied = reject;
      });
      void staleDenied;
      const peer: DeviceLinkDeviceView = {
        deviceId: 'mac-peer',
        name: 'Mac Peer',
        platform: 'darwin',
        appVersion: '0.1.171',
        lastSeenAt: null,
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      };
      const getState = vi.fn().mockResolvedValue({
        remoteControlEnabled: true,
        keepAwake: false,
        linkStatus: 'online' as const,
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        unresponsiveDeviceIds: [],
      });
      const listDevices = vi
        .fn()
        .mockResolvedValueOnce({ devices: [peer] })
        .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'))
        .mockReturnValueOnce(staleDeniedPromise)
        .mockResolvedValue({ devices: [peer] });
      const api = {
        getState,
        listDevices,
        onOwnershipChanged: () => () => {},
        onControlEnabledChanged: () => () => {},
        onControlledState: () => () => {},
        onPresenceChanged: (cb: () => void) => {
          presenceCb = cb;
          return () => { presenceCb = undefined; };
        },
        onStatusChanged: (cb: (p: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
          statusCb = cb;
          return () => { statusCb = undefined; };
        },
        onConnectionIssue: () => () => {},
        onControlTargetChanged: () => () => {},
      };
      (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = { deviceLink: api };

      const { result, unmount } = renderHook(() => useDeviceLinkSettings(true));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(1);
      expect(result.current.devices).toHaveLength(1);

      act(() => statusCb?.({ status: 'stopped' }));
      expect(result.current.devices).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
        presenceCb?.();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(1);

      act(() => statusCb?.({ status: 'online' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(2);
      expect(result.current.devices).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
        presenceCb?.();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(2);

      act(() => statusCb?.({ status: 'online' }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(3);

      act(() => statusCb?.({ status: 'online' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(4);
      expect(result.current.devices).toHaveLength(1);

      await act(async () => {
        rejectStaleDenied(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(listDevices).toHaveBeenCalledTimes(5);
      expect(result.current.devices).toHaveLength(1);
      unmount();
    } finally {
      ownerTesting.reset();
      vi.useRealTimers();
    }
  });
});

describe('useDeviceLinkSettings when the state of this computer cannot be read', () => {
  const peer: DeviceLinkDeviceView = {
    deviceId: 'mac-peer',
    name: 'Mac Peer',
    platform: 'darwin',
    appVersion: '0.1.171',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
  };
  const allowed = {
    remoteControlEnabled: true,
    keepAwake: false,
    linkStatus: 'online' as const,
    connectionIssue: null,
    standby: false,
    controlledBy: [],
    revokedControllers: [] as string[],
    disabledControlDeviceIds: [],
    unresponsiveDeviceIds: [],
  };
  type Status = 'stopped' | 'connecting' | 'online';
  let statusChanged: ((payload: { status: Status }) => void) | undefined;
  const getState = vi.fn<() => Promise<typeof allowed>>();
  const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    setDataOwnerGeneration('owner-a', 1);
    getState.mockReset().mockResolvedValue(allowed);
    const off = () => () => undefined;
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          getState,
          listDevices: vi.fn(async () => ({ devices: [peer] })),
          onOwnershipChanged: off,
          onControlEnabledChanged: off,
          onControlledState: off,
          onPresenceChanged: off,
          onStatusChanged: (callback: typeof statusChanged) => {
            statusChanged = callback;
            return () => undefined;
          },
          onConnectionIssue: off,
          onControlTargetChanged: off,
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    ownerTesting.reset();
  });

  it.each([
    ['with the next poll', () => settle(30_000)],
    ['when the list is loaded again', (refresh: () => Promise<void>) => act(refresh)],
  ])('leaves it unknown instead of off and reads it again %s', async (_name, again) => {
    getState.mockRejectedValueOnce(new Error('unreadable'));
    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    await settle();
    expect(result.current).toMatchObject({ stateKnown: false, devices: [peer] });
    await again(() => result.current.refresh(true));
    expect(getState).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ stateKnown: true, enabled: true, linkStatus: 'online' });
    await settle(60_000);
    expect(getState).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('reads it again even while the device list has to wait', async () => {
    getState.mockRejectedValueOnce(new Error('unreadable'));
    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    await settle();
    act(() => statusChanged?.({ status: 'stopped' }));
    await settle(30_000);
    expect(getState).toHaveBeenCalledTimes(2);
    expect(result.current.stateKnown).toBe(true);
    unmount();
  });

  it('keeps what it knew when reading it once more fails', async () => {
    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    await settle();
    getState.mockRejectedValueOnce(new Error('unreadable'));
    act(() => statusChanged?.({ status: 'online' }));
    await settle();
    expect(result.current).toMatchObject({ stateKnown: true, enabled: true });
    unmount();
  });

  it('waits for controller permissions even when the remembered list includes this computer', async () => {
    const self = { ...peer, deviceId: 'self', name: 'Self', isSelf: true };
    const devices = [self, peer];
    vi.mocked(window.electronAPI.deviceLink.listDevices).mockResolvedValue({ devices });
    getState
      .mockRejectedValueOnce(new Error('unreadable'))
      .mockRejectedValueOnce(new Error('unreadable'))
      .mockResolvedValue({ ...allowed, revokedControllers: [peer.deviceId] });
    const first = renderHook(() => useDeviceLinkSettings());
    await settle();
    first.unmount();

    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    expect(result.current).toMatchObject({ devices, stateKnown: false });
    await settle();
    expect(result.current.stateKnown).toBe(false);
    await settle(30_000);
    expect(result.current).toMatchObject({ stateKnown: true, revokedControllers: [peer.deviceId] });
    unmount();
  });

  it('does not take a remembered list without this computer for its state', async () => {
    getState.mockReturnValue(new Promise(() => undefined));
    const first = renderHook(() => useDeviceLinkSettings());
    await settle();
    first.unmount();
    const { result, unmount } = renderHook(() => useDeviceLinkSettings());
    await settle();
    expect(result.current).toMatchObject({ stateKnown: false, devices: [peer] });
    unmount();
  });
});

describe('useDeviceLinkSettings control baseline when the first getState fails', () => {
  type ToggleResult = Awaited<ReturnType<typeof window.electronAPI.deviceLink.setDeviceControlEnabled>>;

  async function setup(controlEnabled: boolean) {
    const listed = { controlEnabled, hang: false };
    const save = deferred<ToggleResult>();
    const getState = vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('not ready'));
    const subscribe = () => () => {};
    Object.assign(window, { electronAPI: { deviceLink: {
      getState,
      listDevices: async () => listed.hang
        ? new Promise<never>(() => {})
        : { devices: [{ deviceId: 'mac', name: 'Mac', controlEnabled: listed.controlEnabled, isSelf: false }] },
      setDeviceControlEnabled: () => save.promise,
      onOwnershipChanged: subscribe, onControlEnabledChanged: subscribe, onPresenceChanged: subscribe,
      onStatusChanged: subscribe, onConnectionIssue: subscribe, onControlledState: subscribe,
      onControlTargetChanged: subscribe,
    } } });
    const view = renderHook(() => useDeviceLinkSettings());
    await waitFor(() => expect(view.result.current.devices).toHaveLength(1));
    const toggle = (enabled: boolean) => {
      let done!: Promise<void>;
      act(() => { done = view.result.current.setDeviceControlEnabled('mac', enabled); });
      return done;
    };
    const fail = (done: Promise<void>) => act(async () => { save.reject(new Error('busy')); await done; });
    const shown = () => view.result.current.devices?.[0].controlEnabled;
    return { ...view, listed, getState, toggle, fail, shown };
  }

  it.each([false, true])('restores the listed value after a failed save: controlEnabled=%s', async (saved) => {
    const f = await setup(saved);
    const done = f.toggle(!saved);
    expect(f.shown()).toBe(!saved);
    await f.fail(done);
    expect(f.shown()).toBe(saved);
    f.unmount();
  });

  it('does not treat a value listed during an unfinished save as saved', async () => {
    const f = await setup(true);
    const done = f.toggle(false);
    f.listed.controlEnabled = false;
    await act(() => f.result.current.refresh());
    await f.fail(done);
    expect(f.shown()).toBe(true);
    f.unmount();
  });

  it.each([false, true])('lets a recovered getState replace the listed value: saved=%s', async (saved) => {
    const f = await setup(!saved);
    f.getState.mockResolvedValue({
      remoteControlEnabled: true, keepAwake: false, linkStatus: 'online', connectionIssue: null, standby: false,
      controlledBy: [], revokedControllers: [], disabledControlDeviceIds: saved ? [] : ['mac'], unresponsiveDeviceIds: [],
    });
    f.listed.hang = true;
    await act(async () => { void f.result.current.refresh(); });
    expect(f.shown()).toBe(saved);
    await f.fail(f.toggle(!saved));
    expect(f.shown()).toBe(saved);
    f.unmount();
  });
});
