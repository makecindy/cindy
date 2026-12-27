// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useDeviceLinkDeviceList initial request', () => {
  it('publishes a self name change on a background directory retry', async () => {
    vi.useFakeTimers();
    const self: DeviceLinkDeviceView = {
      deviceId: 'controller', name: 'controller', selfName: 'Before', platform: 'win32', appVersion: '1',
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true, lastSeenAt: null,
    };
    const listDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [self], partial: true })
      .mockResolvedValue({ devices: [{ ...self, selfName: 'After' }], partial: true });
    vi.stubGlobal('electronAPI', { deviceLink: {
      listDevices, getState: async () => ({ linkStatus: 'online' }), onPresenceChanged: vi.fn(),
    } });
    const { useDeviceLinkDeviceList, nextDeviceListRetryDelay } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result, unmount } = renderHook(useDeviceLinkDeviceList);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current?.[0]?.selfName).toBe('Before');
    await act(async () => { await vi.advanceTimersByTimeAsync(nextDeviceListRetryDelay(0)); });
    expect(result.current?.[0]?.selfName).toBe('After');
    unmount();
  });

  it('does not list devices while the Host reports stopped, then resumes listing and retries after online', async () => {
    vi.useFakeTimers();
    const peer: DeviceLinkDeviceView = {
      deviceId: 'peer', name: 'Mac', platform: 'darwin', appVersion: '1',
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false, lastSeenAt: null,
    };
    let status!: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void;
    const listDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [peer], partial: true, accountDirectory: true })
      .mockResolvedValue({ devices: [peer], accountDirectory: true });
    const getState = vi.fn()
      .mockResolvedValueOnce({ linkStatus: 'stopped' })
      .mockResolvedValue({ linkStatus: 'online' });
    vi.stubGlobal('electronAPI', { deviceLink: {
      listDevices, getState,
      onPresenceChanged: vi.fn(),
      onStatusChanged: (callback: typeof status) => { status = callback; },
      onControlTargetChanged: vi.fn(),
    } });
    const { useDeviceLinkDeviceList, nextDeviceListRetryDelay } =
      await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result, unmount } = renderHook(() => useDeviceLinkDeviceList());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getState).toHaveBeenCalledTimes(1);
    expect(listDevices).not.toHaveBeenCalled();
    expect(result.current).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(nextDeviceListRetryDelay(0) * 3); });
    expect(listDevices).not.toHaveBeenCalled();
    expect(result.current).toBeNull();

    act(() => status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual([peer]);

    await act(async () => { await vi.advanceTimersByTimeAsync(nextDeviceListRetryDelay(0)); });
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual([peer]);

    act(() => status({ status: 'stopped' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(nextDeviceListRetryDelay(0) * 3); });
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current).toBeNull();

    act(() => status({ status: 'online' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listDevices).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual([peer]);
    unmount();
  });

  it('publishes a refreshed App label so an already listed Friend stops being a computer target', async () => {
    const target: DeviceLinkDeviceView = { deviceId: 'peer', name: 'Mac', platform: 'darwin', appVersion: '1',
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false, lastSeenAt: null };
    let changed!: (snapshot: DeviceLinkPresenceSnapshot) => void;
    const listDevices = vi.fn().mockResolvedValueOnce({ devices: [target] })
      .mockResolvedValue({ devices: [{ ...target, app: 'cindy-friend' }] });
    vi.stubGlobal('electronAPI', { deviceLink: { listDevices, getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
      onPresenceChanged: (callback: typeof changed) => { changed = callback; }, onStatusChanged: vi.fn(), onControlTargetChanged: vi.fn(),
    } });
    const { useDeviceLinkDeviceList } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result, unmount } = renderHook(() => useDeviceLinkDeviceList());
    await waitFor(() => expect(result.current?.[0]?.name).toBe('Mac'));
    act(() => changed({ deviceId: 'peer', deviceName: 'Mac', platform: 'darwin', app: 'cindy-friend', appVersion: '1',
      online: true, busy: false, remoteControlEnabled: true, lastSeenAt: 1000 }));
    await waitFor(() => expect(result.current?.[0]?.app).toBe('cindy-friend'));
    unmount();
  });
  it.each([
    ['version', { appVersion: '2' }, { appVersion: '2' }],
    ['model', { deviceInfo: { modelLabel: 'Mac Studio' } }, { deviceInfo: { modelLabel: 'Mac Studio' } }],
    ['last seen', { lastSeenAt: 2000 }, { lastSeenAt: new Date(2000).toISOString() }],
  ] as const)('publishes a %s-only update for a remote device', async (_field, update, expected) => {
    const target: DeviceLinkDeviceView = {
      deviceId: 'peer', name: 'Mac', platform: 'darwin', appVersion: '1',
      online: false, busy: false, remoteControlEnabled: true, controlEnabled: true,
      isSelf: false, lastSeenAt: new Date(1000).toISOString(),
    };
    let changed!: (snapshot: DeviceLinkPresenceSnapshot) => void;
    const listDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [target] })
      .mockResolvedValue({ devices: [{ ...target, ...expected }] });
    vi.stubGlobal('electronAPI', { deviceLink: {
      listDevices, getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
      onPresenceChanged: (callback: typeof changed) => { changed = callback; },
      onStatusChanged: vi.fn(), onControlTargetChanged: vi.fn(),
    } });
    const { useDeviceLinkDeviceList } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result, unmount } = renderHook(useDeviceLinkDeviceList);
    await waitFor(() => expect(result.current?.[0]).toMatchObject(target));
    act(() => changed({
      deviceId: 'peer', deviceName: 'Mac', platform: 'darwin', appVersion: '1',
      online: false, busy: false, remoteControlEnabled: true, lastSeenAt: 1000, ...update,
    }));
    await waitFor(() => expect(result.current?.[0]).toMatchObject(expected));
    unmount();
  });

  it.each([
    ['stale', { stale: true }, false],
    ['partial', { partial: true }, false],
    ['relay-scoped', {}, true],
  ] as const)(
    'keeps %s results usable without treating missing devices as unregistered', async (_source, flag, complete) => {
      const target: DeviceLinkDeviceView = { deviceId: 'peer', name: 'Mac', platform: 'darwin', appVersion: '1',
        online: false, busy: false, remoteControlEnabled: false, controlEnabled: true, isSelf: false, lastSeenAt: null };
      let status!: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void;
      const listDevices = vi.fn().mockResolvedValueOnce({ devices: [target], ...flag })
        .mockResolvedValue({ devices: [target], accountDirectory: true });
      vi.stubGlobal('electronAPI', { deviceLink: { listDevices, getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(), onStatusChanged: (callback: typeof status) => { status = callback; }, onControlTargetChanged: vi.fn(),
      } });
      const { useAccountRegisteredDeviceIds, useDeviceLinkDeviceListAuthoritative, useDeviceLinkDeviceListRequestState } =
        await import('@/features/device-link/useDeviceLinkDeviceList');
      const { result, unmount } = renderHook(() => ({
        authoritative: useDeviceLinkDeviceListAuthoritative(), request: useDeviceLinkDeviceListRequestState(),
        accountIds: useAccountRegisteredDeviceIds(),
      }));
      await waitFor(() => expect(result.current.request.status).toBe('ready'));
      expect(result.current.authoritative).toBe(complete);
      expect(result.current.accountIds).toBeNull();
      act(() => status({ status: 'online' }));
      await waitFor(() => expect(result.current.accountIds).toEqual(new Set(['peer'])));
      act(() => status({ status: 'stopped' }));
      expect(result.current.authoritative).toBe(false);
      expect(result.current.accountIds).toBeNull();
      unmount();
    });
  it('silently retries a failed directory request without a later push event', async () => {
    let resolveRetry: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let resolvePresenceRefresh: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let presenceChanged: ((payload: DeviceLinkPresenceSnapshot) => void) | undefined;
    const retry = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveRetry = resolve;
    });
    const presenceRefresh = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolvePresenceRefresh = resolve;
    });
    const listDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('relay unavailable'))
      .mockReturnValueOnce(retry)
      .mockReturnValueOnce(presenceRefresh);
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn((callback: (payload: DeviceLinkPresenceSnapshot) => void) => {
          presenceChanged = callback;
        }),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('error');
    expect(result.current.settled).toBe(true);
    expect(listDevices).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'error', error: 'relay unavailable' },
      settled: true,
    });

    act(() =>
      presenceChanged?.({
        deviceId: 'peer-1',
        online: true,
        deviceName: 'Peer Mac',
        platform: 'darwin',
        appVersion: '0.1.27',
        lastSeenAt: 1_000,
        remoteControlEnabled: true,
        busy: false,
      }),
    );
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current.settled).toBe(true);

    await act(async () => {
      resolveRetry?.({ devices: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual({
      devices: [],
      request: { status: 'ready', error: null },
      settled: true,
    });

    await act(async () => {
      resolvePresenceRefresh?.({ devices: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current).toEqual({
      devices: [],
      request: { status: 'ready', error: null },
      settled: true,
    });
  });

  it('schedules a retry after displaying a partial directory', async () => {
    const peer = {
      deviceId: 'peer-1', name: 'Peer Mac', platform: 'darwin', appVersion: '0.1.27',
      lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true,
      controlEnabled: true, isSelf: false,
    };
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce({ devices: [peer], partial: true })
      .mockResolvedValue({ devices: [peer] });
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({ devices: useDeviceLinkDeviceList() }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(result.current.devices).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
  });

  it('keeps the backoff ladder growing while the directory stays partial', async () => {
    const peer = {
      deviceId: 'peer-1', name: 'Peer Mac', platform: 'darwin', appVersion: '0.1.27',
      lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true,
      controlEnabled: true, isSelf: false,
    };
    const listDevices = vi.fn().mockResolvedValue({ devices: [peer], partial: true });
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    renderHook(() => ({ devices: useDeviceLinkDeviceList() }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(1);

    const firstDelay = nextDeviceListRetryDelay(0);
    const secondDelay = nextDeviceListRetryDelay(firstDelay);
    await act(async () => {
      vi.advanceTimersByTime(firstDelay);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(secondDelay - firstDelay);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(secondDelay - firstDelay);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(3);
  });

  it('keeps the backoff timer when presence arrives before the first snapshot', async () => {
    let resolveBackground: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let presenceChanged: ((payload: DeviceLinkPresenceSnapshot) => void) | undefined;
    const background = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveBackground = resolve;
    });
    const listDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('relay unavailable'))
      .mockReturnValueOnce(background);
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn((callback: (payload: DeviceLinkPresenceSnapshot) => void) => {
          presenceChanged = callback;
        }),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
    }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.devices).toBeNull();
    expect(result.current.request.status).toBe('error');

    act(() =>
      presenceChanged?.({
        deviceId: 'self-1',
        online: true,
        deviceName: 'This Mac',
        platform: 'darwin',
        appVersion: '0.1.27',
        lastSeenAt: 2_000,
        remoteControlEnabled: true,
        busy: true,
      }),
    );
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(result.current.request.status).toBe('error');

    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    resolveBackground?.({ devices: [] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('ready');
  });

  it('filters busy-only presence while a background retry is in flight when a snapshot exists', async () => {
    let resolveBackground: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let presenceChanged: ((payload: DeviceLinkPresenceSnapshot) => void) | undefined;
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const cachedDevices = [
      {
        deviceId: 'self-1',
        name: 'This Mac',
        platform: 'darwin',
        appVersion: '0.1.27',
        online: true,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: true,
      } as unknown as DeviceLinkDeviceView,
    ];
    const background = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveBackground = resolve;
    });
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce({ devices: cachedDevices })
      .mockRejectedValueOnce(new Error('relay unavailable'))
      .mockReturnValueOnce(background);
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn((callback: (payload: DeviceLinkPresenceSnapshot) => void) => {
          presenceChanged = callback;
        }),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
    }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('ready');
    act(() => statusChanged?.({ status: 'online' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('error');
    expect(listDevices).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(3);

    act(() =>
      presenceChanged?.({
        deviceId: 'self-1',
        online: true,
        deviceName: 'This Mac',
        platform: 'darwin',
        appVersion: '0.1.27',
        lastSeenAt: 1_000,
        remoteControlEnabled: true,
        busy: true,
      }),
    );
    resolveBackground?.({ devices: cachedDevices });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(3);
  });

  it('filters busy-only presence while waiting for a background retry timer', async () => {
    let resolveBackground: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let presenceChanged: ((payload: DeviceLinkPresenceSnapshot) => void) | undefined;
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const cachedDevices = [
      {
        deviceId: 'peer-1',
        name: 'Peer Mac',
        platform: 'darwin',
        appVersion: '0.1.27',
        online: true,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      } as unknown as DeviceLinkDeviceView,
    ];
    const background = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveBackground = resolve;
    });
    const listDevices = vi
      .fn()
      .mockResolvedValueOnce({ devices: cachedDevices })
      .mockRejectedValueOnce(new Error('relay unavailable'))
      .mockReturnValueOnce(background);
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn((callback: (payload: DeviceLinkPresenceSnapshot) => void) => {
          presenceChanged = callback;
        }),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
    }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('ready');

    act(() => statusChanged?.({ status: 'online' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current.request.status).toBe('error');

    act(() =>
      presenceChanged?.({
        deviceId: 'peer-1',
        online: true,
        deviceName: 'Peer Mac',
        platform: 'darwin',
        appVersion: '0.1.27',
        lastSeenAt: 2_000,
        remoteControlEnabled: true,
        busy: true,
      }),
    );
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current.request.status).toBe('error');

    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(3);
    resolveBackground?.({ devices: cachedDevices });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('ready');
  });

  it('carries a relevant presence across a foreground refresh that supersedes a background retry', async () => {
    let resolveBackground: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let resolveForeground: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let resolveFollowUp: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    let presenceChanged: ((payload: DeviceLinkPresenceSnapshot) => void) | undefined;
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const background = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveBackground = resolve;
    });
    const foreground = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveForeground = resolve;
    });
    const followUp = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveFollowUp = resolve;
    });
    const listDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('relay unavailable'))
      .mockReturnValueOnce(background)
      .mockReturnValueOnce(foreground)
      .mockReturnValueOnce(followUp);
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn((callback: (payload: DeviceLinkPresenceSnapshot) => void) => {
          presenceChanged = callback;
        }),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
    }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('error');
    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);

    act(() => statusChanged?.({ status: 'online' }));
    expect(listDevices).toHaveBeenCalledTimes(3);

    act(() =>
      presenceChanged?.({
        deviceId: 'peer-1',
        online: true,
        deviceName: 'Peer Mac',
        platform: 'darwin',
        appVersion: '0.1.27',
        lastSeenAt: 1_000,
        remoteControlEnabled: true,
        busy: false,
      }),
    );

    resolveBackground?.({ devices: [] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(3);

    resolveForeground?.({ devices: [] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(4);

    resolveFollowUp?.({ devices: [] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('ready');
  });

  it('cancels a pending silent retry when the relay stops', async () => {
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const listDevices = vi.fn().mockRejectedValueOnce(new Error('relay unavailable'));
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
    }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.request.status).toBe('error');

    act(() => statusChanged?.({ status: 'stopped' }));
    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(result.current.request).toEqual({ status: 'ready', error: null });
  });

  it('does not carry the previous account rate-limit deadline across a relay stop', async () => {
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const deadline = Date.now() + 60_000;
    const listDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [], retryAtMs: deadline })
      .mockRejectedValue(new Error('relay unavailable'));
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    renderHook(() => useDeviceLinkDeviceList());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(1);

    act(() => statusChanged?.({ status: 'stopped' }));
    act(() => statusChanged?.({ status: 'online' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(3);
  });

  it('caps silent retry backoff while preserving recovery', async () => {
    const { nextDeviceListRetryDelay } =
      await import('@/features/device-link/useDeviceLinkDeviceList');
    expect(nextDeviceListRetryDelay(0)).toBe(2_000);
    expect(nextDeviceListRetryDelay(2_000)).toBe(4_000);
    expect(nextDeviceListRetryDelay(16_000)).toBe(30_000);
    expect(nextDeviceListRetryDelay(30_000)).toBe(30_000);
  });

  it('re-enters loading when online retries a rejected request with no device snapshot', async () => {
    let resolveRetry: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    const retry = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveRetry = resolve;
    });
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const listDevices = vi
      .fn()
      .mockRejectedValueOnce(new Error('relay unavailable'))
      .mockReturnValueOnce(retry);
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    }));

    expect(result.current).toEqual({
      devices: null,
      request: { status: 'loading', error: null },
      settled: false,
    });
    await waitFor(() => expect(result.current.request.status).toBe('error'));
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'error', error: 'relay unavailable' },
      settled: true,
    });
    expect(listDevices).toHaveBeenCalledTimes(1);

    act(() => statusChanged?.({ status: 'online' }));
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'loading', error: null },
      settled: false,
    });

    await act(async () => resolveRetry?.({ devices: [] }));
    await waitFor(() =>
      expect(result.current).toEqual({
        devices: [],
        request: { status: 'ready', error: null },
        settled: true,
      }),
    );
  });

  it('clears mounted rows when Main reports an authoritative directory denial', async () => {
    let invalidated: (() => void) | undefined;
    const listDevices = vi.fn().mockResolvedValue({
      devices: [{
        deviceId: 'dev-a', name: 'Mac A', platform: 'darwin', online: true,
        remoteControlEnabled: true, controlEnabled: true, isSelf: false,
      } as unknown as DeviceLinkDeviceView],
    });
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
        onDeviceDirectoryInvalidated: (callback: () => void) => {
          invalidated = callback;
          return () => undefined;
        },
      },
    });
    const { useDeviceLinkDeviceList, useDeviceLinkDeviceListSettled } = await import(
      '@/features/device-link/useDeviceLinkDeviceList'
    );
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      settled: useDeviceLinkDeviceListSettled(),
    }));
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    act(() => invalidated?.());
    expect(result.current.devices).toBeNull();
    expect(result.current.settled).toBe(true);
  });

  it('settles the directory on relay stop and stays settled without a later online', async () => {
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const listDevices = vi.fn().mockResolvedValue({
      devices: [
        {
          deviceId: 'dev-a',
          name: 'Mac A',
          platform: 'darwin',
          online: true,
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        } as unknown as DeviceLinkDeviceView,
      ],
    });
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const useProbe = () => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    });
    const { result, unmount } = renderHook(useProbe);
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.devices).toHaveLength(1);

    act(() => statusChanged?.({ status: 'stopped' }));
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'ready', error: null },
      settled: true,
    });
    expect(listDevices).toHaveBeenCalledTimes(1);

    unmount();
    const local = renderHook(useProbe);
    expect(local.result.current).toEqual({
      devices: null,
      request: { status: 'ready', error: null },
      settled: true,
    });
    expect(listDevices).toHaveBeenCalledTimes(1);
  });

  it('re-enters loading when a cloud account logs back in after a relay stop', async () => {
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    let resolveRelogin: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    const relogin = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveRelogin = resolve;
    });
    const listDevices = vi.fn().mockResolvedValueOnce({ devices: [] }).mockReturnValueOnce(relogin);
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    }));
    await waitFor(() =>
      expect(result.current).toEqual({
        devices: [],
        request: { status: 'ready', error: null },
        settled: true,
      }),
    );

    act(() => statusChanged?.({ status: 'stopped' }));
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'ready', error: null },
      settled: true,
    });

    act(() => statusChanged?.({ status: 'online' }));
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'loading', error: null },
      settled: false,
    });

    await act(async () => resolveRelogin?.({ devices: [] }));
    await waitFor(() =>
      expect(result.current).toEqual({
        devices: [],
        request: { status: 'ready', error: null },
        settled: true,
      }),
    );
  });

  it('manual retry turns an error back into loading and rejects invalid payloads instead of publishing an empty directory', async () => {
    let resolveRetry: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    const retry = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveRetry = resolve;
    });
    const listDevices = vi.fn().mockResolvedValueOnce(null).mockReturnValueOnce(retry);
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      retryDeviceLinkDeviceList,
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
    }));

    await waitFor(() => expect(result.current.request.status).toBe('error'));
    expect(result.current.devices).toBeNull();

    act(() => retryDeviceLinkDeviceList());
    expect(result.current.request).toEqual({ status: 'loading', error: null });
    await act(async () => resolveRetry?.({ devices: [] }));
    await waitFor(() => expect(result.current.devices).toEqual([]));
    expect(result.current.request).toEqual({ status: 'ready', error: null });
  });

  it('treats an initially stopped link as an inactive remote scope, not a connection failure', async () => {
    const listDevices = vi.fn();
    const getState = vi.fn().mockResolvedValue({ linkStatus: 'stopped' });
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState,
        listDevices,
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    }));

    await waitFor(() =>
      expect(result.current).toEqual({
        devices: null,
        request: { status: 'ready', error: null },
        settled: true,
      }),
    );
    expect(getState).toHaveBeenCalledTimes(1);
    expect(listDevices).not.toHaveBeenCalled();
  });

  it('lets a stopped push beat a late online getState snapshot', async () => {
    let resolveState:
      ((value: { linkStatus: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const state = new Promise<{ linkStatus: 'stopped' | 'connecting' | 'online' }>((resolve) => {
      resolveState = resolve;
    });
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const listDevices = vi.fn();
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState: vi.fn().mockReturnValue(state),
        listDevices,
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    }));

    act(() => statusChanged?.({ status: 'stopped' }));
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'ready', error: null },
      settled: true,
    });

    await act(async () => resolveState?.({ linkStatus: 'online' }));
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'ready', error: null },
      settled: true,
    });
    expect(listDevices).not.toHaveBeenCalled();
  });

  it('starts loading and fetches the directory when a stopped link becomes online', async () => {
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    let resolveDevices: ((value: { devices: DeviceLinkDeviceView[] }) => void) | undefined;
    const response = new Promise<{ devices: DeviceLinkDeviceView[] }>((resolve) => {
      resolveDevices = resolve;
    });
    const listDevices = vi.fn().mockReturnValue(response);
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState: vi.fn().mockResolvedValue({ linkStatus: 'stopped' }),
        listDevices,
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    }));
    await waitFor(() => expect(result.current.request.status).toBe('ready'));

    act(() => statusChanged?.({ status: 'online' }));
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'loading', error: null },
      settled: false,
    });

    await act(async () => resolveDevices?.({ devices: [] }));
    await waitFor(() =>
      expect(result.current).toEqual({
        devices: [],
        request: { status: 'ready', error: null },
        settled: true,
      }),
    );
  });

  it('re-probes link state on manual retry and does not call listDevices after a missed stop', async () => {
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ linkStatus: 'online' })
      .mockResolvedValueOnce({ linkStatus: 'stopped' });
    const listDevices = vi.fn().mockRejectedValueOnce(new Error('relay unavailable'));
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState,
        listDevices,
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });

    const {
      retryDeviceLinkDeviceList,
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      useDeviceLinkDeviceListSettled,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
      settled: useDeviceLinkDeviceListSettled(),
    }));
    await waitFor(() => expect(result.current.request.status).toBe('error'));

    act(() => retryDeviceLinkDeviceList());
    expect(result.current.request).toEqual({ status: 'loading', error: null });
    await waitFor(() =>
      expect(result.current).toEqual({
        devices: null,
        request: { status: 'ready', error: null },
        settled: true,
      }),
    );
    expect(getState).toHaveBeenCalledTimes(2);
    expect(listDevices).toHaveBeenCalledTimes(1);
  });

  it('relay stop after selecting a remote device falls back visibly and keeps the local escape action', async () => {
    let statusChanged:
      ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    const listDevices = vi.fn().mockResolvedValue({
      devices: [
        {
          deviceId: 'dev-a',
          name: 'Mac A',
          platform: 'darwin',
          online: true,
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        } as unknown as DeviceLinkDeviceView,
      ],
    });
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        listDevices,
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(
          (callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
            statusChanged = callback;
          },
        ),
        onControlTargetChanged: vi.fn(),
      },
    });
    window.localStorage.setItem('cc-agent.sidebar.selectedMachines', JSON.stringify(['dev-a']));

    const { useMachineSwitcher } = await import('@/features/device-link/useMachineSwitcher');
    const { MACHINE_ALL, MACHINE_LOCAL, setSelectedMachineOwner } =
      await import('@/features/device-link/selectedMachineStore');
    setSelectedMachineOwner('device-list-test-owner');
    const { result } = renderHook(useMachineSwitcher);

    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    expect(result.current.selectedDeviceId).toEqual(['dev-a']);
    expect(result.current.hasRemote).toBe(true);

    act(() => statusChanged?.({ status: 'stopped' }));
    expect(result.current.devices).toEqual([]);
    expect(result.current.selectedDeviceId).toBe(MACHINE_ALL);
    expect(result.current.hasRemote).toBe(true);

    act(() => result.current.select([MACHINE_LOCAL]));
    expect(result.current.selectedDeviceId).toEqual([MACHINE_LOCAL]);
    expect(result.current.hasRemote).toBe(false);
  });
});

