// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  worktreeRemovalPreview: vi.fn(),
  deviceLinkInvoke: vi.fn(),
}));

import {
  fetchDirtyWorktreeForRemoval,
  prefetchDirtyWorktreeForRemoval,
  resetDirtyWorktreePreflightCache,
  resolveWorktreeRemovalPreflight,
} from '@/lib/worktreeRemovalWarning';

beforeEach(() => {
  vi.useFakeTimers();
  mocks.worktreeRemovalPreview.mockReset();
  mocks.deviceLinkInvoke.mockReset();
  resetDirtyWorktreePreflightCache();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      worktreeRemovalPreview: mocks.worktreeRemovalPreview,
      deviceLink: { invoke: mocks.deviceLinkInvoke },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  resetDirtyWorktreePreflightCache();
});

describe('worktree removal preflight — three states', () => {
  it('reports unknown (not clean) when the query fails', async () => {
    mocks.worktreeRemovalPreview.mockRejectedValue(new Error('ipc exploded'));

    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('unknown');
  });

  it('maps a session without a worktree to clean', async () => {
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: false, dirty: false });

    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('clean');
  });

  it('maps a dirty worktree to dirty', async () => {
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: true });

    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('dirty');
  });

  it('keeps the boolean helper false on failure for always-confirm callers', async () => {
    mocks.worktreeRemovalPreview.mockRejectedValue(new Error('ipc exploded'));

    await expect(fetchDirtyWorktreeForRemoval('session-1')).resolves.toBe(false);
  });

  it('routes device-link sessions through the tunnel and reports unknown on tunnel failure', async () => {
    mocks.deviceLinkInvoke.mockRejectedValue(new Error('tunnel down'));

    await expect(resolveWorktreeRemovalPreflight('remote-1', 'device-a')).resolves.toBe('unknown');

    expect(mocks.deviceLinkInvoke).toHaveBeenCalledWith(
      'device-a',
      'worktree:removal-preview',
      ['remote-1'],
    );
    expect(mocks.worktreeRemovalPreview).not.toHaveBeenCalled();
  });
});

describe('worktree removal preflight — prefetch cache', () => {
  const settledPrefetch = (sessionId: string) => resolveWorktreeRemovalPreflight(sessionId);

  it('serves a prefetched dirty result without querying main again', async () => {
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: true });

    await settledPrefetch('session-1');
    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(1);

    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('dirty');
    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(1);
  });

  it('never reuses a clean prefetch — revalidates at execution time', async () => {
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: false });
    await settledPrefetch('session-1');
    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(1);

    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: true });
    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('dirty');

    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(2);
  });

  it('does not cache unknown or timed-out — retries instead of pinning the conservative branch', async () => {
    mocks.worktreeRemovalPreview.mockRejectedValueOnce(new Error('transient'));
    await settledPrefetch('session-1');

    mocks.worktreeRemovalPreview.mockResolvedValueOnce({ hasWorktree: true, dirty: true, state: 'timed-out' });
    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('timed-out');

    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: false, dirty: false });
    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('clean');

    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(3);
  });

  it('does not reuse a non-dirty result even while the prefetch is still in flight', async () => {
    let resolveFirst: ((value: { hasWorktree: boolean; dirty: boolean }) => void) | undefined;
    mocks.worktreeRemovalPreview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: true });

    prefetchDirtyWorktreeForRemoval('session-1');
    const resolved = resolveWorktreeRemovalPreflight('session-1');
    resolveFirst?.({ hasWorktree: true, dirty: false });

    await expect(resolved).resolves.toBe('dirty');
    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(2);
  });

  it('keeps buckets per session rather than sharing one result', async () => {
    mocks.worktreeRemovalPreview.mockImplementation((sessionId: string) =>
      Promise.resolve({ hasWorktree: true, dirty: sessionId === 'dirty-one' }),
    );

    await settledPrefetch('dirty-one');
    await settledPrefetch('clean-one');

    await expect(resolveWorktreeRemovalPreflight('dirty-one')).resolves.toBe('dirty');
    await expect(resolveWorktreeRemovalPreflight('clean-one')).resolves.toBe('clean');
  });

  it('re-queries once the prefetched dirty result has gone stale', async () => {
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: true });

    await settledPrefetch('session-1');
    await resolveWorktreeRemovalPreflight('session-1');
    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(8_001);
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: false });
    await expect(resolveWorktreeRemovalPreflight('session-1')).resolves.toBe('clean');

    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(2);
  });

  it('resolves without a prefetch by querying directly', async () => {
    mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: true });

    await expect(resolveWorktreeRemovalPreflight('never-prefetched')).resolves.toBe('dirty');

    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledTimes(1);
  });
});
