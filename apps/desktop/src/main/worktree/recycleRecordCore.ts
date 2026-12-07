import type { WorktreeRecycleRecord } from './recycleJournal.js';
import type { WorktreeMeta } from './types.js';

export function worktreeGeneration(meta: WorktreeMeta): string {
  return meta.generation ?? `${meta.sessionId}:${meta.createdAt}`;
}

/**
 * An existing journal could not be parsed or validated. The phase, when available,
 * is unvalidated and must not be used to authorize a journal mutation.
 */
export class InvalidRecycleRecordError extends Error {
  constructor(readonly phase?: string) {
    super('invalid worktree recycle record');
    this.name = 'InvalidRecycleRecordError';
  }
}

/** Recovery evidence is complete: older snapshots without untracked files also need their archive. */
export function hasRecordedRecovery(record: WorktreeRecycleRecord | null | undefined): record is WorktreeRecycleRecord {
  return Boolean(record?.snapshot && (record.archive || record.snapshot.untracked));
}
