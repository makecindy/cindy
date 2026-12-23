import fs from 'node:fs';
import { readSqliteMemoryLimits } from './memoryLimits.js';
import type Database from 'better-sqlite3';
import { isSqliteCorruption } from '../client/sqliteCorruption.js';
import { installDeletedTaskVectorCleanup } from '../deletedTaskVectors.js';
import { installHistorySessionWriteCounters } from '../historySessionWrites.js';
import type {
  LogEvent,
  VecStatusEvent,
} from '../client/DbTransport.js';
import {
  listMigrationSqlFileNames,
  listPendingMigrations,
  readSchemaVersion,
  readWorkerMigrationSnapshot,
} from '../migrationRunner.js';
import { detectSchemaDriftInDir } from '../schemaDriftCore.js';
import {
  assertCjkSegRegistered,
  ensureCjkFtsTempTriggersInstalled,
  registerCjkSeg,
} from '../registerCjkSeg.js';
import { clearStatementCache } from './statementCache.js';

export const WORKER_OPTIMIZE_STARTUP_MASK = 0x10002;
export const WORKER_OPTIMIZE_INITIAL_DELAY_MS = 5_000;
export const WORKER_OPTIMIZE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const WORKER_WAL_AUTOCHECKPOINT_PAGES = 4000;
export const WORKER_WAL_CHECKPOINT_IDLE_DELAY_MS = 5_000;
export const WORKER_SQLITE_ANALYSIS_LIMIT = 1000;
export const WORKER_READONLY_CACHE_SIZE_KIB = 16384;

export interface DbWorkerRuntimeOptions {
  userId?: string;
  dbPath?: string;
  drizzleDir?: string;
  sqliteVecExtPath?: string;
  nativeBinding?: string;
  readonly?: boolean;
  optimizeInitialDelayMs?: number;
  walCheckpointIdleDelayMs?: number;
}

export type DatabaseConstructor = new (
  filename: string,
  options?: Database.Options,
) => Database.Database;

export interface DbWorkerRuntimeEvents {
  postLog(event: LogEvent): void;
  postVecStatus(event: VecStatusEvent): void;
}

export interface WorkerOptimizeControllerOptions {
  initialDelayMs?: number;
  intervalMs?: number;
  isCorrupt?: () => boolean;
  onCorruption?: (err: unknown) => void;
}

export interface WorkerOptimizeController {
  start(): void;
  stop(): void;
  runBeforeClose(): void;
}

export function createWorkerOptimizeController(
  db: Database.Database,
  events: Pick<DbWorkerRuntimeEvents, 'postLog'>,
  options: WorkerOptimizeControllerOptions = {},
): WorkerOptimizeController {
  const initialDelayMs = options.initialDelayMs ?? WORKER_OPTIMIZE_INITIAL_DELAY_MS;
  const intervalMs = options.intervalMs ?? WORKER_OPTIMIZE_INTERVAL_MS;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const stop = (): void => {
    stopped = true;
    if (initialTimer !== null) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer !== null) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  };

  const run = (mask?: number): void => {
    if (!db.open || db.inTransaction || options.isCorrupt?.()) return;
    const t0 = performance.now();
    try {
      db.pragma(mask !== undefined ? `optimize=${mask}` : 'optimize');
      clearStatementCache(db);
      events.postLog({
        level: 'info',
        scope: 'db-worker',
        payload: {
          event: 'dbWorker.optimize.ok',
          mask: mask ?? 'default',
          elapsedMs: Math.round(performance.now() - t0),
        },
      });
    } catch (err) {
      events.postLog({
        level: 'warn',
        scope: 'db-worker',
        payload: {
          event: 'dbWorker.optimize.failed',
          mask: mask ?? 'default',
          error: err instanceof Error ? err.message : String(err),
        },
      });
      if (isSqliteCorruption(err)) {
        stop();
        options.onCorruption?.(err);
      }
    }
  };

  const start = (): void => {
    if (stopped || initialTimer !== null || intervalTimer !== null) return;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (stopped) return;
      run(WORKER_OPTIMIZE_STARTUP_MASK);
    }, initialDelayMs);
    initialTimer.unref?.();

    intervalTimer = setInterval(() => {
      if (stopped) return;
      run();
    }, intervalMs);
    intervalTimer.unref?.();
  };

  const runBeforeClose = (): void => {
    stop();
    run();
  };

  return { start, stop, runBeforeClose };
}

