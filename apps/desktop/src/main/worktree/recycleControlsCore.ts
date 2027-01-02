import { lstatSync } from 'node:fs';
import type { WorktreeMeta } from './types';
import { formatDirectoryIdentity, isSameDirectoryIdentity } from './resourceSafety';
import { inspectWorktreeSubmodules } from './submoduleRelease';
import { isIpcError } from '../../shared/ipc-errors';
import { createLogger } from '../logger';
import { isSubmoduleDiscardReason, type WorktreeRecycleAction, type WorktreeRecycleStatus } from '../../shared/worktreeRecycle';
import { listRecycleRecords, readRecycleRecord, recycleJournalRoot, writeRecycleRecord, worktreeGeneration } from './recycleJournal';
import type { WorktreeRecycleRecord } from './recycleJournal';
import { loadWorktreeReferenceDiagnostics } from './liveSessionRefs';
import { isReferenceWaitReason, recyclePolicy } from './recyclePolicy';
import { withWorktreeResourceLock, physicalWorktreeKey } from './resourceLock';
import { notifyWorktreeRecycleOpportunity } from './recycleEvents';
import * as store from './worktreeStore';
import { throwIpcError } from '../utils/ipcValidate';

function visibleReason(reason?: string): WorktreeRecycleStatus['reason'] {
  if (!reason) return 'pending';
  if (reason.startsWith('referenced')) return 'in-use';
  if (reason.includes('changed')) return 'changed';
  if (reason === 'keep-sentinel' || reason === 'user-kept') return 'kept';
  if (reason === 'archive-integrity') return 'integrity';
  if (reason === 'unmerged-conflict') return 'conflict';
  if (reason === 'submodule-unsupported') return 'submodule';
  if (reason === 'submodule-dirty' || reason === 'submodule-unpushed') return reason;
  if (reason === 'git-metadata-missing') return 'missing';
  if (reason === 'git-locked') return 'locked';
  if (['ENOSPC', 'EACCES', 'EPERM'].includes(reason)) return 'storage';
  if (['directory-replaced', 'legacy-identity-unprovable', 'unmanaged-path', 'redirected-worktree-parent', 'legacy-quarantine-needs-review'].includes(reason)) return 'identity';
  return 'failed';
}

async function listWorktreeRecycleStatusInner(isWorktreeRecycleRetrySuspended: (record: WorktreeRecycleRecord) => boolean, assertCurrent?: () => void, registry?: readonly WorktreeMeta[]): Promise<WorktreeRecycleStatus[]> {
  const listed = await listRecycleRecords();
  assertCurrent?.();
  const registrations = registry && new Map(registry.map(meta => [meta.sessionId, meta]));
  const records = listed.filter((record) => {
    if (['removed', 'restoring', 'restored'].includes(record.phase) || record.meta.ephemeral) return false;
    const current = registrations ? registrations.get(record.meta.sessionId) : store.get(record.meta.sessionId);
    return !current || worktreeGeneration(current) === record.generation;
  });
  const diagnostics = records.some((record) => isReferenceWaitReason(record.reason))
    ? await loadWorktreeReferenceDiagnostics(registry) : null;
  assertCurrent?.();
  const statuses: WorktreeRecycleStatus[] = [];
  for (const record of records) {
    let reason: WorktreeRecycleStatus['reason'];
    if (isReferenceWaitReason(record.reason) && diagnostics?.hasPiReferences) {
      const inspection = await diagnostics.inspect(record.meta, true);
      assertCurrent?.();
      reason = inspection.retentionReason ?? 'in-use';
    } else {
      reason = isWorktreeRecycleRetrySuspended(record) && !record.reason ? 'failed' : visibleReason(record.reason);
    }
    const policy = recyclePolicy(record);
    statuses.push({
      id: record.id, generation: record.generation, name: record.meta.name, path: record.meta.path,
      state: policy.state === 'retrying' && isWorktreeRecycleRetrySuspended(record) ? 'paused' : policy.state,
      failures: policy.failures, reason,
    });
  }
  return statuses;
}

interface RecycleControlScope {
  readRegistry(): readonly WorktreeMeta[];
  assertDeliveryCurrent(): void;
  prepareRetry(record: WorktreeRecycleRecord, registry: readonly WorktreeMeta[]): Promise<void>;
}

