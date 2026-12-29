import type Database from 'better-sqlite3';

import type { DbSlimmingResultRecord } from './maintenanceStore';
import type {
  RunDbSlimmingMaintenanceOptions,
  RunDbSlimmingMaintenanceOutcome,
} from './dbSlimmingMaintenance';
import {
  canCancelDbSlimmingMaintenance,
  discardCancelledDbSlimmingMaintenance,
  hasRestoredScheduledDatabase,
  needsDbSlimmingRecovery,
  runDbSlimmingMaintenance,
} from './dbSlimmingMaintenance';
import {
  DbSlimmingCancelledError,
  DbSlimmingWorkerPreReplacementError,
  DbSlimmingWorkerStartupError,
  runDbSlimmingMaintenanceInWorker,
} from './dbSlimmingWorkerClient';
import { beginDbSlimmingStartupProgress } from './dbSlimmingStartupState';
import {
  clearDbSlimmingRequest,
  InvalidDbSlimmingRequestMarkerError,
  readDbSlimmingRequest,
  writeDbSlimmingResult,
} from './maintenanceStore';

interface DbSlimmingStartupLog {
  info(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
}

export interface RunPendingDbSlimmingAtStartupOptions {
  userDataDir: string;
  dbFilePath: string;
  ownerId: string;
  leaseKind: 'reader' | 'writer';
  loadVectorExtension: (db: Database.Database) => boolean;
  log: DbSlimmingStartupLog;
  now?: () => number;
  readRequest?: typeof readDbSlimmingRequest;
  runMaintenance?: (
    options: RunDbSlimmingMaintenanceOptions,
  ) => Promise<RunDbSlimmingMaintenanceOutcome>;
}

export type PendingDbSlimmingStartupOutcome =
  | { handled: false; originalDatabaseReady: true }
  | {
      handled: true;
      result: DbSlimmingResultRecord;
      originalDatabaseReady: boolean;
    };

const MAX_CAUSE_DEPTH = 8;
const MAX_CAUSE_CODES = 5;
const ALLOWED_CAUSE_ERROR_CODES: ReadonlySet<string> = new Set([
  'EPIPE',
  'ERR_IPC_CHANNEL_CLOSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ECANCELED',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EBUSY',
  'EIO',
  'ENOMEM',
  'EMFILE',
  'ENFILE',
  'ETIMEDOUT',
  'EINVAL',
  'ESRCH',
  'EBADF',
  'EAGAIN',
  'EWOULDBLOCK',
  'ESPIPE',
  'ENOSPC',
  'EROFS',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_IOERR',
  'SQLITE_FULL',
  'SQLITE_CANTOPEN',
  'SQLITE_READONLY',
  'SQLITE_NOMEM',
  'SQLITE_MISUSE',
  'SQLITE_ABORT',
  'SQLITE_INTERRUPT',
]);

function readWhitelistedCode(value: unknown): string | undefined {
  return typeof value === 'string' && ALLOWED_CAUSE_ERROR_CODES.has(value) ? value : undefined;
}

function readSafeCauseCode(error: unknown): string {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown;
  try {
    current = error && typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined;
  } catch {
    return 'UNKNOWN';
  }
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && codes.length < MAX_CAUSE_CODES && current !== null && typeof current === 'object';
    depth += 1
  ) {
    if (seen.has(current)) break;
    seen.add(current);
    let code: string | undefined;
    try {
      code = readWhitelistedCode((current as { code?: unknown }).code);
    } catch {
    }
    if (code && !codes.includes(code)) codes.push(code);
    if (codes.length < MAX_CAUSE_CODES) {
      let errno: string | undefined;
      try {
        errno = readWhitelistedCode((current as { errno?: unknown }).errno);
      } catch {
      }
      if (errno && !codes.includes(errno)) codes.push(errno);
    }
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      break;
    }
  }
  return codes.length > 0 ? codes.join(' <- ') : 'UNKNOWN';
}

function readSafeErrorCategory(error: unknown): string {
  if (error instanceof DbSlimmingWorkerStartupError) return 'worker-startup-failed';
  if (error instanceof DbSlimmingWorkerPreReplacementError) return 'worker-pre-replacement-failed';
  return 'unknown';
}

function readSafeCommandStage(error: unknown): 'start' | 'commit' | undefined {
  try {
    const command = error && typeof error === 'object' ? (error as { command?: unknown }).command : undefined;
    return command === 'start' || command === 'commit' ? command : undefined;
  } catch {
    return undefined;
  }
}

