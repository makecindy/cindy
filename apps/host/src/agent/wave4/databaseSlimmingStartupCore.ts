import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import type { DbSlimmingStartupProgress } from '../../../../desktop/src/shared/localDbMaintenance.js';
import {
  BETTER_SQLITE_NATIVE_BINDING_ENV,
  resolveBetterSqliteModuleEntry,
  resolveBetterSqliteNativeBinding,
} from '../../../../desktop/src/main/localDb/betterSqliteFactory.js';
import {
  canCancelDbSlimmingMaintenance,
  discardCancelledDbSlimmingMaintenance,
  hasRestoredScheduledDatabase,
  needsDbSlimmingRecovery,
  runDbSlimmingMaintenance,
  type DbSlimmingMaintenanceLog,
  type RunDbSlimmingMaintenanceOptions,
  type RunDbSlimmingMaintenanceOutcome,
} from '../../../../desktop/src/main/localDb/dbSlimmingMaintenance.js';
import type {
  DbSlimmingProcessCommand,
  DbSlimmingProcessMessage,
} from '../../../../desktop/src/main/localDb/dbSlimmingProcessProtocol.js';
import {
  beginDbSlimmingStartupProgress,
  cancelDbSlimmingStartupProgress,
  getDbSlimmingStartupProgress,
} from '../../../../desktop/src/main/localDb/dbSlimmingStartupState.js';
import {
  clearDbSlimmingRequest,
  InvalidDbSlimmingRequestMarkerError,
  readDbSlimmingRequest,
  writeDbSlimmingResult,
  type DbSlimmingRequestRecord,
  type DbSlimmingResultRecord,
} from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';

const BETTER_SQLITE_MODULE_ENV = 'CINDY_DB_SLIMMING_BETTER_SQLITE_MODULE';
const VACUUM_PROGRESS_START = 58;
const VACUUM_PROGRESS_SPAN = 30;
const READY_TIMEOUT_MS = 30_000;
const TERMINATION_TIMEOUT_MS = 10_000;
const INACTIVITY_BASE_MS = 5 * 60_000;
const INACTIVITY_PER_GIB_MS = 2 * 60_000;
const INACTIVITY_MAX_MS = 2 * 60 * 60_000;
const GIB_BYTES = 1024 ** 3;

export type HostDbSlimmingStartupStage =
  | 'fresh'
  | 'crash-recovery'
  | 'post-commit-finalize'
  | 'non-cancellable-commit';

export interface HostDbSlimmingWorkerHandle {
  postMessage(message: DbSlimmingProcessCommand): void;
  on(event: 'message', listener: (message: unknown) => void): void;
  on(event: 'exit', listener: (code: number | null) => void): void;
  on(event: 'close', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (...args: unknown[]) => void): void;
  kill(): boolean;
  disconnect?(): void;
}

export class HostDbSlimmingAuthorityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HostDbSlimmingAuthorityError';
  }
}

function toAuthorityError(error: unknown): HostDbSlimmingAuthorityError {
  if (error instanceof HostDbSlimmingAuthorityError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new HostDbSlimmingAuthorityError(message || 'HANDOVER_UNVERIFIED', { cause: error });
}

export function classifyHostDbSlimmingStartupStage(
  dbFilePath: string,
  request: Pick<
    Parameters<typeof needsDbSlimmingRecovery>[1],
    'id' | 'phase' | 'displacedRollbackVerified' | 'backupEnabled' | 'backupDirectory'
  >,
): Exclude<HostDbSlimmingStartupStage, 'non-cancellable-commit'> {
  if (request.phase === 'committed' || request.phase === 'rollback-completed') {
    return 'post-commit-finalize';
  }
  if (needsDbSlimmingRecovery(dbFilePath, request as Parameters<typeof needsDbSlimmingRecovery>[1])) {
    return 'crash-recovery';
  }
  return 'fresh';
}

export class HostDbSlimmingWorkerStartupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DbSlimmingWorkerStartupError';
  }
}

export class HostDbSlimmingCancelledError extends Error {
  constructor() {
    super('database cleanup was cancelled');
    this.name = 'DbSlimmingCancelledError';
  }
}

export class HostDbSlimmingWorkerPreReplacementError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DbSlimmingWorkerPreReplacementError';
  }
}