it('retires a mounted device directory at its display budget and re-reads', async () => {
  vi.useFakeTimers();
  const target = { deviceId: 'peer', name: 'Peer', online: true, remoteControlEnabled: true,
    controlEnabled: true, isSelf: false, platform: 'darwin', appVersion: '1.0.0', busy: false, lastSeenAt: null };
  let resolveRefresh!: (value: { devices: DeviceLinkDeviceView[]; displayBudget: { remainingMs: number } }) => void;
  const listDevices = vi.fn()
    .mockResolvedValueOnce({ devices: [target], displayBudget: { remainingMs: 1000 } })
    .mockReturnValueOnce(new Promise((resolve) => { resolveRefresh = resolve; }));
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      listDevices,
      getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
      onPresenceChanged: vi.fn(),
      onStatusChanged: vi.fn(),
      onControlTargetChanged: vi.fn(),
    },
  });
  const { useDeviceLinkDeviceList, useDeviceLinkDeviceListRequestState } =
    await import('@/features/device-link/useDeviceLinkDeviceList');
  const { result } = renderHook(() => ({
    devices: useDeviceLinkDeviceList(),
    request: useDeviceLinkDeviceListRequestState(),
  }));
  for (let i = 0; i < 3; i += 1) await act(async () => { await Promise.resolve(); });
  expect(result.current.devices?.map(device => device.deviceId)).toEqual(['peer']);
  expect(result.current.request.status).toBe('ready');

  await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
  expect(result.current.devices).toBeNull();
  expect(result.current.request.status).toBe('loading');
  expect(listDevices).toHaveBeenCalledTimes(2);
  await act(async () => {
    resolveRefresh({ devices: [], displayBudget: { remainingMs: 30_000 } });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(result.current.devices).toEqual([]);
});

