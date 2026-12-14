// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useCollabProjectPolicy } from '../useCollabProjectPolicy';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('useCollabProjectPolicy', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('reports an unavailable policy without converting it into an explicit disable', async () => {
    const getState = vi.fn().mockRejectedValue(new Error('temporary IPC failure'));
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() => useCollabProjectPolicy('C:\\projects\\cindy', true));

    await waitFor(() => expect(result.current.unavailable).toBe(true));

    expect(result.current.enabled).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(getState).toHaveBeenCalledWith('collab', 'C:/projects/cindy');
  });

  it('keeps a shared-task host policy unavailable without asking the host or this computer', async () => {
    const { sharedTaskHostPeer } = await import('@cindy/device-link');
    const getState = vi.fn().mockResolvedValue({ effectiveEnabled: true });
    const invoke = vi.fn().mockResolvedValue({ effectiveEnabled: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: { plugins: { getState } },
      deviceLink: { invoke },
    };

    const { result } = renderHook(() => useCollabProjectPolicy('/host/project', true, {
      deviceId: sharedTaskHostPeer('shared-task', 'host-device'),
      workspaceKind: 'project',
    }));
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    act(() => window.dispatchEvent(new Event('focus')));
    act(() => window.dispatchEvent(new Event('cindy:project-plugin-state-changed')));
    await act(async () => {
      await expect(result.current.refresh()).resolves.toEqual({ enabled: false, unavailable: true, unsupported: false });
    });

    expect(result.current).toMatchObject({ enabled: false, loading: false, unavailable: true, unsupported: false });
    expect(invoke).not.toHaveBeenCalled();
    expect(getState).not.toHaveBeenCalled();
  });

  it('refreshes the project policy when the window regains focus', async () => {
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ effectiveEnabled: true })
      .mockResolvedValueOnce({ effectiveEnabled: false });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() => useCollabProjectPolicy('C:\\projects\\cindy', true));
    await waitFor(() => expect(result.current.enabled).toBe(true));

    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(result.current.enabled).toBe(false));
    expect(getState).toHaveBeenCalledTimes(2);
  });

  it('refreshes only when a visibility change brings the document to the foreground', async () => {
    let visibilityState: DocumentVisibilityState = 'hidden';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState);
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ effectiveEnabled: true })
      .mockResolvedValueOnce({ effectiveEnabled: false });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() => useCollabProjectPolicy('C:\\projects\\cindy', true));
    await waitFor(() => expect(result.current.enabled).toBe(true));

    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(getState).toHaveBeenCalledTimes(1);

    visibilityState = 'visible';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(result.current.enabled).toBe(false));
    expect(getState).toHaveBeenCalledTimes(2);
  });

  it('allows an unavailable policy to be retried without leaving the current window', async () => {
    const getState = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary IPC failure'))
      .mockResolvedValueOnce({ effectiveEnabled: true });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() => useCollabProjectPolicy('C:\\projects\\cindy', true));
    await waitFor(() => expect(result.current.unavailable).toBe(true));

    await act(async () => {
      await result.current.refresh();
    });
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(getState).toHaveBeenCalledTimes(2);
  });

  it('preserves the resolved policy while a refresh is pending', async () => {
    const pending = deferred<{ effectiveEnabled: boolean }>();
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ effectiveEnabled: true })
      .mockReturnValueOnce(pending.promise);
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() => useCollabProjectPolicy('C:\\projects\\cindy', true));
    await waitFor(() => expect(result.current.enabled).toBe(true));

    let refreshPromise!: ReturnType<typeof result.current.refresh>;
    act(() => {
      refreshPromise = result.current.refresh();
    });
    expect(result.current.enabled).toBe(true);
    expect(result.current.loading).toBe(false);

    pending.resolve({ effectiveEnabled: false });
    await act(async () => {
      await refreshPromise;
    });
    expect(result.current.enabled).toBe(false);
  });

  it('makes an older concurrent refresh resolve with the latest policy result', async () => {
    const older = deferred<{ effectiveEnabled: boolean }>();
    const latest = deferred<{ effectiveEnabled: boolean }>();
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ effectiveEnabled: true })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(latest.promise);
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() => useCollabProjectPolicy('C:\\projects\\cindy', true));
    await waitFor(() => expect(result.current.enabled).toBe(true));

    let olderRefresh!: ReturnType<typeof result.current.refresh>;
    let latestRefresh!: ReturnType<typeof result.current.refresh>;
    act(() => {
      olderRefresh = result.current.refresh();
      latestRefresh = result.current.refresh();
    });

    let latestResult!: Awaited<typeof latestRefresh>;
    await act(async () => {
      latest.resolve({ effectiveEnabled: false });
      latestResult = await latestRefresh;
    });
    expect(latestResult).toEqual({ enabled: false, unavailable: false, unsupported: false });

    let olderResult!: Awaited<typeof olderRefresh>;
    await act(async () => {
      older.resolve({ effectiveEnabled: true });
      olderResult = await olderRefresh;
    });
    expect(olderResult).toEqual({ enabled: false, unavailable: false, unsupported: false });
    expect(result.current.enabled).toBe(false);
  });

  it('does not resolve a superseded project refresh with another project policy', async () => {
    const projectARetry = deferred<{ effectiveEnabled: boolean }>();
    const getState = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary IPC failure'))
      .mockReturnValueOnce(projectARetry.promise)
      .mockResolvedValueOnce({ effectiveEnabled: true });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result, rerender } = renderHook(
      ({ workingDir }: { workingDir: string }) =>
        useCollabProjectPolicy(workingDir, true),
      { initialProps: { workingDir: 'C:\\projects\\project-a' } },
    );
    await waitFor(() => expect(result.current.unavailable).toBe(true));

    let projectARefresh!: ReturnType<typeof result.current.refresh>;
    act(() => {
      projectARefresh = result.current.refresh();
    });

    rerender({ workingDir: 'C:\\projects\\project-b' });
    await waitFor(() => expect(result.current.enabled).toBe(true));

    let projectAResult!: Awaited<typeof projectARefresh>;
    await act(async () => {
      projectARetry.resolve({ effectiveEnabled: false });
      projectAResult = await projectARefresh;
    });

    expect(projectAResult).toEqual({ enabled: false, unavailable: false, unsupported: false });
    expect(result.current.enabled).toBe(true);
    expect(getState).toHaveBeenNthCalledWith(2, 'collab', 'C:/projects/project-a');
    expect(getState).toHaveBeenNthCalledWith(3, 'collab', 'C:/projects/project-b');
  });

  it('does not keep global refresh listeners for ineligible sessions', async () => {
    const getState = vi.fn().mockResolvedValue({ effectiveEnabled: true });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result, rerender } = renderHook(
      ({ eligible }: { eligible: boolean }) =>
        useCollabProjectPolicy('C:\\projects\\cindy', eligible),
      { initialProps: { eligible: true } },
    );
    await waitFor(() => expect(result.current.enabled).toBe(true));

    rerender({ eligible: false });
    expect(result.current).toMatchObject({
      enabled: false,
      loading: false,
      unavailable: false,
    });
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('cindy:project-plugin-state-changed'));
    });
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('skipQuery (remote) skips the project lookup but still honors the user/global setting', async () => {
    const getState = vi.fn().mockResolvedValue({ effectiveEnabled: false });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() =>
      useCollabProjectPolicy('/remote/repo', true, { skipQuery: true }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.enabled).toBe(false);
    expect(result.current.unavailable).toBe(false);
    expect(getState).toHaveBeenCalledWith('collab', undefined);
  });

  it('skipQuery (remote) enables the toggle when the user/global setting is on', async () => {
    const getState = vi.fn().mockResolvedValue({ effectiveEnabled: true });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() =>
      useCollabProjectPolicy('/remote/repo', true, { skipQuery: true }),
    );

    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(getState).toHaveBeenCalledWith('collab', undefined);
  });

  it('skipQuery lets a dialogue draft without a workingDir read the user/global setting', async () => {
    const getState = vi.fn().mockResolvedValue({ effectiveEnabled: true });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };

    const { result } = renderHook(() =>
      useCollabProjectPolicy(null, true, { skipQuery: true }),
    );

    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(getState).toHaveBeenCalledWith('collab', undefined);
  });

  it('passes dialogue kind to Main so it can recognize an app-managed cwd', async () => {
    const getState = vi.fn().mockResolvedValue({ effectiveEnabled: true });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };
    const workingDir = '/app-managed/dialogues/2026-08-02/session-1';

    const { result } = renderHook(() =>
      useCollabProjectPolicy(workingDir, true, { workspaceKind: 'dialogue' }),
    );

    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(getState).toHaveBeenCalledWith('collab', workingDir, 'dialogue');
  });

  it('includes workspace kind in the query key', async () => {
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ effectiveEnabled: true })
      .mockResolvedValueOnce({ effectiveEnabled: false });
    (window as unknown as { electronAPI: { maker: { plugins: { getState: typeof getState } } } }).electronAPI = {
      maker: { plugins: { getState } },
    };
    const workingDir = '/app-managed/dialogues/2026-08-02/session-1';
    const { result, rerender } = renderHook(
      ({ workspaceKind }: { workspaceKind: 'dialogue' | 'project' }) =>
        useCollabProjectPolicy(workingDir, true, { workspaceKind }),
      { initialProps: { workspaceKind: 'dialogue' as 'dialogue' | 'project' } },
    );

    await waitFor(() => expect(result.current.enabled).toBe(true));
    rerender({ workspaceKind: 'project' });
    await waitFor(() => expect(result.current.enabled).toBe(false));
    expect(getState).toHaveBeenNthCalledWith(1, 'collab', workingDir, 'dialogue');
    expect(getState).toHaveBeenNthCalledWith(2, 'collab', workingDir, 'project');
  });

  function stubDeviceLink(invoke: ReturnType<typeof vi.fn>, getState = vi.fn()) {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: { plugins: { getState } },
      deviceLink: { invoke },
    };
    return { invoke, getState };
  }

  it('device-link 会话:隧道到被控端查项目级,不碰控制端本机状态', async () => {
    const invoke = vi.fn().mockResolvedValue({ effectiveEnabled: false });
    const { getState } = stubDeviceLink(invoke);

    const { result } = renderHook(() =>
      useCollabProjectPolicy('/host/proj', true, {
        deviceId: 'dev-1',
        workspaceKind: 'project',
      }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:plugins:get-state', [
      'collab',
      '/host/proj',
      'project',
    ]);
    expect(getState).not.toHaveBeenCalled();
    expect(result.current.enabled).toBe(false);
    expect(result.current.unsupported).toBe(false);
  });

  it('device-link 对话草稿:无 workingDir 也会隧道查询被控端用户/全局级', async () => {
    const invoke = vi.fn().mockResolvedValue({
      effectiveEnabled: true,
      collabWorkspaceKind: 'dialogue',
    });
    const { getState } = stubDeviceLink(invoke);

    const { result } = renderHook(() =>
      useCollabProjectPolicy(null, true, {
        skipQuery: true,
        deviceId: 'dev-1',
        workspaceKind: 'dialogue',
      }),
    );

    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:plugins:get-state', [
      'collab',
      undefined,
      'dialogue',
    ]);
    expect(getState).not.toHaveBeenCalled();
  });

  it('device-link 对话:旧被控端未确认 workspaceKind 时 fail-closed 为 unsupported', async () => {
    const invoke = vi.fn().mockResolvedValue({ effectiveEnabled: true });
    stubDeviceLink(invoke);

    const { result } = renderHook(() =>
      useCollabProjectPolicy(null, true, {
        skipQuery: true,
        deviceId: 'dev-old',
        workspaceKind: 'dialogue',
      }),
    );

    await waitFor(() => expect(result.current.unsupported).toBe(true));
    expect(result.current.enabled).toBe(false);
    expect(result.current.unavailable).toBe(false);
    expect(result.current.loading).toBe(false);
  });

  it('同一路径串在两台设备上不串台(查询键含 deviceId)', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ effectiveEnabled: true })
      .mockResolvedValueOnce({ effectiveEnabled: false });
    stubDeviceLink(invoke);

    const { result, rerender } = renderHook(
      ({ deviceId }: { deviceId: string }) =>
        useCollabProjectPolicy('/Users/me/proj', true, { deviceId }),
      { initialProps: { deviceId: 'dev-a' } },
    );
    await waitFor(() => expect(result.current.enabled).toBe(true));

    rerender({ deviceId: 'dev-b' });
    await waitFor(() => expect(result.current.enabled).toBe(false));
    expect(invoke).toHaveBeenNthCalledWith(2, 'dev-b', 'maker:plugins:get-state', [
      'collab',
      '/Users/me/proj',
    ]);
  });

  it('被控端版本过旧(CHANNEL_NOT_ALLOWED)→ unsupported,而不是可重试的 unavailable', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed'));
    stubDeviceLink(invoke);

    const { result } = renderHook(() =>
      useCollabProjectPolicy('/host/proj', true, { deviceId: 'dev-old' }),
    );

    await waitFor(() => expect(result.current.unsupported).toBe(true));
    expect(result.current.unavailable).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.enabled).toBe(false);
  });

  it('隧道瞬时失败 → 仍是 unavailable(值得重试),不误判成版本过旧', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('tunnel closed'));
    stubDeviceLink(invoke);

    const { result } = renderHook(() =>
      useCollabProjectPolicy('/host/proj', true, { deviceId: 'dev-1' }),
    );

    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.unsupported).toBe(false);
    expect(result.current.loading).toBe(false);
  });

  it('不 eligible 时既不查本机也不走隧道', async () => {
    const invoke = vi.fn();
    const { getState } = stubDeviceLink(invoke);

    const { result } = renderHook(() =>
      useCollabProjectPolicy('/host/proj', false, { deviceId: 'dev-1' }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.enabled).toBe(false);
    expect(getState).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});
