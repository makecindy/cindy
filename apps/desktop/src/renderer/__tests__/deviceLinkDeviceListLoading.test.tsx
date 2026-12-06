// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// useDeviceLinkDeviceList 是模块级共享单例(devices / started / initialRequestSettled 都在模块作用域),
// 每个用例必须拿一份全新模块状态,否则上一个用例的 started=true 会让后面的用例不再拉取。
beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useDeviceLinkDeviceList initial request', () => {
  // App routing, unit: real store + hook must publish an app-only directory
  // change. Old snapshot equality compared platform but silently dropped app.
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
  // Unit regression for PR #12872: the card reads this hook's device row. A
  // presence changing only displayed metadata must publish the new directory row.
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

  // PR #11991 review: a stale fallback (e.g. a read that timed out right after waking) or a
  // one-leg read is still `ready`, but its online flags are not current evidence, so it must
  // not settle the first-connection window. Only a complete read is authoritative.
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
      // Relay stop clears the directory: no authority survives into the next connection.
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

  // 一条腿读到的目录:行已显示,但另一条腿上的设备还缺。要按退避再问一次,而不是等
  // 30 分钟预算过期、或等一个无关的 push(Codex review #9360「Retry the missing leg
  // after displaying a partial list」)。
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

  // 一条腿长期坏着时,部分目录会**一直**成功返回。清零退避会让每次重问都从 2 秒开始,
  // 永远到不了 30 秒上限 —— 一条坏腿就把追问变成每 2 秒一轮
  // (Greptile review #9360「部分目录始终两秒重读」)。
  // 最小失败输入:listDevices 每次都返回 { devices:[peer], partial:true }。
  // tier:unit(模块级共享单例 + fake timers)。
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

    const firstDelay = nextDeviceListRetryDelay(0);            // 2s
    const secondDelay = nextDeviceListRetryDelay(firstDelay);  // 4s
    await act(async () => {
      vi.advanceTimersByTime(firstDelay);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    // 第二次重问在 4 秒后,不是又是 2 秒:部分目录不清零退避阶梯。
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

    // With no snapshot, a busy/lastSeen presence cannot be classified as a
    // newly visible device. It must not cancel the scheduled retry.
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

    // A status push starts a foreground refresh which fails and schedules the
    // first 2s retry. A busy-only presence must leave that timer untouched.
    act(() => statusChanged?.({ status: 'online' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(result.current.request.status).toBe('error');

    // While the timer is pending, another busy-only presence must not issue a
    // third request or reopen loading.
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

  // 账号边界:main 侧按 owner 记限流期限,渲染侧这份模块级单例也得跟着清 ——
  // 否则新账号的第一次目录读失败时,退避会一直等到上一个账号留下的期限。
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

    // 登出 / relay 停止 = 账号边界:上一个账号的限流期限到此为止。
    act(() => statusChanged?.({ status: 'stopped' }));
    // 新账号上线,第一次目录读失败 → 退避按自己的阶梯(2 秒)走,不等旧期限(60 秒)。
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

  // 回归 #797:云端登录 → 登出(relay 'stopped')→ 进入本地模式后不会再有 'online',
  // 设备目录必须停在终态,否则 shouldWaitForRemoteSessionBootstrap 恒为 true,
  // 侧栏「对话」分区会一直显示「加载中…」直到冷重启。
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

    // 登出:清掉上一账号的远程机器(devices 回 null → 切换栏隐藏),但目录仍是终态。
    act(() => statusChanged?.({ status: 'stopped' }));
    expect(result.current).toEqual({
      devices: null,
      request: { status: 'ready', error: null },
      settled: true,
    });
    expect(listDevices).toHaveBeenCalledTimes(1);

    // 本地模式重挂侧栏(共享单例已 started)也不得退回未结算态。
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

    // 重新登录:relay 'online' 重新拉取,首快照落地前照旧回到 loading。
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
    // raw 仍记着 dev-a，因此入口保留；菜单中可显式选「本机」。
    expect(result.current.hasRemote).toBe(true);

    act(() => result.current.select([MACHINE_LOCAL]));
    expect(result.current.selectedDeviceId).toEqual([MACHINE_LOCAL]);
    expect(result.current.hasRemote).toBe(false);
  });
});

/**
 * 测试价值
 * - 生产入口与可观察结果：useDeviceLinkDeviceList 的 displayBudget 到期；挂载列表先回到 loading，
 *   随后经既有 listDevices 入口重读，不把旧缺席当删除。
 * - Bug/规则依据：目录快照最多 30 分钟，界面挂载名单到期结束并重读（provider-groups / O2）。
 * - 现有覆盖缺口：既有 loading/retry 用例只覆盖请求失败，不覆盖成功快照的显示预算到期。
 * - 最小失败输入：首次列表带 remainingMs=1000，推进 1001ms 不触发任何 presence；修复前仍显示旧列表。
 * - tier：unit（jsdom + fake timers）。
 */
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

/**
 * 测试价值
 * - 生产入口与可观察结果：真实 useDeviceLinkDeviceList 收到 remainingMs=0 的目录响应，
 *   不得把它当成旧端无字段而无限显示，也不得先发布 ready 再等 0ms 回调。
 * - Bug/规则依据：目录显示预算任一钟到期即结束；字段缺省=legacy，显式 0=已过期。
 * - 现有覆盖缺口：既有用例只覆盖正剩余预算和请求失败，不覆盖零预算与已观察过期。
 * - 最小失败输入：首次响应 displayBudget {remainingMs:0}，随后一次 stale 30s 回包。
 * - tier：unit（jsdom + fake timers）。
 */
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

  // A stale fallback inside a longer displayed remainder is still the retired
  // source; it must not revive the rows.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：墙钟越过绝对 deadline 但定时器还没跑时，父级 rerender
 *   必须立即不交付旧 rows；sticky 后墙钟回拨也不复活，重读由延后回调发起。
 * - Bug/规则依据：目录任一钟到期/观察到期即结束；不得只依赖 setTimeout 的剩余时长。
 * - 现有覆盖缺口：既有到期用例推进 timer，不覆盖“timer 未跑但 render 已观察到”。
 * - 最小失败输入：1000ms 预算，setSystemTime 越过 deadline，不推进任何 timer。
 * - tier：unit（jsdom + fake timers）。
 */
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

  // The observed expiry is sticky: a wall rollback cannot revive this source.
  vi.setSystemTime(wallBase - 60_000);
  await act(async () => { rerender(); });
  expect(result.current.devices).toBeNull();
  expect(result.current.request.status).toBe('loading');
});