export interface WorkerWalCheckpointControllerOptions {
  idleDelayMs?: number;
  isCorrupt?: () => boolean;
  onCorruption?: (err: unknown) => void;
}

export interface WorkerWalCheckpointController {
  notifyWrite(): void;
  stop(): void;
}

export function createWorkerWalCheckpointController(
  db: Database.Database,
  events: Pick<DbWorkerRuntimeEvents, 'postLog'>,
  options: WorkerWalCheckpointControllerOptions = {},
): WorkerWalCheckpointController {
  const idleDelayMs = options.idleDelayMs ?? WORKER_WAL_CHECKPOINT_IDLE_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const stop = (): void => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const runPassiveCheckpoint = (): void => {
    if (stopped || !db.open || db.inTransaction || options.isCorrupt?.()) return;
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch (err) {
      events.postLog({
        level: 'warn',
        scope: 'db-worker',
        payload: {
          event: 'dbWorker.walCheckpoint.failed',
          error: err instanceof Error ? err.message : String(err),
        },
      });
      if (isSqliteCorruption(err)) {
        stop();
        options.onCorruption?.(err);
      }
    }
  };

  const notifyWrite = (): void => {
    if (stopped || !db.open || options.isCorrupt?.()) return;
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      runPassiveCheckpoint();
    }, idleDelayMs);
    timer.unref?.();
  };

  return { notifyWrite, stop };
}

export function createWorkerDatabase(
  DatabaseCtor: DatabaseConstructor,
  opts: DbWorkerRuntimeOptions,
  events: DbWorkerRuntimeEvents,
): Database.Database {
  const dbPath = typeof opts.dbPath === 'string' && opts.dbPath
    ? opts.dbPath
    : ':memory:';
  const dbOpts = opts.nativeBinding ? { nativeBinding: opts.nativeBinding } : {};
  const db = new DatabaseCtor(dbPath, dbOpts);
  try {
    applyPragmas(db);
    registerCjkSeg(db);
    assertCjkSegRegistered(db);
    ensureCjkFtsTempTriggersInstalled(db);
    installHistorySessionWriteCounters(db);

    if (dbPath !== ':memory:') {
      const vec = loadSqliteVecAtPath(db, opts.sqliteVecExtPath);
      events.postLog({
        level: vec.loaded ? 'info' : 'warn',
        scope: 'db-worker',
        payload: { event: 'dbWorker.sqliteVec', dbPath, ...vec },
      });
      if (vec.loaded) installDeletedTaskVectorCleanup(db);
      events.postVecStatus(vec);
      const liveSqlFileNames = assertNoPendingMigrations(db, dbPath, opts.drizzleDir, events);
      reportSchemaDrift(db, dbPath, opts.drizzleDir, events, liveSqlFileNames);
    }

    const journalMode = readJournalMode(db);
    events.postLog({
      level: 'info',
      scope: 'db-worker',
      payload: {
        event: 'dbWorker.init.ok',
        runtimeMode: 'file',
        journalMode,
        userId: opts.userId,
        dbPath,
        ...readSqliteMemoryLimits(db),
      },
    });
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
    }
    throw err;
  }
}

export function createReadOnlyWorkerDatabase(
  DatabaseCtor: DatabaseConstructor,
  opts: DbWorkerRuntimeOptions,
  events: Pick<DbWorkerRuntimeEvents, 'postLog'>,
): Database.Database {
  const dbPath = typeof opts.dbPath === 'string' && opts.dbPath ? opts.dbPath : '';
  if (!dbPath || dbPath === ':memory:') {
    throw Object.assign(new Error('readonly db worker requires a file-backed dbPath'), {
      code: 'INVALID_ARGS',
    });
  }
  const dbOpts: Database.Options = {
    ...(opts.nativeBinding ? { nativeBinding: opts.nativeBinding } : {}),
    readonly: true,
    fileMustExist: true,
  };
  const db = new DatabaseCtor(dbPath, dbOpts);
  try {
    db.pragma('query_only = ON');
    db.pragma('busy_timeout = 5000');
    db.pragma('temp_store = FILE');
    db.pragma(`cache_size = -${WORKER_READONLY_CACHE_SIZE_KIB}`);
    const journalMode = readJournalMode(db);
    if (journalMode !== 'wal') {
      throw Object.assign(
        new Error(`readonly db worker requires WAL journal_mode, got ${journalMode || 'unknown'}`),
        { code: 'READONLY_NON_WAL' },
      );
    }
    events.postLog({
      level: 'info',
      scope: 'db-worker',
      payload: {
        event: 'dbWorker.init.ok',
        runtimeMode: 'file',
        readonly: true,
        journalMode,
        userId: opts.userId,
        dbPath,
        ...readSqliteMemoryLimits(db),
      },
    });
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
    }
    throw err;
  }
}

