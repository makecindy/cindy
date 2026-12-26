import type {
  WorktreeCandidateSize,
  WorktreeCleanupCandidate,
  WorktreeCleanupCandidatesResponse,
} from '../../../shared/worktreeWorkspaceClutter';

const SIZE_FRESH_MS = 6 * 60 * 60_000;
export const MEASURE_BUDGET_MS = 5 * 60_000;

export function candidatePathsToMeasure(
  items: readonly WorktreeCleanupCandidate[],
  nowMs: number,
  refreshBefore?: number,
): string[] {
  const missing: string[] = [];
  const outdated: string[] = [];
  for (const item of items) {
    if (item.sizeBytes === undefined || item.sizeApproximate) missing.push(item.path);
    else if (item.sizeMeasuredAt !== undefined && item.sizeMeasuredAt < (refreshBefore ?? nowMs - SIZE_FRESH_MS)) {
      outdated.push(item.path);
    }
  }
  return [...missing, ...outdated];
}

export async function measureCandidateSizes(
  items: readonly WorktreeCleanupCandidate[],
  view: {
    viewId: string;
    refreshBefore?: number;
    isLive: () => boolean;
    onSize: (directory: string, size: WorktreeCandidateSize) => void;
  },
): Promise<void> {
  const read = window.electronAPI?.worktreeCandidateSize;
  if (!read) return;
  const startedAt = Date.now();
  let queue = candidatePathsToMeasure(items, startedAt, view.refreshBefore);
  for (let attempt = 0; attempt < 2 && queue.length > 0; attempt += 1) {
    const missed: string[] = [];
    for (const directory of queue) {
      if (!view.isLive() || Date.now() - startedAt >= MEASURE_BUDGET_MS) return;
      const size = await read({ viewId: view.viewId, path: directory, ...(view.refreshBefore === undefined ? {} : { refresh: true }) });
      if (!view.isLive()) return;
      if (size) view.onSize(directory, size);
      else missed.push(directory);
    }
    queue = missed;
  }
}

export function applyCandidateSize(
  response: WorktreeCleanupCandidatesResponse,
  directory: string,
  size: WorktreeCandidateSize,
): WorktreeCleanupCandidatesResponse {
  if (!response.items.some(item => item.path === directory)) return response;
  const items = response.items.map(item => item.path === directory
    ? { ...item, sizeBytes: size.bytes, sizeApproximate: size.approximate, sizeMeasuredAt: size.measuredAt }
    : item);
  const measured = items.flatMap(item => item.sizeMeasuredAt === undefined ? [] : [item.sizeMeasuredAt]);
  const sum = (counts: (item: WorktreeCleanupCandidate) => boolean) =>
    items.reduce((total, item) => total + (counts(item) ? item.sizeBytes ?? 0 : 0), 0);
  return {
    ...response,
    items,
    sizeMeasuredAt: Math.min(...measured),
    ...(response.measuredCount === undefined ? {} : { measuredCount: measured.length }),
    totalIdleBytes: sum(item => item.category !== 'protected'),
    safeReclaimableBytes: sum(item => item.category === 'safe'),
  };
}
