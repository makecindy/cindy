import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  archivesWithoutWorktreeNotice,
  countDirtyWorktreesForRemoval,
  deleteWorktreeWarningKey,
  fetchDirtyWorktreeForRemoval,
  isDirtyWorktree,
  isGitOperationWorktree,
  isUnmergedWorktree,
  isUnverifiedWorktree,
  resetDirtyWorktreePreflightCache,
  resolveWorktreeRemovalPreflight,
  summarizeWorktreesForRemoval,
} from '../lib/worktreeRemovalWarning';

const localPreview = vi.fn();
const remoteInvoke = vi.fn();

beforeEach(() => {
  localPreview.mockReset();
  remoteInvoke.mockReset();
  resetDirtyWorktreePreflightCache();
  vi.stubGlobal('window', {
    electronAPI: {
      worktreeRemovalPreview: localPreview,
      deviceLink: { invoke: remoteInvoke },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchDirtyWorktreeForRemoval', () => {
  it('uses the local preview for a local session', async () => {
    localPreview.mockResolvedValue({ hasWorktree: true, dirty: true });

    await expect(fetchDirtyWorktreeForRemoval('s1')).resolves.toBe(true);
    expect(localPreview).toHaveBeenCalledWith('s1');
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('routes remote session preview to the controlled device', async () => {
    remoteInvoke.mockResolvedValue({ hasWorktree: true, dirty: true });

    await expect(fetchDirtyWorktreeForRemoval('s1', 'device-1')).resolves.toBe(true);
    expect(remoteInvoke).toHaveBeenCalledWith('device-1', 'worktree:removal-preview', ['s1']);
    expect(localPreview).not.toHaveBeenCalled();
  });

  it('keeps the non-blocking fallback when a remote preview is unavailable', async () => {
    remoteInvoke.mockRejectedValue(new Error('CHANNEL_NOT_ALLOWED'));

    await expect(fetchDirtyWorktreeForRemoval('s1', 'old-device')).resolves.toBe(false);
  });

  it('counts dirty local and remote worktrees with the same routing rules', async () => {
    localPreview.mockResolvedValue({ hasWorktree: true, dirty: true });
    remoteInvoke.mockResolvedValue({ hasWorktree: true, dirty: true });

    await expect(
      countDirtyWorktreesForRemoval([
        { id: 'local' },
        { id: 'remote', deviceLinkDeviceId: 'device-1' },
      ]),
    ).resolves.toBe(2);
  });

  it('distinguishes unmerged conflict preflights while keeping dirty and discard flags consistent', async () => {
    localPreview.mockResolvedValueOnce({ hasWorktree: true, dirty: true, unmerged: true, canDiscardChanges: true });
    const discardable = await resolveWorktreeRemovalPreflight('s-conflict-local');
    expect(discardable).toBe('unmerged-discardable');
    expect(isDirtyWorktree(discardable)).toBe(true);
    expect(isUnmergedWorktree(discardable)).toBe(true);

    remoteInvoke.mockResolvedValueOnce({ hasWorktree: true, dirty: true, unmerged: true });
    const nonDiscardable = await resolveWorktreeRemovalPreflight('s-conflict-remote', 'device-1');
    expect(nonDiscardable).toBe('unmerged');
    expect(isDirtyWorktree(nonDiscardable)).toBe(true);
    expect(isUnmergedWorktree(nonDiscardable)).toBe(true);
  });

  it('distinguishes orphan REBASE_HEAD clean, git-operation, timed-out, and check-failed states accurately', async () => {
    localPreview.mockResolvedValueOnce({
      hasWorktree: true, dirty: false, state: 'clean', orphanRebaseHead: true,
    });
    await expect(resolveWorktreeRemovalPreflight('s-orphan')).resolves.toBe('clean');
    expect(deleteWorktreeWarningKey('clean')).toBeNull();

    localPreview.mockResolvedValueOnce({
      hasWorktree: true, dirty: true, state: 'git-operation', canDiscardChanges: true,
    });
    const gitOp = await resolveWorktreeRemovalPreflight('s-git-op');
    expect(gitOp).toBe('git-operation-discardable');
    expect(isDirtyWorktree(gitOp)).toBe(true);
    expect(isGitOperationWorktree(gitOp)).toBe(true);
    expect(deleteWorktreeWarningKey(gitOp)).toBe('ccAgent.sidebar.confirmDelete.gitOperationWorktreeWarning');

    localPreview.mockResolvedValueOnce({ hasWorktree: true, dirty: true, state: 'timed-out' });
    const timedOut = await resolveWorktreeRemovalPreflight('s-timeout');
    expect(timedOut).toBe('timed-out');
    expect(isDirtyWorktree(timedOut)).toBe(false);
    expect(isUnverifiedWorktree(timedOut)).toBe(true);
    expect(archivesWithoutWorktreeNotice(timedOut)).toBe(true);
    expect(deleteWorktreeWarningKey(timedOut)).toBe('ccAgent.sidebar.confirmDelete.unknownWorktreeWarning');

    localPreview.mockResolvedValueOnce({ hasWorktree: true, dirty: true, state: 'check-failed' });
    const failed = await resolveWorktreeRemovalPreflight('s-failed');
    expect(failed).toBe('unknown');
    expect(isDirtyWorktree(failed)).toBe(false);
    expect(isUnverifiedWorktree(failed)).toBe(true);
    expect(archivesWithoutWorktreeNotice(failed)).toBe(false);

    const mixedPreviews = [
      { hasWorktree: true, dirty: true, state: 'dirty' },
      { hasWorktree: true, dirty: true, state: 'git-operation' },
      { hasWorktree: true, dirty: true, state: 'timed-out' },
      { hasWorktree: true, dirty: true, state: 'check-failed' },
      { hasWorktree: true, dirty: false, state: 'clean', orphanRebaseHead: true },
    ];
    const targets = mixedPreviews.map((_, index) => ({ id: `t${index}` }));
    for (const preview of mixedPreviews) localPreview.mockResolvedValueOnce(preview);
    await expect(summarizeWorktreesForRemoval(targets, 'delete'))
      .resolves.toEqual({ dirtyCount: 1, gitOperationCount: 1, unverifiedCount: 2 });
    for (const preview of mixedPreviews) localPreview.mockResolvedValueOnce(preview);
    await expect(summarizeWorktreesForRemoval(targets, 'archive'))
      .resolves.toEqual({ dirtyCount: 1, gitOperationCount: 1, unverifiedCount: 1 });
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty object', {}],
    ['missing dirty/state', { hasWorktree: true }],
    ['partial clean state missing dirty', { hasWorktree: true, state: 'clean' }],
    ['non-boolean dirty with clean state', { hasWorktree: true, dirty: 'false', state: 'clean' }],
    ['contradictory dirty:true with clean state', { hasWorktree: true, dirty: true, state: 'clean' }],
    ['unrecognized state', { hasWorktree: true, dirty: false, state: 'future-state' }],
  ])('fails closed to unknown when preview is %s', async (_label, malformed) => {
    remoteInvoke.mockResolvedValueOnce(malformed);
    await expect(resolveWorktreeRemovalPreflight('s-malformed', 'device-1')).resolves.toBe('unknown');

    localPreview.mockResolvedValueOnce(malformed);
    await expect(resolveWorktreeRemovalPreflight('s-malformed-local')).resolves.toBe('unknown');
  });

  it('returns clean when hasWorktree is explicitly false or legacy peer reports dirty:false', async () => {
    remoteInvoke.mockResolvedValueOnce({ hasWorktree: false, dirty: false });
    await expect(resolveWorktreeRemovalPreflight('s-no-wt', 'device-1')).resolves.toBe('clean');

    remoteInvoke.mockResolvedValueOnce({ hasWorktree: true, dirty: false });
    await expect(resolveWorktreeRemovalPreflight('s-legacy-clean', 'device-1')).resolves.toBe('clean');
  });
});
