// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    warn: vi.fn(),
  }),
}));

vi.mock('../useAgentCapabilities', () => ({
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  refreshLocalCapabilities: vi.fn(async () => {}),
}));

type RuntimeAgentKind = 'claude-code' | 'codex' | 'pi';
type PresenceListener = (snapshot: { deviceId: string; online: boolean }) => void;
type StatusListener = (payload: { status: 'stopped' | 'connecting' | 'online' }) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function installMakerApi() {
  const listeners = new Set<() => void>();
  const api = {
    listAvailableAgents: vi.fn<() => Promise<RuntimeAgentKind[]>>(),
    onAgentsChanged: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };
  (window as unknown as { electronAPI: { maker: typeof api } }).electronAPI = { maker: api };
  return { api, listeners };
}

function installDeviceLinkApi() {
  const presenceListeners = new Set<PresenceListener>();
  const statusListeners = new Set<StatusListener>();
  const api = {
    invoke: vi.fn<(deviceId: string, channel: string, args: unknown[]) => Promise<unknown>>(),
    onPresenceChanged: vi.fn((listener: PresenceListener) => {
      presenceListeners.add(listener);
      return () => presenceListeners.delete(listener);
    }),
    onStatusChanged: vi.fn((listener: StatusListener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    }),
    onRemotePush: vi.fn(() => () => {}),
  };
  (window as unknown as { electronAPI: { deviceLink: typeof api } }).electronAPI = {
    deviceLink: api,
  };
  return { api, presenceListeners, statusListeners };
}

