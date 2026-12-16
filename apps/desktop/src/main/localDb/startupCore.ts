import { installDeletedTaskVectorCleanup } from './deletedTaskVectors.js';
import fs from 'node:fs';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { recoverWorkspaceMovesAtStartup, type WorkspaceMaintenanceCheck } from '../workspace-migration/service.js';
import { repairImportedSessionTitlesAtStartup } from '../session-import/titleRepair.js';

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
import { acquireSchemaStartupLease, type SchemaMigrationLease } from './schemaMigrationLease';
import { runSchemaStartupPolicy } from './schemaStartupPolicy';
import { configureSqliteVecExtPath, loadSqliteVec } from './sqliteVecLoader';
import * as schema from './schema';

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
  checkMaintenance?: WorkspaceMaintenanceCheck;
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

export async function openOwnerDatabase(
  options: OpenOwnerDatabaseOptions,
): Promise<OpenedOwnerDatabase> {
  const { userDataDir, ownerId, isPackaged, drizzleDir, sqliteVecExtPath } = options;
  if (!fs.existsSync(drizzleDir)) {
    throw new OwnerDatabaseError('MIGRATE_FAILED', `drizzle directory not found: ${drizzleDir}`);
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
    await recoverWorkspaceMovesAtStartup(ownerScopedPath(userDataDir, ownerId), lease.kind === 'writer', undefined, options.checkMaintenance);
    if (writerLease) prepareModelDefaultsProfile(dbPath);
    db = createBetterSqliteDatabase(dbPath);
    applyPragmas(db);
    ensureCjkFtsTempTriggersInstalled(db);
    const vec = loadSqliteVec(db);

    await runSchemaStartupPolicy({
      sharedPassive: false,
      checkCompatibility: () => checkMigrationCompatibility(db!, drizzleDir, dbPath),
      prepareRuntimeManifest: () => {
        if (options.admission) {
          options.admission.assertCurrent();
          if (options.admission.profile !== fs.realpathSync(userDataDir)) throw new Error('HANDOVER_UNVERIFIED');
        }
        prepareMigrationRuntimeManifest(dbPath, drizzleDir, readSchemaVersion(db!), !!options.admission, undefined, db!);
      },
      runMigrations: () => runMigrations(db!, dbPath),
      handleSchemaDrift: async () => undefined,
      cleanupSchemaDdl: () => undefined,
    });

    if (vec.loaded) installDeletedTaskVectorCleanup(db);
    ensureCjkFtsTempTriggersInstalled(db);
    installHistorySessionWriteCounters(db);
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
    writerLease?.release();
    lease.lease.release();
    if (error instanceof OwnerDatabaseError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const migrationBusy = ['MIGRATION_BUSY', 'WORKSPACE_MOVE_IN_PROGRESS', 'WORKSPACE_MOVE_REQUIRES_EXCLUSIVE_STARTUP'].includes(message);
    throw new OwnerDatabaseError(migrationBusy ? 'DB_SCHEMA_LOCKED' : 'MIGRATE_FAILED', message);
  }
}
