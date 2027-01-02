import { scheduleUnrefTimeout } from '../utils/scheduleDeadline';
import { throwIpcError } from '../utils/ipcValidate';
import { randomUUID } from 'node:crypto';
import { buildMultiboxGitEnv, buildMultiboxRemoveArgs, probeMultiboxVersion, shouldUseMultibox } from './multibox';
import { readDirectoryIdentity, residualFilesCovered, residualFilesCoveredForUnmergedDiscard, type ResidualArchiveVerifier } from './residualRecovery';
import { removeDirectoryWithBoundedRetries } from './removeDirectory';
import { isManagedWorktreePath } from './safety';
import { isManagedWorktreeBranchForName } from '../../shared/managedWorktreeBranches';
import type { WorktreeMeta } from './types';
import { withWorktreeRecycleSlot } from './recycleQueue';
import { isReservationReleased } from './checkoutReservationCore';
import { isPendingReservationRecycle } from './recycleRecordCore';
import { deferRecycle, recycleFailureReason, isReferenceWaitReason, MAX_RECYCLE_FAILURES, recyclePolicy } from './recyclePolicy';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { getDbClient } from '../localDb/client/current';
import { createLogger } from '../logger';
import {
  listPresentRecoveryArchives, listRecycleRecords, listRecycleRecordsWithHistory,
  pruneUnreferencedRecoveryArchives, readRecycleRecord, readRecycleRecordById,
  removeObsoleteRecoveryArchive, watchRecycleJournal, worktreeGeneration, writeRecycleRecord,
  newRecycleRecord, type WorktreeRecycleRecord,
} from './recycleJournal';
import {
  captureUnmergedDiscardBaseline, captureWorktreeContent, discardableWorktreePaths,
  unmergedDiscardBaselineMatches, worktreeContentMatches, WorktreeUnmergedIndexError,
  listSnapshotRefs, releaseSnapshotRef, SNAPSHOT_REF_PREFIX,
} from './contentSnapshot';
import { isEmptiedWorktree } from './emptiedWorktree';
import { isExistingDirectory } from './existingDirectory';
import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { runWithLowPriorityGit } from './gitPriority';
import type { LocalWorktreeReference } from '../localDb/worker/worktreeReferences';
import { hasLiveSessionReference, loadLiveSessionPathKeys, loadWorktreeReferenceDiagnostics, pathKey } from './liveSessionRefs';
import * as store from './worktreeStore';
import { physicalWorktreeKey, withWorktreeResourceLock, withWorktreeResourceLocks } from './resourceLock';
import {
  assertManagedResourcePath, assertWorktreeGitIdentity, isUnprovableLegacyDirectoryIdentity, WorktreeGitLockError,
  detectWorktreeGitLock, formatDirectoryIdentity, gitMetadataStatus, isSameDirectoryIdentity,
} from './resourceSafety';
import { assertSubmodulesReleasable } from './submoduleRelease';
import { subscribeWorktreeRecycleEvents } from './recycleEvents';
import { reapAbandonedWorktreeRuntimeLeases, retryPendingWorktreeRuntimeLeaseReleases } from './runtimeLeases';

const log = createLogger('worktreeRecycleMaintenance');
const MAX_ATTEMPTS = 8;
const EVENT_COALESCE_MS = 100;
export const WORKTREE_RECYCLE_STARTUP_DELAY_MS = 60_000;
const SNAPSHOT_CLEANUP_BUDGET_MS = 5_000;
const SNAPSHOT_GIT_TIMEOUT_MS = 1_000;
const MIGRATION_PROBE_GIT_TIMEOUT_MS = 5_000;
const ARCHIVE_CLEANUP_BATCH_SIZE = 16;
const retryDelay = (attempt: number): number => Math.min(30 * 60_000, 5_000 * 2 ** Math.min(attempt, 9));

export interface WorktreeMaintenanceOptions {
  isReady(): boolean;
  onReady?(): Promise<void>;
  recycleCurrentSession(sessionId: string, status: string): Promise<void>;
  onAttemptComplete?(): Promise<void>;
  onWorktreeChanged?(sessionId: string): void;
}

const unsafeResourceReasons = new Set([
  'legacy-quarantine-needs-review', 'legacy-identity-unprovable', 'directory-replaced', 'unmanaged-path', 'redirected-worktree-parent',
  'unmerged-conflict', 'submodule-unsupported', 'submodule-dirty', 'submodule-unpushed', 'git-locked',
]);

function candidateForDeviceIdDriftRetry(record: WorktreeRecycleRecord): boolean {
  return !record.deviceIdDriftRetry
    && ['pending', 'snapshotted', 'removing'].includes(record.phase)
    && recyclePolicy(record).state === 'paused'
    && record.reason === 'directory-replaced'
    && typeof record.directoryIdentity === 'string';
}

function candidateForSparseOrSubmoduleRetry(record: WorktreeRecycleRecord): boolean {
  return !record.sparseOrSubmoduleRetry
    && record.phase === 'pending'
    && !record.snapshot
    && recyclePolicy(record).state === 'paused'
    && record.reason === 'recycle-failed';
}

function candidateForSubmoduleReleaseRetry(record: WorktreeRecycleRecord): boolean {
  return !record.submoduleReleaseRetry
    && ['pending', 'snapshotted', 'removing'].includes(record.phase)
    && recyclePolicy(record).state === 'paused'
    && record.reason === 'submodule-unsupported';
}

function grantsAsarRemovalRetry(record: WorktreeRecycleRecord): boolean {
  return !record.asarRmRetry
    && record.phase === 'removing'
    && recyclePolicy(record).state === 'paused'
    && record.reason === 'ENOTEMPTY';
}

function candidateForConflictSnapshotRetry(record: WorktreeRecycleRecord): boolean {
  return !record.conflictSnapshotRetry
    && record.phase === 'pending'
    && !record.snapshot
    && recyclePolicy(record).state === 'paused'
    && record.reason === 'unmerged-conflict';
}

function hasGenericRecycleFailure(record: WorktreeRecycleRecord): boolean {
  return record.reason === 'ENOENT' || record.reason === 'recycle-failed';
}

function candidateForMissingGitMaintenance(record: WorktreeRecycleRecord): boolean {
  return (!record.emptiedTreeRetry || hasGenericRecycleFailure(record))
    && (record.phase === 'pending' || record.phase === 'snapshotted')
    && recyclePolicy(record).state === 'paused'
    && record.reason !== undefined && !unsafeResourceReasons.has(record.reason)
    && typeof record.directoryIdentity === 'string';
}

function candidateForGitLockRelabel(record: WorktreeRecycleRecord): boolean {
  return record.reason === 'recycle-failed'
    && ['pending', 'snapshotted', 'removing'].includes(record.phase)
    && recyclePolicy(record).state === 'paused'
    && typeof record.directoryIdentity === 'string';
}

