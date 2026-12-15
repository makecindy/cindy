import {
  addReclaimedWorktreeBytes,
  WORKTREE_DIRECT_CLEANUP_MAX_PATHS,
  type WorktreeDirectCleanupRequest,
  type WorktreeDirectCleanupResult,
} from '../../shared/worktreeWorkspaceClutter';

export interface WorktreeBatchCleanupSummary {
  removedCount: number;
  reclaimedBytes: number | null;
  failedCount: number;
  busyCount: number;
  lockedFileCount: number;
}

export function selectWorktreeCleanupFailureToastKey(
  result: Pick<WorktreeBatchCleanupSummary, 'failedCount' | 'busyCount' | 'lockedFileCount'>,
): 'settings.worktreeStorage.cleanFailedFileLocked' | 'settings.worktreeStorage.cleanFailedBusy' | 'settings.worktreeStorage.cleanFailed' | null {
  if (result.lockedFileCount > 0) return 'settings.worktreeStorage.cleanFailedFileLocked';
  if (result.busyCount > 0) return 'settings.worktreeStorage.cleanFailedBusy';
  if (result.failedCount > 0) return 'settings.worktreeStorage.cleanFailed';
  return null;
}

export async function cleanupWorktreeBatches(
  clean: (request: WorktreeDirectCleanupRequest) => Promise<WorktreeDirectCleanupResult>,
  request: WorktreeDirectCleanupRequest,
): Promise<WorktreeBatchCleanupSummary> {
  let removedCount = 0;
  let reclaimedBytes: number | null = 0;
  let failedCount = 0;
  let busyCount = 0;
  let lockedFileCount = 0;
  for (let offset = 0; offset < request.paths.length; offset += WORKTREE_DIRECT_CLEANUP_MAX_PATHS) {
    const batch = await clean({
      ...request,
      paths: request.paths.slice(offset, offset + WORKTREE_DIRECT_CLEANUP_MAX_PATHS),
    });
    removedCount += batch.removedCount;
    reclaimedBytes = addReclaimedWorktreeBytes(reclaimedBytes, batch.reclaimedBytes);
    if (Array.isArray(batch.results)) {
      for (const item of batch.results) {
        if (item.ok) continue;
        if (item.skippedReason === 'file-locked') {
          lockedFileCount += 1;
          failedCount += 1;
        } else if (item.skippedReason === 'busy') {
          busyCount += 1;
          failedCount += 1;
        } else if (item.skippedReason === 'failed') {
          failedCount += 1;
        }
      }
    }
  }
  return { removedCount, reclaimedBytes, failedCount, busyCount, lockedFileCount };
}