it('treats a zero display budget as expired and never revives it from a stale reply', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const target = { deviceId: 'peer', name: 'Peer', online: true, remoteControlEnabled: true,
    controlEnabled: true, isSelf: false, platform: 'darwin', appVersion: '1.0.0', busy: false, lastSeenAt: null };
  let resolveSecond!: (value: { devices: DeviceLinkDeviceView[]; stale?: true; displayBudget: { remainingMs: number } }) => void;
  let resolveThird!: (value: { devices: DeviceLinkDeviceView[]; displayBudget: { remainingMs: number } }) => void;
  const listDevices = vi.fn()
    .mockResolvedValueOnce({ devices: [target], displayBudget: { remainingMs: 0 } })
    .mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }))
    .mockReturnValueOnce(new Promise((resolve) => { resolveThird = resolve; }));
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      listDevices,
      getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
      onPresenceChanged: vi.fn(),
      onStatusChanged: vi.fn(),
      onControlTargetChanged: vi.fn(),
    },
  });
  const { useDeviceLinkDeviceList, useDeviceLinkDeviceListRequestState } =
    await import('@/features/device-link/useDeviceLinkDeviceList');
  const { result } = renderHook(() => ({
    devices: useDeviceLinkDeviceList(),
    request: useDeviceLinkDeviceListRequestState(),
  }));
  for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
  expect(result.current.devices).toBeNull();
  expect(result.current.request.status).toBe('loading');
  expect(listDevices).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveSecond({ devices: [target], stale: true, displayBudget: { remainingMs: 30_000 } });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  expect(result.current.devices).toBeNull();
  expect(result.current.request.status).toBe('loading');
  expect(listDevices).toHaveBeenCalledTimes(2);
  await act(async () => { vi.advanceTimersByTime(2_000); await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(3);

  await act(async () => {
    resolveThird({ devices: [], displayBudget: { remainingMs: 30_000 } });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  expect(result.current.devices).toEqual([]);
  expect(result.current.request.status).toBe('ready');
});

it('hides mounted rows when render observes a passed deadline before its timer', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const target = { deviceId: 'peer', name: 'Peer', online: true, remoteControlEnabled: true,
    controlEnabled: true, isSelf: false, platform: 'darwin', appVersion: '1.0.0', busy: false, lastSeenAt: null };
  const listDevices = vi.fn()
    .mockResolvedValueOnce({ devices: [target], displayBudget: { remainingMs: 1_000 } })
    .mockReturnValueOnce(new Promise(() => {}));
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      listDevices,
      getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
      onPresenceChanged: vi.fn(),
      onStatusChanged: vi.fn(),
      onControlTargetChanged: vi.fn(),
    },
  });
  const { useDeviceLinkDeviceList, useDeviceLinkDeviceListRequestState } =
    await import('@/features/device-link/useDeviceLinkDeviceList');
  const { result, rerender } = renderHook(() => ({
    devices: useDeviceLinkDeviceList(),
    request: useDeviceLinkDeviceListRequestState(),
  }));
  for (let i = 0; i < 3; i += 1) await act(async () => { await Promise.resolve(); });
  expect(result.current.devices?.map(device => device.deviceId)).toEqual(['peer']);

  const wallBase = Date.now();
  vi.setSystemTime(wallBase + 5_000);
  await act(async () => { rerender(); });
  expect(result.current.devices).toBeNull();
  expect(result.current.request.status).toBe('loading');

  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(2);

  vi.setSystemTime(wallBase - 60_000);
  await act(async () => { rerender(); });
  expect(result.current.devices).toBeNull();
  expect(result.current.request.status).toBe('loading');
});


