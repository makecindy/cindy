import { installDeletedTaskVectorCleanup } from './deletedTaskVectors.js';
import type Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { localDbHostUi } from './hostUi.js';
import { betaRestoreSuffix } from '../../shared/betaRecovery.js';
import { userDataPath } from '../userDataPath.js';
import { isHostClientMode } from '../host-client-mode.js';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import fs from 'node:fs';
import path from 'node:path';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { recoverDesktopWorkspaceMoves } from './workspaceMoveRecovery.js';
import { clearWorkspaceProfile, prepareWorkspaceProfile } from '../workspace-migration/ownerRoot.js';

import { createBetterSqliteDatabase } from './betterSqliteFactory';
import { getCurrentDbClientSnapshot } from './client/current.js';
import { isSqliteCorruption } from './client/sqliteCorruption.js';
import { ensureCjkFtsTempTriggersInstalled } from './registerCjkSeg';
import {
  getDrizzleDir,
  prepareBackupDiskSpace,
  pruneMigrationBackupsToBudget,
  runMigrations,
} from './migrate';
import { tryRestoreWithFallback, backupDb, restrictLegacyBackupPermissions } from './backup';
import { detectSchemaDrift } from './schemaDriftDetector';
import { repairSchemaDriftWithBackup } from './schemaDriftRepair';
import { reconcileKnownEquivalentMigrationHashes } from './schemaDriftCompatibility';
import { cleanupStaleOrcaLeadIndex, hasStaleOrcaLeadIndex } from './orcaStaleIndexCleanup';
import { reconcileStrandedOrcaLeads } from './orcaStrandedLeadReconcile';
import { reconcileStaleAsyncAskUserRowsAtStartup } from './staleAsyncAskUserReconcile';
import { initializeCodexHistoryPromptState } from './codexHistoryPromptInit';
import { dialogueWorkspaceRoots } from './dialogueWorkspace';
import { repairManagedDialogueWorkspaceSessions } from './managedDialogueWorkspaceRepair';
import { repairImportedSessionTitlesAtStartup } from '../session-import/titleRepair';
import * as schema from './schema';
import { loadSqliteVec, resetSqliteVecState } from './sqliteVecLoader';
import {
  beginMigrationStartupSnapshotScope,
  checkMigrationCompatibility,
  clearWorkerMigrationSnapshot,
  prepareMigrationRuntimeManifest,
  publishWorkerMigrationSnapshot,
  readSchemaVersion,
  type MigrationDirectorySnapshot,
} from './migrationRunner';
import {
  acquireSchemaStartupLease,
  SchemaMigrationReaderLeaseLifecycle,
  type SchemaMigrationLease,
} from './schemaMigrationLease';
import { runSchemaStartupPolicy } from './schemaStartupPolicy';
import { startupOpenFailure, startupOpenTarget } from './startupOpenRetry';
import {
  buildPackagedReadOnlyCompatibilityMessage,
  buildSharedDbCompatibilityMessage,
} from './sharedDbCompatibilityMessage';
import { shouldShowNativeFatalDialog, type EnsureReadyErrorCode } from './fatalDialogPolicy';
import { deferReleaseUntilDbSlimmingWorkerTermination } from './dbSlimmingWorkerClient';
import { ownerDatabasePath, prepareModelDefaultsProfile } from './modelDefaultsProfile';

import { createLogger } from '../logger';
import { recordDesktopDevLocalDbStartupResult } from '../devStartupStatus';
import { localDbText } from './hostUiText.js';

const log = createLogger('localDb');

let _db: Database.Database | null = null;
let _drizzle: BetterSQLite3Database<typeof schema> | null = null;
let _currentUserId: string | null = null;
let _currentDbPath: string | null = null;
let _optimizeTimer: NodeJS.Timeout | null = null;
const runtimeCorruptFiles = new Map<string, Error>();

function assertRuntimeDbAvailable(filePath: string): void {
  const error = runtimeCorruptFiles.get(filePath);
  if (error) throw error;
}
const schemaMigrationReaderLeaseLifecycle = new SchemaMigrationReaderLeaseLifecycle();

const OPTIMIZE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function getDrizzle(): BetterSQLite3Database<typeof schema> {
  if (!_drizzle) {
    throw new Error('localDb not ready: call ensureReady(userId) first');
  }
  return _drizzle;
}