describe('useAvailableAgents roster cache', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('never reports the previous computer roster as the newly selected computer', async () => {
    const computerB = deferred<RuntimeAgentKind[]>();
    const { api } = installDeviceLinkApi();
    api.invoke.mockImplementation(async (deviceId: string) =>
      deviceId === 'computer-a' ? ['claude-code'] : computerB.promise,
    );
    const { useAvailableAgents } = await import('../useAvailableAgents');
    const seen: Array<{ deviceId: string; loaded: boolean; pi: boolean }> = [];
    const { result, rerender } = renderHook(
      ({ deviceId }: { deviceId: string }) => {
        const roster = useAvailableAgents(deviceId);
        seen.push({ deviceId, loaded: roster.loaded, pi: roster.availableVendors.has('pi') });
        return roster;
      },
      { initialProps: { deviceId: 'computer-a' } },
    );
    await waitFor(() => expect(result.current.loaded).toBe(true));
    seen.length = 0;
    rerender({ deviceId: 'computer-b' });
    expect(seen.filter((row) => row.loaded)).toEqual([]);
    await act(async () => {
      computerB.resolve(['claude-code', 'pi']);
      await computerB.promise;
    });
    await waitFor(() => expect(result.current).toMatchObject({ loaded: true }));
    expect(result.current.availableVendors.has('pi')).toBe(true);
  });

  it('offers a retry only after an enabled lookup has failed and recovers without a focus change', async () => {
    const pending = deferred<RuntimeAgentKind[]>();
    const { api } = installMakerApi();
    api.listAvailableAgents.mockRejectedValueOnce(new Error('initial roster unavailable'))
      .mockReturnValueOnce(pending.promise);
    const { useAvailableAgents } = await import('../useAvailableAgents');
    const view = renderHook(({ enabled }) => useAvailableAgents(null, enabled), { initialProps: { enabled: false } });
    expect(view.result.current.retry).toBeUndefined();
    expect(api.listAvailableAgents).not.toHaveBeenCalled();
    view.rerender({ enabled: true });
    expect(view.result.current.loading).toBe(true);
    expect(view.result.current.retry).toBeUndefined();
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    expect(view.result.current.loaded).toBe(false);
    expect(view.result.current.retry).toEqual(expect.any(Function));
    expect(api.listAvailableAgents).toHaveBeenCalledTimes(1);
    act(() => view.result.current.retry?.());
    expect(view.result.current.loading).toBe(true);
    expect(view.result.current.retry).toBeUndefined();
    expect(api.listAvailableAgents).toHaveBeenCalledTimes(2);
    await act(async () => { pending.resolve(['pi']); });
    await waitFor(() => expect(view.result.current.loaded).toBe(true));
    expect(view.result.current.availableVendors).toEqual(new Set(['pi']));
    expect(view.result.current.retry).toBeUndefined();
    expect(api.listAvailableAgents).toHaveBeenCalledTimes(2);
  });

  it('finishes failed lookups without treating the unknown roster as authoritative', async () => {
    const pending = deferred<RuntimeAgentKind[]>();
    const { api, listeners } = installMakerApi();
    api.listAvailableAgents.mockRejectedValueOnce(new Error('initial roster unavailable'))
      .mockResolvedValue(['pi', 'codex']);
    const { useAvailableAgents, getCachedAvailableVendors } = await import('../useAvailableAgents');
    const first = renderHook(() => useAvailableAgents());
    expect(first.result.current.loading).toBe(true);
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    expect(first.result.current.loaded).toBe(false);
    expect(getCachedAvailableVendors()).toBeNull();
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(first.result.current.loaded).toBe(true));
    const second = renderHook(() => useAvailableAgents());
    await act(async () => {});
    api.listAvailableAgents.mockReturnValueOnce(pending.promise);
    act(() => { for (const listener of listeners) listener(); });
    for (const consumer of [first, second]) {
      expect(consumer.result.current.loaded).toBe(false);
      expect(consumer.result.current.loading).toBe(true);
      expect(consumer.result.current.availableVendors.size).toBe(0);
    }
    expect(getCachedAvailableVendors()).toBeNull();
    await act(async () => { pending.resolve(['codex']); });
    await waitFor(() => expect(first.result.current.loaded).toBe(true));
    expect(first.result.current.availableVendors).toEqual(new Set(['codex']));
    expect(second.result.current.availableVendors).toEqual(new Set(['codex']));

    api.listAvailableAgents.mockRejectedValueOnce(new Error('roster unavailable'));
    await act(async () => { for (const listener of listeners) listener(); });
    expect(first.result.current.loaded).toBe(false);
    expect(first.result.current.loading).toBe(false);
    expect(first.result.current.availableVendors.size).toBe(0);
    expect(second.result.current.loaded).toBe(false);
    expect(second.result.current.loading).toBe(false);
    expect(getCachedAvailableVendors()).toBeNull();
    first.unmount();
    second.unmount();
  });

  it('does not read or subscribe to a disabled picker roster and resumes the same target when enabled', async () => {
    const { api } = installDeviceLinkApi();
    api.invoke.mockResolvedValue(['codex']);
    const { useModelPickerAgents } = await import('../useAvailableAgents');
    const view = renderHook(({ enabled }) => useModelPickerAgents('codex', 'device-1', enabled), {
      initialProps: { enabled: false },
    });
    expect(view.result.current).toBeUndefined();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(api.invoke).not.toHaveBeenCalled();

    view.rerender({ enabled: true });
    await waitFor(() => expect(view.result.current).toEqual(['codex']));
    expect(api.invoke).toHaveBeenCalledExactlyOnceWith('device-1', 'maker:list-available-agents', []);
    view.rerender({ enabled: false });
    api.invoke.mockClear();
    const future = Date.now() + 16_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(future);
    try {
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(view.result.current).toBeUndefined();
      expect(api.invoke).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('never asks a shared-task host for its roster, while a shared model still reads it', async () => {
    const { sharedTaskHostPeer } = await import('@cindy/device-link');
    const { api, statusListeners } = installDeviceLinkApi();
    api.invoke.mockResolvedValue(['codex']);
    const { useAvailableAgents } = await import('../useAvailableAgents');
    const guest = renderHook(() => useAvailableAgents(sharedTaskHostPeer('shared-task', 'host-device')));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      for (const listener of statusListeners) listener({ status: 'online' });
    });
    expect(guest.result.current).toEqual({ availableVendors: new Set(), loaded: false, loading: false });
    expect(api.invoke).not.toHaveBeenCalled();

    const sharedModel = renderHook(() => useAvailableAgents('share:share-1'));
    await waitFor(() => expect(sharedModel.result.current.loaded).toBe(true));
    expect(api.invoke).toHaveBeenCalledExactlyOnceWith('share:share-1', 'maker:list-available-agents', []);
    guest.unmount();
    sharedModel.unmount();
  });

  it('ignores a pre-change roster response that resolves after the change push', async () => {
    const first = deferred<RuntimeAgentKind[]>();
    const second = deferred<RuntimeAgentKind[]>();
    const { api, listeners } = installMakerApi();
    api.listAvailableAgents.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { useAvailableAgents } = await import('../useAvailableAgents');
    const { result, unmount } = renderHook(() => useAvailableAgents());

    await waitFor(() => expect(api.onAgentsChanged).toHaveBeenCalledTimes(1));
    act(() => {
      for (const listener of listeners) listener();
    });
    expect(api.listAvailableAgents).toHaveBeenCalledTimes(2);

    await act(async () => {
      first.resolve(['claude-code', 'codex']);
      await first.promise;
    });
    expect(result.current.availableVendors.has('pi')).toBe(false);
    expect(result.current.loading).toBe(true);
    unmount();
    const remounted = renderHook(() => useAvailableAgents());
    expect(remounted.result.current.loaded).toBe(false);

    await act(async () => {
      second.resolve(['claude-code', 'codex', 'pi']);
      await second.promise;
    });
    await waitFor(() => expect(remounted.result.current.availableVendors.has('pi')).toBe(true));
  });

  it('does not probe an unrelated phone while a desktop roster is in use', async () => {
    const { api, presenceListeners } = installDeviceLinkApi();
    api.invoke.mockResolvedValue(['claude-code']);
    const { useAvailableAgents } = await import('../useAvailableAgents');
    const { prefetchDeviceCapabilities } = await import('../useAgentCapabilities');
    const { result } = renderHook(() => useAvailableAgents('desktop'));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => {
      for (const listener of presenceListeners) listener({ deviceId: 'phone', online: true });
    });
    expect(api.invoke).toHaveBeenCalledTimes(1);
    expect(prefetchDeviceCapabilities).not.toHaveBeenCalled();
    await act(async () => {
      for (const listener of presenceListeners) listener({ deviceId: 'desktop', online: true });
    });
    expect(prefetchDeviceCapabilities).toHaveBeenCalledWith('desktop');
    expect(api.invoke).toHaveBeenCalledTimes(2);
  });

  it('refetches a remote roster after the selected device reconnects', async () => {
    const first = deferred<RuntimeAgentKind[]>();
    const second = deferred<RuntimeAgentKind[]>();
    const { api, presenceListeners } = installDeviceLinkApi();
    api.invoke.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { useAvailableAgents } = await import('../useAvailableAgents');
    const { result } = renderHook(() => useAvailableAgents('device-1'));

    await waitFor(() => expect(api.invoke).toHaveBeenCalledTimes(1));
    await act(async () => {
      first.resolve(['claude-code', 'codex']);
      await first.promise;
    });
    expect(result.current.availableVendors.has('pi')).toBe(false);

    act(() => {
      for (const listener of presenceListeners) listener({ deviceId: 'device-1', online: false });
      for (const listener of presenceListeners) listener({ deviceId: 'device-1', online: true });
    });
    await waitFor(() => expect(api.invoke).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve(['claude-code', 'codex', 'pi']);
      await second.promise;
    });
    await waitFor(() => expect(result.current.availableVendors.has('pi')).toBe(true));
  });

  it('ignores phone presence without disturbing either known computer, and still refreshes a cached computer', async () => {
    const { api, presenceListeners, statusListeners } = installDeviceLinkApi();
    api.invoke.mockResolvedValue(['claude-code', 'codex']);
    const { useAvailableAgents } = await import('../useAvailableAgents');
    const { prefetchDeviceCapabilities } = await import('../useAgentCapabilities');
    const first = renderHook(() => useAvailableAgents('computer-a'));
    const second = renderHook(() => useAvailableAgents('computer-b'));
    await waitFor(() => expect(first.result.current.loaded && second.result.current.loaded).toBe(true));
    first.unmount();
    api.invoke.mockClear();
    vi.mocked(prefetchDeviceCapabilities).mockClear();

    await act(async () => {
      for (const online of [true, false, true]) {
        for (const listener of presenceListeners) listener({ deviceId: 'iphone', online });
      }
    });
    expect(api.invoke).not.toHaveBeenCalled();
    expect(prefetchDeviceCapabilities).not.toHaveBeenCalled();
    expect(second.result.current.loaded).toBe(true);

    await act(async () => {
      for (const listener of presenceListeners) listener({ deviceId: 'computer-a', online: true });
    });
    expect(prefetchDeviceCapabilities).toHaveBeenCalledExactlyOnceWith('computer-a');
    const remounted = renderHook(() => useAvailableAgents('computer-a'));
    await waitFor(() => expect(remounted.result.current.loaded).toBe(true));
    expect(api.invoke).toHaveBeenCalledExactlyOnceWith('computer-a', 'maker:list-available-agents', []);

    await act(async () => {
      for (const listener of statusListeners) listener({ status: 'online' });
    });
    expect(vi.mocked(prefetchDeviceCapabilities).mock.calls.every(([id]) => id !== 'iphone')).toBe(true);
    expect(api.invoke.mock.calls.every(([id]) => id !== 'iphone')).toBe(true);
  });

  it('shares one invalidation and result across mounted consumers', async () => {
    const first = deferred<RuntimeAgentKind[]>();
    const second = deferred<RuntimeAgentKind[]>();
    const { api, listeners } = installMakerApi();
    api.listAvailableAgents.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { useAvailableAgents } = await import('../useAvailableAgents');
    const firstHook = renderHook(() => useAvailableAgents());
    const secondHook = renderHook(() => useAvailableAgents());
    await waitFor(() => expect(api.listAvailableAgents).toHaveBeenCalledTimes(1));

    await act(async () => {
      first.resolve(['claude-code', 'codex']);
      await first.promise;
    });
    act(() => {
      for (const listener of listeners) listener();
    });
    expect(api.listAvailableAgents).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve(['claude-code', 'codex', 'pi']);
      await second.promise;
    });
    await waitFor(() => {
      expect(firstHook.result.current.availableVendors.has('pi')).toBe(true);
      expect(secondHook.result.current.availableVendors.has('pi')).toBe(true);
    });
  });

  it('keeps the source subscription alive while no roster consumer is mounted', async () => {
    const first = deferred<RuntimeAgentKind[]>();
    const second = deferred<RuntimeAgentKind[]>();
    const { api, listeners } = installMakerApi();
    api.listAvailableAgents.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { useAvailableAgents } = await import('../useAvailableAgents');
    const firstHook = renderHook(() => useAvailableAgents());
    await waitFor(() => expect(api.listAvailableAgents).toHaveBeenCalledTimes(1));
    await act(async () => {
      first.resolve(['claude-code', 'codex']);
      await first.promise;
    });
    firstHook.unmount();

    act(() => {
      for (const listener of listeners) listener();
    });
    expect(api.listAvailableAgents).toHaveBeenCalledTimes(1);

    const remounted = renderHook(() => useAvailableAgents());
    await waitFor(() => expect(api.listAvailableAgents).toHaveBeenCalledTimes(2));
    await act(async () => {
      second.resolve(['claude-code', 'codex', 'pi']);
      await second.promise;
    });
    await waitFor(() => expect(remounted.result.current.availableVendors.has('pi')).toBe(true));
  });
});
