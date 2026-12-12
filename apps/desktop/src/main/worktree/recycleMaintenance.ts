import { isReferenceWaitReason, MAX_RECYCLE_FAILURES, recyclePolicy } from './recyclePolicy';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { app } from 'electron';

import { getDbClient } from '../localDb/client/current';
import { createLogger } from '../logger';
import {
  listPresentRecoveryArchives, listRecycleRecords, listRecycleRecordsWithHistory,
  pruneUnreferencedRecoveryArchives, readRecycleRecord, readRecycleRecordById,
  removeObsoleteRecoveryArchive, watchRecycleJournal, worktreeGeneration, writeRecycleRecord,
  type WorktreeRecycleRecord,
} from './recycleJournal';
import { listSnapshotRefs, releaseSnapshotRef, SNAPSHOT_REF_PREFIX } from './contentSnapshot';
import { isEmptiedWorktree } from './emptiedWorktree';
import { isExistingDirectory } from './existingDirectory';
import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { runWithLowPriorityGit } from './gitPriority';
import type { LocalWorktreeReference } from '../localDb/worker/worktreeReferences';
import { recycleManagedWorktree } from './managedRecycle';
import { loadWorktreeReferenceDiagnostics, pathKey } from './liveSessionRefs';
import * as store from './worktreeStore';
import { physicalWorktreeKey, withWorktreeResourceLock, withWorktreeResourceLocks } from './resourceLock';
import {
  detectWorktreeGitLock, formatDirectoryIdentity, gitMetadataUsable, isSameDirectoryIdentity,
} from './resourceSafety';
import { subscribeWorktreeRecycleEvents } from './recycleEvents';
import { retryPendingWorktreeRuntimeLeaseReleases } from './runtimeLeases';

const log = createLogger('worktreeRecycleMaintenance');
let maintenance: WorktreeRecycleMaintenance | null = null;
const MAX_ATTEMPTS = 8;
const EVENT_COALESCE_MS = 100;
export const WORKTREE_RECYCLE_STARTUP_DELAY_MS = 60_000;
const STARTUP_DELAY_MS = WORKTREE_RECYCLE_STARTUP_DELAY_MS;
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
  'unmerged-conflict', 'submodule-unsupported', 'git-locked',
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

async function isSparseOrSubmoduleWorktree(worktreePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(worktreePath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    await fs.lstat(path.join(worktreePath, '.git'));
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
  private timer: ReturnType<typeof setTimeout> | null = null;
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

  constructor(public options: WorktreeMaintenanceOptions) {}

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
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.timerAt = Infinity;
  }

  private schedule(at: number): void {
    if (this.stopped || !Number.isFinite(at) || (this.timer && this.timerAt <= at)) return;
    this.clearTimer();
    this.timerAt = at;
    this.timer = setTimeout(() => { this.clearTimer(); void this.run(); }, Math.max(1, at - Date.now()));
    this.timer.unref();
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
    const failed = (error: unknown) => {
      this.stopWatching?.();
      this.stopWatching = null;
      log.warn('worktree journal watch postponed', { code: (error as NodeJS.ErrnoException).code ?? 'unavailable' });
      this.watchRetryAt = Date.now() + retryDelay(++this.watchFailures);
      if (this.watchFailures < MAX_ATTEMPTS) this.schedule(this.watchRetryAt);
    };
    try {
      const close = await watchRecycleJournal(() => this.changed(), failed);
      if (this.stopped) close();
      else { this.stopWatching = close; this.watchFailures = 0; this.watchRetryAt = 0; }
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
          if (!(await isSparseOrSubmoduleWorktree(record.meta.path))) return;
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

  private async unpauseAsarRemovalRecords(records: readonly WorktreeRecycleRecord[]): Promise<boolean> {
    let granted = false;
    for (const candidate of records) {
      if (!grantsAsarRemovalRetry(candidate)) continue;
      try {
        await withWorktreeResourceLock(candidate.meta.path, async () => {
          const record = await readRecycleRecord(candidate.meta.path);
          if (!record || record.id !== candidate.id || record.generation !== candidate.generation
            || !grantsAsarRemovalRetry(record)) return;
          record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
          record.reason = undefined;
          record.attempts = 0;
          record.nextAttemptAt = 0;
          record.asarRmRetry = true;
          await writeRecycleRecord(record);
          granted = true;
        });
      } catch (error) {
        log.warn('worktree physical removal retry postponed', {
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
          if (!record.emptiedTreeRetry && await isEmptiedWorktree(record.meta.path)) {
            record.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
            record.reason = undefined;
            record.attempts = 0;
            record.nextAttemptAt = 0;
            record.emptiedTreeRetry = true;
          } else if (hasGenericRecycleFailure(record) && !(await gitMetadataUsable(record.meta.path))) {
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
    let changed = false;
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
          changed = true;
        });
      } catch (error) {
        log.warn('worktree git-lock reclassification postponed', {
          resourceId: candidate.id,
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    for (const sessionId of changedSessionIds) this.options.onWorktreeChanged?.(sessionId);
    return changed;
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
      if (await this.unpauseAsarRemovalRecords(records)) records = await listRecycleRecords();
      if (await this.unpauseConflictSnapshotRecords(records)) records = await listRecycleRecords();
      if (await this.reconcileMissingGitPauses(records)) records = await listRecycleRecords();
    }
    if (this.initialPass) await this.releaseObsoleteSnapshots();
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
          this.chargeAttempt(record);
          charged = true;
          attempted = true;
          const currentRow = ownerRows.find((row) => row.currentDatabase);
          if (currentRow) {
            await this.options.recycleCurrentSession(record.meta.sessionId, currentRow.status!);
          } else {
            await recycleManagedWorktree(record.meta, {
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
    if (attempted && !this.stopped) await this.options.onAttemptComplete?.();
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

export function startWorktreeRecycleMaintenance(options: WorktreeMaintenanceOptions): void {
  maintenance ??= new WorktreeRecycleMaintenance(options);
  maintenance.options = options;
  void maintenance.start(STARTUP_DELAY_MS);
}

export function stopWorktreeRecycleMaintenance(): void {
  maintenance?.stop();
  maintenance = null;
}

export async function auditRegisteredWorktrees(): Promise<void> {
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
  await fs.writeFile(path.join(app.getPath('userData'), 'worktree-audit.json'), JSON.stringify({ at: new Date().toISOString(), summary, entries }), { mode: 0o600 });
  log.info('worktree registry audit completed', summary);
}

export function isWorktreeRecycleRetrySuspended(record: WorktreeRecycleRecord): boolean {
  return maintenance?.isRetrySuspended(record) ?? false;
}