function readJournalMode(db: Database.Database): string {
  try {
    const raw = db.pragma('journal_mode', { simple: true });
    return typeof raw === 'string' ? raw.toLowerCase() : '';
  } catch {
    return '';
  }
}

export function applyPragmas(db: Database.Database): void {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = FILE');
  db.pragma('journal_size_limit = 67108864');
  db.pragma(`wal_autocheckpoint = ${WORKER_WAL_AUTOCHECKPOINT_PAGES}`);
  db.pragma('mmap_size = 268435456');
  db.pragma('cache_size = -65536');
  db.pragma('busy_timeout = 5000');
  db.pragma(`analysis_limit = ${WORKER_SQLITE_ANALYSIS_LIMIT}`);
}

export function loadSqliteVecAtPath(
  db: Database.Database,
  sqliteVecExtPath: string | undefined,
): VecStatusEvent & { expectedPath?: string } {
  if (!sqliteVecExtPath) {
    return { loaded: false, error: 'sqlite-vec path not provided' };
  }
  if (!fs.existsSync(sqliteVecExtPath)) {
    return {
      loaded: false,
      error: 'sqlite-vec binary not found at expected path',
      expectedPath: sqliteVecExtPath,
    };
  }
  try {
    db.loadExtension(sqliteVecExtPath);
    const row = db.prepare('SELECT vec_version() as v').get() as
      | { v?: string }
      | undefined;
    return { loaded: true, version: row?.v ?? 'unknown' };
  } catch (err) {
    return {
      loaded: false,
      error: err instanceof Error ? err.message : String(err),
      expectedPath: sqliteVecExtPath,
    };
  }
}

function assertNoPendingMigrations(
  db: Database.Database,
  dbPath: string,
  drizzleDir: string | undefined,
  events: DbWorkerRuntimeEvents,
): string[] {
  if (!drizzleDir || !fs.existsSync(drizzleDir)) {
    throw Object.assign(new Error(`drizzle dir not found for db worker: ${drizzleDir}`), {
      code: 'MIGRATION_DIR_MISSING',
    });
  }

  const sqlFileNames = listMigrationSqlFileNames(drizzleDir);
  const currentVersion = readSchemaVersion(db);
  const pending = listPendingMigrations(drizzleDir, currentVersion, sqlFileNames);
  events.postLog({
    level: 'info',
    scope: 'db-worker',
    payload: {
      event: 'dbWorker.migrate.scan',
      dbPath,
      drizzleDir,
      currentVersion,
      pendingCount: pending.length,
    },
  });
  if (pending.length === 0) return sqlFileNames;
  throw Object.assign(
    new Error(
      `db worker found ${pending.length} pending migration(s); call localDb.ensureReady before createDbClient`,
    ),
    {
      code: 'MIGRATION_REQUIRED',
      pending: pending.map((migration) => ({
        seq: migration.seq,
        fileName: migration.fileName,
      })),
    },
  );
}

function reportSchemaDrift(
  db: Database.Database,
  dbPath: string,
  drizzleDir: string | undefined,
  events: DbWorkerRuntimeEvents,
  liveSqlFileNames: readonly string[],
): void {
  if (!drizzleDir || !fs.existsSync(drizzleDir)) {
    return;
  }
  const snapshot = readWorkerMigrationSnapshot(drizzleDir, dbPath, liveSqlFileNames);
  const drift = detectSchemaDriftInDir(
    db,
    drizzleDir,
    (warning) => {
      events.postLog({
        level: 'warn',
        scope: 'db-worker',
        payload: {
          event: `dbWorker.schemaDrift.${warning.kind}`,
          fileName: warning.kind === 'hashFailed' ? warning.fileName : undefined,
          error: warning.error instanceof Error
            ? warning.error.message
            : String(warning.error),
        },
      });
    },
    snapshot ?? undefined,
  );
  events.postLog({
    level: drift.status === 'clean' ? 'info' : 'warn',
    scope: 'db-worker',
    payload: {
      event: 'dbWorker.schemaDrift',
      dbPath,
      status: drift.status,
      entryCount: drift.entries.length,
    },
  });
}
