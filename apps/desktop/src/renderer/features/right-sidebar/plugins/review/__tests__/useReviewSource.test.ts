// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff } from '@/lib/gitReview.types';

const mocks = vi.hoisted(() => ({
  useReviewGitState: vi.fn(),
  useReviewCommitDiff: vi.fn(),
  useReviewBranchDiff: vi.fn(),
  useReviewFileDiffs: vi.fn(),
  useLastTurnFilter: vi.fn(),
  getTurnChangeSets: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock('../useReviewGitState', () => ({
  useReviewGitState: mocks.useReviewGitState,
  useReviewCommitDiff: mocks.useReviewCommitDiff,
  useReviewBranchDiff: mocks.useReviewBranchDiff,
  useReviewFileDiffs: mocks.useReviewFileDiffs,
}));

vi.mock('../useLastTurnFilter', () => ({
  useLastTurnFilter: mocks.useLastTurnFilter,
}));

import { REVIEW_TURN_LOCAL_ONLY_ERROR, useReviewSource } from '../useReviewSource';

function loadState<T>(data: T | null = null) {
  return {
    data,
    loading: false,
    error: null,
    errorCode: null,
    refresh: vi.fn(),
    setData: vi.fn(),
  };
}

function diff(path: string): FileDiff {
  return {
    id: `unstaged:${path}`,
    source: 'unstaged',
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 10,
    additions: 1,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [],
    error: null,
  };
}

describe('useReviewSource', () => {
  beforeEach(() => {
    mocks.useReviewGitState.mockReturnValue(loadState());
    mocks.useReviewCommitDiff.mockReturnValue(loadState());
    mocks.useReviewBranchDiff.mockReturnValue(loadState());
    mocks.useReviewFileDiffs.mockReturnValue(loadState([]));
    mocks.useLastTurnFilter.mockReturnValue({
      paths: new Set<string>(), loading: false, partial: false, outsideWorkspace: false, refresh: vi.fn(),
    });
    mocks.getTurnChangeSets.mockReset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { maker: { getTurnChangeSets: mocks.getTurnChangeSets }, deviceLink: { invoke: mocks.invoke } },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('counts captured files and retries incomplete paths only in last-turn review', () => {
    const refresh = vi.fn();
    mocks.useReviewGitState.mockReturnValue(loadState({
      scope: { repoRoot: '/repo' },
      diffs: { unstaged: [diff('captured.ts'), diff('other.ts')], staged: [] },
    }));
    mocks.useLastTurnFilter.mockReturnValue({
      paths: new Set(['captured.ts']), loading: false, partial: true, refresh,
    });
    const { result } = renderHook(() => useReviewSource(
      { kind: 'last-turn' }, 'session-1',
      { hideWhitespace: false, deviceLinkDeviceId: 'device', remoteHostId: null },
    ));
    expect(mocks.useLastTurnFilter).toHaveBeenCalledWith('session-1', '/repo', null, true, 'device');
    expect(result.current.lastTurnCount).toBe(1);
    expect(result.current.diffs.map((file) => file.path)).toEqual(['captured.ts']);
    expect(result.current.isPartial).toBe(true);
    expect(result.current.lastTurnOutsideWorkspace).toBe(false);
    act(() => result.current.refresh());
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('flags lastTurnOutsideWorkspace when outside-workspace changes leave no reviewable diffs', () => {
    mocks.useReviewGitState.mockReturnValue(loadState({
      scope: { repoRoot: '/repo' },
      diffs: { unstaged: [], staged: [] },
    }));
    mocks.useLastTurnFilter.mockReturnValue({
      paths: new Set<string>(), loading: false, partial: false, outsideWorkspace: true, refresh: vi.fn(),
    });
    const { result, rerender } = renderHook(() => useReviewSource(
      { kind: 'last-turn' }, 'session-1',
      { hideWhitespace: false, deviceLinkDeviceId: null, remoteHostId: null },
    ));
    expect(result.current.lastTurnOutsideWorkspace).toBe(true);

    mocks.useLastTurnFilter.mockReturnValue({
      paths: new Set(['link/inside.ts']), loading: false, partial: false, outsideWorkspace: true, refresh: vi.fn(),
    });
    rerender();
    expect(result.current.rawDiffCount).toBe(0);
    expect(result.current.lastTurnOutsideWorkspace).toBe(true);
  });

  it('does not flag lastTurnOutsideWorkspace when the last turn has reviewable in-workspace diffs', () => {
    mocks.useReviewGitState.mockReturnValue(loadState({
      scope: { repoRoot: '/repo' },
      diffs: { unstaged: [diff('inside.ts')], staged: [] },
    }));
    mocks.useLastTurnFilter.mockReturnValue({
      paths: new Set(['inside.ts']), loading: false, partial: false, outsideWorkspace: true, refresh: vi.fn(),
    });
    const { result } = renderHook(() => useReviewSource(
      { kind: 'last-turn' }, 'session-1',
      { hideWhitespace: false, deviceLinkDeviceId: null, remoteHostId: null },
    ));
    expect(result.current.rawDiffCount).toBe(1);
    expect(result.current.lastTurnOutsideWorkspace).toBe(false);
  });

  it('loads a turn-set through the historical source and skips every git source hook', async () => {
    const recordedDiff = { ...diff('src/a.ts'), id: 'set-1:src/a.ts', source: 'turn' as const };
    const otherDiff = { ...recordedDiff, id: 'set-2:src/a.ts' };
    mocks.getTurnChangeSets.mockResolvedValue([
      {
        id: 'set-1',
        cwd: '/repo',
        state: 'partial',
        incompleteReasons: ['outside-workspace'],
        diffs: [recordedDiff],
      },
      {
        id: 'set-2',
        cwd: '/worktree',
        state: 'complete',
        incompleteReasons: [],
        diffs: [otherDiff],
      },
    ]);

    const { result } = renderHook(() =>
      useReviewSource(
        { kind: 'turn-set', targetSessionId: 'worker-session', changeSetIds: ['set-1', 'set-2'] },
        'host-session',
        { hideWhitespace: false, deviceLinkDeviceId: null, remoteHostId: null },
      ),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mocks.getTurnChangeSets).toHaveBeenCalledWith('worker-session', ['set-1', 'set-2']);
    expect(result.current.diffs).toEqual([recordedDiff, otherDiff]);
    expect(result.current.turnFileRoots).toEqual(new Map([
      [recordedDiff.id, '/repo'],
      [otherDiff.id, '/worktree'],
    ]));
    expect(result.current.isPartial).toBe(true);
    expect(result.current.partialReasons).toEqual(['outside-workspace']);
    expect(mocks.useReviewGitState).toHaveBeenCalledWith(null, false, null, null, true, null);
    expect(mocks.useReviewCommitDiff).toHaveBeenCalledWith(null, null, false, null, null, true, null);
    expect(mocks.useReviewBranchDiff).toHaveBeenCalledWith(null, null, false, false, null, null, null);
  });

  it('fails closed for remote historical snapshots without calling the local IPC', async () => {
    const { result } = renderHook(() =>
      useReviewSource(
        { kind: 'turn-set', targetSessionId: null, changeSetIds: ['set-1'] },
        'host-session',
        { hideWhitespace: false, deviceLinkDeviceId: null, remoteHostId: 'ssh-host' },
      ),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe(REVIEW_TURN_LOCAL_ONLY_ERROR);
    expect(mocks.getTurnChangeSets).not.toHaveBeenCalled();
  });

  it('opens the selected remote message snapshot without reading local Git or local history', async () => {
    const recordedDiff = diff('remote.txt');
    mocks.invoke.mockResolvedValue({ ok: true, result: [{ id: 'set-1', state: 'complete', diffs: [recordedDiff] }] });
    const { result } = renderHook(() => useReviewSource(
      { kind: 'turn-set', targetSessionId: 'remote-task', changeSetIds: ['set-1'] },
      'host-session',
      { hideWhitespace: false, deviceLinkDeviceId: 'device', remoteHostId: null },
    ));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.diffs).toEqual([recordedDiff]);
    expect(mocks.invoke).toHaveBeenCalledWith('device', 'git-review:remote-op', [
      { op: 'turn-get', payload: { sessionId: 'remote-task', ids: ['set-1'] } },
    ]);
    expect(mocks.getTurnChangeSets).not.toHaveBeenCalled();
  });

  it('fails closed while device-link ownership is unresolved', async () => {
    const { result } = renderHook(() =>
      useReviewSource(
        { kind: 'turn-set', targetSessionId: null, changeSetIds: ['set-1'] },
        'host-session',
        { hideWhitespace: false, deviceLinkDeviceId: undefined, remoteHostId: null },
      ),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe(REVIEW_TURN_LOCAL_ONLY_ERROR);
    expect(mocks.getTurnChangeSets).not.toHaveBeenCalled();
  });

  it('skips remote turn-set RPC while disabled and preserves diffs across background refresh', async () => {
    const initialDiff = diff('remote.txt');
    const updatedDiff = diff('remote-updated.txt');
    let resolveRefresh!: (value: unknown) => void;
    mocks.invoke
      .mockResolvedValueOnce({ ok: true, result: [{ id: 'set-1', state: 'complete', diffs: [initialDiff] }] })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useReviewSource(
        { kind: 'turn-set', targetSessionId: 'remote-task', changeSetIds: ['set-1'] },
        'host-session',
        { hideWhitespace: false, deviceLinkDeviceId: 'device', remoteHostId: null, enabled },
      ),
      { initialProps: { enabled: false } },
    );

    expect(result.current.loading).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.diffs).toEqual([initialDiff]);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.refresh();
    });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(2));
    expect(result.current.loading).toBe(false);
    expect(result.current.diffs).toEqual([initialDiff]);

    act(() => {
      resolveRefresh({ ok: true, result: [{ id: 'set-1', state: 'complete', diffs: [updatedDiff] }] });
    });
    await waitFor(() => expect(result.current.diffs).toEqual([updatedDiff]));
  });
});