it('keeps a failed expiry refresh settled until the normal retry backoff', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const listDevices = vi.fn()
    .mockResolvedValueOnce({ devices: [], displayBudget: { remainingMs: 0 } })
    .mockRejectedValueOnce(new Error('offline after expiry'))
    .mockReturnValue(new Promise(() => {}));
  vi.stubGlobal('electronAPI', { deviceLink: {
    listDevices,
    getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
    onPresenceChanged: vi.fn(), onStatusChanged: vi.fn(), onControlTargetChanged: vi.fn(),
  } });
  const { useDeviceLinkDeviceList, useDeviceLinkDeviceListRequestState, useDeviceLinkDeviceListSettled } =
    await import('@/features/device-link/useDeviceLinkDeviceList');
  const { result, rerender } = renderHook(() => ({
    devices: useDeviceLinkDeviceList(),
    request: useDeviceLinkDeviceListRequestState(),
    settled: useDeviceLinkDeviceListSettled(),
  }));
  for (let i = 0; i < 12; i += 1) await act(async () => { await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(2);
  expect(result.current).toEqual({
    devices: null, request: { status: 'error', error: 'offline after expiry' }, settled: true,
  });
  await act(async () => { rerender(); await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(2);
  await act(async () => { vi.advanceTimersByTime(2_000); await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(3);
});

it('chunks a rate-limit deadline beyond the 32-bit timer limit instead of tight-looping', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const deadline = Date.now() + 3_000_000_000;
  const listDevices = vi.fn()
    .mockResolvedValueOnce({ devices: [], retryAtMs: deadline })
    .mockRejectedValue(new Error('relay unavailable'));
  let statusChanged:
    ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
  vi.stubGlobal('electronAPI', { deviceLink: {
    listDevices,
    getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
    onPresenceChanged: vi.fn(),
    onStatusChanged: vi.fn((callback: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
      statusChanged = callback;
    }),
    onControlTargetChanged: vi.fn(),
  } });
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  const { useDeviceLinkDeviceList } = await import('@/features/device-link/useDeviceLinkDeviceList');
  renderHook(() => useDeviceLinkDeviceList());
  for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(1);

  act(() => statusChanged?.({ status: 'online' }));
  for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(2);

  const delays = setTimeoutSpy.mock.calls
    .map((call) => call[1])
    .filter((value): value is number => typeof value === 'number');
  expect(delays.length).toBeGreaterThan(0);
  expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);

  await act(async () => { await vi.advanceTimersByTimeAsync(1_000_000); });
  expect(listDevices).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000_000_000); });
  expect(listDevices.mock.calls.length).toBeGreaterThan(2);
});