export class HostDbSlimmingWorkerTerminationUnconfirmedError extends Error {
  constructor(
    readonly terminationConfirmed: Promise<void>,
    options?: ErrorOptions,
  ) {
    super('database cleanup process termination was not confirmed', options);
    this.name = 'DbSlimmingWorkerTerminationUnconfirmedError';
  }
}

function workerInactivityTimeoutMs(beforeBytes: number): number {
  const databaseBytes = Number.isFinite(beforeBytes) ? Math.max(0, beforeBytes) : 0;
  return Math.min(
    INACTIVITY_MAX_MS,
    INACTIVITY_BASE_MS + Math.ceil((databaseBytes / GIB_BYTES) * INACTIVITY_PER_GIB_MS),
  );
}

function isProgressMessage(
  value: unknown,
): value is Extract<DbSlimmingProcessMessage, { type: 'progress' }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Partial<Extract<DbSlimmingProcessMessage, { type: 'progress' }>>;
  const progress = message.progress;
  return (
    message.type === 'progress' &&
    Boolean(progress) &&
    typeof progress!.progress === 'number' &&
    Number.isFinite(progress!.progress) &&
    typeof progress!.cancellable === 'boolean' &&
    [
      'preparing',
      'backing-up',
      'copying',
      'cleaning',
      'compacting',
      'verifying',
      'finalizing',
    ].includes(String(progress!.phase))
  );
}

function forwardedNodeLoaderArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--import' || arg === '--loader' || arg === '--require' || arg === '-r' || arg === '--conditions' || arg === '-C') {
      const next = argv[i + 1];
      if (next !== undefined) {
        out.push(arg, next);
        i += 1;
      }
      continue;
    }
    if (
      arg.startsWith('--import=') ||
      arg.startsWith('--loader=') ||
      arg.startsWith('--require=') ||
      arg.startsWith('--conditions=')
    ) {
      out.push(arg);
    }
  }
  return out;
}

