// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  });

  it('starts no requests without a visible worktree task even after ten minutes', async () => {
    const { rerender } = renderHook(({ id, enabled }) => useVisibleCurrentWorktreeSize(id, enabled), {
      initialProps: { id: null as string | null, enabled: true },
    });
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    rerender({ id: 'parked-task', enabled: false });
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(read).not.toHaveBeenCalled();
  });

  it('measures only the fifth task once when the preceding four are switched away quickly', async () => {
    const { rerender, result } = renderHook(({ id }) => useVisibleCurrentWorktreeSize(id, true), {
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
    expect(result.current).toEqual({ bytes: 4096, measuredAt: 100 });
    window.dispatchEvent(new Event('focus'));
    await act(() => vi.advanceTimersByTimeAsync(6 * 60 * 60_000));
    expect(read).toHaveBeenCalledOnce();
  });

  it('cancels an in-flight request on switching tasks and ignores its late result', async () => {
    let resolvePrevious!: (size: { bytes: number; measuredAt: number }) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { resolvePrevious = resolve; }));
    const { rerender, result } = renderHook(({ id }) => useVisibleCurrentWorktreeSize(id, true), {
      initialProps: { id: 'old-task' },
    });
    await act(() => vi.advanceTimersByTimeAsync(2500));
    const [previous] = read.mock.calls[0];
    rerender({ id: 'new-task' });
    expect(read).toHaveBeenNthCalledWith(2, { ...previous, cancel: true });
    await act(async () => resolvePrevious({ bytes: 999, measuredAt: 50 }));
    expect(result.current).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(read).toHaveBeenNthCalledWith(3, { sessionId: 'new-task', viewId: expect.any(String) });
    expect(result.current).toEqual({ bytes: 4096, measuredAt: 100 });
  });
});
