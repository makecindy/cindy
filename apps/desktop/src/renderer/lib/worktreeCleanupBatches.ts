import {
  WORKTREE_DIRECT_CLEANUP_MAX_PATHS,
  type WorktreeDirectCleanupRequest,
  type WorktreeDirectCleanupResult,
} from '../../shared/worktreeWorkspaceClutter';

export async function cleanupWorktreeBatches(
  clean: (request: WorktreeDirectCleanupRequest) => Promise<WorktreeDirectCleanupResult>,
  request: WorktreeDirectCleanupRequest,
): Promise<Pick<WorktreeDirectCleanupResult, 'removedCount' | 'reclaimedBytes'>> {
  let removedCount = 0;
  let reclaimedBytes = 0;
  for (let offset = 0; offset < request.paths.length; offset += WORKTREE_DIRECT_CLEANUP_MAX_PATHS) {
    const batch = await clean({
      ...request,
      paths: request.paths.slice(offset, offset + WORKTREE_DIRECT_CLEANUP_MAX_PATHS),
    });
    removedCount += batch.removedCount;
    reclaimedBytes += batch.reclaimedBytes;
  }
  return { removedCount, reclaimedBytes };
}