export function forkHostDbSlimmingWorker(
  entry: string = hostRuntimeLayout().dbSlimmingWorker,
  execPath: string = process.execPath,
): HostDbSlimmingWorkerHandle {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'NODE_OPTIONS',
    'CINDY_TEST_SLOW_FS',
    'CINDY_TEST_SLOW_FS_SEED',
    'CINDY_TEST_SLOW_FS_MIN_MS',
    'CINDY_TEST_SLOW_FS_MAX_MS',
  ] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const moduleEntry = resolveBetterSqliteModuleEntry();
  if (moduleEntry) env[BETTER_SQLITE_MODULE_ENV] = moduleEntry;
  const nativeBinding = resolveBetterSqliteNativeBinding();
  if (nativeBinding) env[BETTER_SQLITE_NATIVE_BINDING_ENV] = nativeBinding;
  const loaderArgv = forwardedNodeLoaderArgv(process.execArgv);
  const child = spawn(execPath, [...loaderArgv, entry], {
    cwd: process.cwd(),
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let spawned = typeof child.pid === 'number';
  child.once('spawn', () => {
    spawned = true;
  });
  const handle: HostDbSlimmingWorkerHandle = {
    postMessage(message) {
      child.send(message);
    },
    on(event: 'message' | 'exit' | 'close' | 'error', listener: (...args: never[]) => void) {
      if (event === 'message') {
        child.on('message', listener as (message: unknown) => void);
      } else if (event === 'exit') {
        child.on('exit', listener as (code: number | null) => void);
      } else if (event === 'close') {
        child.on('close', listener as (code: number | null) => void);
      } else {
        child.on('error', listener as (...args: unknown[]) => void);
      }
    },
    kill() {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      if (!spawned && child.pid === undefined) return false;
      return child.kill('SIGKILL');
    },
    disconnect() {
      if (child.connected) child.disconnect();
    },
  };
  return handle;
}

export interface RunHostDbSlimmingInWorkerOptions extends RunDbSlimmingMaintenanceOptions {
  sqliteVecExtPath?: string;
  readyTimeoutMs?: number;
  terminationTimeoutMs?: number;
  assertAuthority?: () => void;
  authoritySignal?: AbortSignal;
  onStageChange?: (stage: HostDbSlimmingStartupStage) => void;
  onWorkerProgress?: (progress: { phase: string; progress: number; cancellable: boolean }) => void;
  onCommitReady?: () => void | Promise<void>;
}

export function runHostDbSlimmingInWorker(
  options: RunHostDbSlimmingInWorkerOptions,
  fork: () => HostDbSlimmingWorkerHandle = forkHostDbSlimmingWorker,
): Promise<RunDbSlimmingMaintenanceOutcome> {
  try {
    options.assertAuthority?.();
    if (options.authoritySignal?.aborted) {
      throw new HostDbSlimmingAuthorityError('Database startup slimming authority revoked');
    }
  } catch (error) {
    return Promise.reject(toAuthorityError(error));
  }

  let child: HostDbSlimmingWorkerHandle;
  try {
    child = fork();
  } catch (error) {
    return Promise.reject(
      new HostDbSlimmingWorkerStartupError('database cleanup process could not start', {
        cause: error,
      }),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let ready = false;
    let exited = false;
    let cancelRequested = false;
    let terminationRequested = false;
    let commitSent = false;
    let timeoutError: Error | null = null;
    let authorityFailure: HostDbSlimmingAuthorityError | null = null;
    let pendingOutcome: RunDbSlimmingMaintenanceOutcome | null = null;
    let cancellable = canCancelDbSlimmingMaintenance(options.dbFilePath, options.request);
    let lastProgress = 0;
    let lastPhase: string | null = null;
    let watchdogTimer: NodeJS.Timeout | null = null;
    let terminationTimer: NodeJS.Timeout | null = null;
    const vacuumPath = `${options.dbFilePath}.slimming-${options.request.id}.work.vacuum`;
    const inactivityTimeoutMs = workerInactivityTimeoutMs(options.request.beforeBytes);
    const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    const terminationTimeoutMs = options.terminationTimeoutMs ?? TERMINATION_TIMEOUT_MS;
    let confirmTermination!: () => void;
    const terminationConfirmed = new Promise<void>((resolveTermination) => {
      confirmTermination = resolveTermination;
    });
    const terminationUnconfirmedError = (cause: unknown): Error =>
      new HostDbSlimmingWorkerTerminationUnconfirmedError(terminationConfirmed, { cause });
    const estimatedAfterBytes = Math.max(
      16 * 1024 * 1024,
      options.request.beforeBytes - (options.request.estimatedMessageBytes ?? options.request.beforeBytes / 2),
    );

    const finish = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      clearInterval(vacuumProgressTimer);
      if (watchdogTimer) clearTimeout(watchdogTimer);
      if (terminationTimer) clearTimeout(terminationTimer);
      options.signal?.removeEventListener('abort', cancel);
      options.authoritySignal?.removeEventListener('abort', onAuthorityAbort);
      if (!exited && !terminationRequested) {
        try {
          child.kill();
        } catch {
        }
      }
      complete();
    };

    const fail = (error: Error): void => {
      finish(() => {
        if (!ready) {
          reject(
            new HostDbSlimmingWorkerStartupError('database cleanup process failed before ready', {
              cause: error,
            }),
          );
          return;
        }
        if (!commitSent) {
          reject(
            new HostDbSlimmingWorkerPreReplacementError(
              'database cleanup process stopped before replacement',
              { cause: error },
            ),
          );
          return;
        }
        reject(error);
      });
    };

    const rejectWithoutAssumingDatabaseSafety = (error: Error): void => {
      finish(() => reject(error));
    };

    const armTerminationConfirmation = (): void => {
      if (settled) return;
      if (terminationTimer) clearTimeout(terminationTimer);
      terminationTimer = setTimeout(() => {
        if (settled || exited) return;
        const cause =
          authorityFailure ??
          timeoutError ??
          new Error('database cleanup cancellation did not stop');
        authorityFailure = null;
        timeoutError = null;
        if (pendingOutcome !== null) {
          try {
            child.kill();
          } catch {
          }
        }
        rejectWithoutAssumingDatabaseSafety(terminationUnconfirmedError(cause));
      }, terminationTimeoutMs);
    };

    const requestAuthorityTermination = (error: HostDbSlimmingAuthorityError): void => {
      if (settled || terminationRequested || commitSent || pendingOutcome !== null) return;
      terminationRequested = true;
      authorityFailure = error;
      if (watchdogTimer) clearTimeout(watchdogTimer);
      try {
        child.kill();
      } catch (killError) {
        authorityFailure = null;
        rejectWithoutAssumingDatabaseSafety(terminationUnconfirmedError(killError));
        return;
      }
      armTerminationConfirmation();
    };

    const onAuthorityAbort = (): void => {
      if (settled || terminationRequested || commitSent || pendingOutcome !== null) return;
      try {
        options.assertAuthority?.();
      } catch (error) {
        requestAuthorityTermination(toAuthorityError(error));
        return;
      }
      requestAuthorityTermination(
        new HostDbSlimmingAuthorityError('Database startup slimming authority revoked'),
      );
    };

    const requestTermination = (error: Error): void => {
      if (settled || terminationRequested || pendingOutcome !== null) return;
      terminationRequested = true;
      timeoutError = error;
      if (watchdogTimer) clearTimeout(watchdogTimer);
      try {
        child.kill();
      } catch (killError) {
        timeoutError = null;
        rejectWithoutAssumingDatabaseSafety(terminationUnconfirmedError(killError));
        return;
      }
      armTerminationConfirmation();
    };

    const armWatchdog = (timeoutMs: number, stage: string): void => {
      if (settled || terminationRequested || pendingOutcome !== null) return;
      if (watchdogTimer) clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(() => {
        requestTermination(new Error(`database cleanup process timed out while ${stage}`));
      }, timeoutMs);
    };

    const cancel = (): void => {
      if (settled || !cancellable || cancelRequested || commitSent || pendingOutcome !== null) return;
      cancelRequested = true;
      terminationRequested = true;
      if (watchdogTimer) clearTimeout(watchdogTimer);
      try {
        child.kill();
      } catch (error) {
        rejectWithoutAssumingDatabaseSafety(terminationUnconfirmedError(error));
        return;
      }
      armTerminationConfirmation();
    };

    const vacuumProgressTimer = setInterval(() => {
      if (settled || lastPhase !== 'compacting' || pendingOutcome !== null) return;
      try {
        const outputBytes = fs.statSync(vacuumPath).size;
        const fraction = Math.min(0.95, outputBytes / estimatedAfterBytes);
        const progress = VACUUM_PROGRESS_START + fraction * VACUUM_PROGRESS_SPAN;
        if (progress <= lastProgress) return;
        lastProgress = progress;
        armWatchdog(inactivityTimeoutMs, 'compacting the database');
        options.onProgress?.({ phase: 'compacting', progress, cancellable });
      } catch {
      }
    }, 500);
    vacuumProgressTimer.unref?.();

    child.on('message', (message: unknown) => {
      if (terminationRequested || pendingOutcome !== null) return;
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;
      const typed = message as DbSlimmingProcessMessage;
      if (typed.type === 'ready') {
        if (ready || cancelRequested) return;
        try {
          options.assertAuthority?.();
          if (options.authoritySignal?.aborted) {
            throw new HostDbSlimmingAuthorityError('Database startup slimming authority revoked');
          }
        } catch (error) {
          requestAuthorityTermination(toAuthorityError(error));
          return;
        }
        ready = true;
        armWatchdog(inactivityTimeoutMs, 'running database cleanup');
        child.postMessage({
          type: 'start',
          input: {
            userDataDir: options.userDataDir,
            dbFilePath: options.dbFilePath,
            request: options.request,
            ...(options.sqliteVecExtPath ? { sqliteVecExtensionPath: options.sqliteVecExtPath } : {}),
          },
        });
        return;
      }
      if (isProgressMessage(typed)) {
        if (!commitSent) {
          try {
            options.assertAuthority?.();
            if (options.authoritySignal?.aborted) {
              throw new HostDbSlimmingAuthorityError('Database startup slimming authority revoked');
            }
          } catch (error) {
            requestAuthorityTermination(toAuthorityError(error));
            return;
          }
        }
        lastProgress = Math.max(lastProgress, typed.progress.progress);
        lastPhase = typed.progress.phase;
        cancellable = commitSent ? false : typed.progress.cancellable;
        armWatchdog(inactivityTimeoutMs, `running phase ${typed.progress.phase}`);
        const nextProgress = { ...typed.progress, progress: lastProgress, cancellable };
        options.onProgress?.(nextProgress);
        options.onWorkerProgress?.(nextProgress);
        return;
      }
      if (typed.type === 'commit-ready') {
        if (cancelRequested || commitSent) return;
        Promise.resolve().then(() => options.onCommitReady?.()).then(
          () => {
            if (settled || terminationRequested || cancelRequested || commitSent) return;
            try {
              options.assertAuthority?.();
              if (options.authoritySignal?.aborted) {
                throw new HostDbSlimmingAuthorityError('Database startup slimming authority revoked');
              }
            } catch (error) {
              requestAuthorityTermination(toAuthorityError(error));
              return;
            }
            if (settled || terminationRequested || cancelRequested || commitSent) return;
            cancellable = false;
            commitSent = true;
            options.onStageChange?.('non-cancellable-commit');
            options.onProgress?.({
              phase: 'finalizing',
              progress: Math.max(lastProgress, 96),
              cancellable: false,
            });
            armWatchdog(inactivityTimeoutMs, 'committing the cleaned database');
            child.postMessage({ type: 'commit' });
          },
          (error) => {
            if (settled || terminationRequested || cancelRequested || commitSent) return;
            try {
              options.assertAuthority?.();
              if (options.authoritySignal?.aborted) {
                throw new HostDbSlimmingAuthorityError('Database startup slimming authority revoked');
              }
            } catch (authorityError) {
              requestAuthorityTermination(toAuthorityError(authorityError));
              return;
            }
            if (
              error instanceof HostDbSlimmingAuthorityError ||
              (error instanceof Error && error.message === 'HANDOVER_UNVERIFIED')
            ) {
              requestAuthorityTermination(toAuthorityError(error));
              return;
            }
            requestTermination(error instanceof Error ? error : new Error(String(error)));
          },
        );
        return;
      }
      if (typed.type === 'log') {
        options.log[typed.level](typed.message, typed.meta);
        return;
      }
      if (typed.type === 'error') {
        const error = new Error(typed.error.message);
        if (typed.error.stack) error.stack = typed.error.stack;
        fail(error);
        return;
      }
      if (typed.type === 'result') {
        pendingOutcome = typed.outcome;
        if (watchdogTimer) clearTimeout(watchdogTimer);
        if (exited || !child.disconnect) {
          finish(() => resolve(typed.outcome));
          return;
        }
        try {
          child.disconnect();
        } catch {
        }
        armTerminationConfirmation();
      }
    });
    child.on('error', (...args) => {
      if (terminationRequested || pendingOutcome !== null) return;
      requestTermination(
        new Error(`database cleanup process error: ${args.map(String).join(' ')}`),
      );
    });
    const onTerminated = (code: number | null): void => {
      if (exited) return;
      exited = true;
      confirmTermination();
      if (pendingOutcome !== null) {
        const outcome = pendingOutcome;
        finish(() => resolve(outcome));
        return;
      }
      const pendingAuthority = authorityFailure;
      authorityFailure = null;
      if (pendingAuthority) {
        finish(() => reject(pendingAuthority));
        return;
      }
      const pendingTimeout = timeoutError;
      timeoutError = null;
      if (cancelRequested) {
        finish(() => reject(new HostDbSlimmingCancelledError()));
        return;
      }
      if (pendingTimeout) {
        fail(pendingTimeout);
        return;
      }
      if (!settled) fail(new Error(`database cleanup process exited with code ${code}`));
    };
    child.on('exit', onTerminated);
    child.on('close', onTerminated);

    options.authoritySignal?.addEventListener('abort', onAuthorityAbort, { once: true });
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.authoritySignal?.aborted) onAuthorityAbort();
    else if (options.signal?.aborted) cancel();
    else armWatchdog(readyTimeoutMs, 'waiting for readiness');
  });
}

