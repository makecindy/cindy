import { managedWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import { isDurableCreationDraft, type DurableOutboxRecord } from './durableOutbox';

export function cancelledCreationDraft(
  record: DurableOutboxRecord,
  fallbackWorkingDir = '',
): DurableOutboxRecord & { creation: NonNullable<DurableOutboxRecord['creation']> } {
  if (!record.creation || record.prepared || record.enqueueStarted || record.sendAtMs !== undefined) {
    throw new Error('OUTBOX_CREATION_OWNERSHIP_UNRESOLVED');
  }
  const {
    needsHostCreation: _needsHostCreation,
    hostCreateStarted: _hostCreateStarted,
    failureKind: _failureKind,
    worktree,
    ...creation
  } = record.creation;
  // Pre-field records used Cindy's managed worktree layout. Never restore its deleted directory.
  const originalWorkingDir = creation.originalWorkingDir
    ?? worktree?.workingDir
    ?? managedWorktreeBaseRepo(creation.draft.workingDir ?? '')
    ?? fallbackWorkingDir;
  let clearedWorktree: typeof worktree;
  if (worktree) {
    const { createdPath: _createdPath, ...restWorktree } = worktree;
    clearedWorktree = { ...restWorktree, createStarted: false };
  }
  return {
    ...record, suspended: true, state: 'failed',
    creation: {
      ...creation, cancelled: true, originalWorkingDir,
      draft: { ...creation.draft, workingDir: originalWorkingDir },
      ...(clearedWorktree ? { worktree: clearedWorktree } : {}),
    },
  };
}

export function deletedSessionCreationDraft(record: DurableOutboxRecord) {
  const { state, suspended, creation } = cancelledCreationDraft(record, record.creation?.draft.workingDir);
  return { state, suspended, creation: { ...creation, editReady: true as const } };
}

export function retryCreationPatch(
  record: DurableOutboxRecord,
  creation = record.creation,
): Partial<DurableOutboxRecord> | null {
  if (!creation || isDurableCreationDraft(record)) return null;
  return {
    state: 'queued', suspended: false, error: undefined,
    creation: { ...creation, needsHostCreation: true, failureKind: undefined, editReady: undefined },
  };
}

/** Preserve the one durable key and attachment directory; only the remote identity rotates. */
export function outboxCreationRetryIdentity(record: DurableOutboxRecord, newSessionId: () => string) {
  return {
    sessionId: record.creation?.cancelled ? newSessionId() : record.item.sessionId,
    storageSessionId: record.storageSessionId ?? record.item.sessionId,
  };
}