it('removes an offline device immediately and ignores a directory reply started before deletion', async () => {
  const target = { deviceId: 'old-device', name: 'Old Mac', platform: 'darwin', appVersion: '0.1.0-dev',
    online: false, busy: false, remoteControlEnabled: false, controlEnabled: true, isSelf: false, lastSeenAt: null,
  } satisfies DeviceLinkDeviceView;
  let resolveStale!: (value: { devices: DeviceLinkDeviceView[] }) => void;
  const stale = new Promise<{ devices: DeviceLinkDeviceView[] }>(resolve => { resolveStale = resolve; });
  const listDevices = vi.fn().mockResolvedValueOnce({ devices: [target], accountDirectory: true })
    .mockReturnValueOnce(stale).mockResolvedValue({ devices: [] });
  vi.stubGlobal('electronAPI', { deviceLink: { listDevices, getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
    onPresenceChanged: vi.fn(), onStatusChanged: vi.fn(), onControlTargetChanged: vi.fn(),
  } });
  const { useDeviceLinkDeviceList, useAccountRegisteredDeviceIds, retryDeviceLinkDeviceList, removeDeviceLinkDevice } =
    await import('@/features/device-link/useDeviceLinkDeviceList');
  const { result, unmount } = renderHook(() => ({ devices: useDeviceLinkDeviceList(), accountIds: useAccountRegisteredDeviceIds() }));
  await waitFor(() => expect(result.current.accountIds).toEqual(new Set([target.deviceId])));
  act(() => retryDeviceLinkDeviceList());
  await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2));
  await act(async () => { removeDeviceLinkDevice(target.deviceId); });
  expect(result.current).toEqual({ devices: [], accountIds: null });
  await act(async () => { resolveStale({ devices: [target] }); });
  expect(result.current).toEqual({ devices: [], accountIds: null });
  unmount();
});