export async function runPendingDbSlimmingAtStartup(
  options: RunPendingDbSlimmingAtStartupOptions,
): Promise<PendingDbSlimmingStartupOutcome> {
  let request: ReturnType<typeof readDbSlimmingRequest> = null;
  try {
    request = (options.readRequest ?? readDbSlimmingRequest)(options.userDataDir);
  } catch (error) {
    if (!(error instanceof InvalidDbSlimmingRequestMarkerError)) {
      options.log.error('database slimming request marker could not be read', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    options.log.error('invalid database slimming request marker was discarded', {
      error: error instanceof Error ? error.message : String(error),
    });
    clearDbSlimmingRequest(options.userDataDir);
    return { handled: false, originalDatabaseReady: true };
  }

  if (!request || request.ownerId !== options.ownerId) {
    return { handled: false, originalDatabaseReady: true };
  }

  if (options.leaseKind !== 'writer') {
    if (needsDbSlimmingRecovery(options.dbFilePath, request)) {
      options.log.error('database slimming recovery requires the writer lease', {
        requestId: request.id,
        phase: request.phase,
      });
      throw new Error('database slimming recovery requires the writer lease');
    }
    const result: DbSlimmingResultRecord = {
      id: request.id,
      ownerId: request.ownerId,
      status: 'failed',
      finishedAt: (options.now ?? Date.now)(),
      archiveAgeMonths: request.archiveAgeMonths,
      reason: 'database-in-use',
      originalDatabaseRestored: hasRestoredScheduledDatabase(options.dbFilePath, request),
    };
    let resultPersisted = false;
    try {
      writeDbSlimmingResult(options.userDataDir, result);
      resultPersisted = true;
    } catch (error) {
      options.log.warn('database slimming in-use result could not be persisted', {
        requestId: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (resultPersisted && !clearDbSlimmingRequest(options.userDataDir)) {
      options.log.error('database slimming in-use request marker could not be cleared', {
        requestId: request.id,
      });
      throw new Error('database slimming request marker could not be cleared');
    }
    options.log.warn('database slimming skipped because this startup does not own the writer lease', {
      requestId: request.id,
    });
    return { handled: true, result, originalDatabaseReady: true };
  }

  const runMaintenance = options.runMaintenance ?? runDbSlimmingMaintenanceInWorker;
  const progressJob = beginDbSlimmingStartupProgress(
    request,
    options.now ?? Date.now,
    canCancelDbSlimmingMaintenance(options.dbFilePath, request),
  );
  let maintenance: RunDbSlimmingMaintenanceOutcome;
  try {
    try {
      maintenance = await runMaintenance({
        userDataDir: options.userDataDir,
        dbFilePath: options.dbFilePath,
        request,
        loadVectorExtension: options.loadVectorExtension,
        log: options.log,
        signal: progressJob.signal,
        onProgress: progressJob.update,
      });
    } catch (error) {
      if (
        !(error instanceof DbSlimmingCancelledError) &&
        !(error instanceof DbSlimmingWorkerStartupError) &&
        !(error instanceof DbSlimmingWorkerPreReplacementError)
      ) {
        throw error;
      }
      const durable = readDbSlimmingRequest(options.userDataDir);
      if (!durable || durable.id !== request.id || durable.ownerId !== request.ownerId) throw error;
      if (durable.phase === 'committed' || durable.phase === 'rollback-completed') {
        const outcome = await runDbSlimmingMaintenance({
          userDataDir: options.userDataDir,
          dbFilePath: options.dbFilePath,
          request: durable,
          loadVectorExtension: options.loadVectorExtension,
          now: options.now,
          log: options.log,
        });
        return { handled: true, ...outcome };
      }
      const recoveryRequired = needsDbSlimmingRecovery(options.dbFilePath, durable);
      if (error instanceof DbSlimmingCancelledError && !recoveryRequired) {
        try {
          discardCancelledDbSlimmingMaintenance(options.userDataDir, options.dbFilePath, durable);
        } catch (cleanupError) {
          options.log.error('database cleanup cancellation could not be committed', {
            requestId: durable.id,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          });
          throw cleanupError;
        }
        options.log.info('database cleanup cancelled before replacement', {
          requestId: durable.id,
        });
        return { handled: false, originalDatabaseReady: true };
      }
      const result: DbSlimmingResultRecord = {
        id: durable.id,
        ownerId: durable.ownerId,
        status: 'failed',
        finishedAt: (options.now ?? Date.now)(),
        archiveAgeMonths: durable.archiveAgeMonths,
        reason: recoveryRequired ? 'recovery-failed' : 'cleanup-failed',
        originalDatabaseRestored: hasRestoredScheduledDatabase(options.dbFilePath, durable),
      };
      let resultPersisted = false;
      try {
        writeDbSlimmingResult(options.userDataDir, result);
        resultPersisted = true;
      } catch (persistError) {
        options.log.warn('database cleanup process failure could not be persisted', {
          requestId: durable.id,
          error: persistError instanceof Error ? persistError.message : String(persistError),
        });
      }
      if (recoveryRequired) return { handled: true, result, originalDatabaseReady: false };
      if (resultPersisted) {
        if (error instanceof DbSlimmingWorkerPreReplacementError) {
          try {
            discardCancelledDbSlimmingMaintenance(options.userDataDir, options.dbFilePath, durable);
          } catch (cleanupError) {
            options.log.error('failed database cleanup artifacts could not be fully removed', {
              requestId: durable.id,
              error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            });
            throw cleanupError;
          }
        } else if (!clearDbSlimmingRequest(options.userDataDir)) {
          options.log.error('database cleanup process failure request marker could not be cleared', {
            requestId: durable.id,
          });
          throw new Error('database slimming request marker could not be cleared');
        }
      }
      try {
        const command = readSafeCommandStage(error);
        const causeCode = readSafeCauseCode(error);
        options.log.error('database cleanup process failed before replacement', {
          requestId: durable.id,
          error: readSafeErrorCategory(error),
          ...(command ? { command } : {}),
          causeCode,
        });
      } catch {
      }
      return { handled: true, result, originalDatabaseReady: true };
    }
    return { handled: true, ...maintenance };
  } finally {
    progressJob.finish();
  }
}
