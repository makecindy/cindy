import { installDeletedTaskVectorCleanup } from './deletedTaskVectors.js';
import fs from 'node:fs';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { recoverWorkspaceMovesAtStartup, type WorkspaceMaintenanceStartupCheck } from '../workspace-migration/service.js';
import { repairImportedSessionTitlesAtStartup } from '../session-import/titleRepair.js';
import { reconcileStaleAsyncAskUserRowsAtStartup } from './staleAsyncAskUserReconcile.js';

import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type Database from 'better-sqlite3';

import { createBetterSqliteDatabase } from './betterSqliteFactory';
import { runMigrations } from './migrate';
import { configureMigrationRuntime } from './migrationRuntime';
import {
  checkMigrationCompatibility,
  prepareMigrationRuntimeManifest,
  readSchemaVersion,
} from './migrationRunner';
import { ownerDatabasePath, prepareModelDefaultsProfile } from './modelDefaultsProfile';
import { ensureCjkFtsTempTriggersInstalled } from './registerCjkSeg';
import { installHistorySessionWriteCounters } from './historySessionWrites.js';
import { installScheduleIndexWriteCounters } from './scheduleIndexWrites.js';
import { acquireSchemaStartupLease, type SchemaMigrationLease } from './schemaMigrationLease';
import { runSchemaStartupPolicy } from './schemaStartupPolicy';
import { configureSqliteVecExtPath, loadSqliteVec, resetSqliteVecState } from './sqliteVecLoader';
import { startupCreateFailure, startupOpenFailure, startupOpenTarget, startupOpenTargetFromStat } from './startupOpenRetry.js';
import * as schema from './schema';
import { createLogger } from '../logger';

const log = createLogger('localDb/startupCore');

export type OwnerDatabaseErrorCode = 'DB_SCHEMA_LOCKED' | 'MIGRATE_FAILED' | 'DB_INIT_FAILED';

export class OwnerDatabaseError extends Error {
  readonly code: OwnerDatabaseErrorCode;

  constructor(code: OwnerDatabaseErrorCode, message: string) {
    super(message);
    this.name = 'OwnerDatabaseError';
    this.code = code;
  }
}

export interface OpenOwnerDatabaseOptions {
  userDataDir: string;
  ownerId: string;
  isPackaged: boolean;
  drizzleDir: string;
  checkMaintenance?: WorkspaceMaintenanceStartupCheck;
  runStartupSlimming?: (args: {
    userDataDir: string; dbFilePath: string; ownerId: string; leaseKind: 'reader' | 'writer'; sqliteVecExtPath?: string; assertAdmission?: () => void;
  }) => Promise<{ handled: boolean; originalDatabaseReady: boolean }>;
  sqliteVecExtPath?: string;
  admission?: AdmissionLease;
}

export interface OpenedOwnerDatabase {
  db: Database.Database;
  drizzle: BetterSQLite3Database<typeof schema>;
  dbPath: string;
}

function applyPragmas(db: Database.Database): void {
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
}

class StartupOpenTargetError extends Error {
  readonly event: 'targetChanged' | 'unverifiedTarget';

  constructor(event: 'targetChanged' | 'unverifiedTarget') {
    super(event === 'targetChanged'
      ? 'Database target changed during startup'
      : 'Database target could not be verified after creation');
    this.event = event;
  }
}