it('reconciles cached and rejected machine options only when the directory confirms absence', async () => {
  const offline = { deviceId: 'offline', name: 'Offline Mac', platform: 'darwin', appVersion: '1',
    online: false, busy: false, remoteControlEnabled: false, controlEnabled: true, isSelf: false, lastSeenAt: null,
  } satisfies DeviceLinkDeviceView;
  const listDevices = vi.fn()
    .mockResolvedValueOnce({ devices: [offline], partial: true })
    .mockResolvedValueOnce({ devices: [offline] })
    .mockResolvedValue({ devices: [], partial: true });
  vi.stubGlobal('electronAPI', { deviceLink: { listDevices, getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
    onPresenceChanged: vi.fn(), onStatusChanged: vi.fn(), onControlTargetChanged: vi.fn(),
  } });
  const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
  const { revokedDevicesStore } = await import('@/features/device-link/revokedDevicesStore');
  const { retryDeviceLinkDeviceList } = await import('@/features/device-link/useDeviceLinkDeviceList');
  const { useSwitcherDevices } = await import('@/features/device-link/useMachineSwitcher');
  for (const id of ['offline', 'deleted']) {
    remoteProjectsStore.setDeviceSessions(id, id, []);
    remoteProjectsStore.markDeviceDisconnected(id);
  }
  revokedDevicesStore.markRevoked('deleted-rejected');
  const { result, unmount } = renderHook(() => useSwitcherDevices().map(device => device.deviceId).sort());
  await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(1));
  expect(result.current).toEqual(['deleted', 'deleted-rejected', 'offline']);
  await act(async () => retryDeviceLinkDeviceList());
  expect(result.current).toEqual(['offline']);
  await act(async () => retryDeviceLinkDeviceList());
  expect(result.current).toEqual(['offline']);
  unmount();
});

