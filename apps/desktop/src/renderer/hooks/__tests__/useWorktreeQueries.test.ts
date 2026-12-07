// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  branchesStateForTarget,
  detectCwdStateForTarget,
  suggestNameStateForTarget,
  useBranches,
  useDetectCwd,
  type BranchesSnapshot,
  type DetectCwdSnapshot,
  type SuggestNameSnapshot,
} from '../useWorktreeQueries';

const REPO_A = {
  gitInstalled: true,
  isGitRepo: true,
  isInsideWorktree: false,
  repoRoot: '/repo-a',
  currentBranch: 'feature/a',
};

describe('detectCwdStateForTarget', () => {
  const snapshot: DetectCwdSnapshot = {
    target: { cwd: '/repo-a', deviceLinkDeviceId: 'device-a', refreshEpoch: 0 },
    data: REPO_A,
    loading: false,
  };

  it('keeps the resolved probe only for the exact device and directory', () => {
    expect(
      detectCwdStateForTarget(snapshot, {
        cwd: '/repo-a',
        deviceLinkDeviceId: 'device-a',
        refreshEpoch: 0,
      }),
    ).toEqual({ data: REPO_A, loading: false });
  });

  it('synchronously fences stale data when the project changes', () => {
    expect(
      detectCwdStateForTarget(snapshot, {
        cwd: '/repo-b',
        deviceLinkDeviceId: 'device-a',
      }),
    ).toEqual({ data: null, loading: true });
  });

  it('synchronously fences stale data when the device changes', () => {
    expect(
      detectCwdStateForTarget(snapshot, {
        cwd: '/repo-a',
        deviceLinkDeviceId: 'device-b',
        refreshEpoch: 0,
      }),
    ).toEqual({ data: null, loading: true });
  });

  it('synchronously fences stale data when the reconnect epoch changes', () => {
    expect(
      detectCwdStateForTarget(snapshot, {
        cwd: '/repo-a',
        deviceLinkDeviceId: 'device-a',
        refreshEpoch: 1,
      }),
    ).toEqual({ data: null, loading: true });
  });
});

describe('useDetectCwd', () => {
  it('retries the remote probe when the reconnect epoch changes', async () => {
    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error('relay offline'))
      .mockResolvedValueOnce(REPO_A);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: { invoke },
      },
    });

    const { result, rerender } = renderHook(
      ({ reconnectEpoch }: { reconnectEpoch: number }) =>
        useDetectCwd('/repo-a', 'device-a', reconnectEpoch),
      { initialProps: { reconnectEpoch: 0 } },
    );

    await waitFor(() => {
      expect(result.current).toEqual({ data: null, loading: false });
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    rerender({ reconnectEpoch: 1 });
    expect(result.current).toEqual({ data: null, loading: true });

    await waitFor(() => {
      expect(result.current).toEqual({ data: REPO_A, loading: false });
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});

describe('worktree repo query target fences', () => {
  const branches: BranchesSnapshot = {
    target: { baseRepo: '/repo-a', deviceLinkDeviceId: 'device-a' },
    branches: ['feature/a', 'main'],
    current: 'feature/a',
    loading: false,
    failed: false,
  };
  const suggested: SuggestNameSnapshot = {
    target: { baseRepo: '/repo-a', deviceLinkDeviceId: 'device-a' },
    name: 'repo-a-task',
    loading: false,
  };

  it('does not expose the previous repository branch list', () => {
    expect(
      branchesStateForTarget(branches, {
        baseRepo: '/repo-b',
        deviceLinkDeviceId: 'device-a',
      }),
    ).toEqual({
      branches: [],
      current: null,
      loading: true,
      failed: false,
    });
  });

  it('does not expose the previous device suggested name', () => {
    expect(
      suggestNameStateForTarget(suggested, {
        baseRepo: '/repo-a',
        deviceLinkDeviceId: 'device-b',
      }),
    ).toEqual({ name: '', loading: true });
  });
});

describe('useBranches stale-while-revalidate', () => {
  it('keeps resolved remoteDefaultBranch and branches intact while refetching the same repo', async () => {
    let resolveSecond!: (value: {
      current: string;
      branches: string[];
      remoteDefaultBranch?: string;
    }) => void;
    const worktreeListBranches = vi
      .fn()
      .mockResolvedValueOnce({
        current: 'main',
        branches: ['main', 'feature/a'],
        remoteDefaultBranch: 'refs/remotes/origin/main',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { worktreeListBranches },
    });

    const { result } = renderHook(() => useBranches('/repo-a'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.remoteDefaultBranch).toBe('refs/remotes/origin/main');
    expect(result.current.branches).toEqual(['main', 'feature/a']);

    act(() => {
      result.current.refetch();
    });

    // While refetch is in flight for the same target, previously resolved values
    // remain visible so the capsule label does not shrink from `origin/main` to `main`.
    expect(result.current.loading).toBe(false);
    expect(result.current.failed).toBe(false);
    expect(result.current.remoteDefaultBranch).toBe('refs/remotes/origin/main');
    expect(result.current.branches).toEqual(['main', 'feature/a']);

    await act(async () => {
      resolveSecond({
        current: 'main',
        branches: ['main', 'feature/a', 'feature/b'],
        remoteDefaultBranch: 'refs/remotes/origin/main',
      });
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.branches).toEqual(['main', 'feature/a', 'feature/b']);
  });

  it('still enters loading state when retrying after an initial failure', async () => {
    let resolveRetry!: (value: {
      current: string;
      branches: string[];
      remoteDefaultBranch?: string;
    }) => void;
    const worktreeListBranches = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = resolve;
          }),
      );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { worktreeListBranches },
    });

    const { result } = renderHook(() => useBranches('/repo-a'));

    await waitFor(() => {
      expect(result.current.failed).toBe(true);
    });

    act(() => {
      result.current.refetch();
    });

    expect(result.current.loading).toBe(true);
    expect(result.current.failed).toBe(false);

    await act(async () => {
      resolveRetry({
        current: 'main',
        branches: ['main'],
        remoteDefaultBranch: 'refs/remotes/origin/main',
      });
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.failed).toBe(false);
    expect(result.current.remoteDefaultBranch).toBe('refs/remotes/origin/main');
  });
});