async function isSparseOrSubmoduleWorktree(meta: WorktreeMeta): Promise<boolean> {
  const worktreePath = meta.path;
  try {
    const stat = await fs.lstat(worktreePath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (await gitMetadataStatus(worktreePath, { baseRepo: meta.baseRepo, linkOnly: true }) !== 'present') return false;
  } catch {
    return false;
  }
  const gitOpts = { timeoutMs: MIGRATION_PROBE_GIT_TIMEOUT_MS };
  try {
    const { stdout } = await gitExec(['config', '--bool', '--get', 'core.sparseCheckout'], worktreePath, gitOpts);
    if (stdout.trim() === 'true') return true;
  } catch { }
  try {
    const { stdout } = await gitExec(['ls-files', '--stage', '-z'], worktreePath, {
      ...gitOpts,
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    });
    if (stdout.split('\0').some((entry) => entry.startsWith('160000 '))) return true;
  } catch { }
  try {
    const { stdout } = await gitExec(['rev-parse', '--path-format=absolute', '--git-dir'], worktreePath, gitOpts);
    const gitDir = stdout.trim();
    if (gitDir) {
      await fs.lstat(path.join(gitDir, 'modules'));
      return true;
    }
  } catch { }
  return false;
}

function grantsLegacyArchiveRetry(record: WorktreeRecycleRecord): boolean {
  return !record.legacyArchiveRetry && !record.snapshot?.untracked
    && ['pending', 'snapshotted', 'removing'].includes(record.phase)
    && recyclePolicy(record).state === 'paused' && record.reason !== undefined && !unsafeResourceReasons.has(record.reason);
}

function grantsLargeListingRetry(record: WorktreeRecycleRecord): boolean {
  return !record.largeListingRetry && record.phase === 'pending' && !record.snapshot
    && recyclePolicy(record).state === 'paused'
    && (record.reason === 'recycle-failed' || record.reason === 'git-output-too-large');
}

function grantsRetry(record: WorktreeRecycleRecord): boolean {
  return grantsLegacyArchiveRetry(record) || grantsLargeListingRetry(record);
}

export class WorktreeRecycleMaintenance {
  private cancelTimer: (() => void) | null = null;
  private timerAt = Infinity;
  private running: Promise<void> | null = null;
  private dirty = false;
  private stopped = false;
  private stopWatching: (() => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private watchFailures = 0;
  private watchRetryAt = 0;
  private scanFailures = 0;
  private initialPass = true;
  private startAt: number | null = null;
  private readonly wakeIds = new Set<string>();
  private readonly attempts = new Map<string, { count: number; checks: number; notBefore: number }>();

  constructor(public options: WorktreeMaintenanceOptions, private readonly platform: {
    recycleManagedWorktree(meta: WorktreeMeta, options: ManagedRecycleOptions): Promise<boolean>;
    physicalFs: typeof fs;
  }) {}

  start(delayMs = 0): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.startAt ??= Date.now() + delayMs;
    this.unsubscribe ??= subscribeWorktreeRecycleEvents((event) => {
      if (event.opportunity) this.wakeIds.add(event.resourceId);
      this.changed();
    });
    return this.run();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.stopWatching?.();
    this.stopWatching = null;
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.timerAt = Infinity;
  }

  private schedule(at: number): void {
    if (this.stopped || !Number.isFinite(at) || (this.cancelTimer && this.timerAt <= at)) return;
    this.clearTimer();
    this.timerAt = at;
    this.cancelTimer = scheduleUnrefTimeout(() => { this.clearTimer(); void this.run(); }, Math.max(1, at - Date.now()));
  }

  private changed(): void {
    if (this.stopped) return;
    if (this.running) this.dirty = true;
    else this.schedule(Date.now() + EVENT_COALESCE_MS);
  }

  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.startAt !== null && Date.now() < this.startAt) {
      this.schedule(this.startAt);
      return Promise.resolve();
    }
    if (this.running) { this.dirty = true; return this.running; }
    this.clearTimer();
    this.dirty = false;
    this.running = runWithLowPriorityGit(() => this.runPass()).catch((error) => {
      log.warn('worktree retry postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
      if (++this.scanFailures <= MAX_ATTEMPTS) this.schedule(Date.now() + retryDelay(this.scanFailures));
    }).finally(() => {
      this.running = null;
      if (this.dirty) this.schedule(Date.now() + EVENT_COALESCE_MS);
    });
    return this.running;
  }

  private async ensureWatcher(): Promise<void> {
    if (this.stopWatching || this.watchFailures >= MAX_ATTEMPTS || this.watchRetryAt > Date.now()) return;
    let close: (() => void) | null = null;
    let closed = false;
    let watcherFailed = false;
    const closeWatcher = () => {
      if (closed || !close) return;
      closed = true;
      close();
    };
    const failed = (error: unknown) => {
      if (watcherFailed) return;
      watcherFailed = true;
      closeWatcher();
      this.stopWatching = null;
      log.warn('worktree journal watch postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
      this.watchRetryAt = Date.now() + retryDelay(++this.watchFailures);
      if (this.watchFailures < MAX_ATTEMPTS) this.schedule(this.watchRetryAt);
    };
    try {
      close = await watchRecycleJournal(() => this.changed(), failed);
      if (this.stopped || watcherFailed) closeWatcher();
      else { this.stopWatching = closeWatcher; this.watchFailures = 0; this.watchRetryAt = 0; }
    } catch (error) { failed(error); }
  }

  private key(record: WorktreeRecycleRecord): string { return `${record.id}:${record.generation}`; }

  private eligible(record: WorktreeRecycleRecord, opportunity = false): boolean {
    const state = recyclePolicy(record).state;
    if (state === 'paused' || state === 'kept' || (state === 'waiting' && !opportunity)) return false;
    if (record.phase === 'restored' || record.phase === 'restoring' || record.meta.ephemeral) return false;
    const current = store.get(record.meta.sessionId);
    if (record.phase === 'removed' && !current) return false;
    return !current || worktreeGeneration(current) === record.generation;
  }

  isRetrySuspended(record: WorktreeRecycleRecord): boolean {
    return (this.attempts.get(this.key(record))?.count ?? 0) >= MAX_RECYCLE_FAILURES;
  }

  private chargeAttempt(record: WorktreeRecycleRecord): void {
    const previous = this.attempts.get(this.key(record));
    this.attempts.set(this.key(record), {
      count: (previous?.count ?? 0) + 1,
      checks: previous?.checks ?? 1,
      notBefore: previous?.notBefore ?? Date.now() + retryDelay(1),
    });
  }

  private deadline(record: WorktreeRecycleRecord): number {
    if (this.isRetrySuspended(record)) return Infinity;
    return Math.max(record.nextAttemptAt, this.attempts.get(this.key(record))?.notBefore ?? 0);
  }

  private async retireRecoveryArchives(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    let granted = false;
    try {
      const pruned = await pruneUnreferencedRecoveryArchives();
      if (pruned > 0) log.info('removed unreferenced worktree recovery archives', { count: pruned });
      for (const candidate of records) {
        if (!grantsRetry(candidate)) continue;
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !grantsRetry(record)) return;
          record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
          record.reason = undefined;
          record.attempts = 0;
          record.nextAttemptAt = 0;
          record.legacyArchiveRetry = true;
          record.largeListingRetry = true;
          await writeRecycleRecord(record);
          granted = true;
        });
      }
    } catch (error) {
      log.warn('worktree recovery archive retirement postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
    }
    return granted;
  }

  private async unpauseDeviceIdDriftRecords(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    let granted = false;
    for (const candidate of records) {
      if (!candidateForDeviceIdDriftRetry(candidate)) continue;
      try {
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !candidateForDeviceIdDriftRetry(record)) return;
          let stat;
          try { stat = await fs.lstat(record.meta.path, { bigint: true }); } catch { return; }
          if (!stat.isDirectory() || stat.isSymbolicLink()) return;
          const currentIdentity = formatDirectoryIdentity(stat);
          if (!(await isSameDirectoryIdentity(record.directoryIdentity!, currentIdentity, record.meta.baseRepo))) {
            return;
          }
          record.directoryIdentity = currentIdentity;
          record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
          record.reason = undefined;
          record.attempts = 0;
          record.nextAttemptAt = 0;
          record.deviceIdDriftRetry = true;
          await writeRecycleRecord(record);
          granted = true;
        });
      } catch (error) {
        log.warn('worktree device-id drift recovery postponed', {
          resourceId: candidate.id,
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    return granted;
  }

  private async unpauseSparseOrSubmoduleRecords(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    let granted = false;
    for (const candidate of records) {
      if (!candidateForSparseOrSubmoduleRetry(candidate)) continue;
      try {
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !candidateForSparseOrSubmoduleRetry(record)) return;
          if (!(await isSparseOrSubmoduleWorktree(record.meta))) return;
          record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
          record.reason = undefined;
          record.attempts = 0;
          record.nextAttemptAt = 0;
          record.sparseOrSubmoduleRetry = true;
          await writeRecycleRecord(record);
          granted = true;
        });
      } catch (error) {
        log.warn('worktree sparse/submodule recovery postponed', {
          resourceId: candidate.id,
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    return granted;
  }

  private async grantRetryOnce(
    records: readonly WorktreeRecycleRecord[],
    grants: (record: WorktreeRecycleRecord) => boolean,
    marker: 'asarRmRetry' | 'submoduleReleaseRetry',
    postponedMessage: string,
  ): Promise<boolean> {
    let granted = false;
    for (const candidate of records) {
      if (!grants(candidate)) continue;
      try {
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !grants(record)) return;
          record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
          record.reason = undefined;
          record.attempts = 0;
          record.nextAttemptAt = 0;
          record[marker] = true;
          await writeRecycleRecord(record);
          granted = true;
        });
      } catch (error) {
        log.warn(postponedMessage, {
          resourceId: candidate.id,
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    return granted;
  }

  private async unpauseConflictSnapshotRecords(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    let granted = false;
    for (const candidate of records) {
      if (!candidateForConflictSnapshotRetry(candidate)) continue;
      try {
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !candidateForConflictSnapshotRetry(record)) return;
          record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
          record.reason = undefined;
          record.attempts = 0;
          record.nextAttemptAt = 0;
          record.conflictSnapshotRetry = true;
          await writeRecycleRecord(record);
          granted = true;
        });
      } catch (error) {
        log.warn('worktree conflict-snapshot recovery postponed', {
          resourceId: candidate.id,
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    return granted;
  }

  private async reconcileMissingGitPauses(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    let changed = false;
    for (const candidate of records) {
      if (!candidateForMissingGitMaintenance(candidate)) continue;
      try {
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !candidateForMissingGitMaintenance(record)) return;
          let stat;
          try { stat = await fs.lstat(record.meta.path, { bigint: true }); } catch { return; }
          if (!stat.isDirectory() || stat.isSymbolicLink()
            || !(await isSameDirectoryIdentity(record.directoryIdentity!, formatDirectoryIdentity(stat), record.meta.baseRepo))) return;
          if (!record.emptiedTreeRetry && await isEmptiedWorktree(record.meta.path, this.platform.physicalFs)) {
            record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
            record.reason = undefined;
            record.attempts = 0;
            record.nextAttemptAt = 0;
            record.emptiedTreeRetry = true;
          } else if (hasGenericRecycleFailure(record) &&
            await gitMetadataStatus(record.meta.path, { baseRepo: record.meta.baseRepo }) === 'missing') {
            record.reason = 'git-metadata-missing';
          } else return;
          await writeRecycleRecord(record);
          changed = true;
        });
      } catch (error) {
        log.warn('worktree emptied-directory recovery postponed', {
          resourceId: candidate.id,
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    return changed;
  }

  private async reconcileGitLockPauses(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    const changedSessionIds = new Set<string>();
    for (const candidate of records) {
      if (!candidateForGitLockRelabel(candidate)) continue;
      try {
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !candidateForGitLockRelabel(record)) return;
          let stat;
          try { stat = await fs.lstat(record.meta.path, { bigint: true }); } catch { return; }
          if (!stat.isDirectory() || stat.isSymbolicLink()
            || !(await isSameDirectoryIdentity(record.directoryIdentity!, formatDirectoryIdentity(stat), record.meta.baseRepo))) return;
          const lockName = await detectWorktreeGitLock(record.meta);
          if (!lockName) return;
          record.reason = 'git-locked';
          await writeRecycleRecord(record);
          log.info('reclassified paused worktree recycle as git-locked', {
            resourceId: record.id,
            lockName,
          });
          changedSessionIds.add(record.meta.sessionId);
        });
      } catch (error) {
        log.warn('worktree git-lock reclassification postponed', {
          resourceId: candidate.id,
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    for (const sessionId of changedSessionIds) this.options.onWorktreeChanged?.(sessionId);
    return changedSessionIds.size > 0;
  }

  private async releaseObsoleteSnapshots(): Promise<void> {
    try {
      const db = getDbClient();
      const readRows = db.readLocalWorktreeReferences?.bind(db);
      if (!readRows) return;
      const released = await releaseObsoleteRecoverySnapshots(readRows,
        () => !this.stopped && this.options.isReady() && getDbClient() === db);
      if (released > 0) log.info('released obsolete worktree recovery snapshots', { count: released });
    } catch (error) {
      log.warn('worktree recovery snapshot release postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
    }
  }

  private async runPass(): Promise<void> {
    if (!this.options.isReady()) return;
    await this.options.onReady?.();
    if (this.stopped || !this.options.isReady()) return;
    await this.ensureWatcher();
    if (this.stopped) return;
    let pendingLeaseReleases = 0;
    try { pendingLeaseReleases = await retryPendingWorktreeRuntimeLeaseReleases(); }
    catch (error) { log.warn('worktree runtime lease release retry postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' }); pendingLeaseReleases = 1; }
    if (pendingLeaseReleases > 0) this.schedule(Date.now() + retryDelay(1));
    let records = await listRecycleRecords();
    if (this.initialPass) {
      if (await this.reconcileGitLockPauses(records)) records = await listRecycleRecords();
      if (await this.retireRecoveryArchives(records)) records = await listRecycleRecords();
      if (await this.unpauseDeviceIdDriftRecords(records)) records = await listRecycleRecords();
      if (await this.unpauseSparseOrSubmoduleRecords(records)) records = await listRecycleRecords();
      if (await this.grantRetryOnce(
        records, candidateForSubmoduleReleaseRetry, 'submoduleReleaseRetry', 'worktree submodule release retry postponed',
      )) records = await listRecycleRecords();
      if (await this.grantRetryOnce(
        records, grantsAsarRemovalRetry, 'asarRmRetry', 'worktree physical removal retry postponed',
      )) records = await listRecycleRecords();
      if (await this.unpauseConflictSnapshotRecords(records)) records = await listRecycleRecords();
      if (await this.reconcileMissingGitPauses(records)) records = await listRecycleRecords();
    }
    if (this.initialPass) await this.releaseObsoleteSnapshots();
    if (await this.reconcileReleasedReservations(records)) records = await listRecycleRecords();
    const wakeIds = new Set(this.wakeIds);
    this.wakeIds.clear();
    if (this.initialPass) {
      for (const record of records) if (recyclePolicy(record).state === 'waiting') wakeIds.add(record.id);
      this.initialPass = false;
    }
    for (const record of records) if (wakeIds.has(record.id)) this.attempts.delete(this.key(record));
    const due = records.filter((record) => this.eligible(record, wakeIds.has(record.id))
      && (wakeIds.has(record.id) || this.deadline(record) <= Date.now()));
    if (due.length) {
      for (const record of due) {
        const previous = this.attempts.get(this.key(record));
        const checks = (previous?.checks ?? 0) + 1;
        this.attempts.set(this.key(record), {
          count: previous?.count ?? 0, checks, notBefore: Date.now() + retryDelay(checks),
        });
      }
      await this.retry(due, wakeIds);
    }
    if (this.stopped || !this.options.isReady()) return;
    this.scanFailures = 0;
    const latest = due.length ? await listRecycleRecords() : records;
    for (const record of latest) if (this.eligible(record)) this.schedule(this.deadline(record));
    if (!this.stopWatching && this.watchFailures < MAX_ATTEMPTS) this.schedule(this.watchRetryAt);
  }

  private async retry(records: WorktreeRecycleRecord[], wakeIds: ReadonlySet<string>): Promise<void> {
    const db = getDbClient();
    if (!db.readLocalWorktreeReferences) return;
    let attempted = false;
    try {
      const rows = await db.readLocalWorktreeReferences();
      const rowsByOwner = new Map<string, LocalWorktreeReference[]>();
      let scanned = 0;
      for (const row of rows) {
        let owned = rowsByOwner.get(row.id);
        if (!owned) { owned = []; rowsByOwner.set(row.id, owned); }
        owned.push(row);
        if (++scanned % 128 === 0) await setImmediate();
      }
      for (const record of records) {
        if (this.stopped || !this.options.isReady() || getDbClient() !== db) return;
        let charged = false;
        try {
          const latest = await readRecycleRecord(record.meta.path);
          if (this.stopped || !this.options.isReady() || getDbClient() !== db) return;
          if (!latest || !this.eligible(latest, wakeIds.has(record.id)) || latest.generation !== record.generation
            || latest.phase === 'restored' || latest.phase === 'restoring'
            || (latest.phase === 'removed' && !store.get(latest.meta.sessionId))
            || (!wakeIds.has(record.id) && latest.nextAttemptAt > Date.now())) continue;
          const ownerRows = rowsByOwner.get(record.meta.sessionId) ?? [];
          if (!ownerRows.length || ownerRows.some((row) => row.source === 'bot'
            || (row.status !== 'archived' && row.status !== 'deleted'))) continue;
          const currentRow = ownerRows.find((row) => row.currentDatabase);
          if (currentRow?.status === 'archived' && latest.phase === 'pending' && latest.meta.pendingCommit
            && store.get(latest.meta.sessionId)?.pendingCommit === latest.meta.pendingCommit) {
            this.attempts.set(this.key(latest), { count: 0, checks: 0, notBefore: Infinity });
            continue;
          }
          if (currentRow?.status === 'deleted' && latest.phase === 'pending' && !store.get(latest.meta.sessionId)
            && ownerRows.every(row => row.status === 'deleted') && await this.finishReleasedRecord(latest, db)) {
            attempted = true;
            continue;
          }
          if (currentRow?.status === 'deleted' && latest.phase === 'pending' && latest.meta.pendingCommit
            && !store.get(latest.meta.sessionId)) {
            this.chargeAttempt(record);
            continue;
          }
          this.chargeAttempt(record);
          charged = true;
          attempted = true;
          if (currentRow) {
            await this.options.recycleCurrentSession(record.meta.sessionId, currentRow.status!);
          } else {
            await this.platform.recycleManagedWorktree(record.meta, {
              canRemove: async () => {
                if (this.stopped || !this.options.isReady() || getDbClient() !== db) return false;
                const refs = (await db.readLocalWorktreeReferences!()).filter((row) => row.id === record.meta.sessionId);
                const request = await readRecycleRecord(record.meta.path);
                return request?.generation === record.generation && refs.length > 0
                  && refs.every((row) => row.source !== 'bot' && (row.status === 'archived' || row.status === 'deleted'));
              },
            });
          }
        } catch (error) {
          if (!charged) this.chargeAttempt(record);
          log.warn('worktree request postponed', { resourceId: record.id, code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
        }
      }
    } catch (error) {
      for (const record of records) this.chargeAttempt(record);
      log.warn('worktree references postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
    }
    if (!this.stopped && (attempted || records.some(record => this.isRetrySuspended(record)))) {
      await this.options.onAttemptComplete?.();
    }
  }

  private async reconcileReleasedReservations(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    const candidates = records.filter((record) => record.phase === 'pending'
      && !record.snapshot && !record.archive && !record.discardRecovery && !record.discardUnmerged
      && record.retryPolicy?.state !== 'kept' && record.reason !== 'user-kept' && record.reason !== 'keep-sentinel'
      && (recyclePolicy(record).state === 'paused' || this.isRetrySuspended(record)));
    if (!candidates.length) return false;
    const db = getDbClient();
    if (!db.readLocalWorktreeReferences) return false;
    let changed = false;
    try {
      const rows = await db.readLocalWorktreeReferences();
      const rowsByOwner = new Map<string, LocalWorktreeReference[]>();
      let scanned = 0;
      for (const row of rows) {
        let owned = rowsByOwner.get(row.id);
        if (!owned) { owned = []; rowsByOwner.set(row.id, owned); }
        owned.push(row);
        if (++scanned % 128 === 0) await setImmediate();
      }
      for (const candidate of candidates) {
        if (this.stopped || !this.options.isReady() || getDbClient() !== db) break;
        const ownerRows = rowsByOwner.get(candidate.meta.sessionId) ?? [];
        if (!ownerRows.length || ownerRows.some((row) => row.source === 'bot'
          || (row.status !== 'archived' && row.status !== 'deleted'))) continue;
        const currentRow = ownerRows.find((row) => row.currentDatabase);
        if (currentRow?.status !== 'deleted' || !ownerRows.every((row) => row.status === 'deleted')) continue;
        try {
          if (await this.finishReleasedRecord(candidate, db, true)) changed = true;
        } catch (error) {
          log.warn('worktree released reservation reconciliation postponed', {
            resourceId: candidate.id,
            code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
          });
        }
      }
    } catch (error) {
      log.warn('worktree references postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
    }
    if (changed && !this.stopped) await this.options.onAttemptComplete?.();
    return changed;
  }

  private async finishReleasedRecord(
    candidate: WorktreeRecycleRecord,
    db: ReturnType<typeof getDbClient>,
    allowPaused = false,
  ): Promise<boolean> {
    const { meta } = candidate;
    const check = () => {
      if (this.stopped || !this.options.isReady() || getDbClient() !== db) throw new Error('Worktree maintenance stopped');
    };
    return withWorktreeResourceLock(meta.path, async () => {
      const record = await readRecycleRecord(meta.path);
      if (!record || record.id !== candidate.id || record.generation !== candidate.generation
        || record.phase !== 'pending' || record.snapshot || record.archive || record.discardRecovery || record.discardUnmerged
        || record.retryPolicy?.state === 'kept' || record.reason === 'user-kept' || record.reason === 'keep-sentinel'
        || record.meta.sessionId !== meta.sessionId || record.meta.path !== meta.path || record.meta.baseRepo !== meta.baseRepo
        || record.meta.generation !== meta.generation || record.meta.pendingCommit !== meta.pendingCommit
        || record.generation !== worktreeGeneration(meta)
        || record.meta.ownerStamp?.dataOwnerId !== meta.ownerStamp?.dataOwnerId || record.meta.ephemeral
        || store.get(meta.sessionId) || await hasOtherGeneration(meta)) return false;
      if (meta.pendingCommit) {
        if (!isPendingReservationRecycle(record, meta)
          || (!allowPaused && !this.eligible(record, true)) || !(await isReservationReleased(meta, check))) return false;
      } else {
        try {
          await fs.lstat(meta.path);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          if (await gitMetadataStatus(meta.baseRepo, { baseRepo: meta.baseRepo }) !== 'present') {
            if (allowPaused) return false;
            throw error;
          }
          if (await readDirectoryIdentity(meta.path, this.platform.physicalFs) !== null) return false;
        }
      }
      await writeRecycleRecord({ ...record, phase: 'removed', reason: undefined }, undefined, check);
      return true;
    }, undefined, check);
  }
}

interface ArchiveGenerationGroup {
  id: string;
  generation: string;
  sessionId: string;
  path: string;
  ambiguous: boolean;
  kept: boolean;
  phases: Set<WorktreeRecycleRecord['phase']>;
}

interface IndexedArchiveReferences {
  paths: Set<string>;
  groups: Map<string, ArchiveGenerationGroup>;
}

type ArchiveGroupDisposition = 'keep' | 'obsolete' | 'needs-owner';

type ArchiveEntryDisposition =
  | { kind: 'keep' }
  | { kind: 'obsolete' }
  | { kind: 'needs-owners'; owners: Set<string> };

function isExplicitlyKeptRecord(record: WorktreeRecycleRecord): boolean {
  return record.retryPolicy?.state === 'kept' || record.reason === 'user-kept';
}

function indexArchiveReferences(
  records: readonly WorktreeRecycleRecord[],
  targetArchives: ReadonlySet<string>,
): Map<string, IndexedArchiveReferences> {
  const byArchive = new Map<string, IndexedArchiveReferences>();
  for (const record of records) {
    const archiveFile = record.archive?.file;
    if (!archiveFile || !targetArchives.has(archiveFile)) continue;
    let entry = byArchive.get(archiveFile);
    if (!entry) {
      entry = { paths: new Set(), groups: new Map() };
      byArchive.set(archiveFile, entry);
    }
    entry.paths.add(record.meta.path);
    const groupKey = `${record.id}\0${record.generation}`;
    let group = entry.groups.get(groupKey);
    if (!group) {
      group = {
        id: record.id,
        generation: record.generation,
        sessionId: record.meta.sessionId,
        path: record.meta.path,
        ambiguous: false,
        kept: false,
        phases: new Set(),
      };
      entry.groups.set(groupKey, group);
    } else if (group.sessionId !== record.meta.sessionId || group.path !== record.meta.path) {
      group.ambiguous = true;
    }
    group.kept ||= isExplicitlyKeptRecord(record);
    group.phases.add(record.phase);
  }
  return byArchive;
}

function buildDeletedOwnersMap(rows: readonly LocalWorktreeReference[]): Map<string, boolean> {
  const deletedOwners = new Map<string, boolean>();
  for (const row of rows) {
    const id = row.id;
    deletedOwners.set(
      id,
      (deletedOwners.get(id) ?? true) && row.source !== 'bot' && row.status === 'deleted',
    );
  }
  return deletedOwners;
}

function classifyArchiveGroup(
  group: ArchiveGenerationGroup,
  currentRoot: WorktreeRecycleRecord | null,
): ArchiveGroupDisposition {
  if (group.ambiguous || group.kept || !currentRoot || currentRoot.id !== group.id) {
    return 'keep';
  }
  if (isExplicitlyKeptRecord(currentRoot)) {
    return 'keep';
  }
  for (const phase of group.phases) {
    if (phase !== 'removed' && phase !== 'restored') return 'keep';
  }
  if (currentRoot.generation === group.generation) {
    if (currentRoot.meta.sessionId !== group.sessionId || currentRoot.meta.path !== group.path) {
      return 'keep';
    }
    if (currentRoot.phase === 'restored') return 'obsolete';
    return currentRoot.phase === 'removed' && group.phases.size === 1 && group.phases.has('removed')
      ? 'needs-owner'
      : 'keep';
  }
  return group.phases.size === 1 && group.phases.has('removed') ? 'needs-owner' : 'keep';
}

function classifyArchiveEntry(
  entry: IndexedArchiveReferences,
  rootsById: ReadonlyMap<string, WorktreeRecycleRecord | null>,
): ArchiveEntryDisposition {
  if (entry.groups.size === 0) return { kind: 'keep' };
  const owners = new Set<string>();
  for (const group of entry.groups.values()) {
    const disposition = classifyArchiveGroup(group, rootsById.get(group.id) ?? null);
    if (disposition === 'keep') return { kind: 'keep' };
    if (disposition === 'needs-owner') owners.add(group.sessionId);
  }
  return owners.size === 0 ? { kind: 'obsolete' } : { kind: 'needs-owners', owners };
}

function archiveDispositionSatisfied(
  disposition: ArchiveEntryDisposition,
  deletedOwners: ReadonlyMap<string, boolean>,
): boolean {
  if (disposition.kind === 'keep') return false;
  if (disposition.kind === 'obsolete') return true;
  for (const owner of disposition.owners) {
    if (deletedOwners.get(owner) !== true) return false;
  }
  return true;
}

async function readCurrentRootByGroup(
  groups: Iterable<ArchiveGenerationGroup>,
): Promise<Map<string, WorktreeRecycleRecord | null> | null> {
  const byId = new Map<string, WorktreeRecycleRecord | null>();
  for (const group of groups) {
    if (byId.has(group.id)) continue;
    try {
      byId.set(group.id, await readRecycleRecordById(group.id));
    } catch {
      return null;
    }
  }
  return byId;
}

export async function releaseObsoleteRecoverySnapshots(
  readRows: () => Promise<readonly LocalWorktreeReference[]>,
  canContinue: () => boolean = () => true,
  isDirectory: (dirPath: string) => Promise<boolean> = isExistingDirectory,
): Promise<number> {
  const records = await listRecycleRecordsWithHistory();
  if (!records || !canContinue()) return 0;
  let presentArchives: ReadonlySet<string> = new Set();
  try {
    presentArchives = await listPresentRecoveryArchives();
  } catch {
    presentArchives = new Set();
  }
  if (!canContinue()) return 0;
  const copies = new Map<string, {
    baseRepo: string; commit: string; restored: boolean; removed: boolean; owners: Set<string>;
  }>();
  let scanned = 0;
  for (const record of records) {
    if (++scanned % 128 === 0) {
      await setImmediate();
      if (!canContinue()) return 0;
    }
    for (const [isDiscarded, snapshot] of [
      [false, record.snapshot] as const,
      [true, record.discardedSnapshot] as const,
    ]) {
      if (!snapshot?.ref.startsWith(SNAPSHOT_REF_PREFIX)) continue;
      let copy = copies.get(snapshot.ref);
      if (!copy) {
        copy = { baseRepo: record.meta.baseRepo, commit: snapshot.commit,
          restored: false, removed: true, owners: new Set() };
        copies.set(snapshot.ref, copy);
      }
      copy.restored ||= record.phase === 'restored' || isDiscarded;
      copy.removed &&= record.phase === 'removed';
      copy.owners.add(record.meta.sessionId);
    }
  }
  const archiveRefs = presentArchives.size > 0
    ? indexArchiveReferences(records, presentArchives)
    : new Map<string, IndexedArchiveReferences>();
  const initialRoots = archiveRefs.size > 0
    ? await readCurrentRootByGroup(
        [...archiveRefs.values()].flatMap((entry) => [...entry.groups.values()]),
      )
    : new Map<string, WorktreeRecycleRecord | null>();
  if (!canContinue()) return 0;

  const initialDispositions = new Map<string, ArchiveEntryDisposition>();
  if (initialRoots) {
    for (const [archiveFile, entry] of archiveRefs) {
      if (++scanned % 128 === 0) {
        await setImmediate();
        if (!canContinue()) return 0;
      }
      initialDispositions.set(archiveFile, classifyArchiveEntry(entry, initialRoots));
    }
  }

  let needsOwners = false;
  for (const copy of copies.values()) {
    if (++scanned % 128 === 0) await setImmediate();
    if (!copy.restored && copy.removed) { needsOwners = true; break; }
  }
  if (!needsOwners) {
    for (const disposition of initialDispositions.values()) {
      if (disposition.kind === 'needs-owners') {
        needsOwners = true;
        break;
      }
    }
  }
  if (!canContinue()) return 0;
  const rows = needsOwners ? await readRows() : [];
  const deletedOwners = new Map<string, boolean>();
  for (const row of rows) {
    const id = row.id;
    deletedOwners.set(id, (deletedOwners.get(id) ?? true) && row.source !== 'bot' && row.status === 'deleted');
    if (++scanned % 128 === 0) {
      await setImmediate();
      if (!canContinue()) return 0;
    }
  }
  const candidateArchives: Array<{ archiveFile: string; paths: string[] }> = [];
  for (const [archiveFile, disposition] of initialDispositions) {
    if (++scanned % 128 === 0) {
      await setImmediate();
      if (!canContinue()) return 0;
    }
    const entry = archiveRefs.get(archiveFile);
    if (entry && archiveDispositionSatisfied(disposition, deletedOwners)) {
      candidateArchives.push({ archiveFile, paths: [...entry.paths] });
    }
  }
  const byRepo = new Map<string, Array<{ ref: string; commit: string }>>();
  for (const [ref, copy] of copies) {
    if (++scanned % 128 === 0) {
      await setImmediate();
      if (!canContinue()) return 0;
    }
    let obsolete = copy.restored;
    if (!obsolete && copy.removed) {
      obsolete = true;
      for (const owner of copy.owners) {
        if (++scanned % 128 === 0) await setImmediate();
        if (deletedOwners.get(owner) !== true) { obsolete = false; break; }
      }
    }
    if (!obsolete) continue;
    let candidates = byRepo.get(copy.baseRepo);
    if (!candidates) { candidates = []; byRepo.set(copy.baseRepo, candidates); }
    candidates.push({ ref, commit: copy.commit });
  }
  const deadlineAtMs = performance.now() + SNAPSHOT_CLEANUP_BUDGET_MS;
  const gitOptions = { timeoutMs: SNAPSHOT_GIT_TIMEOUT_MS, deadlineAtMs };
  let released = 0;
  for (let offset = 0; offset < candidateArchives.length; offset += ARCHIVE_CLEANUP_BATCH_SIZE) {
    if (!canContinue() || performance.now() >= deadlineAtMs) return released;
    const batch = candidateArchives.slice(offset, offset + ARCHIVE_CLEANUP_BATCH_SIZE);
    const paths = [...new Set(batch.flatMap((candidate) => candidate.paths))];
    try {
      await withWorktreeResourceLocks(paths, async (isHeld) => {
        if (!canContinue() || performance.now() >= deadlineAtMs) return;
        const latestRecords = await listRecycleRecordsWithHistory();
        if (!latestRecords || !canContinue()) return;
        const reindexed = indexArchiveReferences(latestRecords, new Set(batch.map((candidate) => candidate.archiveFile)));
        const latestRoots = await readCurrentRootByGroup([...reindexed.values()].flatMap((entry) => [...entry.groups.values()]));
        if (!latestRoots || !canContinue() || performance.now() >= deadlineAtMs) return;

        const dispositions = [...reindexed].map(([file, entry]) => ({
          file, entry, disposition: classifyArchiveEntry(entry, latestRoots),
        }));
        let latestDeletedOwners = new Map<string, boolean>();
        if (dispositions.some(({ disposition }) => disposition.kind === 'needs-owners')) {
          try { latestDeletedOwners = buildDeletedOwnersMap(await readRows()); } catch { }
        }
        for (const { file, entry, disposition } of dispositions) {
          if (!canContinue() || performance.now() >= deadlineAtMs) return;
          if (!archiveDispositionSatisfied(disposition, latestDeletedOwners)) continue;
          try {
            const keys = await Promise.all([...entry.paths].map(physicalWorktreeKey));
            if (!keys.every(isHeld) || !canContinue() || performance.now() >= deadlineAtMs) continue;
            if (await removeObsoleteRecoveryArchive(file)) released++;
          } catch {
          }
        }
      });
    } catch {
    }
  }
  await runWithLowPriorityGit(async () => {
    for (const [baseRepo, candidates] of byRepo) {
      if (!canContinue() || performance.now() >= deadlineAtMs) break;
      if (!(await isDirectory(baseRepo))) continue;
      let existing: Map<string, string>;
      try { existing = await listSnapshotRefs(baseRepo, gitOptions); } catch { continue; }
      for (const candidate of candidates) {
        if (++scanned % 128 === 0) await setImmediate();
        if (!canContinue() || performance.now() >= deadlineAtMs) return;
        if (existing.get(candidate.ref) === candidate.commit && await releaseSnapshotRef(baseRepo, candidate, gitOptions)) released++;
      }
    }
  });
  return released;
}

export async function auditRegisteredWorktrees(userData: () => string): Promise<void> {
  const diagnostics = await loadWorktreeReferenceDiagnostics();
  const entries = [];
  for (const meta of store.getAll()) {
    let directory: 'present' | 'missing' | 'unreadable' | 'residual' = 'present';
    let physicalPath = pathKey(meta.path);
    try {
      await fs.lstat(meta.path);
      physicalPath = await diagnostics.physicalPath(meta.path);
      try { await fs.lstat(path.join(meta.path, '.git')); } catch (error) {
        directory = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'residual' : 'unreadable';
      }
    } catch (error) {
      directory = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
    }
    const record = await readRecycleRecord(meta.path);
    const reference = await diagnostics.inspect(meta, record !== null && isReferenceWaitReason(record.reason)
      && record.generation === worktreeGeneration(meta));
    entries.push({ sessionId: meta.sessionId, path: meta.path, physicalPath, directory,
      ...reference, recycle: record?.phase ?? 'historical-review', reason: record?.reason,
    });
  }
  const summary = {
    registered: entries.length,
    physicalPaths: new Set(entries.map((entry) => entry.physicalPath)).size,
    existingDirectories: new Set(entries.filter((entry) => entry.directory === 'present' || entry.directory === 'residual').map((entry) => entry.physicalPath)).size,
    referencedPaths: new Set(entries.filter((entry) => entry.referenced).map((entry) => entry.physicalPath)).size,
  };
  await fs.writeFile(path.join(userData(), 'worktree-audit.json'), JSON.stringify({ at: new Date().toISOString(), summary, entries }), { mode: 0o600 });
  log.info('worktree registry audit completed', summary);
}

export async function verifyWorktreeRecycleRetry(record: WorktreeRecycleRecord, registry: readonly WorktreeMeta[], ports: {
  physicalFs: typeof fs;
  assertCurrent(): void;
  verifyRecoveryArchive?(archive: NonNullable<WorktreeRecycleRecord['archive']>): Promise<void>;
}) {
  ports.assertCurrent();
  const identity = await readDirectoryIdentity(record.meta.path, ports.physicalFs);
  const sameDirectory = Boolean(
    record.directoryIdentity && identity && (
      identity === record.directoryIdentity
      || (process.platform !== 'win32' && await isSameDirectoryIdentity(record.directoryIdentity, identity, record.meta.baseRepo))
    ),
  );
  if (!sameDirectory)
    throwIpcError('PRECONDITION_FAILED', 'Worktree directory changed');
  ports.assertCurrent();
  const diagnostics = await loadWorktreeReferenceDiagnostics(registry);
  ports.assertCurrent();
  const reference = await diagnostics.inspect(record.meta, false);
  ports.assertCurrent();
  if (reference.referenced !== false) throwIpcError('PRECONDITION_FAILED', 'Worktree is in use or its references cannot be verified');
  if (record.archive) {
    if (!ports.verifyRecoveryArchive) throwIpcError('PRECONDITION_FAILED', 'Recovery archive verifier is unavailable');
    await ports.verifyRecoveryArchive(record.archive);
    ports.assertCurrent();
  }
}

const managedLog = createLogger('worktreeManagedRecycle');

export interface ManagedRecycleOptions {
  canRemove?: () => Promise<boolean>;
  isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
  onRemoved?: () => Promise<void>;
}

export function createManagedRecycler({ fs, withLegacyWorktreeRuntimeGuard, verifyResidualArchive, assertWritable, assertDeliveryCurrent }: {
  assertWritable?: () => void;
  assertDeliveryCurrent?: () => void;
  fs: typeof import('node:fs/promises');
  withLegacyWorktreeRuntimeGuard<T>(run: (held: () => boolean) => Promise<T>): Promise<T>;
  verifyResidualArchive: ResidualArchiveVerifier;
}) {
  const save = (record: WorktreeRecycleRecord) => writeRecycleRecord(record, undefined, assertWritable, assertDeliveryCurrent ?? assertWritable);

  async function checkpointWorktreeForReuse(meta: WorktreeMeta): Promise<void> {
    const current = store.get(meta.sessionId);
    if (!current || current.pendingSessionTransfer || worktreeGeneration(current) !== worktreeGeneration(meta) || await hasOtherGeneration(meta)) throw new Error('pooled generation changed');
    await assertManagedResourcePath(meta, store.getAllPaths());
    await assertWorktreeGitIdentity(meta);
    if (hasLiveSessionReference(meta, await loadLiveSessionPathKeys({ contextPath: meta.path }))) {
      throw new Error('pooled worktree is referenced');
    }
    const previous = await readRecycleRecord(meta.path);
    if (previous?.generation === worktreeGeneration(meta)
      && ['paused', 'kept'].includes(recyclePolicy(previous).state)) {
      throw new Error('pooled worktree recycling is paused');
    }
    const record = await newRecycleRecord(meta);
    record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
    if (!record.directoryIdentity || !isManagedWorktreePath(meta.path, meta.baseRepo, store.getAllPaths())) {
      throw new Error('pooled worktree path is unsafe');
    }
    const gitLink = await fs.lstat(path.join(meta.path, '.git'));
    if (!gitLink.isFile() || gitLink.isSymbolicLink()) throw new Error('pooled worktree Git link is missing');
    const snapshot = await captureWorktreeContent(
      meta.path, `refs/cindy/worktree-recovery/${record.id}/${randomUUID()}`,
      { includeUntracked: true, captureConflictState: true },
    );
    record.snapshot = snapshot;
    try {
      if (hasLiveSessionReference(meta, await loadLiveSessionPathKeys({ contextPath: meta.path }))
        || !(await worktreeContentMatches(meta.path, snapshot))) {
        throw new Error('pooled worktree changed before reuse');
      }
      await assertManagedResourcePath(meta, store.getAllPaths());
      await assertWorktreeGitIdentity(meta);
      if (await directoryIdentity(meta.path) !== record.directoryIdentity) throw new Error('pooled directory replaced');
    } catch (error) {
      await releaseSnapshotRef(meta.baseRepo, snapshot);
      throw error;
    }
    record.phase = 'removed';
    await writeRecycleRecord(record);
  }

  function directoryIdentity(value: string): Promise<string | null> {
    return readDirectoryIdentity(value, fs);
  }

  async function hasGitLink(worktreePath: string): Promise<boolean> {
    try {
      await fs.lstat(path.join(worktreePath, '.git'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async function requestWorktreeRecycle(
    sessionId: string,
    resourcePaths: readonly string[] = [],
    disposition?: true | 'keep',
  ): Promise<void> {
    assertWritable?.();
    const own = store.get(sessionId);
    if (!own && !resourcePaths.length) return;
    const paths = new Set(await Promise.all(resourcePaths.map(physicalWorktreeKey)));
    const discardChanges = disposition === true;
    if (discardChanges && (!own || !paths.has(await physicalWorktreeKey(own.path)))) return;
    const keep = disposition === 'keep';
    const candidates = own && (!keep || !paths.size) ? [own] : store.getAll();
    for (const meta of candidates) {
      if (meta.ephemeral && !keep) continue;
      if (meta.sessionId !== sessionId && !paths.has(await physicalWorktreeKey(meta.path))) continue;
      await withWorktreeResourceLock(meta.path, async () => {
        assertWritable?.();
        const registered = store.get(meta.sessionId);
        if (keep && (!registered || registered.pendingSessionTransfer || worktreeGeneration(registered) !== worktreeGeneration(meta) || await hasOtherGeneration(meta)))
          throw new Error('Worktree registration changed while preserving files');
        if (discardChanges && (!registered || registered.pendingSessionTransfer)) return;
        if (worktreeGeneration(registered ?? meta) !== worktreeGeneration(meta) || await hasOtherGeneration(meta)) return;
        const previous = await readRecycleRecord(meta.path);
        if (keep) {
          const current = previous?.generation === worktreeGeneration(meta) && previous.phase !== 'restored' ? previous : null;
          if (current && ['removing', 'restoring'].includes(current.phase)) throw new Error('Worktree files are being moved');
          if (current?.phase === 'removed') return;
          const record = current ?? await newRecycleRecord(meta);
          if (!current) record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
          delete record.discardRecovery;
          delete record.discardUnmerged;
          delete record.discardSubmodules;
          record.retryPolicy = { state: 'kept', failures: 0, failedWorkMs: 0 };
          record.reason = 'user-kept';
          record.attempts = 0;
          record.nextAttemptAt = 0;
          await save(record);
          return;
        }
        if (previous?.generation === worktreeGeneration(meta) && previous.phase !== 'restored') {
          if (discardChanges && (previous.phase === 'pending' || previous.phase === 'snapshotted')) {
            const currentIdentity = await directoryIdentity(meta.path);
            if (meta.quarantinePath || !previous.directoryIdentity || !currentIdentity
              || !(await isSameDirectoryIdentity(previous.directoryIdentity, currentIdentity, meta.baseRepo))) return;
            previous.directoryIdentity = currentIdentity;
            await assertManagedResourcePath(meta, store.getAllPaths());
            await assertWorktreeGitIdentity(meta, { allowSubmodules: true });
            const superseded = previous.snapshot;
            try {
              previous.snapshot = await captureWorktreeContent(
                meta.path, `refs/cindy/worktree-recovery/${previous.id}/${randomUUID()}`,
                { includeUntracked: true, captureConflictState: true },
              );
              delete previous.discardUnmerged;
              previous.archive = undefined;
              previous.phase = 'snapshotted';
              previous.discardRecovery = true;
            } catch (error) {
              if (!(error instanceof WorktreeUnmergedIndexError)) throw error;
              previous.discardUnmerged = await captureUnmergedDiscardBaseline(meta.path);
              previous.snapshot = undefined;
              previous.archive = undefined;
              previous.phase = 'pending';
              previous.discardRecovery = true;
            }
            previous.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
            previous.reason = undefined;
            previous.attempts = 0;
            previous.nextAttemptAt = 0;
            await save(previous);
            if (superseded) await releaseSnapshotRef(meta.baseRepo, superseded);
          } else if (!discardChanges && own && (previous.discardRecovery || previous.discardUnmerged)) {
            delete previous.discardRecovery;
            delete previous.discardUnmerged;
            await save(previous);
          }
          return;
        }
        if (discardChanges) return;
        const record = await newRecycleRecord(meta);
        record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
        await save(record);
      }, undefined, assertWritable);
    }
  }

  async function recycleManagedWorktree(meta: WorktreeMeta, options: ManagedRecycleOptions): Promise<boolean> {
    return withWorktreeRecycleSlot(() =>
      runWithLowPriorityGit(() => recycleManagedWorktreeInSlot(meta, options)),
    );
  }

  async function recycleManagedWorktreeInSlot(meta: WorktreeMeta, options: ManagedRecycleOptions): Promise<boolean> {
    return withWorktreeResourceLock(meta.path, () => withLegacyWorktreeRuntimeGuard(async (legacyGuardHeld) => {
      assertWritable?.();
      const registered = store.get(meta.sessionId);
      if (registered?.pendingSessionTransfer) return false;
      if (registered && worktreeGeneration(registered) !== worktreeGeneration(meta)) return false;
      if (await hasOtherGeneration(meta)) return false;
      let record = await readRecycleRecord(meta.path);
      if (!record || record.generation !== worktreeGeneration(meta) || record.phase === 'restored') {
        record = await newRecycleRecord(meta);
        record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
        await save(record);
      }
      if (record.losslessVerify?.preserveBranch) return false;
      const policy = recyclePolicy(record);
      if (policy.state === 'paused' || policy.state === 'kept') return false;
      const startedAt = performance.now();
      const defer = async (reason: string): Promise<false> => {
        deferRecycle(record, reason, performance.now() - startedAt);
        await save(record);
        return false;
      };
      const assertRemovableGitState = async (): Promise<string[]> => {
        await assertWorktreeGitIdentity(meta, { allowSubmodules: true });
        return assertSubmodulesReleasable(meta.path, record.discardSubmodules);
      };
      const ownerAllowsRemoval = async (): Promise<boolean> => {
        if (!legacyGuardHeld()) return false;
        if (!options.canRemove || !(await options.canRemove())) return false;
        const current = store.get(meta.sessionId);
        return !current || worktreeGeneration(current) === record.generation;
      };
      const canRemove = async (): Promise<boolean> => {
        if (!(await ownerAllowsRemoval())) return false;
        const refs = await loadLiveSessionPathKeys({
          contextPath: meta.path, excludeSessionId: meta.sessionId,
          isSessionRuntimeAlive: options.isSessionRuntimeAlive,
        });
        return !hasLiveSessionReference({ ...meta, path: await physicalWorktreeKey(meta.path) }, refs);
      };
      try {
        if (meta.quarantinePath) return defer('legacy-quarantine-needs-review');
        if (!(await ownerAllowsRemoval())) return defer('referenced-or-runtime-unavailable');
        const identity = await directoryIdentity(meta.path);
        if (identity === null) {
          if (!assertWritable) await gitExec(['worktree', 'prune'], meta.baseRepo).catch(() => undefined);
          await finishRemoval(record, record.phase === 'removing', save);
          await options.onRemoved?.();
          if (await canRemove()) await unregisterResource(meta, assertWritable);
          else if (!assertWritable) await store.del(meta.sessionId, meta);
          else return false;
          return true;
        }
        if (!(await canRemove())) return defer('referenced-or-runtime-unavailable');
        if (record.directoryIdentity && !(await isSameDirectoryIdentity(record.directoryIdentity, identity, meta.baseRepo))) {
          return defer(isUnprovableLegacyDirectoryIdentity(record.directoryIdentity)
            ? 'legacy-identity-unprovable' : 'directory-replaced');
        }
        if (!isManagedWorktreePath(meta.path, meta.baseRepo, store.getAllPaths())) return defer('unmanaged-path');
        const realParent = await physicalWorktreeKey(path.dirname(meta.path));
        const expectedParent = path.join(await physicalWorktreeKey(meta.baseRepo), path.basename(path.dirname(meta.path)));
        if (realParent !== expectedParent) return defer('redirected-worktree-parent');
        try {
          await fs.lstat(path.join(meta.path, '.worktree-keep'));
          return defer('keep-sentinel');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        record.directoryIdentity = identity;
        await assertManagedResourcePath(meta, store.getAllPaths());
        if ((record.phase === 'pending' || record.phase === 'snapshotted')
          && !(await hasGitLink(meta.path)) && await isEmptiedWorktree(meta.path, fs)) {
          if (!(await canRemove())) return defer('referenced-before-removal');
          if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
          if (!(await hasGitLink(meta.path)) && await isEmptiedWorktree(meta.path, fs)) {
            record.retryPolicy = { ...policy, state: 'kept' };
            record.reason = 'git-metadata-missing';
            record.nextAttemptAt = 0;
            await save(record);
            return false;
          }
        }
        let discardingUnmerged = Boolean(record.discardRecovery && record.discardUnmerged && !record.snapshot);
        const resumingRemoval = record.phase === 'removing' && Boolean(record.snapshot || discardingUnmerged);
        if (!resumingRemoval) {
          await assertRemovableGitState();
          if (discardingUnmerged) {
            if (!(await unmergedDiscardBaselineMatches(meta.path, record.discardUnmerged!))) {
              delete record.discardRecovery;
              delete record.discardUnmerged;
              discardingUnmerged = false;
            }
          }
          if (!discardingUnmerged) {
            let superseded: WorktreeRecycleRecord['snapshot'];
            if (!record.snapshot || !(await worktreeContentMatches(meta.path, record.snapshot))) {
              superseded = record.snapshot;
              delete record.discardRecovery;
              delete record.discardUnmerged;
              record.snapshot = await captureWorktreeContent(
                meta.path, `refs/cindy/worktree-recovery/${record.id}/${randomUUID()}`,
                { includeUntracked: true, captureConflictState: true },
              );
              record.archive = undefined;
            }
            record.phase = 'snapshotted';
            await save(record);
            if (superseded && superseded.ref !== record.snapshot.ref) await releaseSnapshotRef(meta.baseRepo, superseded);
          }
        }
        const snapshot = record.snapshot;
        const discardUnmerged = discardingUnmerged ? record.discardUnmerged : undefined;
        if (!snapshot && !discardUnmerged) return defer('recovery-evidence-missing');
        const verifyLiveContent = async (): Promise<boolean> => (
          discardUnmerged
            ? unmergedDiscardBaselineMatches(meta.path, discardUnmerged)
            : worktreeContentMatches(meta.path, snapshot!)
        );
        const verifyResidualFiles = async (): Promise<boolean> => (
          discardUnmerged
            ? residualFilesCoveredForUnmergedDiscard(meta, record, discardUnmerged, fs)
            : residualFilesCovered(meta, record, snapshot!, fs, verifyResidualArchive)
        );
        const contentUnchanged = async (): Promise<boolean> => {
          if (record.phase === 'removing') return verifyResidualFiles();
          if (!(await hasGitLink(meta.path))) return false;
          await assertRemovableGitState();
          return verifyLiveContent();
        };
        const useMultiboxForRemove = meta.multibox
          ? (await probeMultiboxVersion(meta.baseRepo)).available
          : await shouldUseMultibox(meta.baseRepo, { purpose: 'remove' });
        const removeArgs = useMultiboxForRemove
          ? buildMultiboxRemoveArgs(meta.path, { force: true })
          : ['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', meta.path];
        if (!(await canRemove())) return defer('referenced-before-removal');
        if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
        await assertManagedResourcePath(meta, store.getAllPaths());
        if (!(await contentUnchanged())) return defer(resumingRemoval ? 'residual-files-changed' : 'git-baseline-changed');
        if (!resumingRemoval) {
          const since = Date.now();
          if (!(await canRemove())) return defer('referenced-before-removal');
          if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
          await assertManagedResourcePath(meta, store.getAllPaths());
          const submodules = (await assertRemovableGitState()).map((entry) => `${entry}/`);
          if (!(await verifyLiveContent())) return defer('git-baseline-changed-before-removal');
          if (assertWritable) {
            const ignored = await discardableWorktreePaths(meta.path, 'ignored');
            if (!ignored) return defer('ignored-path-limit');
            record.removalIgnored = [...ignored, ...submodules];
            record.removalDiscardable = [];
          } else {
            const discardable = (await discardableWorktreePaths(meta.path)) ?? undefined;
            record.removalDiscardable = discardable;
            // Without a discardable list the journal has nothing to pair the ignored prefixes with.
            record.removalIgnored = discardable && submodules.length > 0 ? submodules : undefined;
          }
          record.removingSince = since;
          record.phase = 'removing';
          await save(record);
        }
        if (assertWritable && (!(await canRemove()) || !(await verifyResidualFiles()))) return defer('residual-files-changed');
        try {
          if (useMultiboxForRemove) {
            await reapAbandonedWorktreeRuntimeLeases(meta.path, assertWritable);
            await gitExec(removeArgs, meta.baseRepo, { extraEnv: buildMultiboxGitEnv() });
          } else {
            await gitExec(removeArgs, meta.baseRepo);
          }
        } catch {
          if (await directoryIdentity(meta.path) !== identity) return defer('remove-unconfirmed');
          if (!(await canRemove())) return defer('referenced-before-fallback');
          await assertManagedResourcePath(meta, store.getAllPaths());
          if (!(await verifyResidualFiles())) return defer('residual-files-changed');
          if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
          if (assertWritable) return defer('remove-unconfirmed');
          await removeDirectoryWithBoundedRetries(fs.rm, meta.path);
        }
        if (await directoryIdentity(meta.path) !== null) return defer('directory-still-present');
        if (!assertWritable) await gitExec(['worktree', 'prune'], meta.baseRepo);
        await finishRemoval(record, true, save);
        await options.onRemoved?.();
        await unregisterResource(meta, assertWritable);
        return true;
      } catch (error) {
        assertWritable?.();
        const reason = await classifyRecycleFailure(meta, record, error);
        const result = await defer(reason);
        const directCode = (error as NodeJS.ErrnoException | null)?.code;
        const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
        const errorCode = typeof directCode === 'string'
          ? directCode
          : typeof causeCode === 'string'
            ? causeCode
            : undefined;
        managedLog.warn('worktree recycle attempt failed', {
          resourceId: record.id,
          phase: record.phase,
          reason,
          state: record.retryPolicy?.state ?? 'retrying',
          failures: record.retryPolicy?.failures ?? record.attempts,
          ...(error instanceof WorktreeGitLockError ? { lockName: error.lockName } : {}),
          ...(errorCode ? { errorCode } : {}),
        });
        return result;
      }
    }), undefined, assertWritable);
  }
  return { checkpointWorktreeForReuse, requestWorktreeRecycle, recycleManagedWorktree };
}

async function classifyRecycleFailure(meta: WorktreeMeta, record: WorktreeRecycleRecord, error: unknown): Promise<string> {
  const reason = recycleFailureReason(error);
  if (record.phase === 'removing' || (reason !== 'ENOENT' && reason !== 'recycle-failed')) return reason;
  try {
    return await gitMetadataStatus(meta.path, { baseRepo: meta.baseRepo }) === 'missing' ? 'git-metadata-missing' : reason;
  } catch {
    return reason;
  }
}

async function isSnapshotClean(
  baseRepo: string,
  record: WorktreeRecycleRecord,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  if (snapshot.untracked !== true || record.archive || snapshot.conflictTree) return false;
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', `${snapshot.head}^{tree}`], baseRepo);
    const headTree = stdout.trim();
    return Boolean(headTree) && snapshot.tree === headTree && snapshot.indexTree === headTree;
  } catch {
    return false;
  }
}

async function listContainingRefs(
  baseRepo: string,
  commit: string,
  namespaces: readonly string[],
): Promise<string[] | null> {
  try {
    const { stdout } = await gitExec(
      ['for-each-ref', '--contains', commit, '--format=%(refname)', ...namespaces],
      baseRepo,
    );
    return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

async function isBranchUnclaimedForCleanup(baseRepo: string, headRef: string, head: string): Promise<boolean> {
  try {
    const { stdout } = await gitExec(
      ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)', headRef],
      baseRepo,
    );
    return stdout.trimEnd() === `${headRef}\0${head}\0\0`;
  } catch {
    return false;
  }
}

async function cleanupCleanManagedBranch(
  record: WorktreeRecycleRecord,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  const headRef = snapshot.headRef;
  if (!headRef || !headRef.startsWith('refs/heads/')) return false;
  const branchName = headRef.slice('refs/heads/'.length);
  if (!isManagedWorktreeBranchForName(branchName, record.meta.name)) return false;
  const containing = await listContainingRefs(record.meta.baseRepo, snapshot.head, ['refs/heads', 'refs/remotes']);
  if (!containing || !containing.some((ref) => ref !== headRef)) return false;
  if (!(await isBranchUnclaimedForCleanup(record.meta.baseRepo, headRef, snapshot.head))) return false;
  try {
    await gitExec(['update-ref', '-d', headRef, snapshot.head, '--no-deref'], record.meta.baseRepo);
    return true;
  } catch {
    return false;
  }
}

async function finishRemoval(record: WorktreeRecycleRecord, removedByCindy: boolean, save = writeRecycleRecord): Promise<void> {
  if (removedByCindy && record.discardRecovery && record.snapshot) {
    const { ref, commit } = record.snapshot;
    record.discardedSnapshot = { ref, commit };
    delete record.snapshot;
  } else if (removedByCindy && !record.discardRecovery && record.snapshot) {
    const snapshot = record.snapshot;
    if (await isSnapshotClean(record.meta.baseRepo, record, snapshot)) {
      if (snapshot.commit !== snapshot.head && snapshot.ref.startsWith(SNAPSHOT_REF_PREFIX)) {
        const headRef = `${snapshot.ref}-head`;
        try {
          await gitExec(['update-ref', headRef, snapshot.head, '0'.repeat(40)], record.meta.baseRepo);
        } catch (error) {
          const existing = await gitExec(['rev-parse', '--verify', headRef], record.meta.baseRepo).catch(() => null);
          if (existing?.stdout.trim() !== snapshot.head) throw error;
        }
        record.discardedSnapshot = { ref: snapshot.ref, commit: snapshot.commit };
        record.snapshot = { ...snapshot, commit: snapshot.head, ref: headRef };
      }
      await cleanupCleanManagedBranch(record, snapshot);
    }
  }
  delete record.discardRecovery;
  delete record.discardUnmerged;
  delete record.discardSubmodules;
  record.phase = 'removed';
  record.reason = undefined;
  await save(record);
  if (record.discardedSnapshot) await releaseSnapshotRef(record.meta.baseRepo, record.discardedSnapshot);
}

async function unregisterResource(meta: WorktreeMeta, assertWritable?: () => void): Promise<void> {
  if (assertWritable) return store.del(meta.sessionId, meta, undefined, assertWritable);
  const physicalPath = await physicalWorktreeKey(meta.path);
  for (const entry of store.getAll()) {
    if (await physicalWorktreeKey(entry.path) === physicalPath) await store.del(entry.sessionId);
  }
}

async function hasOtherGeneration(meta: WorktreeMeta): Promise<boolean> {
  const physicalPath = await physicalWorktreeKey(meta.path);
  for (const entry of store.getAll()) {
    if (worktreeGeneration(entry) !== worktreeGeneration(meta)
      && await physicalWorktreeKey(entry.path) === physicalPath) return true;
  }
  return false;
}
