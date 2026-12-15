import type { WorktreeRemovalPreview } from '../../shared/worktreeRecycle';

export type WorktreeRemovalPreflight =
  | 'clean'
  | 'dirty'
  | 'dirty-discardable'
  | 'git-operation'
  | 'git-operation-discardable'
  | 'unmerged'
  | 'unmerged-discardable'
  | 'timed-out'
  | 'unknown';

export function isDirtyWorktree(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'dirty'
    || preflight === 'dirty-discardable'
    || preflight === 'git-operation'
    || preflight === 'git-operation-discardable'
    || preflight === 'unmerged'
    || preflight === 'unmerged-discardable';
}

export function isGitOperationWorktree(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'git-operation' || preflight === 'git-operation-discardable';
}

export function isUnmergedWorktree(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'unmerged' || preflight === 'unmerged-discardable';
}

export function isUnverifiedWorktree(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'timed-out' || preflight === 'unknown';
}

export function archivesWithoutWorktreeNotice(preflight: WorktreeRemovalPreflight): boolean {
  return preflight === 'clean' || preflight === 'timed-out';
}

export type DeleteWorktreeWarningKey =
  | 'ccAgent.sidebar.confirmDelete.dirtyWorktreeWarning'
  | 'ccAgent.sidebar.confirmDelete.gitOperationWorktreeWarning'
  | 'ccAgent.sidebar.confirmDelete.unknownWorktreeWarning';

export function deleteWorktreeWarningKey(
  preflight: WorktreeRemovalPreflight,
): DeleteWorktreeWarningKey | null {
  if (isGitOperationWorktree(preflight) || isUnmergedWorktree(preflight)) {
    return 'ccAgent.sidebar.confirmDelete.gitOperationWorktreeWarning';
  }
  if (isDirtyWorktree(preflight)) {
    return 'ccAgent.sidebar.confirmDelete.dirtyWorktreeWarning';
  }
  if (isUnverifiedWorktree(preflight)) {
    return 'ccAgent.sidebar.confirmDelete.unknownWorktreeWarning';
  }
  return null;
}

async function queryWorktreeRemovalPreflight(
  sessionId: string,
  deviceLinkDeviceId?: string | null,
): Promise<WorktreeRemovalPreflight> {
  try {
    const preview = deviceLinkDeviceId
      ? await window.electronAPI.deviceLink.invoke(
          deviceLinkDeviceId,
          'worktree:removal-preview',
          [sessionId],
        ) as WorktreeRemovalPreview
      : await window.electronAPI.worktreeRemovalPreview(sessionId);
    if (!preview || typeof preview !== 'object') return 'unknown';
    if (preview.hasWorktree === false) return 'clean';
    if (preview.hasWorktree !== true || typeof preview.dirty !== 'boolean') return 'unknown';
    if (preview.state === 'clean') return preview.dirty === false ? 'clean' : 'unknown';
    if (preview.state === 'timed-out') return 'timed-out';
    if (preview.state === 'check-failed') return 'unknown';
    if (preview.state === 'git-operation') {
      return preview.canDiscardChanges === true ? 'git-operation-discardable' : 'git-operation';
    }
    if (preview.state === 'dirty') {
      return preview.canDiscardChanges === true ? 'dirty-discardable' : 'dirty';
    }
    if (preview.state !== undefined) return 'unknown';
    if (preview.dirty === false) return 'clean';
    if (preview.unmerged === true) {
      return preview.canDiscardChanges === true ? 'unmerged-discardable' : 'unmerged';
    }
    return preview.canDiscardChanges === true ? 'dirty-discardable' : 'dirty';
  } catch {
    return 'unknown';
  }
}

export async function fetchDirtyWorktreeForRemoval(
  sessionId: string,
  deviceLinkDeviceId?: string | null,
): Promise<boolean> {
  return isDirtyWorktree(await queryWorktreeRemovalPreflight(sessionId, deviceLinkDeviceId));
}

const DIRTY_PREFLIGHT_TTL_MS = 8_000;

interface PreflightEntry {
  at: number;
  promise: Promise<WorktreeRemovalPreflight>;
  result?: WorktreeRemovalPreflight;
}

const preflightCache = new Map<string, PreflightEntry>();

export function prefetchDirtyWorktreeForRemoval(
  sessionId: string,
  deviceLinkDeviceId?: string | null,
): void {
  void resolveWorktreeRemovalPreflight(sessionId, deviceLinkDeviceId);
}

export function resolveWorktreeRemovalPreflight(
  sessionId: string,
  deviceLinkDeviceId?: string | null,
): Promise<WorktreeRemovalPreflight> {
  const now = Date.now();
  const cacheKey = JSON.stringify([deviceLinkDeviceId ?? null, sessionId]);
  const cached = preflightCache.get(cacheKey);
  if (cached && cached.result && isDirtyWorktree(cached.result) && now - cached.at < DIRTY_PREFLIGHT_TTL_MS) {
    return cached.promise;
  }
  const promise = queryWorktreeRemovalPreflight(sessionId, deviceLinkDeviceId);
  const entry: PreflightEntry = { at: now, promise };
  preflightCache.set(cacheKey, entry);
  void promise.then((result) => {
    if (preflightCache.get(cacheKey) === entry) entry.result = result;
  });
  for (const [id, item] of preflightCache) {
    if (now - item.at >= DIRTY_PREFLIGHT_TTL_MS) preflightCache.delete(id);
  }
  return promise;
}

export function resetDirtyWorktreePreflightCache(): void {
  preflightCache.clear();
}

export interface WorktreeRemovalTarget {
  id: string;
  deviceLinkDeviceId?: string | null;
}

export interface WorktreeRemovalSummary {
  dirtyCount: number;
  gitOperationCount: number;
  unverifiedCount: number;
}

export async function summarizeWorktreesForRemoval(
  targets: readonly WorktreeRemovalTarget[],
  action: 'archive' | 'delete',
): Promise<WorktreeRemovalSummary> {
  const results = await Promise.all(
    targets.map((target) =>
      queryWorktreeRemovalPreflight(target.id, target.deviceLinkDeviceId),
    ),
  );
  let dirtyCount = 0;
  let gitOperationCount = 0;
  let unverifiedCount = 0;
  for (const preflight of results) {
    if (isGitOperationWorktree(preflight) || isUnmergedWorktree(preflight)) {
      gitOperationCount += 1;
    } else if (isDirtyWorktree(preflight)) {
      dirtyCount += 1;
    } else if (action === 'archive' ? !archivesWithoutWorktreeNotice(preflight) : isUnverifiedWorktree(preflight)) {
      unverifiedCount += 1;
    }
  }
  return { dirtyCount, gitOperationCount, unverifiedCount };
}

export async function countDirtyWorktreesForRemoval(
  targets: readonly WorktreeRemovalTarget[],
): Promise<number> {
  const { dirtyCount, gitOperationCount } = await summarizeWorktreesForRemoval(targets, 'delete');
  return dirtyCount + gitOperationCount;
}
