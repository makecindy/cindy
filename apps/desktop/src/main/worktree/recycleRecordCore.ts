import type { WorktreeRecycleRecord } from './recycleJournal.js';
import type { WorktreeMeta } from './types.js';

export function worktreeGeneration(meta: WorktreeMeta): string {
  return meta.generation ?? `${meta.sessionId}:${meta.createdAt}`;
}

export function isPendingReservationRecycle(
  record: WorktreeRecycleRecord | null,
  meta: WorktreeMeta,
): record is WorktreeRecycleRecord {
  return record?.phase === 'pending' && !record.snapshot && !record.archive && !record.discardRecovery && !record.discardUnmerged
    && record.retryPolicy?.state !== 'kept' && record.reason !== 'user-kept' && record.reason !== 'keep-sentinel'
    && !!meta.generation && record.generation === meta.generation && record.meta.generation === meta.generation
    && record.meta.sessionId === meta.sessionId && record.meta.path === meta.path && record.meta.baseRepo === meta.baseRepo
    && record.meta.ownerStamp?.dataOwnerId === meta.ownerStamp?.dataOwnerId
    && !!meta.pendingCommit && record.meta.pendingCommit === meta.pendingCommit;
}

export class InvalidRecycleRecordError extends Error {
  constructor(readonly phase?: string) {
    super('invalid worktree recycle record');
    this.name = 'InvalidRecycleRecordError';
  }
}

export function hasRecordedRecovery(record: WorktreeRecycleRecord | null | undefined): record is WorktreeRecycleRecord {
  return Boolean(record?.snapshot && (record.archive || record.snapshot.untracked));
}

export function isPendingExplicitHibernationRecord(
  record: WorktreeRecycleRecord | null | undefined,
  sessionId: string,
): record is WorktreeRecycleRecord {
  if (!record || record.meta.sessionId !== sessionId) return false;
  if (record.losslessVerify?.preserveBranch !== true) return false;
  if (record.phase !== 'removed' && record.phase !== 'removing' && record.phase !== 'restoring') return false;
  return hasRecordedRecovery(record);
}
