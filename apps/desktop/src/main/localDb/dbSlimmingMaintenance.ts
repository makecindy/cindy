import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import { compactToolCardResult } from '../../shared/toolResultPersistCap.js';
import { openMaintenanceDirectory, type MaintenanceDirectory } from '../utils/maintenanceDirectory.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatDbstatDiagnosticSummary,
  inspectDatabaseFragmentation,
  type DbstatDiagnosticSummary,
} from './dbFragmentationDiagnostics.js';
import { DB_SLIMMING_TOOL_RESULT_MIN_BYTES } from './dbSlimmingScan.js';
import { clearAllChatCacheTables } from './worker/opHandlers/chatCacheTx.js';
import { compactOfflineBotHistoryAndTranscripts } from './worker/opHandlers/toolResultCompactionTx.js';

import type {
  DbSlimmingFailureReason,
  DbSlimmingMaintenanceProgress,
} from '../../shared/localDbMaintenance';
import {
  isSafeTurnChangeSetSessionId,
  turnChangeSetSessionDirectory,
} from '../turn-change-set/storagePaths';
import { createBetterSqliteDatabase, restrictDbFilePermissions } from './betterSqliteFactory';
import {
  adoptDbSlimmingBackup,
  clearDbSlimmingRequest,
  readDbSlimmingResult,
  type DbSlimmingRequestRecord,
  type DbSlimmingResultRecord,
  writeDbSlimmingRequest,
  writeDbSlimmingResult,
} from './maintenanceStore';
import { SESSION_LIST_IM_CHANNEL_SQL } from './sessionListProjection.sql';
import { CLOSE_SHARED_TASKS_FOR_SESSION_SQL } from './sharedTaskClosureSql';