export interface HostDbSlimmingStartupOptions {
  userDataDir: string;
  dbFilePath: string;
  ownerId: string;
  leaseKind: 'reader' | 'writer';
  sqliteVecExtPath?: string;
  loadVectorExtension?: (db: Database.Database) => boolean;
  log?: DbSlimmingMaintenanceLog;
  now?: () => number;
  readRequest?: typeof readDbSlimmingRequest;
  runMaintenance?: (
    options: RunHostDbSlimmingInWorkerOptions,
  ) => Promise<RunDbSlimmingMaintenanceOutcome>;
  assertAuthority?: () => void;
  authoritySignal?: AbortSignal;
  onJobLifecycle?: (jobId: string | null) => void;
  onStageChange?: (stage: HostDbSlimmingStartupStage | null) => void;
  stageAllowsCancel?: () => boolean;
  beforeDiscardCancelled?: (request: DbSlimmingRequestRecord) => void;
  beforeCommit?: (request: DbSlimmingRequestRecord) => void;
}

export type HostDbSlimmingStartupOutcome =
  | { handled: false; originalDatabaseReady: true }
  | {
      handled: true;
      result: DbSlimmingResultRecord;
      originalDatabaseReady: boolean;
    };

const noopLog: DbSlimmingMaintenanceLog = {
  info() {},
  warn() {},
  error() {},
};

