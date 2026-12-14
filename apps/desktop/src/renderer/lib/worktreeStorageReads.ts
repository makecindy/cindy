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

export function readWorktreeCandidates(baseRepo: string, refreshSizes = false, sizesStale = false, cacheOnly = false) {
  const api = window.electronAPI;
  const preferred = api.worktreeCleanupCandidatesV2;
  if (cacheOnly) return preferred?.({ baseRepo, cacheOnly, refreshSizes: false, sizesStale: false }) ?? Promise.resolve(null);
  return withOlderHostFallback(
    preferred && (() => preferred({ baseRepo, refreshSizes, sizesStale })),
    () => api.worktreeCleanupCandidates!({ baseRepo }),
  );
}

export function readWorktreeOverview(refreshSizes = false, cacheOnly = false) {
  const api = window.electronAPI;
  const preferred = api.worktreeStorageOverviewV2;
  if (cacheOnly) return preferred?.(false, true) ?? Promise.resolve(null);
  return withOlderHostFallback(
    preferred && (() => preferred(refreshSizes)),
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
