import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeRecycleRecord } from '../worktree/recycleJournal';

const state = vi.hoisted(() => ({ record: null as WorktreeRecycleRecord | null, registeredGeneration: 'g1' }));
const wake = vi.hoisted(() => vi.fn());
const inspect = vi.hoisted(() => vi.fn());
vi.mock('../worktree/submoduleRelease', () => ({ inspectWorktreeSubmodules: inspect }));
vi.mock('../worktree/recycleJournal', () => ({
  listRecycleRecords: async () => state.record ? [state.record] : [],
  readRecycleRecord: async () => state.record,
  writeRecycleRecord: async (record: WorktreeRecycleRecord) => { state.record = JSON.parse(JSON.stringify(record)); },
  worktreeGeneration: (meta: { generation: string }) => meta.generation,
}));
vi.mock('../worktree/worktreeStore', () => ({ get: () => ({ generation: state.registeredGeneration }) }));
vi.mock('../worktree/resourceLock', () => ({
  withWorktreeResourceLock: async (_path: string, run: () => Promise<void>) => run(),
  physicalWorktreeKey: async (path: string) => path,
}));
vi.mock('../worktree/recycleEvents', () => ({ notifyWorktreeRecycleOpportunity: wake }));
vi.mock('../worktree/recycleMaintenance', () => ({ isWorktreeRecycleRetrySuspended: () => false }));
import { controlWorktreeRecycle, listWorktreeRecycleStatus } from '../worktree/recycleControls';

const id = 'a'.repeat(64);
describe('local worktree recycle controls', () => {
  beforeEach(() => {
    wake.mockClear(); state.registeredGeneration = 'g1';
    inspect.mockReset().mockResolvedValue({ paths: ['child'], blocker: 'WORKTREE_SUBMODULE_DIRTY', evidence: 'e'.repeat(64) });
    state.record = { id, generation: 'g1', phase: 'snapshotted', attempts: 3, nextAttemptAt: 200,
      reason: 'archive-integrity', retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 100 },
      meta: { sessionId: 'owner', generation: 'g1', path: '/fixture/worktree', name: 'fixture' },
      archive: { file: 'encrypted-evidence' }, snapshot: { commit: 'saved-commit' },
    } as WorktreeRecycleRecord;
  });
  it('shows a paused failure and restarts only its budget, preserving all recovery evidence', async () => {
    expect(await listWorktreeRecycleStatus()).toMatchObject([{ state: 'paused', reason: 'integrity' }]);
    await controlWorktreeRecycle({ id, generation: 'g1', action: 'retry' });
    expect(state.record).toMatchObject({ phase: 'snapshotted', attempts: 0, nextAttemptAt: 0,
      retryPolicy: { state: 'retrying', failures: 0, failedWorkMs: 0 },
      archive: { file: 'encrypted-evidence' }, snapshot: { commit: 'saved-commit' } });
    expect(wake).toHaveBeenCalledOnce();
  });
  it('keeps the directory without waking the recycler or dropping recovery evidence', async () => {
    await controlWorktreeRecycle({ id, generation: 'g1', action: 'keep' });
    expect(state.record!.retryPolicy!.state).toBe('kept');
    expect(state.record!.archive).toBeDefined();
    expect(wake).not.toHaveBeenCalled();
  });
  it.each([
    { id, generation: 'old', action: 'retry' },
    { id: '../path', generation: 'g1', action: 'retry' },
    { id, generation: 'g1', action: 'delete' },
  ])('rejects stale or malformed controls: %j', async (input) => {
    await expect(controlWorktreeRecycle(input)).rejects.toThrow();
    expect(state.record!.retryPolicy!.state).toBe('paused');
    expect(wake).not.toHaveBeenCalled();
  });
  it('surfaces unmerged-conflict, submodule-unsupported, missing Git data, and git-locked pauses with dedicated reasons', async () => {
    state.record!.reason = 'unmerged-conflict';
    expect(await listWorktreeRecycleStatus()).toMatchObject([{ state: 'paused', reason: 'conflict' }]);
    state.record!.reason = 'submodule-unsupported';
    expect(await listWorktreeRecycleStatus()).toMatchObject([{ state: 'paused', reason: 'submodule' }]);
    for (const reason of ['submodule-dirty', 'submodule-unpushed']) {
      state.record!.reason = reason;
      expect(await listWorktreeRecycleStatus()).toMatchObject([{ state: 'paused', reason }]);
    }
    state.record!.reason = 'git-metadata-missing';
    expect(await listWorktreeRecycleStatus()).toMatchObject([{ state: 'paused', reason: 'missing' }]);
    state.record!.reason = 'git-locked';
    expect(await listWorktreeRecycleStatus()).toMatchObject([{ state: 'paused', reason: 'locked' }]);
  });
  it.each(['submodule-dirty', 'submodule-unpushed'])(
    'records the confirmed submodule content and resumes a %s pause', async (reason) => {
      state.record!.reason = reason;
      await controlWorktreeRecycle({ id, generation: 'g1', action: 'discard' });
      expect(inspect).toHaveBeenCalledExactlyOnceWith('/fixture/worktree');
      expect(state.record).toMatchObject({ discardSubmodules: 'e'.repeat(64), attempts: 0, retryPolicy: { state: 'retrying' } });
      expect(wake).toHaveBeenCalledOnce();
      await controlWorktreeRecycle({ id, generation: 'g1', action: 'keep' });
      expect(state.record!.discardSubmodules).toBeUndefined();
    });
  it.each([
    ['another pause reason', 'archive-integrity', 'paused'],
    ['content that could not be verified', 'submodule-unsupported', 'paused'],
    ['a kept directory', 'submodule-dirty', 'kept'],
  ] as const)('refuses to delete submodule content for %s', async (_case, reason, policy) => {
    state.record!.reason = reason;
    state.record!.retryPolicy!.state = policy;
    await expect(controlWorktreeRecycle({ id, generation: 'g1', action: 'discard' })).rejects.toThrow();
    expect(inspect).not.toHaveBeenCalled();
    expect(state.record!.discardSubmodules).toBeUndefined();
    expect(wake).not.toHaveBeenCalled();
  });
  it('refuses to record a confirmation when the inspection can no longer verify the content', async () => {
    inspect.mockResolvedValue({ paths: ['child'], blocker: 'WORKTREE_SUBMODULE_UNSUPPORTED', evidence: 'f'.repeat(64) });
    state.record!.reason = 'submodule-dirty';
    await expect(controlWorktreeRecycle({ id, generation: 'g1', action: 'discard' })).rejects.toThrow();
    expect(state.record!.discardSubmodules).toBeUndefined();
    expect(wake).not.toHaveBeenCalled();
  });
  it('does not modify a replacement generation or a completed recovery', async () => {
    state.registeredGeneration = 'g2';
    await expect(controlWorktreeRecycle({ id, generation: 'g1', action: 'retry' })).rejects.toThrow();
    state.registeredGeneration = 'g1'; state.record!.phase = 'removed';
    await expect(controlWorktreeRecycle({ id, generation: 'g1', action: 'retry' })).rejects.toThrow();
  });
});