function defaultLoadVectorExtension(extPath?: string): (db: Database.Database) => boolean {
  return (db) => {
    if (!extPath || !fs.existsSync(extPath)) return false;
    try {
      db.loadExtension(extPath);
      return true;
    } catch {
      return false;
    }
  };
}

export async function runHostPendingDbSlimmingAtStartup(
  options: HostDbSlimmingStartupOptions,
): Promise<HostDbSlimmingStartupOutcome> {
  const log = options.log ?? noopLog;
  const now = options.now ?? Date.now;
  const assertAuthority = () => {
    try {
      options.assertAuthority?.();
      if (options.authoritySignal?.aborted) {
        throw new HostDbSlimmingAuthorityError('Database startup slimming authority revoked');
      }
    } catch (error) {
      throw toAuthorityError(error);
    }
  };
  assertAuthority();

  let request: ReturnType<typeof readDbSlimmingRequest> = null;
  try {
    request = (options.readRequest ?? readDbSlimmingRequest)(options.userDataDir);
  } catch (error) {
    if (!(error instanceof InvalidDbSlimmingRequestMarkerError)) {
      log.error('host database slimming request marker could not be read', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    log.error('invalid host database slimming request marker was discarded', {
      error: error instanceof Error ? error.message : String(error),
    });
    assertAuthority();
    clearDbSlimmingRequest(options.userDataDir);
    return { handled: false, originalDatabaseReady: true };
  }

  if (!request || request.ownerId !== options.ownerId) {
    return { handled: false, originalDatabaseReady: true };
  }

  const initialStage = classifyHostDbSlimmingStartupStage(options.dbFilePath, request);

  if (options.leaseKind !== 'writer') {
    if (initialStage !== 'fresh' || needsDbSlimmingRecovery(options.dbFilePath, request)) {
      log.error('host database slimming recovery requires the writer lease', {
        requestId: request.id,
        phase: request.phase,
        stage: initialStage,
      });
      throw new Error('DB_SLIMMING_RECOVERY_REQUIRES_WRITER_LEASE');
    }
    assertAuthority();
    const result: DbSlimmingResultRecord = {
      id: request.id,
      ownerId: request.ownerId,
      status: 'failed',
      finishedAt: now(),
      archiveAgeMonths: request.archiveAgeMonths,
      reason: 'database-in-use',
      originalDatabaseRestored: hasRestoredScheduledDatabase(options.dbFilePath, request),
    };
    let resultPersisted = false;
    try {
      writeDbSlimmingResult(options.userDataDir, result);
      resultPersisted = true;
    } catch (error) {
      log.warn('host database slimming in-use result could not be persisted', {
        requestId: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (resultPersisted && !clearDbSlimmingRequest(options.userDataDir)) {
      throw new Error('database slimming request marker could not be cleared');
    }
    return { handled: true, result, originalDatabaseReady: true };
  }

  assertAuthority();
  const loadVectorExtension =
    options.loadVectorExtension ?? defaultLoadVectorExtension(options.sqliteVecExtPath);
  const runMaintenance = options.runMaintenance ?? runHostDbSlimmingInWorker;
  const scheduled = request;
  const checkpointBeforeCommit = (): void => {
    if (!options.beforeCommit) return;
    const durable = readDbSlimmingRequest(options.userDataDir, false);
    if (!durable || durable.id !== scheduled.id || durable.ownerId !== scheduled.ownerId) {
      throw new Error('DB_SLIMMING_REQUEST_CHANGED_BEFORE_COMMIT');
    }
    options.beforeCommit(durable);
  };
  const cancellableAtStart =
    initialStage === 'fresh' && canCancelDbSlimmingMaintenance(options.dbFilePath, request);
  const progressJob = beginDbSlimmingStartupProgress(request, now, cancellableAtStart, options.stageAllowsCancel);
  options.onJobLifecycle?.(request.id);
  options.onStageChange?.(initialStage);
  try {
    let maintenance: RunDbSlimmingMaintenanceOutcome;
    try {
      maintenance = await runMaintenance({
        userDataDir: options.userDataDir,
        dbFilePath: options.dbFilePath,
        request,
        sqliteVecExtPath: options.sqliteVecExtPath,
        loadVectorExtension,
        log,
        now,
        signal: progressJob.signal,
        onProgress: progressJob.update,
        assertAuthority,
        authoritySignal: options.authoritySignal,
        onStageChange: (stage) => options.onStageChange?.(stage),
        onCommitReady: async () => {
          assertAuthority();
          checkpointBeforeCommit();
        },
        beforeReplacement: async () => {
          assertAuthority();
          checkpointBeforeCommit();
          options.onStageChange?.('non-cancellable-commit');
        },
      });
    } catch (error) {
      if (
        error instanceof HostDbSlimmingAuthorityError ||
        error instanceof HostDbSlimmingWorkerTerminationUnconfirmedError
      ) {
        throw error;
      }
      if (
        !(error instanceof HostDbSlimmingCancelledError) &&
        !(error instanceof HostDbSlimmingWorkerStartupError) &&
        !(error instanceof HostDbSlimmingWorkerPreReplacementError)
      ) {
        throw error;
      }
      assertAuthority();
      const durable = readDbSlimmingRequest(options.userDataDir);
      if (!durable || durable.id !== request.id || durable.ownerId !== request.ownerId) throw error;
      const durableStage = classifyHostDbSlimmingStartupStage(options.dbFilePath, durable);
      if (durableStage === 'post-commit-finalize') {
        assertAuthority();
        options.onStageChange?.('post-commit-finalize');
        const outcome = await runDbSlimmingMaintenance({
          userDataDir: options.userDataDir,
          dbFilePath: options.dbFilePath,
          request: durable,
          loadVectorExtension,
          now,
          log,
        });
        return { handled: true, ...outcome };
      }
      const recoveryRequired = durableStage === 'crash-recovery';
      if (error instanceof HostDbSlimmingCancelledError && !recoveryRequired) {
        assertAuthority();
        options.beforeDiscardCancelled?.(durable);
        discardCancelledDbSlimmingMaintenance(options.userDataDir, options.dbFilePath, durable);
        log.info('host database cleanup cancelled before replacement', { requestId: durable.id });
        return { handled: false, originalDatabaseReady: true };
      }
      assertAuthority();
      const result: DbSlimmingResultRecord = {
        id: durable.id,
        ownerId: durable.ownerId,
        status: 'failed',
        finishedAt: now(),
        archiveAgeMonths: durable.archiveAgeMonths,
        reason: recoveryRequired ? 'recovery-failed' : 'cleanup-failed',
        originalDatabaseRestored: hasRestoredScheduledDatabase(options.dbFilePath, durable),
      };
      let resultPersisted = false;
      try {
        writeDbSlimmingResult(options.userDataDir, result);
        resultPersisted = true;
      } catch (persistError) {
        log.warn('host database cleanup failure result could not be persisted', {
          requestId: durable.id,
          error: persistError instanceof Error ? persistError.message : String(persistError),
        });
      }
      if (recoveryRequired) return { handled: true, result, originalDatabaseReady: false };
      if (resultPersisted) {
        if (error instanceof HostDbSlimmingWorkerPreReplacementError) {
          discardCancelledDbSlimmingMaintenance(options.userDataDir, options.dbFilePath, durable);
        } else if (!clearDbSlimmingRequest(options.userDataDir)) {
          throw new Error('database slimming request marker could not be cleared');
        }
      }
      return { handled: true, result, originalDatabaseReady: true };
    }
    return { handled: true, ...maintenance };
  } finally {
    progressJob.finish();
    options.onStageChange?.(null);
    options.onJobLifecycle?.(null);
  }
}

export type HostDbSlimmingStartupTarget = Readonly<{
  processInstance: string;
  generation: number;
  ownerId: string;
  jobId: string | null;
}>;

export interface HostDbSlimmingStartupControllerOptions {
  processInstance?: string;
  generation: number;
  ownerId: string;
  log?: DbSlimmingMaintenanceLog;
  now?: () => number;
  runMaintenance?: HostDbSlimmingStartupOptions['runMaintenance'];
}

export function createHostDbSlimmingStartupController(
  options: HostDbSlimmingStartupControllerOptions,
) {
  const processInstance = options.processInstance ?? randomUUID();
  const { generation, ownerId } = options;
  let activeJobId: string | null = null;
  let activeStage: HostDbSlimmingStartupStage | null = null;
  let retired = false;
  let runSequence = 0;
  const authorityAbort = new AbortController();

  const targetOf = (jobId: string | null): HostDbSlimmingStartupTarget =>
    Object.freeze({ processInstance, generation, ownerId, jobId });
  const stageAllowsCancel = (): boolean =>
    !retired &&
    activeStage !== 'non-cancellable-commit' &&
    activeStage !== 'post-commit-finalize' &&
    activeStage !== 'crash-recovery';

  return {
    get processInstance() {
      return processInstance;
    },
    get generation() {
      return generation;
    },
    get ownerId() {
      return ownerId;
    },
    current(): HostDbSlimmingStartupTarget | null {
      if (retired) return null;
      const live = getDbSlimmingStartupProgress();
      const jobId = activeJobId !== null && live?.requestId === activeJobId ? activeJobId : null;
      return targetOf(jobId);
    },
    stage(): HostDbSlimmingStartupStage | null {
      if (retired) return null;
      return activeStage;
    },
    progress(): DbSlimmingStartupProgress | null {
      if (retired || activeJobId === null) return null;
      const live = getDbSlimmingStartupProgress();
      return live && live.requestId === activeJobId ? live : null;
    },
    startupPort() {
      const origin = this.current() ?? targetOf(activeJobId);
      return {
        origin,
        current: () => this.current(),
        cancel: async (target: HostDbSlimmingStartupTarget, beforeCommit: () => void) => {
          const live = this.current();
          if (
            !live ||
            target.processInstance !== processInstance ||
            target.generation !== generation ||
            target.ownerId !== ownerId ||
            live.jobId === null ||
            live.jobId !== target.jobId
          ) {
            throwIpcError('PRECONDITION_FAILED', 'Database startup job changed');
          }
          beforeCommit();
          if (!stageAllowsCancel()) return false;
          return cancelDbSlimmingStartupProgress(ownerId);
        },
      };
    },
    runStartupSlimming: (args: {
      userDataDir: string;
      dbFilePath: string;
      ownerId: string;
      leaseKind: 'reader' | 'writer';
      sqliteVecExtPath?: string;
      assertAdmission?: () => void;
      beforeDiscardCancelled?: (request: DbSlimmingRequestRecord) => void;
      beforeCommit?: (request: DbSlimmingRequestRecord) => void;
    }) => {
      const expectedRun = ++runSequence;
      const expectedProfile = fs.realpathSync.native(args.userDataDir);
      const expectedDbPath = args.dbFilePath;
      const assertAuthority = () => {
        args.assertAdmission?.();
        if (
          retired ||
          authorityAbort.signal.aborted ||
          runSequence !== expectedRun ||
          args.ownerId !== ownerId ||
          fs.realpathSync.native(args.userDataDir) !== expectedProfile ||
          args.dbFilePath !== expectedDbPath
        ) {
          throwIpcError('PRECONDITION_FAILED', 'Database startup slimming controller retired');
        }
      };
      assertAuthority();
      return runHostPendingDbSlimmingAtStartup({
        ...args,
        log: options.log,
        now: options.now,
        runMaintenance: options.runMaintenance,
        assertAuthority,
        authoritySignal: authorityAbort.signal,
        onJobLifecycle: (jobId) => {
          activeJobId = jobId;
        },
        onStageChange: (stage) => {
          activeStage = stage;
        },
        stageAllowsCancel,
      });
    },
    retire() {
      retired = true;
      activeJobId = null;
      activeStage = null;
      authorityAbort.abort();
    },
  };
}