function createStartupTarget(dbPath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(dbPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StartupOpenTargetError('targetChanged');
    throw error;
  }
  try {
    const file = fs.fstatSync(fd, { bigint: true });
    return startupOpenTargetFromStat(file);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function openWithPragmas(dbPath: string, target: string | null): Database.Database {
  if (target !== null && startupOpenTarget(dbPath) !== target) throw new StartupOpenTargetError('targetChanged');
  const db = createBetterSqliteDatabase(dbPath, { fileMustExist: target !== null });
  try {
    if (startupOpenTarget(dbPath) !== target) throw new StartupOpenTargetError('targetChanged');
    applyPragmas(db);
    ensureCjkFtsTempTriggersInstalled(db);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
    }
    throw error;
  }
}

async function openWithStartupRetry(
  dbPath: string,
  assertAdmission: (() => void) | undefined,
): Promise<Database.Database> {
  let target = startupOpenTarget(dbPath);
  for (let attempt = 1; ; attempt++) {
    try {
      if (target === 'missing') {
        target = createStartupTarget(dbPath);
        if (target === null) throw new StartupOpenTargetError('unverifiedTarget');
      }
      const db = openWithPragmas(dbPath, target);
      if (attempt > 1) log.info(JSON.stringify({ event: 'localDb.open.recovered', attempt }));
      return db;
    } catch (error) {
      if (error instanceof StartupOpenTargetError) {
        log.error(JSON.stringify({ event: `localDb.open.${error.event}`, attempt, sqliteCode: 'UNKNOWN' }));
        throw error;
      }
      const { retryDelayMs, ...failureCode } = target === 'missing'
        ? startupCreateFailure(error, attempt)
        : startupOpenFailure(error, attempt);
      if (retryDelayMs === undefined) {
        log.error(JSON.stringify({ event: 'localDb.open.failed', attempt, ...failureCode }));
        throw error;
      }
      if (target === null) {
        log.error(JSON.stringify({ event: 'localDb.open.unverifiedTarget', attempt, ...failureCode }));
        throw error;
      }
      log.warn(JSON.stringify({ event: 'localDb.open.retry', attempt, ...failureCode, retryDelayMs }));
      await new Promise<void>(resolve => setTimeout(resolve, retryDelayMs));
      try {
        assertAdmission?.();
      } catch (admissionError) {
        log.info(JSON.stringify({ event: 'localDb.open.cancelled', attempt }));
        throw admissionError;
      }
      if (startupOpenTarget(dbPath) !== target) {
        log.error(JSON.stringify({ event: 'localDb.open.targetChanged', attempt, ...failureCode }));
        throw target === 'missing' ? new StartupOpenTargetError('targetChanged') : error;
      }
    }
  }
}

export async function openOwnerDatabase(
  options: OpenOwnerDatabaseOptions,
): Promise<OpenedOwnerDatabase> {
  const { userDataDir, ownerId, isPackaged, drizzleDir, sqliteVecExtPath } = options;
  if (!fs.existsSync(drizzleDir)) {
    throw new OwnerDatabaseError('MIGRATE_FAILED', `drizzle directory not found: ${drizzleDir}`);
  }
  const assertAdmission = options.admission
    ? () => {
        options.admission!.assertCurrent();
        if (options.admission!.profile !== fs.realpathSync(userDataDir)) throw new Error('HANDOVER_UNVERIFIED');
      }
    : undefined;
  try {
    assertAdmission?.();
  } catch (error) {
    throw error instanceof OwnerDatabaseError
      ? error
      : new OwnerDatabaseError('MIGRATE_FAILED', error instanceof Error ? error.message : String(error));
  }
  configureMigrationRuntime({ drizzleDir, isPackaged });
  if (sqliteVecExtPath) configureSqliteVecExtPath(sqliteVecExtPath);

  const dbPath = ownerDatabasePath(userDataDir, ownerId);
  const lease = await acquireSchemaStartupLease({
    dbFilePath: dbPath,
    packaged: isPackaged,
    sharedPassive: false,
  });
  if (!lease.acquired) {
    throw new OwnerDatabaseError(
      'DB_SCHEMA_LOCKED',
      `database schema is locked (${lease.reason}); close the other Cindy process and retry`,
    );
  }

  let writerLease: SchemaMigrationLease | null = lease.kind === 'writer' ? lease.lease : null;
  let db: Database.Database | null = null;
  try {
    assertAdmission?.();
    await recoverWorkspaceMovesAtStartup(ownerScopedPath(userDataDir, ownerId), lease.kind === 'writer', undefined, options.checkMaintenance);
    assertAdmission?.();
    if (options.runStartupSlimming) {
      const slimming = await options.runStartupSlimming({ userDataDir, dbFilePath: dbPath, ownerId, leaseKind: lease.kind, sqliteVecExtPath, assertAdmission });
      if (slimming.handled && lease.kind === 'writer') resetSqliteVecState();
      if (!slimming.originalDatabaseReady) throw new OwnerDatabaseError('DB_INIT_FAILED', 'DB_SLIMMING_RECOVERY_FAILED');
    }
    assertAdmission?.();
    if (writerLease) prepareModelDefaultsProfile(dbPath);
    db = await openWithStartupRetry(dbPath, assertAdmission);
    const vec = loadSqliteVec(db);

    await runSchemaStartupPolicy({
      sharedPassive: false,
      checkCompatibility: () => checkMigrationCompatibility(db!, drizzleDir, dbPath),
      prepareRuntimeManifest: () => {
        assertAdmission?.();
        prepareMigrationRuntimeManifest(dbPath, drizzleDir, readSchemaVersion(db!), !!options.admission);
      },
      runMigrations: () => runMigrations(db!, dbPath),
      handleSchemaDrift: async () => undefined,
      cleanupSchemaDdl: () => undefined,
    });

    if (vec.loaded) installDeletedTaskVectorCleanup(db);
    ensureCjkFtsTempTriggersInstalled(db);
    installHistorySessionWriteCounters(db);
    installScheduleIndexWriteCounters(db);
    if (writerLease) {
      assertAdmission?.();
      reconcileStaleAsyncAskUserRowsAtStartup(db);
    }
    writerLease?.release();
    writerLease = null;
    repairImportedSessionTitlesAtStartup(db);

    return {
      db,
      drizzle: drizzle(db, { schema }),
      dbPath,
    };
  } catch (error) {
    try {
      db?.close();
    } catch {
    }
    const releaseLeases = () => { writerLease?.release(); lease.lease.release(); };
    const termination = error && typeof error === 'object' && 'terminationConfirmed' in error && error.terminationConfirmed instanceof Promise
      ? error.terminationConfirmed : null;
    if (termination) void termination.then(releaseLeases, releaseLeases);
    else releaseLeases();
    if (error instanceof OwnerDatabaseError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const migrationBusy = ['MIGRATION_BUSY', 'WORKSPACE_MOVE_IN_PROGRESS', 'WORKSPACE_MOVE_REQUIRES_EXCLUSIVE_STARTUP',
      'DB_SLIMMING_RECOVERY_REQUIRES_WRITER_LEASE'].includes(message);
    throw new OwnerDatabaseError(migrationBusy ? 'DB_SCHEMA_LOCKED' : 'MIGRATE_FAILED', message);
  }
}