import { dbSlimmingTemporaryBytesRequired, directoryFreeBytes, estimateDbFilesBytes, TEMP_SPACE_MARGIN_BYTES } from './dbSlimmingSpace.js';
export { dbSlimmingTemporaryBytesRequired, dbVolumeFreeBytes, estimateDbFilesBytes } from './dbSlimmingSpace.js';
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export interface DbSlimmingMaintenanceLog {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

export interface RunDbSlimmingMaintenanceOptions {
  userDataDir: string;
  dbFilePath: string;
  request: DbSlimmingRequestRecord;
  loadVectorExtension?: (db: Database.Database) => boolean;
  now?: () => number;
  log: DbSlimmingMaintenanceLog;
  signal?: AbortSignal;
  onProgress?: (progress: DbSlimmingMaintenanceProgress) => void;
  beforeReplacement?: () => Promise<void>;
}

export interface RunDbSlimmingMaintenanceOutcome {
  result: DbSlimmingResultRecord;
  originalDatabaseReady: boolean;
}

interface MaintenancePaths {
  work: string;
  rollback: string;
  backupFinal: string | null;
  backupPrevious: string | null;
  backupCandidate: string | null;
  backupLocation: 'database-directory' | 'custom-directory' | undefined;
  defaultDirectoryBackup: boolean;
}

interface TargetCounts {
  activeTaskCount: number;
  activeTaskIds: string[];
  deletedTaskCount: number;
  archivedTaskCount: number;
  messageCount: number;
}

class DbSlimmingMaintenanceError extends Error {
  constructor(
    readonly reason: DbSlimmingFailureReason,
    message: string,
    readonly originalDatabaseReady = true,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DbSlimmingMaintenanceError';
  }
}

type RecoveryRequest = DbSlimmingRequestRecord & { originalDatabaseRestored?: boolean };

export function needsDbSlimmingRecovery(dbFilePath: string, request: DbSlimmingRequestRecord): boolean {
  if (request.phase !== 'scheduled' || request.displacedRollbackVerified === true) return true;
  const { rollback, work } = maintenancePaths(dbFilePath, request);
  return (
    hasDisplacedStaging(work) ||
    pathExistsNoFollow(rollback) ||
    (!pathExistsNoFollow(dbFilePath) && [work, dbFilePath + '.slimming-backup'].some(file => pathExistsNoFollow(file)))
  );
}

export function canCancelDbSlimmingMaintenance(dbFilePath: string, request: DbSlimmingRequestRecord): boolean {
  try {
    return !needsDbSlimmingRecovery(dbFilePath, request);
  } catch {
    return false;
  }
}

export function hasRestoredScheduledDatabase(dbFilePath: string, request: RecoveryRequest): boolean {
  if (request.originalDatabaseRestored !== true) return false;
  try {
    return !needsDbSlimmingRecovery(dbFilePath, request) && verifyDatabaseFile(dbFilePath);
  } catch {
    return false;
  }
}

function probeRecoveryNeeded(dbFilePath: string, request: DbSlimmingRequestRecord): boolean {
  try {
    return needsDbSlimmingRecovery(dbFilePath, request);
  } catch (probeError) {
    throw new DbSlimmingMaintenanceError(
      'recovery-failed',
      probeError instanceof Error ? probeError.message : 'database recovery state could not be inspected',
      false,
      { cause: probeError },
    );
  }
}

export async function runDbSlimmingMaintenance(
  options: RunDbSlimmingMaintenanceOptions,
): Promise<RunDbSlimmingMaintenanceOutcome> {
  const now = options.now ?? Date.now;
  const pending: RecoveryRequest = options.request;
  const { displacedRollbackVerified, ...unverifiedRequest } = pending;
  let request: RecoveryRequest = unverifiedRequest;
  let originalDatabaseRestored = hasRestoredScheduledDatabase(options.dbFilePath, pending);
  let replacementInstalled = request.phase === 'replacement-installed';
  let committed = request.phase === 'committed';

  reportProgress(options, 'preparing', 2, canCancelDbSlimmingMaintenance(options.dbFilePath, pending));

  const { paths, pinned, backupFailure } = resolveBackupPaths(options.dbFilePath, request);
  const checkpointDisplacedRollback = () => writeDbSlimmingRequest(options.userDataDir, {
    ...request,
    displacedRollbackVerified: true,
  });
  try {
    let resumedDisplacedRollback = false;
    try {
      if (displacedRollbackVerified === true || hasDisplacedStaging(paths.work)) {
        let verifiedRollbackPersisted =
          request.phase === 'rollback-completed' && displacedRollbackVerified === true;
        const persistVerifiedRollback = (): void => {
          if (verifiedRollbackPersisted) return;
          const nextRequest: RecoveryRequest = {
            ...request,
            phase: 'rollback-completed',
            rollbackFailureReason: request.rollbackFailureReason ?? 'cleanup-failed',
            originalDatabaseRestored: true,
            displacedRollbackVerified: true,
          };
          writeDbSlimmingRequest(options.userDataDir, nextRequest);
          request = nextRequest;
          verifiedRollbackPersisted = true;
        };
        await verifyInterruptedDisplacedRollback(
          options.dbFilePath,
          paths,
          pending,
          options.log,
          persistVerifiedRollback,
        );
        persistVerifiedRollback();
        resumedDisplacedRollback = true;
      }
    } catch (probeError) {
      throw new DbSlimmingMaintenanceError(
        'recovery-failed',
        probeError instanceof Error ? probeError.message : 'database recovery state could not be inspected',
        false,
        { cause: probeError },
      );
    }
    if (request.phase === 'replacement-installed' && fs.existsSync(paths.work) && fs.existsSync(options.dbFilePath)) {
      const previous = readDbSlimmingResult(options.userDataDir);
      request = {
        ...request,
        phase: 'rollback-completed',
        originalDatabaseRestored: previous?.id === request.id && previous.ownerId === request.ownerId &&
          previous.status === 'failed' && previous.originalDatabaseRestored,
        rollbackFailureReason: request.rollbackFailureReason ?? 'recovery-failed',
      };
      writeDbSlimmingRequest(options.userDataDir, request);
    }

    if (request.phase === 'rollback-completed') {
      const originalDatabaseReady = resumedDisplacedRollback || verifyDatabaseFile(options.dbFilePath);
      const result: DbSlimmingResultRecord = {
        id: request.id,
        ownerId: request.ownerId,
        status: 'failed',
        finishedAt: now(),
        archiveAgeMonths: request.archiveAgeMonths,
        reason: originalDatabaseReady
          ? (request.rollbackFailureReason ?? 'recovery-failed')
          : 'recovery-failed',
        originalDatabaseRestored: originalDatabaseReady && request.originalDatabaseRestored === true,
      };
      try {
        writeDbSlimmingResult(options.userDataDir, result);
      } catch (error) {
        options.log.warn('database slimming rollback result could not be persisted', {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return { result, originalDatabaseReady };
      }
      if (originalDatabaseReady && (
        (resumedDisplacedRollback && !removeDatabaseFamily(displacedStagingBase(paths.work))) ||
        !finalizeFailedCleanup(options.userDataDir, paths)
      )) {
        options.log.warn('database slimming rollback cleanup will be retried', {
          requestId: request.id,
        });
      }
      return { result, originalDatabaseReady };
    }

    if (request.phase === 'committed') {
      if (!verifyDatabaseFile(options.dbFilePath)) {
        throw new DbSlimmingMaintenanceError(
          'recovery-failed',
          'committed replacement database is invalid',
          false,
        );
      }
      let result: DbSlimmingResultRecord | null = null;
      try {
        result = readDbSlimmingResult(options.userDataDir);
      } catch (error) {
        options.log.warn('committed database slimming result could not be read', {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (
        !result ||
        result.id !== request.id ||
        result.ownerId !== request.ownerId ||
        result.status !== 'completed'
      ) {
        if (backupFailure) {
          result = {
            id: request.id, ownerId: request.ownerId, status: 'failed', finishedAt: now(),
            archiveAgeMonths: request.archiveAgeMonths, reason: backupFailure.reason, originalDatabaseRestored: false,
          };
        } else {
          registerInstalledBackup(options, request, paths);
          result = completedResult(request, paths, options.dbFilePath, now());
        }
        writeDbSlimmingResult(options.userDataDir, result);
      }
      try {
        finalizeCommittedCleanup(options.userDataDir, paths, request.activeTaskIds);
      } catch (error) {
        options.log.warn('database slimming committed cleanup will be retried', {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { result, originalDatabaseReady: true };
    }

    if (
      request.phase === 'swap-prepared' ||
      (request.phase === 'scheduled' && probeRecoveryNeeded(options.dbFilePath, request))
    ) {
      let restored = false;
      try {
        restored = restoreOriginalDatabase(options.dbFilePath, paths, options.log, checkpointDisplacedRollback);
      } catch (restoreError) {
        throw new DbSlimmingMaintenanceError(
          'recovery-failed',
          restoreError instanceof Error ? restoreError.message : 'original database could not be restored',
          false,
          { cause: restoreError },
        );
      }
      const { replacementDigest: _staleReplacementDigest, ...scheduledBase } = request;
      const nextRequest: RecoveryRequest = {
        ...scheduledBase,
        phase: 'scheduled',
        originalDatabaseRestored: restored || request.originalDatabaseRestored === true,
      };
      if (probeRecoveryNeeded(options.dbFilePath, nextRequest)) {
        throw new DbSlimmingMaintenanceError(
          'recovery-failed',
          'database cleanup still has unresolved recovery artifacts',
          false,
        );
      }
      originalDatabaseRestored = nextRequest.originalDatabaseRestored === true;
      writeDbSlimmingRequest(options.userDataDir, nextRequest);
      request = nextRequest;
    } else if (request.phase === 'replacement-installed') {
      if (!verifyDatabaseFile(options.dbFilePath)) {
        throw new DbSlimmingMaintenanceError(
          'integrity-check-failed',
          'replacement database did not pass startup recovery validation',
        );
      }
      if (backupFailure) throw backupFailure;
      registerInstalledBackup(options, request, paths);
      const recoveredResult = completedResult(request, paths, options.dbFilePath, now());
      try {
        writeDbSlimmingResult(options.userDataDir, recoveredResult);
      } catch (error) {
        options.log.warn('database slimming recovery result could not be persisted', {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return { result: recoveredResult, originalDatabaseReady: true };
      }
      request = { ...request, phase: 'committed' };
      try {
        writeDbSlimmingRequest(options.userDataDir, request);
        committed = true;
        finalizeCommittedCleanup(options.userDataDir, paths, request.activeTaskIds);
      } catch (error) {
        options.log.warn('database slimming recovery cleanup will be retried', {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { result: recoveredResult, originalDatabaseReady: true };
    }

    if (probeRecoveryNeeded(options.dbFilePath, request)) {
      throw new DbSlimmingMaintenanceError('recovery-failed', 'scheduled database cleanup has unresolved recovery artifacts', false);
    }
    if (backupFailure) throw backupFailure;
    recoverInterruptedCustomBackupInstall(paths);
    cleanupUncommittedArtifacts(paths);
    assertMaintenanceSpace(options.dbFilePath, request, paths);
    reportProgress(options, 'preparing', 5, true);

    const beforeBytes = estimateDbFilesBytes(options.dbFilePath);
    const { replacementDigest: _staleReplacementDigest, ...freshRequest } = request;
    request = { ...freshRequest, beforeBytes };
    writeDbSlimmingRequest(options.userDataDir, request);

    const source = openSourceDatabase(options.dbFilePath);
    try {
      if (paths.backupCandidate && paths.backupFinal) {
        reportProgress(options, 'backing-up', 7, true);
        await createAndInstallCustomBackup(source, paths, options.log, (fraction) => {
          reportProgress(options, 'backing-up', 7 + fraction * 13, true);
        });
        registerInstalledBackup(options, request, paths, true);
      }
      removeDatabaseFamily(paths.work);
      try {
        const progressStart = paths.backupCandidate ? 20 : 7;
        const progressSpan = paths.backupCandidate ? 20 : 33;
        reportProgress(options, 'copying', progressStart, true);
        await source.backup(paths.work, {
          progress: (progress) => {
            const fraction = backupFraction(progress);
            reportProgress(
              options,
              'copying',
              progressStart + fraction * progressSpan,
              true,
            );
            return 4_096;
          },
        });
      } catch (error) {
        throw new DbSlimmingMaintenanceError('cleanup-failed', 'working copy failed', true, {
          cause: error,
        });
      }
    } finally {
      source.close();
    }

    const targetCounts = compactWorkingCopy(paths.work, request, options);
    const replacementDigest = await databaseFileDigest(paths.work);
    request = { ...request, ...targetCounts };
    writeDbSlimmingRequest(options.userDataDir, request);

    reportProgress(options, 'finalizing', 96, false);
    await options.beforeReplacement?.();
    request = { ...request, phase: 'swap-prepared', replacementDigest };
    writeDbSlimmingRequest(options.userDataDir, request);
    installReplacement(options.dbFilePath, paths);
    replacementInstalled = true;

    originalDatabaseRestored = false;
    request = { ...request, phase: 'replacement-installed', originalDatabaseRestored };
    writeDbSlimmingRequest(options.userDataDir, request);
    registerInstalledBackup(options, request, paths, true);

    const result = completedResult(request, paths, options.dbFilePath, now());
    try {
      writeDbSlimmingResult(options.userDataDir, result);
    } catch (error) {
      options.log.warn('database slimming result could not be persisted', {
        requestId: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return { result, originalDatabaseReady: true };
    }
    request = { ...request, phase: 'committed' };
    try {
      writeDbSlimmingRequest(options.userDataDir, request);
      committed = true;
      finalizeCommittedCleanup(options.userDataDir, paths, request.activeTaskIds);
    } catch (error) {
      options.log.warn('database slimming committed cleanup will be retried', {
        requestId: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    options.log.info('database slimming completed', {
      requestId: request.id,
      activeTasks: request.activeTaskCount ?? 0,
      deletedTasks: request.deletedTaskCount,
      archivedTasks: request.archivedTaskCount,
      messages: request.messageCount,
      reclaimedBytes: result.reclaimedBytes,
      backupCreated: result.backupCreated,
    });
    reportProgress(options, 'finalizing', 100, false);
    return { result, originalDatabaseReady: true };
  } catch (error) {
    const maintenanceError = normalizeMaintenanceError(error);
    let originalDatabaseReady = maintenanceError.originalDatabaseReady;
    let rollbackMarkerDurable = false;
    let recoveryStateDurable = true;
    if (
      !committed &&
      maintenanceError.reason !== 'recovery-failed' &&
      (replacementInstalled || request.phase === 'swap-prepared')
    ) {
      try {
        const restored = restoreOriginalDatabase(options.dbFilePath, paths, options.log, checkpointDisplacedRollback);
        originalDatabaseRestored = restored || originalDatabaseRestored;
        originalDatabaseReady = true;
      } catch (restoreError) {
        originalDatabaseReady = false;
        options.log.error('database slimming rollback failed', {
          requestId: request.id,
          error: restoreError instanceof Error ? restoreError.message : String(restoreError),
        });
      }
      if (originalDatabaseReady) {
        try {
          request = {
            ...request,
            phase: 'rollback-completed',
            rollbackFailureReason: maintenanceError.reason,
            originalDatabaseRestored,
          };
          writeDbSlimmingRequest(options.userDataDir, request);
          rollbackMarkerDurable = true;
        } catch (markerError) {
          recoveryStateDurable = false;
          options.log.warn('database slimming rollback marker could not be advanced', {
            requestId: request.id,
            error: markerError instanceof Error ? markerError.message : String(markerError),
          });
        }
      }
    }
    const result: DbSlimmingResultRecord = {
      id: request.id,
      ownerId: request.ownerId,
      status: 'failed',
      finishedAt: now(),
      archiveAgeMonths: request.archiveAgeMonths,
      reason: originalDatabaseReady ? maintenanceError.reason : 'recovery-failed',
      originalDatabaseRestored: !committed && originalDatabaseReady && originalDatabaseRestored,
    };
    let resultPersisted = false;
    try {
      writeDbSlimmingResult(options.userDataDir, result);
      resultPersisted = true;
    } catch (resultError) {
      options.log.warn('database slimming result marker could not be written', {
        requestId: request.id,
        error: resultError instanceof Error ? resultError.message : String(resultError),
      });
    }
    if (originalDatabaseReady && recoveryStateDurable) {
      if (rollbackMarkerDurable) {
        if (resultPersisted && !finalizeFailedCleanup(options.userDataDir, paths)) {
          options.log.warn('database slimming rollback cleanup will be retried', {
            requestId: request.id,
          });
        }
      } else if (resultPersisted && !finalizeFailedCleanup(options.userDataDir, paths)) {
        options.log.warn('database slimming failed cleanup will be retried', {
          requestId: request.id,
        });
      }
    }
    options.log.error('database slimming failed', {
      requestId: request.id,
      reason: result.reason,
      originalDatabaseReady: originalDatabaseReady && recoveryStateDurable,
      error: maintenanceError.message,
    });
    return { result, originalDatabaseReady: originalDatabaseReady && recoveryStateDurable };
  } finally { pinned?.close(); }
}

function resolveBackupPaths(dbFilePath: string, request: DbSlimmingRequestRecord): {
  paths: MaintenancePaths;
  pinned?: MaintenanceDirectory;
  backupFailure?: DbSlimmingMaintenanceError;
} {
  if (!request.backupEnabled || !request.backupDirectory) return { paths: maintenancePaths(dbFilePath, request) };
  let pinned: MaintenanceDirectory | undefined;
  try {
    if (!request.backupDirectoryIdentity) throw Error('Backup directory authorization is missing');
    pinned = openMaintenanceDirectory(request.backupDirectory, { expectedIdentity: request.backupDirectoryIdentity });
    if (pinned.identity !== request.backupDirectoryIdentity) throw Error('Backup directory authorization changed');
    return { paths: maintenancePaths(dbFilePath, request, pinned.path), pinned };
  } catch (cause) {
    pinned?.close();
    const { defaultDirectoryBackup } = maintenancePaths(dbFilePath, request);
    return {
      paths: maintenancePaths(dbFilePath, { ...request, backupEnabled: defaultDirectoryBackup, backupDirectory: undefined }),
      backupFailure: new DbSlimmingMaintenanceError('backup-failed', 'Selected backup directory is unavailable', true, { cause }),
    };
  }
}

function maintenancePaths(
  dbFilePath: string,
  request: DbSlimmingRequestRecord,
  physicalBackupDir?: string,
): MaintenancePaths {
  const dbDir = path.dirname(dbFilePath);
  const customBackupDir = request.backupDirectory
    ? path.resolve(request.backupDirectory)
    : undefined;
  const defaultDirectoryBackup =
    request.backupEnabled &&
    (!customBackupDir || pathsEqual(customBackupDir, path.resolve(dbDir)));
  const backupDir = request.backupEnabled ? (physicalBackupDir ?? customBackupDir ?? dbDir) : null;
  const backupFinal = backupDir
    ? path.join(backupDir, `${path.basename(dbFilePath)}.slimming-backup`)
    : null;
  return {
    work: `${dbFilePath}.slimming-${request.id}.work`,
    rollback: `${dbFilePath}.slimming-${request.id}.rollback`,
    backupFinal,
    backupPrevious: backupFinal ? `${backupFinal}.${request.id}.previous` : null,
    backupCandidate:
      request.backupEnabled && !defaultDirectoryBackup && backupFinal
        ? `${backupFinal}.${request.id}.candidate`
        : null,
    backupLocation: request.backupEnabled
      ? defaultDirectoryBackup
        ? 'database-directory'
        : 'custom-directory'
      : undefined,
    defaultDirectoryBackup,
  };
}

function assertMaintenanceSpace(
  dbFilePath: string,
  request: DbSlimmingRequestRecord,
  paths: MaintenancePaths,
): void {
  const databaseBytes = Math.max(request.beforeBytes, estimateDbFilesBytes(dbFilePath));
  const dbDir = path.dirname(dbFilePath);
  let required = dbSlimmingTemporaryBytesRequired(databaseBytes);
  const backupDir = paths.backupCandidate ? path.dirname(paths.backupCandidate) : null;
  if (backupDir) {
    let backupDirStat: fs.Stats;
    try {
      backupDirStat = fs.statSync(backupDir);
    } catch (error) {
      throw new DbSlimmingMaintenanceError(
        'backup-failed',
        'backup destination is unavailable',
        true,
        { cause: error },
      );
    }
    if (!backupDirStat.isDirectory()) {
      throw new DbSlimmingMaintenanceError('backup-failed', 'backup destination is not a directory');
    }
  }
  const sharesVolume = backupDir !== null && directoriesShareVolume(dbDir, backupDir);
  if (sharesVolume) {
    required += databaseBytes;
  }
  assertVolumeSpace(dbDir, 'database', required);
  if (backupDir && !sharesVolume) {
    assertVolumeSpace(backupDir, 'backup', databaseBytes + TEMP_SPACE_MARGIN_BYTES);
  }
}

function assertVolumeSpace(directory: string, volume: 'database' | 'backup', required: number): void {
  const free = directoryFreeBytes(directory);
  if (free === null) {
    if (process.platform === 'linux') {
      throw new DbSlimmingMaintenanceError(
        volume === 'backup' ? 'backup-failed' : 'cleanup-failed',
        `could not measure free space on the ${volume} volume`,
      );
    }
    return;
  }
  if (free < required) {
    throw new DbSlimmingMaintenanceError(
      'insufficient-space',
      `${volume} volume needs ${required} bytes but only ${free} bytes are free`,
    );
  }
}

function openSourceDatabase(dbFilePath: string): Database.Database {
  let db: Database.Database;
  try {
    db = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
  } catch (error) {
    throw new DbSlimmingMaintenanceError(
      'cleanup-failed',
      'source database could not be opened',
      false,
      { cause: error },
    );
  }
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('wal_checkpoint(TRUNCATE)');
    verifyOpenDatabase(db);
    restrictDbFilePermissions(dbFilePath);
    return db;
  } catch (error) {
    db.close();
    throw new DbSlimmingMaintenanceError('integrity-check-failed', 'source database is invalid', true, {
      cause: error,
    });
  }
}

async function createAndInstallCustomBackup(
  source: Database.Database,
  paths: MaintenancePaths,
  log: DbSlimmingMaintenanceLog,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const candidate = paths.backupCandidate;
  const finalPath = paths.backupFinal;
  const previous = paths.backupPrevious;
  if (!candidate || !finalPath || !previous) return;
  removeDatabaseFamily(candidate);
  removeDatabaseFamily(previous);
  removeDatabaseFamily(paths.work);
  try {
    await source.backup(paths.work, {
      progress: (progress) => {
        onProgress?.(backupFraction(progress));
        return 4_096;
      },
    });
    if (!verifyDatabaseFile(paths.work)) {
      throw new Error('backup integrity check failed');
    }
    restrictDbFilePermissions(paths.work);
    await fs.promises.copyFile(paths.work, candidate, fs.constants.COPYFILE_EXCL);
    if (fs.existsSync(finalPath)) renameWithRetry(finalPath, previous);
    try {
      renameWithRetry(candidate, finalPath);
    } catch (error) {
      if (fs.existsSync(previous) && !fs.existsSync(finalPath)) {
        renameWithRetry(previous, finalPath);
      }
      throw error;
    }
    removeDatabaseFamily(previous);
    restrictDbFilePermissions(finalPath);
  } catch (error) {
    removeDatabaseFamily(candidate);
    log.warn('database slimming backup creation failed', {
      backupName: path.basename(finalPath),
      error: error instanceof Error ? error.message : String(error),
    });
    throw new DbSlimmingMaintenanceError('backup-failed', 'database backup failed', true, {
      cause: error,
    });
  }
}

function captureStorageDiagnostics(dbFilePath: string): DbstatDiagnosticSummary | null {
  try {
    return formatDbstatDiagnosticSummary(inspectDatabaseFragmentation(dbFilePath, { topLimit: 8 }));
  } catch {
    return null;
  }
}

function compactWorkingCopy(
  workPath: string,
  request: DbSlimmingRequestRecord,
  options: RunDbSlimmingMaintenanceOptions,
): TargetCounts {
  const vacuumPath = `${workPath}.vacuum`;
  removeDatabaseFamily(vacuumPath);
  const beforeDiagnostics = captureStorageDiagnostics(workPath);
  let db: Database.Database | null = createBetterSqliteDatabase(workPath, { fileMustExist: true });
  try {
    db.pragma('journal_mode = OFF');
    db.pragma('synchronous = OFF');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    if (tableExists(db, 'chat_messages_vec_v1')) {
      if (!options.loadVectorExtension?.(db)) {
        throw new DbSlimmingMaintenanceError(
          'cleanup-failed',
          'sqlite vector extension is required to clean message vectors',
        );
      }
    }

    db.exec('DROP TABLE IF EXISTS temp.db_slimming_targets');
    db.exec('CREATE TEMP TABLE db_slimming_targets (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    db.prepare(
      `INSERT INTO temp.db_slimming_targets (id, status)
       SELECT id, status
         FROM sessions
        WHERE ((status = 'deleted' AND updated_at <= ?)
           OR (status = 'archived' AND updated_at <= ?)
           OR (? = 1 AND status = 'active' AND updated_at <= ?))
          AND EXISTS (SELECT 1 FROM messages WHERE messages.session_id = sessions.id)`,
    ).run(
      request.archivedBeforeMs,
      request.archivedBeforeMs,
      request.includeActiveTasks === true ? 1 : 0,
      request.archivedBeforeMs,
    );

    const counts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN t.status = 'active' THEN 1 ELSE 0 END) AS activeTaskCount,
           SUM(CASE WHEN t.status = 'deleted' THEN 1 ELSE 0 END) AS deletedTaskCount,
           SUM(CASE WHEN t.status = 'archived' THEN 1 ELSE 0 END) AS archivedTaskCount,
           (SELECT COUNT(*)
              FROM messages m
              JOIN temp.db_slimming_targets target ON target.id = m.session_id) AS messageCount
         FROM temp.db_slimming_targets t`,
      )
      .get() as {
      activeTaskCount: number | null;
      deletedTaskCount: number | null;
      archivedTaskCount: number | null;
      messageCount: number;
    };
    const targetCounts: TargetCounts = {
      activeTaskCount: counts.activeTaskCount ?? 0,
      activeTaskIds: (
        db
          .prepare(
            "SELECT id FROM temp.db_slimming_targets WHERE status = 'active' ORDER BY id",
          )
          .all() as Array<{ id: string }>
      )
        .map(({ id }) => id)
        .filter(isSafeTurnChangeSetSessionId),
      deletedTaskCount: counts.deletedTaskCount ?? 0,
      archivedTaskCount: counts.archivedTaskCount ?? 0,
      messageCount: counts.messageCount ?? 0,
    };

    const activeDb = db;
    const messagesFtsDeleteTriggerSql = triggerSql(activeDb, 'messages_fts_delete');
    const sessionColumns = new Set(
      (
        activeDb.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    const listProjectionColumns = [
      'list_preview',
      'list_preview_role',
      'list_message_count',
    ].filter((column) => sessionColumns.has(column));
    let clearedChatCacheRows = 0;
    let compactedToolResultRows = 0;
    let compactedToolResultOriginalBytes = 0;
    let prunedSubagentTranscriptRows = 0;
    let prunedBotTranscriptRows = 0;
    reportProgress(options, 'cleaning', 44, true);
    const cleanup = activeDb.transaction(() => {
      if (messagesFtsDeleteTriggerSql) {
        activeDb.exec('DROP TRIGGER messages_fts_delete');
      }
      if (tableExists(activeDb, 'messages_fts')) {
        activeDb.exec(
          `DELETE FROM messages_fts
            WHERE session_id IN (SELECT id FROM temp.db_slimming_targets)`,
        );
      }
      if (tableExists(activeDb, 'messages_fts_rows')) {
        activeDb.exec(
          `DELETE FROM messages_fts_rows
            WHERE message_id IN (
              SELECT message.id
                FROM messages message
                JOIN temp.db_slimming_targets target ON target.id = message.session_id
            )`,
        );
      }
      if (
        tableExists(activeDb, 'chat_messages_vec_v1') &&
        tableExists(activeDb, 'embedding_jobs')
      ) {
        activeDb.exec(
          `DELETE FROM chat_messages_vec_v1
            WHERE rowid IN (
              SELECT job.rowid
                FROM embedding_jobs job
                JOIN messages message ON message.id = job.source_id
                JOIN temp.db_slimming_targets target ON target.id = message.session_id
               WHERE job.source = 'chat'
            )`,
        );
      }
      if (tableExists(activeDb, 'embedding_jobs')) {
        activeDb.exec(
          `DELETE FROM embedding_jobs
            WHERE source = 'chat'
              AND source_id IN (
                SELECT message.id
                  FROM messages message
                  JOIN temp.db_slimming_targets target ON target.id = message.session_id
              )`,
        );
      }
      if (sessionColumns.has('im_channel')) {
        activeDb.exec(
          `UPDATE sessions
              SET im_channel = ${SESSION_LIST_IM_CHANNEL_SQL}
            WHERE id IN (SELECT id FROM temp.db_slimming_targets WHERE status = 'archived')
              AND source IN ('desktop', 'plugin')
              AND (im_channel IS NULL OR im_channel = 'im')`,
        );
      }
      const botSlimming = compactOfflineBotHistoryAndTranscripts(activeDb, {
        compactedAt: Math.floor(request.scannedAt),
        toolResultMinBytes: DB_SLIMMING_TOOL_RESULT_MIN_BYTES,
        includeTempTargets: true,
        extractDiagnostics: extractToolResultDiagnostics,
        compactCardResult: compactToolCardResult,
      });
      compactedToolResultRows = botSlimming.compactedToolResultRows;
      compactedToolResultOriginalBytes = botSlimming.compactedToolResultOriginalBytes;
      prunedSubagentTranscriptRows = botSlimming.prunedSubagentTranscriptRows;
      prunedBotTranscriptRows = botSlimming.prunedBotTranscriptRows;
      activeDb.exec(
        `DELETE FROM messages
          WHERE session_id IN (SELECT id FROM temp.db_slimming_targets)`,
      );
      if (listProjectionColumns.length > 0) {
        activeDb.exec(
          `UPDATE sessions
              SET ${listProjectionColumns.map((column) => `${column} = NULL`).join(', ')}
            WHERE id IN (SELECT id FROM temp.db_slimming_targets)`,
        );
      }
      if (sessionColumns.has('cleared_at')) {
        activeDb
          .prepare(
            `UPDATE sessions
                SET cleared_at = MAX(COALESCE(cleared_at, 0), ?)
              WHERE id IN (
                SELECT id FROM temp.db_slimming_targets WHERE status = 'archived'
              )`,
          )
          .run(Math.floor(request.scannedAt));
      }
      if (request.includeActiveTasks === true) {
        if (tableExists(activeDb, 'session_goals')) {
          activeDb.exec(
            `DELETE FROM session_goals
              WHERE session_id IN (
                SELECT id FROM temp.db_slimming_targets WHERE status = 'active'
              )`,
          );
        }
        if (tableExists(activeDb, 'session_pr_refs')) {
          activeDb.exec(
            `DELETE FROM session_pr_refs
              WHERE session_id IN (
                SELECT id FROM temp.db_slimming_targets WHERE status = 'active'
              )`,
          );
        }
        const hasClearedAt = sessionColumns.has('cleared_at');
        const hasUpdatedAt = sessionColumns.has('updated_at');
        const activeResetAssignments = [
          sessionColumns.has('sdk_session_id') ? 'sdk_session_id = NULL' : null,
          sessionColumns.has('codex_plan_json') ? 'codex_plan_json = NULL' : null,
          sessionColumns.has('summary') ? 'summary = NULL' : null,
          hasClearedAt ? 'cleared_at = MAX(COALESCE(cleared_at, 0), ?)' : null,
          hasUpdatedAt ? 'updated_at = MAX(COALESCE(updated_at, 0), ?)' : null,
        ].filter((assignment): assignment is string => assignment !== null);
        const activeResetBoundaryParameters = [
          ...(hasClearedAt ? [Math.floor(request.scannedAt)] : []),
          ...(hasUpdatedAt ? [Math.floor(request.scannedAt)] : []),
        ];
        if (activeResetAssignments.length > 0) {
          activeDb
            .prepare(
              `UPDATE sessions
                SET ${activeResetAssignments.join(', ')}
              WHERE id IN (
                SELECT id FROM temp.db_slimming_targets WHERE status = 'active'
              )`,
            )
            .run(...activeResetBoundaryParameters);
        }
        activeDb.exec(
          `UPDATE sessions SET status = 'deleted'
            WHERE id IN (
              SELECT id FROM temp.db_slimming_targets WHERE status = 'active'
            )${sessionColumns.has('source') ? " AND COALESCE(source, '') != 'bot'" : ''}`,
        );
        if (tableExists(activeDb, 'agent_input_queue_snapshots')) {
          activeDb.exec(
            `DELETE FROM agent_input_queue_snapshots
              WHERE session_id IN (
                SELECT s.id FROM sessions s
                JOIN temp.db_slimming_targets t ON t.id = s.id
                WHERE t.status = 'active' AND s.status = 'deleted'
              )`,
          );
        }
        if (tableExists(activeDb, 'shared_task_events')) {
          const sharedTasks = activeDb
            .prepare(
              `SELECT DISTINCT e.session_id AS sessionId
               FROM shared_task_events e
               JOIN temp.db_slimming_targets t ON t.id = e.session_id
               JOIN sessions s ON s.id = t.id
              WHERE t.status = 'active' AND s.status = 'deleted'`,
            )
            .all() as Array<{ sessionId: string }>;
          const closeSharedTask = activeDb.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL);
          const commitPreparedClose = activeDb.prepare(
            `UPDATE shared_task_events SET terminal = 1
             WHERE session_id = ? AND kind = 'local-close' AND revision = 0 AND terminal = 0`,
          );
          for (const { sessionId } of sharedTasks) {
            closeSharedTask.run(Math.floor(request.scannedAt), sessionId);
            commitPreparedClose.run(sessionId);
          }
        }
      }
      clearedChatCacheRows = clearAllChatCacheTables(activeDb);
      if (messagesFtsDeleteTriggerSql) activeDb.exec(messagesFtsDeleteTriggerSql);
    });
    cleanup();

    db.exec('DROP TABLE temp.db_slimming_targets');
    reportProgress(options, 'compacting', 58, true);
    db.prepare('VACUUM INTO ?').run(vacuumPath);
    restrictDbFilePermissions(vacuumPath);
    db.close();
    db = null;
    reportProgress(options, 'verifying', 90, true);
    if (!verifyDatabaseFile(vacuumPath)) {
      throw new DbSlimmingMaintenanceError(
        'integrity-check-failed',
        'compacted working database did not pass integrity checks',
      );
    }
    restrictDbFilePermissions(vacuumPath);
    removeDatabaseFamily(workPath);
    renameWithRetry(vacuumPath, workPath);
    restrictDbFilePermissions(workPath);
    const afterDiagnostics = captureStorageDiagnostics(workPath);
    options.log.info('database slimming storage diagnostics', {
      requestId: request.id,
      clearedChatCacheRows,
      compactedToolResultRows,
      compactedToolResultOriginalBytes,
      prunedSubagentTranscriptRows,
      before: beforeDiagnostics,
      after: afterDiagnostics,
    });
    return {
      ...targetCounts,
      messageCount:
        targetCounts.messageCount
        + clearedChatCacheRows
        + compactedToolResultRows
        + prunedBotTranscriptRows,
    };
  } catch (error) {
    if (error instanceof DbSlimmingMaintenanceError) throw error;
    throw new DbSlimmingMaintenanceError('cleanup-failed', 'database cleanup failed', true, {
      cause: error,
    });
  } finally {
    db?.close();
    removeDatabaseFamily(vacuumPath);
  }
}

export function discardCancelledDbSlimmingMaintenance(
  userDataDir: string,
  dbFilePath: string,
  request: DbSlimmingRequestRecord,
): void {
  if (needsDbSlimmingRecovery(dbFilePath, request)) throw new Error('database recovery artifacts must be preserved');
  const { paths, pinned } = resolveBackupPaths(dbFilePath, request);
  try {
    recoverInterruptedCustomBackupInstall(paths);
    if (!cleanupUncommittedArtifacts(paths)) {
      throw new Error('cancelled database slimming artifacts could not be removed');
    }
    clearDbSlimmingRequestOrThrow(userDataDir);
  } finally { pinned?.close(); }
}

function reportProgress(
  options: RunDbSlimmingMaintenanceOptions,
  phase: DbSlimmingMaintenanceProgress['phase'],
  progress: number,
  cancellable: boolean,
): void {
  options.onProgress?.({
    phase,
    progress: Math.min(100, Math.max(0, progress)),
    cancellable,
  });
}

function backupFraction(progress: Database.BackupMetadata): number {
  if (progress.totalPages <= 0) return 0;
  return Math.min(1, Math.max(0, 1 - progress.remainingPages / progress.totalPages));
}

function installReplacement(dbFilePath: string, paths: MaintenancePaths): void {
  try {
    removeSidecars(dbFilePath);
    if (paths.defaultDirectoryBackup) {
      if (!paths.backupFinal || !paths.backupPrevious) {
        throw new Error('default backup paths are missing');
      }
      removeDatabaseFamily(paths.backupPrevious);
      if (fs.existsSync(paths.backupFinal)) {
        renameWithRetry(paths.backupFinal, paths.backupPrevious);
      }
      renameWithRetry(dbFilePath, paths.backupFinal);
      renameWithRetry(paths.work, dbFilePath);
      restrictDbFilePermissions(paths.backupFinal);
    } else {
      removeDatabaseFamily(paths.rollback);
      renameWithRetry(dbFilePath, paths.rollback);
      renameWithRetry(paths.work, dbFilePath);
    }
    restrictDbFilePermissions(dbFilePath);
  } catch (error) {
    throw new DbSlimmingMaintenanceError('replacement-failed', 'database replacement failed', true, {
      cause: error,
    });
  }
}

function lstatOrNull(filePath: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
}

function pathExistsNoFollow(filePath: string): boolean {
  return lstatOrNull(filePath) !== null;
}

function isRegularFile(filePath: string): boolean {
  const stat = lstatOrNull(filePath);
  return stat !== null && !stat.isSymbolicLink() && stat.isFile();
}

function isNonEmptyRegularFile(filePath: string): boolean {
  const stat = lstatOrNull(filePath);
  return stat !== null && !stat.isSymbolicLink() && stat.isFile() && stat.size > 0n;
}

function assertStandaloneDatabaseSnapshot(filePath: string, label: string): void {
  const stat = lstatOrNull(filePath);
  if (stat === null) throw new Error(`${label} is missing`);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
  if (stat.size <= 0n) {
    throw new Error(`${label} is empty`);
  }
  assertNoPendingDatabaseSidecars(filePath, label);
  if (!verifyDatabaseFile(filePath)) {
    throw new Error(`${label} failed integrity checks`);
  }
}

function assertNoPendingDatabaseSidecars(filePath: string, label: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarStat = lstatOrNull(`${filePath}${suffix}`);
    if (sidecarStat === null) continue;
    if (sidecarStat.isSymbolicLink() || !sidecarStat.isFile()) {
      throw new Error(`${label} sidecar must be a regular file`);
    }
    if (suffix !== '-shm' && sidecarStat.size > 0n) {
      throw new Error(`${label} has uncheckpointed sidecar state`);
    }
  }
}

function displacedStagingBase(workPath: string): string {
  return `${workPath}.displaced`;
}

function hasDisplacedStaging(workPath: string): boolean {
  const base = displacedStagingBase(workPath);
  return [base, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${base}${suffix}`)]
    .some((candidate) => pathExistsNoFollow(candidate));
}

async function databaseFileDigest(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyDisplacedCopy(
  displaced: string,
  original: string,
  work: string,
  expectedReplacementDigest?: string,
): Promise<void> {
  if (
    pathExistsNoFollow(work) ||
    !isNonEmptyRegularFile(displaced) ||
    !isNonEmptyRegularFile(original)
  ) {
    throw new Error('displaced recovery database could contain different data');
  }
  const displacedDigest = await databaseFileDigest(displaced);
  if (
    expectedReplacementDigest !== undefined &&
    displacedDigest === expectedReplacementDigest.toLowerCase()
  ) {
    return;
  }
  if (displacedDigest !== (await databaseFileDigest(original))) {
    throw new Error('displaced recovery database could contain different data');
  }
}

async function verifyInterruptedDisplacedRollback(
  dbFilePath: string,
  paths: MaintenancePaths,
  request: RecoveryRequest,
  log: DbSlimmingMaintenanceLog,
  persistVerifiedRollback: () => void,
): Promise<void> {
  if (request.phase === 'committed') throw new Error('committed cleanup has unexpected displaced recovery files');
  const displaced = displacedStagingBase(paths.work);
  const displacedExists = pathExistsNoFollow(displaced);
  if (displacedExists && !(request.displacedRollbackVerified === true ? isRegularFile(displaced) : isNonEmptyRegularFile(displaced))) {
    throw new Error(
      request.displacedRollbackVerified === true
        ? 'displaced recovery database must be a regular file'
        : 'displaced recovery database must be a non-empty regular file',
    );
  }
  assertNoPendingDatabaseSidecars(displaced, 'displaced recovery database');
  assertNoPendingDatabaseSidecars(paths.work, 'database cleanup working copy');
  assertNoPendingDatabaseSidecars(paths.rollback, 'database rollback source');
  const expectedReplacementDigest =
    request.phase === 'swap-prepared' ||
    request.phase === 'replacement-installed' ||
    request.phase === 'rollback-completed'
      ? request.replacementDigest
      : undefined;

  if (!pathExistsNoFollow(dbFilePath)) {
    if (!displacedExists || request.displacedRollbackVerified === true || request.phase === 'rollback-completed' ||
        SQLITE_SIDECAR_SUFFIXES.some((suffix) => pathExistsNoFollow(`${dbFilePath}${suffix}`))) {
      throw new Error('missing live database has unresolved recovery files');
    }
    const source = paths.defaultDirectoryBackup ? paths.backupFinal : paths.rollback;
    if (!source) throw new Error('missing live database has no rollback source');
    await verifyDisplacedCopy(displaced, source, paths.work, expectedReplacementDigest);
    restoreOriginalDatabase(dbFilePath, paths, log, persistVerifiedRollback);
    return;
  }

  if (
    pathExistsNoFollow(paths.rollback) ||
    (paths.defaultDirectoryBackup &&
      request.displacedRollbackVerified !== true &&
      (request.phase === 'swap-prepared' || request.phase === 'replacement-installed') &&
      paths.backupFinal !== null &&
      pathExistsNoFollow(paths.backupFinal))
  ) {
    throw new Error('live database has a competing rollback source');
  }
  if (request.displacedRollbackVerified !== true) {
    assertNoPendingDatabaseSidecars(dbFilePath, 'live database');
    await verifyDisplacedCopy(displaced, dbFilePath, paths.work, expectedReplacementDigest);
  }
  if (!verifyDatabaseFile(dbFilePath)) {
    throw new Error('live database failed integrity checks after interrupted rollback');
  }
  restrictDbFilePermissions(dbFilePath);
  if (paths.defaultDirectoryBackup && paths.backupPrevious && pathExistsNoFollow(paths.backupPrevious)) {
    const backup = paths.backupFinal;
    if (!backup || pathExistsNoFollow(backup)) throw new Error('interrupted rollback has competing backup files');
    assertNoPendingDatabaseSidecars(backup, 'database backup');
    assertStandaloneDatabaseSnapshot(paths.backupPrevious, 'previous database backup');
    persistVerifiedRollback();
    renameWithRetry(paths.backupPrevious, backup);
  }
}

function removeEmptyProbeSidecars(dbFilePath: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarPath = `${dbFilePath}${suffix}`;
    try {
      const stat = lstatOrNull(sidecarPath);
      if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue;
      if (suffix !== '-shm' && stat.size > 0n) continue;
      removeExactFile(sidecarPath);
    } catch {
    }
  }
}

function moveFamilyToDisplaced(
  fromBase: string,
  toBase: string,
): { restore: () => void } {
  const candidates = [fromBase, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${fromBase}${suffix}`)];
  const targets = [toBase, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${toBase}${suffix}`)];
  for (const target of targets) {
    if (pathExistsNoFollow(target)) {
      throw new Error('database recovery staging path already exists');
    }
  }
  const existingPairs: Array<{ from: string; to: string }> = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const stat = lstatOrNull(candidates[index]);
    if (stat === null) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('database recovery file must be a regular file');
    }
    existingPairs.push({ from: candidates[index], to: targets[index] });
  }
  const moved: Array<{ from: string; to: string }> = [];
  const restoreMoved = (): void => {
    for (let index = moved.length - 1; index >= 0; index -= 1) {
      const pair = moved[index];
      try {
        if (!pathExistsNoFollow(pair.from) && pathExistsNoFollow(pair.to)) {
          renameWithRetry(pair.to, pair.from);
        }
      } catch {
      }
    }
  };
  try {
    for (const pair of existingPairs) {
      renameWithRetry(pair.from, pair.to);
      moved.push(pair);
    }
  } catch (error) {
    restoreMoved();
    throw error;
  }
  return { restore: restoreMoved };
}

function installVerifiedSource(
  sourcePath: string,
  dbFilePath: string,
  workPath: string,
): { cleanupDisplaced: () => void; rollbackSwap: () => void } {
  const liveFamilyExists =
    pathExistsNoFollow(dbFilePath) ||
    SQLITE_SIDECAR_SUFFIXES.some((suffix) => pathExistsNoFollow(`${dbFilePath}${suffix}`));
  if (!liveFamilyExists) {
    renameWithRetry(sourcePath, dbFilePath);
    return {
      cleanupDisplaced: () => {},
      rollbackSwap: () => {
        let movedBack = false;
        try {
          if (pathExistsNoFollow(dbFilePath) && !pathExistsNoFollow(sourcePath)) {
            renameWithRetry(dbFilePath, sourcePath);
            movedBack = !pathExistsNoFollow(dbFilePath);
          }
        } catch {
          movedBack = false;
        }
        if (movedBack) removeEmptyProbeSidecars(dbFilePath);
      },
    };
  }
  const workFamilyExists =
    pathExistsNoFollow(workPath) ||
    SQLITE_SIDECAR_SUFFIXES.some((suffix) => pathExistsNoFollow(`${workPath}${suffix}`));
  const displacedBase = displacedStagingBase(workPath);
  const { restore: restoreLiveFamily } = moveFamilyToDisplaced(dbFilePath, displacedBase);
  try {
    renameWithRetry(sourcePath, dbFilePath);
  } catch (error) {
    restoreLiveFamily();
    throw error;
  }
  return {
    cleanupDisplaced: () => {
      if (workFamilyExists) {
        if (!removeDatabaseFamily(displacedBase)) throw new Error('displaced recovery files could not be removed');
        return;
      }
      if (pathExistsNoFollow(displacedBase)) {
        renameWithRetry(displacedBase, workPath);
      }
      removeSidecars(displacedBase);
      if (hasDisplacedStaging(workPath)) throw new Error('displaced recovery sidecars could not be removed');
    },
    rollbackSwap: () => {
      let movedBack = false;
      try {
        if (pathExistsNoFollow(dbFilePath) && !pathExistsNoFollow(sourcePath)) {
          renameWithRetry(dbFilePath, sourcePath);
          movedBack = !pathExistsNoFollow(dbFilePath);
        }
      } catch {
        movedBack = false;
      }
      if (!movedBack) return;
      removeEmptyProbeSidecars(dbFilePath);
      restoreLiveFamily();
    },
  };
}

function restoreOriginalDatabase(
  dbFilePath: string,
  paths: MaintenancePaths,
  log: DbSlimmingMaintenanceLog,
  checkpointDisplacedRollback?: () => void,
): boolean {
  let restored = false;
  let cleanupDisplaced: () => void = () => {};
  let rollbackSwap: () => void = () => {};
  const defaultBackup = paths.defaultDirectoryBackup ? paths.backupFinal : null;
  const replacementWasInstalled = pathExistsNoFollow(dbFilePath) && !pathExistsNoFollow(paths.work);
  if (paths.defaultDirectoryBackup) {
    if (!defaultBackup) throw new Error('default backup path is missing during rollback');
    if (lstatOrNull(paths.rollback)?.isSymbolicLink()) {
      throw new Error('original database rollback path must not be a symbolic link');
    }
    if (!pathExistsNoFollow(dbFilePath) || replacementWasInstalled) {
      assertStandaloneDatabaseSnapshot(defaultBackup, 'original database backup');
      ({ cleanupDisplaced, rollbackSwap } = installVerifiedSource(defaultBackup, dbFilePath, paths.work));
      restored = true;
    }
  } else {
    const rollbackStat = lstatOrNull(paths.rollback);
    if (rollbackStat?.isSymbolicLink()) {
      throw new Error('original database rollback path must not be a symbolic link');
    }
    const rollbackIsFile = rollbackStat !== null && rollbackStat.isFile();
    if (!pathExistsNoFollow(dbFilePath) || replacementWasInstalled || rollbackIsFile) {
      assertStandaloneDatabaseSnapshot(paths.rollback, 'original database rollback file');
      ({ cleanupDisplaced, rollbackSwap } = installVerifiedSource(paths.rollback, dbFilePath, paths.work));
      restored = true;
    }
  }
  try {
    if (!verifyDatabaseFile(dbFilePath)) throw new Error('original database could not be restored');
    restrictDbFilePermissions(dbFilePath);
    if (restored && hasDisplacedStaging(paths.work)) checkpointDisplacedRollback?.();
  } catch (error) {
    rollbackSwap();
    throw error;
  }
  if (defaultBackup && paths.backupPrevious && pathExistsNoFollow(paths.backupPrevious)) {
    assertStandaloneDatabaseSnapshot(paths.backupPrevious, 'previous database backup');
    renameWithRetry(paths.backupPrevious, defaultBackup);
  }
  cleanupDisplaced();
  if (restored) log.warn('database slimming replacement rolled back', { databaseName: path.basename(dbFilePath) });
  return restored;
}

function completedResult(
  request: DbSlimmingRequestRecord,
  paths: MaintenancePaths,
  dbFilePath: string,
  finishedAt: number,
): Extract<DbSlimmingResultRecord, { status: 'completed' }> {
  const afterBytes = estimateDbFilesBytes(dbFilePath);
  return {
    id: request.id,
    ownerId: request.ownerId,
    status: 'completed',
    finishedAt,
    archiveAgeMonths: request.archiveAgeMonths,
    activeTaskCount: request.activeTaskCount ?? 0,
    deletedTaskCount: request.deletedTaskCount,
    archivedTaskCount: request.archivedTaskCount,
    messageCount: request.messageCount,
    beforeBytes: request.beforeBytes,
    afterBytes,
    reclaimedBytes: Math.max(0, request.beforeBytes - afterBytes),
    backupCreated: request.backupEnabled,
    ...(paths.backupLocation ? { backupLocation: paths.backupLocation } : {}),
    ...(request.backupEnabled && paths.backupFinal
      ? { backupPath: request.backupDirectory ? path.join(request.backupDirectory, path.basename(paths.backupFinal)) : paths.backupFinal }
      : {}),
  };
}

function registerInstalledBackup(
  options: RunDbSlimmingMaintenanceOptions,
  request: DbSlimmingRequestRecord,
  paths: MaintenancePaths,
  alreadyVerified = false,
): void {
  if (!request.backupEnabled || !paths.backupFinal) return;
  if (!alreadyVerified && !verifyDatabaseFile(paths.backupFinal)) {
    throw new DbSlimmingMaintenanceError(
      'backup-failed',
      'installed database slimming backup did not pass integrity checks',
    );
  }
  try {
    adoptDbSlimmingBackup(options.userDataDir, request.ownerId, request.backupDirectory ? path.join(request.backupDirectory, path.basename(paths.backupFinal)) : paths.backupFinal);
  } catch (error) {
    throw new DbSlimmingMaintenanceError(
      'backup-failed',
      'database slimming backup retention state could not be committed',
      true,
      { cause: error },
    );
  }
}

function triggerSql(db: Database.Database, triggerName: string): string | null {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
    .get(triggerName) as { sql: string | null } | undefined;
  if (!row) return null;
  if (!row.sql) throw new Error(`trigger ${triggerName} has no restorable SQL`);
  return row.sql;
}

function verifyDatabaseFile(filePath: string): boolean {
  try {
    if (!isNonEmptyRegularFile(filePath)) return false;
  } catch {
    return false;
  }
  let db: Database.Database | null = null;
  try {
    db = createBetterSqliteDatabase(filePath, { readonly: true, fileMustExist: true });
    verifyOpenDatabase(db);
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
    }
  }
}

function verifyOpenDatabase(db: Database.Database): void {
  const quickCheck = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
  if (!quickCheck || Object.values(quickCheck)[0] !== 'ok') {
    throw new Error('PRAGMA quick_check failed');
  }
  const foreignKeyIssue = db.prepare('PRAGMA foreign_key_check').get();
  if (foreignKeyIssue) throw new Error('PRAGMA foreign_key_check failed');
}

function tableExists(db: Database.Database, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
      .get(tableName),
  );
}

function finalizeCommittedCleanup(
  userDataDir: string,
  paths: MaintenancePaths,
  activeTaskIds: string[] | undefined,
): void {
  for (const sessionId of activeTaskIds ?? []) {
    fs.rmSync(turnChangeSetSessionDirectory(userDataDir, sessionId), {
      recursive: true,
      force: true,
    });
  }
  if (!cleanupAfterCommit(paths)) {
    throw new Error('database slimming committed artifacts could not be removed');
  }
  clearDbSlimmingRequestOrThrow(userDataDir);
}

function finalizeFailedCleanup(userDataDir: string, paths: MaintenancePaths): boolean {
  return cleanupUncommittedArtifacts(paths) && clearDbSlimmingRequest(userDataDir);
}

function clearDbSlimmingRequestOrThrow(userDataDir: string): void {
  if (!clearDbSlimmingRequest(userDataDir)) {
    throw new Error('database slimming request marker could not be cleared');
  }
}

function cleanupAfterCommit(paths: MaintenancePaths): boolean {
  const artifacts = [
    paths.work,
    `${paths.work}.vacuum`,
    paths.rollback,
    paths.backupPrevious,
    paths.backupCandidate,
  ].filter((candidate): candidate is string => candidate !== null);
  return artifacts.map((candidate) => removeDatabaseFamily(candidate)).every(Boolean);
}

function recoverInterruptedCustomBackupInstall(paths: MaintenancePaths): void {
  if (!paths.backupCandidate || !paths.backupFinal || !paths.backupPrevious) return;
  if (!fs.existsSync(paths.backupPrevious)) return;
  try {
    if (!fs.existsSync(paths.backupFinal) || !verifyDatabaseFile(paths.backupFinal)) {
      removeDatabaseFamily(paths.backupFinal);
      renameWithRetry(paths.backupPrevious, paths.backupFinal);
    }
  } catch (error) {
    throw new DbSlimmingMaintenanceError(
      'backup-failed',
      'interrupted database slimming backup could not be recovered',
      true,
      { cause: error },
    );
  }
}

function cleanupUncommittedArtifacts(paths: MaintenancePaths): boolean {
  const artifacts = [
    paths.work,
    `${paths.work}.vacuum`,
    paths.rollback,
    paths.backupPrevious,
    paths.backupCandidate,
  ].filter((candidate): candidate is string => candidate !== null);
  return artifacts.map((candidate) => removeDatabaseFamily(candidate)).every(Boolean);
}

function removeDatabaseFamily(filePath: string): boolean {
  return [filePath, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${filePath}${suffix}`)]
    .map((candidate) => removeExactFile(candidate))
    .every(Boolean);
}

function removeSidecars(filePath: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) removeExactFile(`${filePath}${suffix}`);
}

function removeExactFile(filePath: string): boolean {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(filePath, { force: true });
      return !fs.existsSync(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 3 || !['EBUSY', 'EACCES', 'EPERM'].includes(code ?? '')) {
        return !fs.existsSync(filePath);
      }
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        20 * (attempt + 1),
      );
    }
  }
}

function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 3 || !['EBUSY', 'EACCES', 'ENOTEMPTY'].includes(code ?? '')) throw error;
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        20 * (attempt + 1),
      );
    }
  }
}

function pathsEqual(left: string, right: string): boolean {
  if (process.platform === 'win32') return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function directoriesShareVolume(left: string, right: string): boolean {
  if (process.platform === 'win32') {
    return pathsEqual(path.parse(path.resolve(left)).root, path.parse(path.resolve(right)).root);
  }
  try {
    return fs.statSync(left).dev === fs.statSync(right).dev;
  } catch {
    const leftRoot = path.parse(path.resolve(left)).root;
    const rightRoot = path.parse(path.resolve(right)).root;
    return pathsEqual(leftRoot, rightRoot);
  }
}

function normalizeMaintenanceError(error: unknown): DbSlimmingMaintenanceError {
  if (error instanceof DbSlimmingMaintenanceError) return error;
  return new DbSlimmingMaintenanceError(
    'cleanup-failed',
    error instanceof Error ? error.message : String(error),
    true,
    { cause: error },
  );
}
