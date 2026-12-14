async function withOlderHostFallback<T>(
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

export function readWorktreeCandidates(baseRepo: string, refreshSizes = false, sizesStale = false, cacheOnly = false, viewId?: string) {
  const api = window.electronAPI;
  const preferred = api.worktreeCleanupCandidatesV2;
  if (cacheOnly) return preferred?.({ baseRepo, cacheOnly, ...(viewId ? { viewId } : {}) }) ?? Promise.resolve(null);
  return withOlderHostFallback(
    preferred && (() => preferred({ baseRepo, refreshSizes, sizesStale, ...(viewId ? { viewId } : {}) })),
    () => api.worktreeCleanupCandidates!({ baseRepo }),
  );
}

export function readWorktreeOverview(refreshSizes = false, cacheOnly = false, viewId?: string, baseRepo?: string) {
  const api = window.electronAPI;
  const preferred = api.worktreeStorageOverviewV2;
  if (cacheOnly) return preferred?.(false, true, viewId) ?? Promise.resolve(null);
  return withOlderHostFallback(
    preferred && (() => viewId ? preferred(refreshSizes, false, viewId, ...(baseRepo ? [baseRepo] as const : [] as const)) : preferred(refreshSizes)),
    () => api.worktreeStorageOverview!(),
  );
}

export function readWorktreeClutter(baseRepo: string) {
  const api = window.electronAPI;
  const preferred = api.worktreeWorkspaceClutterSummaryV2;
  return withOlderHostFallback(
    preferred && (() => preferred({ baseRepo })),
    () => api.worktreeWorkspaceClutterSummary!({ baseRepo }),
  );
}
