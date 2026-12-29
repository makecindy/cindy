// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useVisibleCurrentWorktreeSize } from '../useVisibleCurrentWorktreeSize';

describe('visible current worktree size', () => {
  const read = vi.fn<(req: { sessionId: string; viewId: string; cancel?: boolean }) => Promise<{ bytes: number; measuredAt: number } | null>>();

  beforeEach(() => {
    vi.useFakeTimers();
    read.mockReset().mockResolvedValue({ bytes: 4096, measuredAt: 100 });
    vi.stubGlobal('electronAPI', { worktreeCurrentSize: read });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setDataOwnerGeneration(null, 0);
  });

  it('falls back only for unsupported hosts and cancels the active version', async () => {
    const preferred = vi.fn().mockRejectedValueOnce(new Error('UNSUPPORTED_CAPABILITY'));
    Object.assign(window.electronAPI, { worktreeCurrentSizeV2: preferred });
    const pending = Promise.withResolvers<null>();
    read.mockReturnValueOnce(pending.promise);
    const { unmount } = renderHook(() => useVisibleCurrentWorktreeSize('task', '/repo/task'));
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(read).toHaveBeenCalledExactlyOnceWith(preferred.mock.calls[0][0]);
    unmount();
    expect(read).toHaveBeenNthCalledWith(2, { ...preferred.mock.calls[0][0], cancel: true });
    expect(preferred).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(null));
  });

  it.each(['rejection', 'null'] as const)('does not retry a v2 %s as an older read', async outcome => {
    const preferred = outcome === 'null' ? vi.fn().mockResolvedValue(null) : vi.fn().mockRejectedValue(new Error('OWNER_CHANGED'));
    Object.assign(window.electronAPI, { worktreeCurrentSizeV2: preferred });
    const { result } = renderHook(() => useVisibleCurrentWorktreeSize('task', '/repo/task'));
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(preferred).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(result.current).toEqual({ size: null, measuring: false });
  });

  it('does not restart a cancelled request when the older host replies late', async () => {
    const pending = Promise.withResolvers<null>();
    const preferred = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(null);
    Object.assign(window.electronAPI, { worktreeCurrentSizeV2: preferred });
    const { unmount } = renderHook(() => useVisibleCurrentWorktreeSize('task', '/repo/task'));
    await act(() => vi.advanceTimersByTimeAsync(2500));
    unmount();
    expect(preferred).toHaveBeenNthCalledWith(2, { ...preferred.mock.calls[0][0], cancel: true });
    await act(async () => pending.reject(new Error('UNSUPPORTED_CAPABILITY')));
    expect(read).not.toHaveBeenCalled();
  });

  it('starts no requests without a visible worktree task even after ten minutes', async () => {
    const { rerender } = renderHook(({ id, enabled }) => useVisibleCurrentWorktreeSize(id, enabled ? '/repo/task' : null), {
      initialProps: { id: null as string | null, enabled: true },
    });
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    rerender({ id: 'parked-task', enabled: false });
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(read).not.toHaveBeenCalled();
  });

  it('measures only the fifth task once when the preceding four are switched away quickly', async () => {
    const { rerender, result } = renderHook(({ id }) => useVisibleCurrentWorktreeSize(id, '/repo/task'), {
      initialProps: { id: 'task-1' },
    });
    for (const id of ['task-2', 'task-3', 'task-4', 'task-5']) {
      await act(() => vi.advanceTimersByTimeAsync(1000));
      rerender({ id });
    }
    await act(() => vi.advanceTimersByTimeAsync(2499));
    expect(read).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(read).toHaveBeenCalledExactlyOnceWith({ sessionId: 'task-5', viewId: expect.any(String) });
    expect(result.current.size).toEqual({ bytes: 4096, measuredAt: 100 });
    window.dispatchEvent(new Event('focus'));
    await act(() => vi.advanceTimersByTimeAsync(6 * 60 * 60_000));
    expect(read).toHaveBeenCalledOnce();
  });

  it('cancels an in-flight request on switching tasks and ignores its late result', async () => {
    let resolvePrevious!: (size: { bytes: number; measuredAt: number }) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { resolvePrevious = resolve; }));
    const { rerender, result } = renderHook(({ id }) => useVisibleCurrentWorktreeSize(id, '/repo/task'), {
      initialProps: { id: 'old-task' },
    });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(result.current.measuring).toBe(true);
    const [previous] = read.mock.calls[0];
    rerender({ id: 'new-task' });
    expect(read).toHaveBeenNthCalledWith(2, { ...previous, cancel: true });
    await act(async () => resolvePrevious({ bytes: 999, measuredAt: 50 }));
    expect(result.current).toEqual({ size: null, measuring: false });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(read).toHaveBeenNthCalledWith(3, { sessionId: 'new-task', viewId: expect.any(String) });
    expect(result.current.size).toEqual({ bytes: 4096, measuredAt: 100 });
  });
  it('reads again on redisplay after cancelling a pending request for the same session', async () => {
    const late = Promise.withResolvers<{ bytes: number; measuredAt: number }>();
    read.mockImplementationOnce(() => late.promise);
    const { rerender, result } = renderHook(({ directory }) => useVisibleCurrentWorktreeSize('same-task', directory), {
      initialProps: { directory: '/first' as string | null },
    });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    const [original] = read.mock.calls[0];
    rerender({ directory: null });
    expect(read).toHaveBeenNthCalledWith(2, { ...original, cancel: true });
    rerender({ directory: '/first' });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(read).toHaveBeenNthCalledWith(3, { sessionId: 'same-task', viewId: expect.any(String) });
    await act(async () => late.resolve({ bytes: 1, measuredAt: 999 }));
    expect(result.current.size).toEqual({ bytes: 4096, measuredAt: 100 });
  });

  it('revalidates cached success when shown after six hours and invalidates it on a path change', async () => {
    const { rerender, result } = renderHook(({ directory }) => useVisibleCurrentWorktreeSize('same-task', directory), {
      initialProps: { directory: '/first' as string | null },
    });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    rerender({ directory: null });
    await act(() => vi.advanceTimersByTimeAsync(6 * 60 * 60_000));
    expect(read).toHaveBeenCalledOnce();
    read.mockResolvedValueOnce({ bytes: 2048, measuredAt: 200 });
    rerender({ directory: '/first' });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(result.current.size).toEqual({ bytes: 2048, measuredAt: 200 });
    rerender({ directory: '/replacement' });
    expect(result.current).toEqual({ size: null, measuring: false });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(read).toHaveBeenNthCalledWith(3, { sessionId: 'same-task', viewId: expect.any(String) });
  });

  it.each(['size', 'null', 'rejection'] as const)('shows measuring only while the request that returns %s is pending', async outcome => {
    const response = Promise.withResolvers<{ bytes: number; measuredAt: number } | null>();
    read.mockReturnValueOnce(response.promise);
    const { result } = renderHook(() => useVisibleCurrentWorktreeSize('task', '/repo/task'));
    await act(() => vi.advanceTimersByTimeAsync(2499));
    expect(result.current).toEqual({ size: null, measuring: false });
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current).toEqual({ size: null, measuring: true });
    const size = outcome === 'size' ? { bytes: 21, measuredAt: 100 } : null;
    await act(async () => {
      if (outcome === 'rejection') response.reject(new Error('measurement failed'));
      else response.resolve(size);
    });
    expect(result.current).toEqual({ size, measuring: false });
  });

  it.each(['path', 'owner', 'hidden'] as const)('clears measuring and cancels when the %s changes', async change => {
    const first = Promise.withResolvers<{ bytes: number; measuredAt: number }>();
    const second = Promise.withResolvers<null>();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    read.mockReturnValueOnce(first.promise);
    const { result, rerender } = renderHook(({ directory }) => useVisibleCurrentWorktreeSize('task', directory), {
      initialProps: { directory: '/repo/task' },
    });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(result.current.measuring).toBe(true);
    if (change === 'path') rerender({ directory: '/repo/other' });
    if (change === 'owner') act(() => setDataOwnerGeneration('another-owner', 1));
    if (change === 'hidden') {
      visibility.mockReturnValue('hidden');
      act(() => document.dispatchEvent(new Event('visibilitychange')));
    }
    expect(result.current).toEqual({ size: null, measuring: false });
    expect(read).toHaveBeenNthCalledWith(2, { ...read.mock.calls[0][0], cancel: true });
    if (change === 'hidden') {
      visibility.mockReturnValue('visible');
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      expect(result.current.measuring).toBe(false);
    }
    read.mockReturnValueOnce(second.promise);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(result.current.measuring).toBe(true);
    await act(async () => first.resolve({ bytes: 10, measuredAt: 30 }));
    expect(result.current).toEqual({ size: null, measuring: true });
    await act(async () => second.resolve(null));
    expect(result.current).toEqual({ size: null, measuring: false });
  });

});