async function controlWorktreeRecycleInner(value: unknown, assertCurrent?: () => void, scope?: RecycleControlScope): Promise<void> {
  const input = value as Partial<WorktreeRecycleAction> | null;
  if (!input || typeof input.id !== 'string' || !/^[a-f0-9]{64}$/.test(input.id)
    || typeof input.generation !== 'string' || !input.generation
    || !['retry', 'keep', 'discard'].includes(input.action ?? '')) throwIpcError('INVALID_PARAMS', 'Invalid or stale worktree recycle request');
  const journalRoot = scope && recycleJournalRoot();
  const journal = journalRoot ? lstatSync(journalRoot, { bigint: true, throwIfNoEntry: false }) : undefined;
  const candidate = (await listRecycleRecords()).find((record) => record.id === input!.id);
  if (!candidate) throwIpcError('NOT_FOUND', 'Worktree recycle request not found');
  const key = await physicalWorktreeKey(candidate.meta.path);
  let expectedDirectoryIdentity: string | undefined;
  if (assertCurrent && candidate.directoryIdentity) {
    assertCurrent();
    const initialStat = lstatSync(candidate.meta.path, { bigint: true, throwIfNoEntry: false });
    if (!initialStat?.isDirectory()) throwIpcError('PRECONDITION_FAILED', 'Worktree directory changed');
    const liveIdentity = formatDirectoryIdentity(initialStat);
    if (liveIdentity !== candidate.directoryIdentity) {
      if (process.platform === 'win32' || !(await isSameDirectoryIdentity(candidate.directoryIdentity, liveIdentity, candidate.meta.baseRepo))) {
        throwIpcError('PRECONDITION_FAILED', 'Worktree directory changed');
      }
    }
    expectedDirectoryIdentity = liveIdentity;
  }
  const check = () => {
    assertCurrent?.();
    if (journalRoot) {
      const now = lstatSync(journalRoot, { bigint: true, throwIfNoEntry: false });
      if (!journal?.isDirectory() || !now?.isDirectory() || journal.dev !== now.dev || journal.ino !== now.ino)
        throwIpcError('PRECONDITION_FAILED', 'Recycle journal directory changed');
    }
    if (expectedDirectoryIdentity) {
      const stat = lstatSync(candidate.meta.path, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isDirectory() || formatDirectoryIdentity(stat) !== expectedDirectoryIdentity)
        throwIpcError('PRECONDITION_FAILED', 'Worktree directory changed');
    }
  };
  await withWorktreeResourceLock(candidate.meta.path, async () => {
    check();
    const record = await readRecycleRecord(candidate.meta.path);
    check();
    const registry = scope?.readRegistry();
    const current = record && (registry ? registry.find(meta => meta.sessionId === record.meta.sessionId) : store.get(record.meta.sessionId));
    if (!record || (assertCurrent && record.directoryIdentity !== candidate.directoryIdentity) || record.id !== input!.id || record.generation !== input!.generation
      || (current && worktreeGeneration(current) !== record.generation)
      || ['removed', 'restoring', 'restored'].includes(record.phase)) throwIpcError('INVALID_PARAMS', 'Invalid or stale worktree recycle request');
    const discard = input.action === 'discard';
    if (discard && (recyclePolicy(record).state !== 'paused' || !isSubmoduleDiscardReason(visibleReason(record.reason))))
      throwIpcError('INVALID_PARAMS', 'Invalid or stale worktree recycle request');
    if (scope && registry && input.action !== 'keep') {
      await scope.prepareRetry(record, registry);
      check();
    }
    delete record.discardSubmodules;
    if (discard) {
      const inspected = await inspectWorktreeSubmodules(record.meta.path);
      check();
      if (inspected.blocker === 'WORKTREE_SUBMODULE_UNSUPPORTED') throwIpcError('INVALID_PARAMS', 'Invalid or stale worktree recycle request');
      record.discardSubmodules = inspected.evidence;
    }
    if (expectedDirectoryIdentity && record.directoryIdentity !== expectedDirectoryIdentity) {
      record.directoryIdentity = expectedDirectoryIdentity;
    }
    record.retryPolicy = { state: input!.action === 'keep' ? 'kept' : 'retrying', failures: 0, failedWorkMs: 0 };
    record.reason = input!.action === 'keep' ? 'user-kept' : undefined;
    record.attempts = 0;
    record.nextAttemptAt = 0;
    assertCurrent?.();
    await writeRecycleRecord(record, undefined, assertCurrent && check, scope?.assertDeliveryCurrent);
  }, undefined, assertCurrent && check);
  scope?.assertDeliveryCurrent();
  if (input!.action !== 'keep') notifyWorktreeRecycleOpportunity(key);
}

const log = createLogger('worktree-recycle-controls');
async function ipcAction<T>(assertCurrent: (() => void) | undefined, action: (checkCurrent: (() => void) | undefined) => Promise<T>): Promise<T> {
  try { return await action(assertCurrent); }
  catch (error) {
    if (isIpcError(error)) throw error;
    assertCurrent?.();
    log.warn('worktree recycle control failed', { code: (error as NodeJS.ErrnoException)?.code ?? 'unavailable' });
    throwIpcError('INTERNAL', 'Worktree recycle control is unavailable');
  }
}
export function listWorktreeRecycleStatus(isSuspended: (record: WorktreeRecycleRecord) => boolean, assertCurrent?: () => void, registry?: readonly WorktreeMeta[]): Promise<WorktreeRecycleStatus[]> {
  return ipcAction(assertCurrent, checkCurrent => listWorktreeRecycleStatusInner(isSuspended, checkCurrent, registry));
}
export function controlWorktreeRecycle(value: unknown, assertCurrent?: () => void, scope?: RecycleControlScope): Promise<void> {
  return ipcAction(assertCurrent, checkCurrent => controlWorktreeRecycleInner(value, checkCurrent, scope));
}