/**
 * 生产 useDeviceLinkDeviceList 到期后重读失败必须保持 error/settled 并走既有退避。
 * 旧覆盖只测成功重读；最小输入为零预算后拒绝，不能由 snapshot 通知再次触发即时请求。
 * tier: unit，fake clocks，无真实等待。
 */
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

/**
 * 测试价值
 * - 生产入口与可观察结果：真实 useDeviceLinkDeviceList 记下超大的服务端限流期限后，
 *   退避定时器的延时不得越过 32 位计时器上限（越过 = 立刻触发 = 对目录读的紧追循环）。
 * - Bug/规则依据：Codex review #9360 —— 超大 Retry-After 必须分片等待；同一模块级单例
 *   的远端项目那份已有分片用例，设备目录这份此前没有。
 * - 现有覆盖缺口：既有用例只覆盖正常量级的限流期限（60 秒），不覆盖越过计时器上限的期限。
 * - 最小失败输入：retryAtMs = now + 3e9（> 2^31 - 1），随后一次目录读失败触发退避。
 * - tier：unit（jsdom + fake timers）。
 */
it('chunks a rate-limit deadline beyond the 32-bit timer limit instead of tight-looping', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const deadline = Date.now() + 3_000_000_000; // > 2^31 - 1（约 24.8 天）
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

  // 下一轮目录读失败 → 退避要让过那个超大的限流期限。
  act(() => statusChanged?.({ status: 'online' }));
  for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
  expect(listDevices).toHaveBeenCalledTimes(2);

  // 任何一片的延时都不该越过 32 位上限（溢出 = 立刻触发 = 紧追循环）。
  const delays = setTimeoutSpy.mock.calls
    .map((call) => call[1])
    .filter((value): value is number => typeof value === 'number');
  expect(delays.length).toBeGreaterThan(0);
  expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);

  // 分片没走完之前不重读。
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000_000); });
  expect(listDevices).toHaveBeenCalledTimes(2);
  // 墙上期限到点之后重读恢复（之后按自己的退避阶梯继续）。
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

// 「全部任务」删除残留回归，unit：单测目录行覆盖不到菜单额外合入的任务缓存和拒绝记录。
// 先返回不完整目录，再返回行完全相同的完整目录，验证仅成员资格变化也会更新菜单。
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