describe('useDeviceLinkDeviceList permission denied and stopped gating', () => {
  it.each([false, true])('recovers from PERMISSION_DENIED while subscribed or after remount (remount: %s)', async (remount) => {
    vi.useFakeTimers();
    let presenceChanged: ((payload: DeviceLinkPresenceSnapshot) => void) | undefined;
    let statusChanged: ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    let controlChanged: (() => void) | undefined;
    const peer: DeviceLinkDeviceView = {
      deviceId: 'peer-mac',
      name: 'Peer Mac',
      platform: 'darwin',
      appVersion: '0.1.171',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ linkStatus: 'online' })
      .mockResolvedValue({ linkStatus: 'online' });
    const listDevices = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("Error occurred in handler for 'device-link:list-devices': Error: [PERMISSION_DENIED] Device Link requires a Cindy account."),
      )
      .mockResolvedValue({ devices: [peer] });
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState,
        listDevices,
        onPresenceChanged: vi.fn((cb: (payload: DeviceLinkPresenceSnapshot) => void) => {
          presenceChanged = cb;
        }),
        onStatusChanged: vi.fn((cb: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
          statusChanged = cb;
        }),
        onControlTargetChanged: vi.fn((cb: () => void) => {
          controlChanged = cb;
        }),
      },
    });
    const { setDataOwnerGeneration, __testing: ownerTesting } = await import('@/contexts/dataOwnerGeneration');
    setDataOwnerGeneration('local-v1', 1);
    try {
      const {
        useDeviceLinkDeviceList,
        useDeviceLinkDeviceListRequestState,
        useDeviceLinkDeviceListSettled,
      } = await import('@/features/device-link/useDeviceLinkDeviceList');
      const useDirectorySnapshot = () => ({
        devices: useDeviceLinkDeviceList(),
        request: useDeviceLinkDeviceListRequestState(),
        settled: useDeviceLinkDeviceListSettled(),
      });
      const { result, unmount } = renderHook(useDirectorySnapshot);

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(1);
      expect(result.current).toEqual({
        devices: null,
        request: { status: 'ready', error: null },
        settled: true,
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      act(() => {
        presenceChanged?.({
          deviceId: 'peer-mac',
          deviceName: 'Peer Mac',
          platform: 'darwin',
          appVersion: '0.1.171',
          lastSeenAt: 1_000,
          online: true,
          remoteControlEnabled: true,
          busy: false,
        });
        controlChanged?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(listDevices).toHaveBeenCalledTimes(1);

      act(() => statusChanged?.({ status: 'online' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(2);
      expect(result.current.devices?.map((d) => d.deviceId)).toEqual(['peer-mac']);

      listDevices.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'));
      act(() => controlChanged?.());
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(3);
      expect(result.current.devices).toBeNull();

      listDevices.mockResolvedValueOnce({ devices: [peer] });
      if (remount) unmount();
      act(() => setDataOwnerGeneration('cloud-user', 2));
      if (remount) expect(listDevices).toHaveBeenCalledTimes(3);
      const recovered = remount ? renderHook(useDirectorySnapshot) : { result, unmount };
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listDevices).toHaveBeenCalledTimes(4);
      expect(recovered.result.current.devices?.map((d) => d.deviceId)).toEqual(['peer-mac']);
      recovered.unmount();
    } finally {
      ownerTesting.reset();
    }
  });

  it('retries getState transiently without calling listDevices while linkStatus is unknown, and recovers when getState returns online', async () => {
    vi.useFakeTimers();
    const peer: DeviceLinkDeviceView = {
      deviceId: 'peer-1',
      name: 'Peer Mac',
      platform: 'darwin',
      appVersion: '0.1.171',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };
    const getState = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary ipc error'))
      .mockResolvedValue({ linkStatus: 'online' });
    const listDevices = vi.fn().mockResolvedValue({ devices: [peer] });
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState,
        listDevices,
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    });
    const {
      useDeviceLinkDeviceList,
      useDeviceLinkDeviceListRequestState,
      nextDeviceListRetryDelay,
    } = await import('@/features/device-link/useDeviceLinkDeviceList');
    const { result, unmount } = renderHook(() => ({
      devices: useDeviceLinkDeviceList(),
      request: useDeviceLinkDeviceListRequestState(),
    }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getState).toHaveBeenCalledTimes(1);
    expect(listDevices).not.toHaveBeenCalled();
    expect(result.current.request.status).toBe('error');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(nextDeviceListRetryDelay(0));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getState).toHaveBeenCalledTimes(2);
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(result.current.request.status).toBe('ready');
    expect(result.current.devices?.map((d) => d.deviceId)).toEqual(['peer-1']);
    unmount();
  });

  it('useControllableDevices shares the stopped gate and recovers on stopped -> online', async () => {
    let presenceChanged: ((payload: DeviceLinkPresenceSnapshot) => void) | undefined;
    let statusChanged: ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | undefined;
    let controlChanged: (() => void) | undefined;
    const peer: DeviceLinkDeviceView = {
      deviceId: 'studio',
      name: 'Mac Studio',
      platform: 'darwin',
      appVersion: '0.1.171',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };
    const getState = vi.fn().mockResolvedValue({ linkStatus: 'stopped' });
    const listDevices = vi.fn().mockResolvedValue({ devices: [peer] });
    vi.stubGlobal('electronAPI', {
      deviceLink: {
        getState,
        listDevices,
        onPresenceChanged: vi.fn((cb: (payload: DeviceLinkPresenceSnapshot) => void) => {
          presenceChanged = cb;
          return () => {};
        }),
        onStatusChanged: vi.fn((cb: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => {
          statusChanged = cb;
          return () => {};
        }),
        onControlTargetChanged: vi.fn((cb: () => void) => {
          controlChanged = cb;
          return () => {};
        }),
      },
    });
    const { useControllableDevices } = await import('@/hooks/useControllableDevices');
    const { result, unmount } = renderHook(() => useControllableDevices());

    await waitFor(() => expect(getState).toHaveBeenCalledTimes(1));
    act(() => {
      presenceChanged?.({
        deviceId: 'studio',
        deviceName: 'Mac Studio',
        platform: 'darwin',
        appVersion: '0.1.171',
        lastSeenAt: 1_000,
        online: true,
        remoteControlEnabled: true,
        busy: false,
      });
      controlChanged?.();
    });
    expect(listDevices).not.toHaveBeenCalled();
    expect(result.current).toEqual([]);

    act(() => statusChanged?.({ status: 'online' }));
    await waitFor(() =>
      expect(result.current).toEqual([{ deviceId: 'studio', name: 'Mac Studio', platform: 'darwin' }]),
    );
    expect(listDevices).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('aborts scheduled retry cleanly without unhandled rejection or further timers when electronAPI.deviceLink is cleared', async () => {
    vi.useFakeTimers();
    const getState = vi.fn().mockResolvedValue({ linkStatus: 'online' });
    const listDevices = vi.fn().mockRejectedValueOnce(new Error('transient offline'));
    const electronAPI: { deviceLink?: Record<string, unknown> } = {
      deviceLink: {
        getState,
        listDevices,
        onPresenceChanged: vi.fn(),
        onStatusChanged: vi.fn(),
        onControlTargetChanged: vi.fn(),
      },
    };
    vi.stubGlobal('electronAPI', electronAPI);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { useDeviceLinkDeviceList, nextDeviceListRetryDelay } = await import(
        '@/features/device-link/useDeviceLinkDeviceList'
      );
      const { unmount } = renderHook(() => useDeviceLinkDeviceList());
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(listDevices).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      electronAPI.deviceLink = undefined;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(nextDeviceListRetryDelay(0));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(unhandled).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        await Promise.resolve();
      });
      expect(unhandled).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      unmount();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
