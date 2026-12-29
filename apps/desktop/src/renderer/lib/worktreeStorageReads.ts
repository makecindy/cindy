import type { WorktreeStoragePageRequest } from '../../shared/worktreeWorkspaceClutter';

export async function withOlderHostFallback<T>(
  preferred: (() => Promise<T>) | undefined,
  fallback: () => Promise<T>,
): Promise<T> {
  if (!preferred) return fallback();
  try {
    return await preferred();
  } catch (error) {
    if (!/UNSUPPORTED_CAPABILITY/.test(error instanceof Error ? error.message : String(error))) throw error;
    return fallback();
  }
}

export function readWorktreeCandidates(baseRepo: string, refreshSizes = false, sizesStale = false, cacheOnly = false, viewId?: string, page?: WorktreeStoragePageRequest) {
  const api = window.electronAPI;
  const preferred = api.worktreeCleanupCandidatesV3;
  if (cacheOnly) return preferred?.({ baseRepo, cacheOnly, ...(viewId ? { viewId } : {}) }) ?? Promise.resolve(null);
  return withOlderHostFallback(
    preferred && (() => preferred({ baseRepo, refreshSizes, sizesStale, ...(viewId ? { viewId } : {}), ...page })),
    () => preferred && viewId ? Promise.resolve(null) : api.worktreeCleanupCandidates!({ baseRepo }),
  );
}

export function readWorktreeOverview(refreshSizes = false, cacheOnly = false, viewId?: string, baseRepo?: string, page?: WorktreeStoragePageRequest) {
  const api = window.electronAPI;
  const preferred = api.worktreeStorageOverviewV3;
  if (cacheOnly) return preferred?.(false, true, viewId) ?? Promise.resolve(null);
  return withOlderHostFallback(
    preferred && (() => viewId ? page ? preferred(refreshSizes, false, viewId, baseRepo, page) : baseRepo ? preferred(refreshSizes, false, viewId, baseRepo) : preferred(refreshSizes, false, viewId) : preferred(refreshSizes)),
    () => preferred && viewId ? Promise.resolve(null) : api.worktreeStorageOverview!(),
  );
}

export function readWorktreeClutter(baseRepo: string) {
  const api = window.electronAPI;
  const preferred = api.worktreeWorkspaceClutterSummaryV3;
  return withOlderHostFallback(preferred && (() => preferred({ baseRepo })), async () => null);
}