export function getRawDb(): Database.Database {
  if (!_db) {
    throw new Error('localDb not ready');
  }
  return _db;
}

export function getCurrentDbPath(): string | null {
  return _currentDbPath;
}

export function getCurrentUserId(): string | null {
  return _currentUserId;
}

function dbPath(userId: string): string {
  if (path.win32.basename(userId) !== userId || userId.includes(':') || userId.includes('\0')) {
    throw new Error('Invalid database owner');
  }
  if (_currentUserId === userId && _currentDbPath) return _currentDbPath;
  const configured = userDataPath();
  const selected = fs.statSync(configured, { bigint: true });
  const root = fs.realpathSync.native(configured);
  const physical = fs.lstatSync(root, { bigint: true });
  const file = ownerDatabasePath(root, userId);
  if (!physical.isDirectory() || !physical.ino || physical.dev !== selected.dev ||
      physical.ino !== selected.ino || path.dirname(file) !== root) {
    throw new Error('Cannot identify local database profile');
  }
  return file;
}

export function getDbPathForUser(userId: string): string {
  return _currentUserId === userId && _currentDbPath ? _currentDbPath : ownerDatabasePath(userDataPath(), userId);
}

export type EnsureReadyResult =
  | { ready: true }
  | {
      ready: false;
      error: {
        code: EnsureReadyErrorCode;
        message: string;
      };
    };

export async function ensureReady(userId: string, isOwnerCurrent?: () => boolean): Promise<EnsureReadyResult> {
  if (isHostClientMode()) {
    log.info(JSON.stringify({ event: 'localDb.ensureReady.hostClientMode', userId }));
    if (!userId || typeof userId !== 'string') {
      return { ready: false, error: { code: 'DB_INIT_FAILED', message: 'invalid userId' } };
    }
    _currentUserId = userId;
    return { ready: true };
  }
  if (!userId || typeof userId !== 'string') {
    return { ready: false, error: { code: 'DB_INIT_FAILED', message: 'invalid userId' } };
  }

  let filePath: string;
  let profile: ReturnType<typeof prepareWorkspaceProfile>;
  try {
    filePath = dbPath(userId);
    profile = prepareWorkspaceProfile(userDataPath(), path.dirname(filePath), userId);
  } catch {
    const message = `${localDbText('localDbFatal.initFailed.description')} (WORKSPACE_MOVE_RECOVERY_REQUIRED)`;
    log.error('local database profile unavailable', { code: 'DB_INIT_FAILED' });
    showFatalDialog(localDbText('localDbFatal.initFailed.title'), message, 'DB_INIT_FAILED');
    return { ready: false, error: { code: 'DB_INIT_FAILED', message } };
  }
  assertRuntimeDbAvailable(filePath);

  if (_currentUserId === userId && _db) {
    log.info(
      JSON.stringify({ event: 'localDb.ensureReady.already', userId, dbPath: _currentDbPath }),
    );
    return { ready: true };
  }

  if (_currentUserId && _currentUserId !== userId) {
    log.info(
      JSON.stringify({
        event: 'localDb.ensureReady.switchUser',
        from: _currentUserId,
        to: userId,
      }),
    );
    closeDb();
  }

  let ready = false;
  try {
    const result = await openOwnerDatabase(userId, filePath, profile.bind, () =>
      profile.isBound() && (isOwnerCurrent?.() ?? true));
    ready = result.ready;
    return result;
  } finally {
    if (!ready) profile.discard();
  }
}

