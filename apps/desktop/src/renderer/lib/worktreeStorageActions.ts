import { recoverSinglePendingRemotePrecreatedWorktree } from '@/features/cc-agent/remotePrecreatedWorktree';
import { cleanupWorktreeBatches, type WorktreeBatchCleanupSummary } from '@/lib/worktreeCleanupBatches';
import { addReclaimedWorktreeBytes, type WorktreeRepoStorageOverview } from '../../shared/worktreeWorkspaceClutter';
import type { PendingRemotePrecreatedWorktree } from '../../shared/remotePrecreatedWorktreeLedger';

export async function cleanSafeWorktrees(
  repos: readonly WorktreeRepoStorageOverview[],
  deleteMergedBranches: boolean,
): Promise<WorktreeBatchCleanupSummary> {
  const clean = window.electronAPI.worktreeCleanupIdle;
  if (!clean) throw new Error('Worktree cleanup unavailable');
  const total: WorktreeBatchCleanupSummary = { removedCount: 0, reclaimedBytes: 0, failedCount: 0, busyCount: 0, lockedFileCount: 0 };
  for (const repo of repos) {
    if (repo.safePaths.length === 0) continue;
    const result = await cleanupWorktreeBatches(clean, {
      baseRepo: repo.baseRepo, paths: repo.safePaths, allowUnpushed: false, deleteMergedBranches,
    });
    total.removedCount += result.removedCount;
    total.reclaimedBytes = addReclaimedWorktreeBytes(total.reclaimedBytes, result.reclaimedBytes);
    total.failedCount += result.failedCount;
    total.busyCount += result.busyCount;
    total.lockedFileCount += result.lockedFileCount;
  }
  return total;
}

export async function recoverRemoteWorktree(record: PendingRemotePrecreatedWorktree, isCurrent: () => boolean) {
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return null;
  return recoverSinglePendingRemotePrecreatedWorktree({
    record, invoke: (channel, args) => invoke(record.deviceId, channel, args), isCurrent,
  });
}