async function openOwnerDatabase(
  userId: string,
  filePath: string,
  bindProfile: () => void,
  canRetryOpen: () => boolean,
): Promise<EnsureReadyResult> {
  const passiveSharedUserData = (isCindyPersonalRuntime() && fs.existsSync(filePath)) || (!localDbHostUi().isPackaged() && process.env.XDT_PASSIVE_SHARED_USER_DATA === '1');
  let startupWriterLease: SchemaMigrationLease | null = null;
  let readerLeaseAcquiredThisCall = false;

  const startupLease = await acquireSchemaStartupLease({
    dbFilePath: filePath,
    packaged: localDbHostUi().isPackaged(),
    sharedPassive: passiveSharedUserData,
    readerLifecycle: schemaMigrationReaderLeaseLifecycle,
  });
  if (!startupLease.acquired) {
    const message = localDbText(`localDbFatal.schemaLease.${startupLease.reason}`);
    log.warn(JSON.stringify({ event: 'localDb.schemaLease.blocked', reason: startupLease.reason }));
    showFatalDialog(
      localDbText('localDbFatal.schemaLease.title'),
      message,
      'DB_SCHEMA_LOCKED',
    );
    return { ready: false, error: { code: 'DB_SCHEMA_LOCKED', message } };
  }
  const schemaMaintenanceReadOnly = startupLease.kind === 'reader' && !passiveSharedUserData;
  readerLeaseAcquiredThisCall = startupLease.kind === 'reader' && startupLease.newlyAcquired;
  if (startupLease.kind === 'writer') startupWriterLease = startupLease.lease;

  const releaseSchemaLeasesAfterFailure = (error?: unknown): void => {
    if (startupWriterLease) {
      const heldWriterLease = startupWriterLease;
      if (!deferReleaseUntilDbSlimmingWorkerTermination(error, () => heldWriterLease.release())) {
        heldWriterLease.release();
      }
      startupWriterLease = null;
    }
    if (readerLeaseAcquiredThisCall) {
      schemaMigrationReaderLeaseLifecycle.release();
    }
  };
  try {
    assertRuntimeDbAvailable(filePath);
  } catch (error) {
    releaseSchemaLeasesAfterFailure();
    throw error;
  }
  log.info(
    JSON.stringify({
      event: 'localDb.ensureReady.open',
      userId,
      dbPath: filePath,
      exists: fs.existsSync(filePath),
    }),
  );

  let checkingRecovery = false;
  try {
    bindProfile();
    checkingRecovery = true;
    const record = filePath + betaRestoreSuffix;
    if (fs.lstatSync(record, { bigint: true, throwIfNoEntry: false })) {
      const prepareRecovery = localDbHostUi().prepareBetaRecovery;
      if (!prepareRecovery || startupLease.kind !== 'writer') throw new Error('BETA_RECOVERY_BLOCKED');
      await prepareRecovery(filePath, true);
      bindProfile();
      assertRuntimeDbAvailable(filePath);
      if (fs.lstatSync(record, { bigint: true, throwIfNoEntry: false })) throw new Error('BETA_RECOVERY_BLOCKED');
    }
    checkingRecovery = false;
    await recoverDesktopWorkspaceMoves(ownerScopedPath(path.dirname(filePath), userId), filePath, startupLease.kind === 'writer');
  } catch (error) {
    releaseSchemaLeasesAfterFailure();
    if (checkingRecovery) {
      const message = localDbText('localDbFatal.initFailed.description') + ' (BETA_RECOVERY_BLOCKED)';
      showFatalDialog(localDbText('localDbFatal.initFailed.title'), message, 'DB_INIT_FAILED');
      return { ready: false, error: { code: 'DB_INIT_FAILED', message } };
    }
    const reason = error instanceof Error ? error.message : 'WORKSPACE_MOVE_RECOVERY_REQUIRED';
    const blocked = reason === 'WORKSPACE_MOVE_REQUIRES_EXCLUSIVE_STARTUP' || reason === 'WORKSPACE_MOVE_IN_PROGRESS' || reason === 'MIGRATION_BUSY';
    const code = blocked ? 'DB_SCHEMA_LOCKED' : 'DB_INIT_FAILED';
    const message = blocked
      ? localDbText(reason === 'WORKSPACE_MOVE_REQUIRES_EXCLUSIVE_STARTUP' ? 'localDbFatal.schemaLease.readers-active' : 'localDbFatal.schemaLease.writer-active')
      : `${localDbText('localDbFatal.initFailed.description')} (WORKSPACE_MOVE_RECOVERY_REQUIRED)`;
    log.error('workspace migration startup recovery blocked', { code });
    showFatalDialog(localDbText('localDbFatal.initFailed.title'), message, code);
    return { ready: false, error: { code, message } };
  }

  let maintenance: { handled: boolean; originalDatabaseReady: boolean };
  try {
    const runSlimming = localDbHostUi().runStartupSlimming;
    maintenance = runSlimming
      ? await runSlimming({
          userDataDir: path.dirname(filePath),
          dbFilePath: filePath,
          ownerId: userId,
          leaseKind: startupLease.kind,
        })
      : { handled: false, originalDatabaseReady: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = localDbText('localDbFatal.databaseCleanup.interruptedDescription');
    log.error('database cleanup startup failed unexpectedly', { detail });
    releaseSchemaLeasesAfterFailure(error);
    showFatalDialog(localDbText('localDbFatal.databaseCleanup.interruptedTitle'), message, 'MIGRATE_FAILED');
    return { ready: false, error: { code: 'MIGRATE_FAILED', message } };
  }
  if (maintenance.handled && startupLease.kind === 'writer') {
    resetSqliteVecState();
  }
  if (!maintenance.originalDatabaseReady) {
    const message = localDbText('localDbFatal.databaseCleanup.recoveryFailedDescription');
    showFatalDialog(
      localDbText('localDbFatal.databaseCleanup.recoveryFailedTitle'),
      message,
      'DB_CORRUPT_NO_BACKUP',
    );
    releaseSchemaLeasesAfterFailure();
    return { ready: false, error: { code: 'DB_CORRUPT_NO_BACKUP', message } };
  }

  try {
    assertRuntimeDbAvailable(filePath);
  } catch (error) {
    releaseSchemaLeasesAfterFailure();
    throw error;
  }
  try {
    if (startupLease.kind === 'writer') prepareModelDefaultsProfile(filePath);
    for (let attempt = 1; ; attempt++) {
      try {
        _db = openWithPragmas(filePath);
      } catch (error) {
        const { sqliteCode, retryDelayMs } = startupOpenFailure(error, attempt);
        if (retryDelayMs === undefined) {
          log.error(JSON.stringify({ event: 'localDb.open.failed', attempt, sqliteCode }));
          throw error;
        }
        const target = startupOpenTarget(filePath);
        if (target === null) {
          log.error(JSON.stringify({ event: 'localDb.open.unverifiedTarget', attempt, sqliteCode }));
          throw error;
        }
        log.warn(JSON.stringify({ event: 'localDb.open.retry', attempt, sqliteCode, retryDelayMs }));
        await new Promise<void>(resolve => setTimeout(resolve, retryDelayMs));
        if (!canRetryOpen()) {
          releaseSchemaLeasesAfterFailure();
          log.info(JSON.stringify({ event: 'localDb.open.cancelled', attempt }));
          return { ready: false, error: { code: 'DB_INIT_FAILED', message: 'Database initialization cancelled' } };
        }
        assertRuntimeDbAvailable(filePath);
        bindProfile();
        if (startupOpenTarget(filePath) !== target) {
          log.error(JSON.stringify({ event: 'localDb.open.targetChanged', attempt, sqliteCode }));
          throw error;
        }
        continue;
      }
      if (attempt > 1) log.info(JSON.stringify({ event: 'localDb.open.recovered', attempt }));
      break;
    }
  } catch (err) {
    if (runtimeCorruptFiles.has(filePath)) {
      releaseSchemaLeasesAfterFailure();
      throw runtimeCorruptFiles.get(filePath);
    }
    const message = err instanceof Error ? err.message : String(err);
    const errCode = (err as { code?: string } | null)?.code ?? '';
    if (errCode === 'SQLITE_CORRUPT' || /corrupt/i.test(message)) {
      if (passiveSharedUserData || schemaMaintenanceReadOnly) {
        const readOnlyStartupMessage = localDbText('localDbFatal.passiveCorrupt.description');
        showFatalDialog(localDbText('localDbFatal.passiveCorrupt.title'), readOnlyStartupMessage, 'DB_SCHEMA_LOCKED');
        releaseSchemaLeasesAfterFailure();
        return {
          ready: false,
          error: { code: 'DB_SCHEMA_LOCKED', message: readOnlyStartupMessage },
        };
      }
      const restored = tryRestoreWithFallback(filePath, getDrizzleDir());
      if (!restored) {
        showFatalDialog(localDbText('localDbFatal.corrupt.title'), message, 'DB_CORRUPT_NO_BACKUP');
        releaseSchemaLeasesAfterFailure();
        return { ready: false, error: { code: 'DB_CORRUPT_NO_BACKUP', message } };
      }
      try {
        _db = openWithPragmas(filePath);
      } catch (reopenErr) {
        const { sqliteCode } = startupOpenFailure(reopenErr, 1);
        log.error(JSON.stringify({ event: 'localDb.open.afterRestoreFailed', sqliteCode }));
        const reopenMsg = reopenErr instanceof Error ? reopenErr.message : String(reopenErr);
        showFatalDialog(localDbText('localDbFatal.corrupt.title'), reopenMsg, 'DB_CORRUPT_NO_BACKUP');
        releaseSchemaLeasesAfterFailure();
        return { ready: false, error: { code: 'DB_CORRUPT_NO_BACKUP', message: reopenMsg } };
      }
      const payload = {
        source: restored.source,
        backupMtime: restored.mtime.toISOString(),
      };
      localDbHostUi().broadcast('local-db:corruption-restored', payload);
    } else {
      showFatalDialog(localDbText('localDbFatal.initFailed.title'), message, 'DB_INIT_FAILED');
      releaseSchemaLeasesAfterFailure();
      return { ready: false, error: { code: 'DB_INIT_FAILED', message } };
    }
  }

  const db = _db;
  if (!db) {
    const message = 'localDb connection missing after open';
    showFatalDialog(localDbText('localDbFatal.initFailed.title'), message, 'DB_INIT_FAILED');
    releaseSchemaLeasesAfterFailure();
    return { ready: false, error: { code: 'DB_INIT_FAILED', message } };
  }

  _drizzle = drizzle(db, { schema });
  _currentUserId = userId;
  _currentDbPath = filePath;
  restrictLegacyBackupPermissions(filePath);

  const vecResult = loadSqliteVec(db);
  if (vecResult.loaded) {
    log.info(JSON.stringify({ event: 'localDb.sqliteVec.loaded', version: vecResult.version }));
  } else {
    log.error(
      JSON.stringify({
        event: 'localDb.sqliteVec.failed',
        error: vecResult.error,
        platform: process.platform,
        arch: process.arch,
        expectedPath: vecResult.expectedPath,
      }),
    );
  }

  const whileAvailable = <T>(work: () => T): T => {
    assertRuntimeDbAvailable(filePath);
    return work();
  };
  let capturedMigrationSnapshot: MigrationDirectorySnapshot | undefined;
  const migrationSnapshotScope = beginMigrationStartupSnapshotScope();
  try {
    const schemaStartup = await runSchemaStartupPolicy({
      sharedPassive: passiveSharedUserData,
      readOnly: schemaMaintenanceReadOnly,
      checkCompatibility: () => whileAvailable(() => checkMigrationCompatibility(db, getDrizzleDir(), filePath)),
      checkReadOnlyInvariants: () => whileAvailable(() => ({ compatible: !hasStaleOrcaLeadIndex(db) })),
      prepareRuntimeManifest: () => {
        assertRuntimeDbAvailable(filePath);
        const prepared = prepareMigrationRuntimeManifest(
          filePath,
          getDrizzleDir(),
          readSchemaVersion(db),
        );
        if (prepared.bootstrappedLegacyBaseline) {
          log.warn(
            JSON.stringify({
              event: 'localDb.migrationRuntimeManifest.legacyBaselineBootstrapped',
              userId,
              dbPath: filePath,
            }),
          );
        }
      },
      runMigrations: () => whileAvailable(() => runMigrations(db, filePath, () => assertRuntimeDbAvailable(filePath))),
      handleSchemaDrift: () => whileAvailable(() => handleSchemaDrift(filePath)),
      cleanupSchemaDdl: () => whileAvailable(() => cleanupStaleOrcaLeadIndex(db)),
    });
    assertRuntimeDbAvailable(filePath);
    if (!schemaStartup.ready) {
      clearWorkerMigrationSnapshot();
      const compatibility = schemaStartup.compatibility;
      const message = schemaMaintenanceReadOnly
        ? buildPackagedReadOnlyCompatibilityMessage(compatibility)
        : buildSharedDbCompatibilityMessage(compatibility);
      log.error(
        JSON.stringify({
          event: schemaMaintenanceReadOnly
            ? 'localDb.ensureReady.packagedReadOnlyCompatibilityMismatch'
            : 'localDb.ensureReady.passiveMigrationMismatch',
          userId,
          dbPath: filePath,
          databaseVersion: compatibility.databaseVersion,
          checkoutVersion: compatibility.checkoutVersion,
          issues: compatibility.issues,
        }),
      );
      closeDbConnection({ preserveSchemaMigrationLease: !readerLeaseAcquiredThisCall });
      showFatalDialog(
        schemaMaintenanceReadOnly ? '安装版无法打开本地数据' : '当前开发版与本地数据版本不兼容',
        message,
        'MIGRATE_FAILED',
      );
      return { ready: false, error: { code: 'MIGRATE_FAILED', message } };
    }
    capturedMigrationSnapshot = migrationSnapshotScope.scope.get(path.resolve(getDrizzleDir()));
    if (schemaStartup.compatibility) {
      log.info(
        JSON.stringify({
          event: schemaMaintenanceReadOnly
            ? 'localDb.ensureReady.packagedReadOnlyCompatible'
            : 'localDb.ensureReady.passiveMigrationCompatible',
          userId,
          dbPath: filePath,
          schemaVersion: schemaStartup.compatibility.databaseVersion,
        }),
      );
    }
    if (startupWriterLease) {
      assertRuntimeDbAvailable(filePath);
      const current = getCurrentDbClientSnapshot();
      if (current?.userId !== userId || !current.client.isActiveWorkerFor?.(userId, filePath)) {
        reconcileStaleAsyncAskUserRowsAtStartup(db);
      }
    }
  } catch (err) {
    clearWorkerMigrationSnapshot();
    if (runtimeCorruptFiles.has(filePath)) {
      closeDbConnection({ skipOptimize: true, preserveSchemaMigrationLease: !readerLeaseAcquiredThisCall });
      throw runtimeCorruptFiles.get(filePath);
    }
    const message = err instanceof Error ? err.message : String(err);
    log.error(
      JSON.stringify({
        event: 'localDb.ensureReady.migrateFailed',
        userId,
        dbPath: filePath,
        message,
      }),
    );
    closeDbConnection({ skipOptimize: true, preserveSchemaMigrationLease: !readerLeaseAcquiredThisCall });
    showFatalDialog('本地数据库 schema 迁移失败', message, 'MIGRATE_FAILED');
    return { ready: false, error: { code: 'MIGRATE_FAILED', message } };
  } finally {
    migrationSnapshotScope.restore();
    startupWriterLease?.release();
    startupWriterLease = null;
  }

  try {
    const repaired = dialogueWorkspaceRoots().reduce(
      (count, root) => count + repairManagedDialogueWorkspaceSessions(db, root), 0,
    );
    if (repaired > 0) {
      log.info(
        JSON.stringify({
          event: 'localDb.ensureReady.managedDialogueWorkspaceRepair',
          userId,
          dbPath: filePath,
          repaired,
        }),
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(
      JSON.stringify({
        event: 'localDb.ensureReady.managedDialogueWorkspaceRepairFailed',
        userId,
        dbPath: filePath,
        message,
      }),
    );
  }

  repairImportedSessionTitlesAtStartup(db);

  try {
    initializeCodexHistoryPromptState(db);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(
      JSON.stringify({
        event: 'localDb.ensureReady.codexHistoryPromptInitFailed',
        userId,
        dbPath: filePath,
        message,
      }),
    );
  }

  if (vecResult.loaded) installDeletedTaskVectorCleanup(db);

  reconcileStrandedOrcaLeads(db);

  ensureCjkFtsTempTriggersInstalled(db);

  const corruption = runOptimize(0x10002);
  if (corruption) {
    markRuntimeDbCorrupt(userId, corruption);
    closeDbConnection({ skipOptimize: true, preserveSchemaMigrationLease: !readerLeaseAcquiredThisCall });
    throw corruption;
  }
  startOptimizeSchedule();
  if (capturedMigrationSnapshot) {
    publishWorkerMigrationSnapshot(
      capturedMigrationSnapshot,
      filePath,
      localDbHostUi().isPackaged(),
    );
  }

  log.info(JSON.stringify({ event: 'localDb.ensureReady.ok', userId, dbPath: filePath }));
  if (startupLease.kind === 'writer') localDbHostUi().ownerDatabaseReady?.(filePath);
  return { ready: true };
}

function openWithPragmas(filePath: string): Database.Database {
  const db = createBetterSqliteDatabase(filePath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma('temp_store = FILE');
    db.pragma('journal_size_limit = 67108864');
    db.pragma('wal_autocheckpoint = 4000');
    db.pragma('mmap_size = 268435456');
    db.pragma('cache_size = -65536');
    db.pragma('busy_timeout = 5000');
    db.pragma('analysis_limit = 1000');
    ensureCjkFtsTempTriggersInstalled(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
    }
    throw err;
  }
}

function runOptimize(mask?: number): Error | undefined {
  if (!_db || (_currentDbPath && runtimeCorruptFiles.has(_currentDbPath))) return;
  const t0 = performance.now();
  try {
    _db.pragma(mask !== undefined ? `optimize=${mask}` : 'optimize');
    log.info(
      JSON.stringify({
        event: 'localDb.optimize.ok',
        mask: mask ?? 'default',
        elapsedMs: Math.round(performance.now() - t0),
      }),
    );
  } catch (err) {
    log.error('PRAGMA optimize failed', err);
    if (isSqliteCorruption(err)) {
      return err instanceof Error ? err : Object.assign(new Error('SQLite corruption during optimize'), err);
    }
  }
}

function startOptimizeSchedule(): void {
  if (_optimizeTimer) return;
  _optimizeTimer = setInterval(() => runOptimize(), OPTIMIZE_INTERVAL_MS);
  _optimizeTimer.unref?.();
}

function stopOptimizeSchedule(): void {
  if (_optimizeTimer) {
    clearInterval(_optimizeTimer);
    _optimizeTimer = null;
  }
}

export function markRuntimeDbCorrupt(userId = _currentUserId, error?: Error): void {
  if (!userId) return;
  const filePath = dbPath(userId);
  if (!runtimeCorruptFiles.has(filePath)) {
    runtimeCorruptFiles.set(filePath, error ?? Object.assign(new Error('Database access stopped after SQLite corruption.'), { code: 'SQLITE_CORRUPT' }));
  }
  if (_currentDbPath === filePath) stopOptimizeSchedule();
  clearWorkerMigrationSnapshot();
}

export interface CloseDbOptions {
  preserveSchemaMigrationLease?: boolean;
  skipOptimize?: boolean;
  recoverRuntimeCorruptionForUserId?: string;
}

export function closeDb(options: CloseDbOptions = {}): void {
  const recoveringOwner = options.recoverRuntimeCorruptionForUserId;
  if (recoveringOwner) {
    const filePath = dbPath(recoveringOwner);
    if (!runtimeCorruptFiles.has(filePath)) return;
    if (_currentUserId && _currentUserId !== recoveringOwner) {
      runtimeCorruptFiles.delete(filePath);
      return;
    }
  }
  closeDbConnection(options);
  if (!options.preserveSchemaMigrationLease) clearWorkspaceProfile();
}

function closeDbConnection(options: CloseDbOptions): void {
  const recoveringOwner = options.recoverRuntimeCorruptionForUserId;
  stopOptimizeSchedule();
  if (!options.skipOptimize) runOptimize();
  try {
    _db?.close();
  } catch (error) {
    if (options.skipOptimize) throw error;
  }
  _db = null;
  if (recoveringOwner) runtimeCorruptFiles.delete(dbPath(recoveringOwner));
  _drizzle = null;
  _currentUserId = null;
  _currentDbPath = null;
  if (!options.preserveSchemaMigrationLease) {
    schemaMigrationReaderLeaseLifecycle.closeConnection(false);
  }
  resetSqliteVecState();
}

async function handleSchemaDrift(filePath: string): Promise<void> {
  const db = _db;
  if (!db) return;
  try {
    let drift = detectSchemaDrift(db);
    if (drift.status === 'unknown') {
      log.warn(
        JSON.stringify({
          event: 'localDb.schemaDrift.unknown',
        }),
      );
    }

    const compatibility = reconcileKnownEquivalentMigrationHashes(db, drift);
    drift = compatibility.report;
    if (compatibility.reconciled.length > 0) {
      log.warn(
        JSON.stringify({
          event: 'localDb.schemaDrift.compatibility.reconciled',
          entries: compatibility.reconciled,
        }),
      );
    }
    for (const failure of compatibility.failures) {
      log.error(
        JSON.stringify({
          event: 'localDb.schemaDrift.compatibility.failed',
          seq: failure.entry.seq,
          fileName: failure.entry.fileName,
          error: failure.error instanceof Error ? failure.error.message : String(failure.error),
        }),
      );
    }

    if (localDbHostUi().isPackaged()) {
      if (drift.status === 'drifted') {
        log.warn(
          JSON.stringify({
            event: 'localDb.schemaDrift.release.detected',
            entries: drift.entries.map((e) => ({
              seq: e.seq,
              fileName: e.fileName,
              kind: e.kind,
            })),
          }),
        );
        const payload = {
          driftedFiles: drift.entries.map((e) => e.fileName),
        };
        localDbHostUi().broadcast('local-db:schema-drift-warning', payload);
      }
      return;
    }

    if (drift.status === 'drifted') {
      log.warn(
        JSON.stringify({
          event: 'localDb.schemaDrift.dev.detected',
          entries: drift.entries.map((e) => ({
            seq: e.seq,
            fileName: e.fileName,
            kind: e.kind,
            recordedHash: e.recordedHash,
            currentHash: e.currentHash,
          })),
        }),
      );
    }

    let diskHint = '';
    const guardedRepair = await repairSchemaDriftWithBackup(db, {
      beforeBackup: () => {
        diskHint = prepareBackupDiskSpace(filePath);
      },
      backup: async () => {
        try {
          const backupResult = await backupDb(db, filePath);
          if (typeof backupResult === 'string') {
            log.warn(
              JSON.stringify({
                event: 'localDb.schemaDrift.dev.backup.ok',
                backupPath: backupResult,
              }),
            );
          }
          return backupResult;
        } catch (err) {
          log.warn(
            JSON.stringify({
              event: 'localDb.schemaDrift.dev.backup.failed',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
          return null;
        }
      },
      isConnectionCurrent: () => _db === db && !runtimeCorruptFiles.has(filePath),
      afterApply: () => {
        pruneMigrationBackupsToBudget(filePath);
      },
    });

    if (guardedRepair.outcome === 'backup-failed') {
      log.warn(
        JSON.stringify({
          event: 'localDb.schemaDrift.dev.backup.failed',
          diskHint,
          plannedActions: guardedRepair.plan.actions.length,
        }),
      );
      return;
    }

    if (guardedRepair.outcome === 'connection-changed') {
      log.warn(JSON.stringify({ event: 'localDb.schemaDrift.connectionChangedDuringDrift' }));
      return;
    }

    const repair = guardedRepair.report;

    if (repair && repair.residual.length > 0) {
      log.error(
        JSON.stringify({
          event: 'localDb.schemaDrift.dev.residual',
          residual: repair.residual,
        }),
      );
      promptDevNukeOnResidual(filePath, repair.residual);
    }
  } catch (err) {
    log.error(
      JSON.stringify({
        event: 'localDb.schemaDrift.fatal',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

function promptDevNukeOnResidual(
  filePath: string,
  residual: { table: string; kind: string; detail: string }[],
): void {
  try {
    const detail = residual
      .slice(0, 10)
      .map((r) => `[${r.table}] ${r.kind} — ${r.detail}`)
      .join('\n');
    log.warn(
      JSON.stringify({
        event: 'localDb.schemaDrift.dev.residual',
        title: '本地 DB schema 仍有残留不一致',
        detail,
        note: '反射自愈无法修复这些不一致；Nuke 会把当前 DB 改名为 .bak.nuke-<时间> 并重建。',
      }),
    );
    const choice = localDbHostUi().showMessageBoxSync({
      buttons: ['Nuke 重建', '忽略继续'],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice !== 0) {
      log.warn(JSON.stringify({ event: 'localDb.schemaDrift.dev.nuke.declined' }));
      return;
    }
    closeDb();
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const nukePath = `${filePath}.bak.nuke-${ts}`;
    fs.renameSync(filePath, nukePath);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${filePath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          fs.renameSync(sidecar, `${nukePath}${suffix}`);
        } catch {
        }
      }
    }
    log.warn(
      JSON.stringify({
        event: 'localDb.schemaDrift.dev.nuke.done',
        nukePath,
      }),
    );
    localDbHostUi().showInfo(
      '本地 DB 已 nuke',
      `当前 DB 已重命名为:\n${nukePath}\n\n请重启应用,下次启动会建一个空库并跑全套 migration。`,
    );
    localDbHostUi().exitApp(0);
  } catch (err) {
    log.error(
      JSON.stringify({
        event: 'localDb.schemaDrift.dev.nuke.failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

function showFatalDialog(title: string, detail: string, code: EnsureReadyErrorCode): void {
  recordDesktopDevLocalDbStartupResult({
    ready: false,
    error: { code, message: detail },
  });
  if (!shouldShowNativeFatalDialog(code)) {
    log.error(JSON.stringify({ event: 'localDb.fatal.rendererOwned', code, title, detail }));
    return;
  }
  try {
    localDbHostUi().reportFatal(title, detail, code);
  } catch (err) {
    log.error('showFatalDialog failed', err);
  }
}
