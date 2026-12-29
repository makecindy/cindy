import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { initializeTaskTagPresets } from './taskTagPresets';
import { createLogger } from '../logger';
import {
  backupDb,
  estimateDbSizeBytes,
  getFreeDiskBytes,
  isoBackupTotalBudgetBytes,
  pruneIsoBackupsToBudget,
} from './backup';
import {
  hashMigrationFile,
  listPendingMigrations,
  loadMigrationScriptWithRequire,
  readMigrationStartVersion,
  runMigrationReplay,
} from './migrationRunner';
import {
  officialProfileWriterMigrationMessage,
  shouldRefuseOfficialProfileWriterMigration,
} from './officialProfileMigrationPolicy';
import {
  beginDbMigrationStartupProgress,
  hasDbMigrationStartupProgressListeners,
} from './dbMigrationStartupState';
import { getMigrationRuntimeConfig } from './migrationRuntime';
import { needsBetaBackupPin, pinFirstBetaBackup } from './betaBackupPin';
import { decideMigrationBackupRequirement } from './migrationBackupPolicy';

const log = createLogger('migrate');

export { hashMigrationFile };

export function getDrizzleDir(): string {
  return getMigrationRuntimeConfig().drizzleDir;
}

const MAX_ISO_BACKUPS = 3;

export function resolveDesktopDrizzleDir(isPackaged: boolean): string {
  if (isPackaged) {
    return path.join(process.resourcesPath, 'drizzle');
  }
  return path.resolve(__dirname, '../../drizzle');
}

export async function runMigrations(
  db: Database.Database,
  dbFilePath: string,
  assertConnectionAvailable?: () => void,
): Promise<void> {
  const { drizzleDir, isPackaged } = getMigrationRuntimeConfig();
  log.info(
    JSON.stringify({
      event: 'localDb.migrate.start',
      drizzleDir,
      isPackaged,
      dbFilePath,
    }),
  );
  if (!fs.existsSync(drizzleDir)) {
    throw new Error(`drizzle 目录不存在：${drizzleDir}`);
  }

  const currentVersion = readMigrationStartVersion(db);
  const pending = listPendingMigrations(drizzleDir, currentVersion);
  log.info(
    JSON.stringify({
      event: 'localDb.migrate.scan',
      currentVersion,
      pendingCount: pending.length,
      pending: pending.map((m) => ({
        seq: m.seq,
        fileName: m.fileName,
        hasTsScript: !!m.tsScriptPath,
      })),
    }),
  );
  if (pending.length === 0) {
    log.info(JSON.stringify({ event: 'localDb.migrate.upToDate', currentVersion }));
    return;
  }
  if (
    shouldRefuseOfficialProfileWriterMigration({
      isPackaged,
      officialSharedProfile: process.env.XDT_OFFICIAL_SHARED_PROFILE === '1',
      pendingCount: pending.length,
    })
  ) {
    throw new Error(
      officialProfileWriterMigrationMessage(pending.map((migration) => migration.fileName)),
    );
  }

  const backupDecision = decideMigrationBackupRequirement({
    currentVersion,
    pending,
    betaPinRequired: needsBetaBackupPin(dbFilePath),
  });
  if (backupDecision.reason === 'unreadable-migration') {
    log.warn(
      JSON.stringify({
        event: 'localDb.migrate.backup.classificationReadFailed',
        triggerFileName: backupDecision.triggerFileName,
        code: backupDecision.readErrorCode ?? 'UNKNOWN',
      }),
    );
  }
  const dbSizeBytes = estimateDbSizeBytes(dbFilePath);
  const progressJob = beginDbMigrationStartupProgress({
    totalBytes: dbSizeBytes,
    totalMigrations: pending.length,
    initialPhase: backupDecision.requiresBackup ? 'backing-up' : 'migrating',
  });

  try {
    let backupPath: string | null = null;
    if (backupDecision.requiresBackup) {
      const diskHint = prepareBackupDiskSpace(dbFilePath);

      let backupError: unknown;
      const backupResult = await backupDb(db, dbFilePath, {
        onFailure: error => { backupError = error; },
        onProgress: ({ totalPages, remainingPages }) => {
          if (totalPages <= 0) return;
          const completedPages = Math.max(0, totalPages - remainingPages);
          const fraction = Math.min(1, completedPages / totalPages);
          progressJob.update({
            phase: 'backing-up',
            progress: Math.round(fraction * 85),
            copiedBytes: Math.round(fraction * dbSizeBytes),
          });
        },
      });
      assertConnectionAvailable?.();
      if (backupResult === null) {
        const failure = new Error(`schema migration 前的备份失败，阻断启动${diskHint}`, { cause: backupError });
        if (backupError instanceof Error && 'code' in backupError) {
          Object.assign(failure, { code: backupError.code });
        }
        throw failure;
      }
      backupPath = typeof backupResult === 'string' ? backupResult : null;
      if (currentVersion >= 0 && backupPath && backupPath !== 'NO_DB_TO_BACKUP') {
        pinFirstBetaBackup(dbFilePath, backupPath);
      }
      log.info(
        JSON.stringify({
          event: 'localDb.migrate.backup',
          backupPath: backupPath ?? '<no-db-to-backup>',
          reason: backupDecision.reason,
          triggerFileName: backupDecision.triggerFileName,
        }),
      );

      progressJob.update({
        phase: 'migrating',
        progress: 86,
        copiedBytes: dbSizeBytes,
        completedMigrations: 0,
      });
    } else {
      assertConnectionAvailable?.();
      log.info(
        JSON.stringify({
          event: 'localDb.migrate.backup.skipped',
          reason: backupDecision.reason,
          pendingCount: pending.length,
        }),
      );
      progressJob.update({
        phase: 'migrating',
        progress: 0,
        completedMigrations: 0,
      });
    }
    if (hasDbMigrationStartupProgressListeners()) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assertConnectionAvailable?.();
    }

    let appliedCount = 0;
    try {
      db.transaction(() => {
        const lockedVersion = readMigrationStartVersion(db);
        if (lockedVersion !== currentVersion) {
          throw new Error(`schema version changed before migration (${currentVersion} → ${lockedVersion}); restart to replan`);
        }
        const lockedPending = listPendingMigrations(drizzleDir, lockedVersion);
        if (lockedPending.length !== pending.length || lockedPending.some((m, i) =>
          m.fileName !== pending[i].fileName || m.tsScriptPath !== pending[i].tsScriptPath)) {
          throw new Error('pending migrations changed before migration; restart to replan');
        }
        if (!backupDecision.requiresBackup) {
          const expectedHashes = backupDecision.classifiedHashes;
          if (!expectedHashes || expectedHashes.length !== lockedPending.length) {
            throw new Error('pending migration content changed before migration; restart to replan');
          }
          for (let i = 0; i < lockedPending.length; i += 1) {
            const migration = lockedPending[i];
            const expected = expectedHashes[i];
            if (hashMigrationFile(migration.sqlPath) !== expected.sqlHash) {
              throw new Error('pending migration content changed before migration; restart to replan');
            }
            const currentScriptHash = migration.tsScriptPath
              ? hashMigrationFile(migration.tsScriptPath)
              : null;
            if (currentScriptHash !== expected.scriptHash) {
              throw new Error('pending migration content changed before migration; restart to replan');
            }
          }
        }
        runMigrationReplay(db, {
          drizzleDir,
          currentVersion: lockedVersion,
          pending: lockedPending,
          sqlByFileName: backupDecision.requiresBackup ? undefined : backupDecision.sqlByFileName,
          scriptLoader: backupDecision.requiresBackup
            ? undefined
            : (scriptPath) => {
                const expectedHash = backupDecision.scriptHashByPath?.get(scriptPath);
                if (!expectedHash || hashMigrationFile(scriptPath) !== expectedHash) {
                  throw new Error(
                    'pending migration content changed before migration; restart to replan',
                  );
                }
                const loaded = loadMigrationScriptWithRequire(scriptPath, { bypassCache: true });
                if (hashMigrationFile(scriptPath) !== expectedHash) {
                  throw new Error(
                    'pending migration content changed before migration; restart to replan',
                  );
                }
                return loaded;
              },
          onMigrationStart: (m) => {
            log.info(
              JSON.stringify({
                event: 'localDb.migrate.apply.begin',
                seq: m.seq,
                fileName: m.fileName,
                hasTsScript: !!m.tsScriptPath,
              }),
            );
          },
          onMigrationApplied: (m, durationMs) => {
            appliedCount += 1;
            const progress = backupDecision.requiresBackup
              ? 86 + Math.round((appliedCount / pending.length) * 11)
              : Math.round((appliedCount / pending.length) * 95);
            progressJob.update({
              phase: 'migrating',
              completedMigrations: appliedCount,
              progress,
            });
            log.info(
              JSON.stringify({
                event: 'localDb.migrate.apply.ok',
                seq: m.seq,
                fileName: m.fileName,
                durationMs,
              }),
            );
          },
          onMigrationHistoryWriteFailed: (failure) => {
            log.warn(
              JSON.stringify({
                event: 'localDb.migrate.history.writeFailed',
                seq: failure.seq,
                fileName: failure.fileName,
                error:
                  failure.error instanceof Error ? failure.error.message : String(failure.error),
              }),
            );
            throw failure.error;
          },
        });
        if (currentVersion < 110) initializeTaskTagPresets(db);
      }).immediate();
    } catch (err) {
      log.error(
        JSON.stringify({
          event: 'localDb.migrate.apply.failed',
          code: err instanceof Error && 'code' in err ? err.code : undefined,
          message: err instanceof Error ? err.message : String(err),
          backupPath,
        }),
      );
      throw err;
    }

    progressJob.update({
      phase: 'finalizing',
      progress: 98,
      completedMigrations: pending.length,
    });
    if (hasDbMigrationStartupProgressListeners()) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (backupDecision.requiresBackup) {
      pruneMigrationBackupsToBudget(dbFilePath);
    }
    log.info(
      JSON.stringify({
        event: 'localDb.migrate.done',
        finalVersion: pending[pending.length - 1].seq,
        applied: pending.length,
      }),
    );
  } finally {
    progressJob.finish();
  }
}

const BACKUP_DISK_MARGIN_BYTES = 256 * 1024 * 1024;

function formatGB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)}GB`;
}

export function prepareBackupDiskSpace(dbFilePath: string): string {
  const dbSize = estimateDbSizeBytes(dbFilePath);
  if (dbSize === 0) return '';
  const budget = isoBackupTotalBudgetBytes(dbSize);

  pruneIsoBackupsToBudget(dbFilePath, {
    maxCount: MAX_ISO_BACKUPS - 1,
    maxTotalBytes: Math.max(budget - dbSize, 0),
    keepNewest: true,
  });

  const needed = dbSize + BACKUP_DISK_MARGIN_BYTES;
  const dir = path.dirname(dbFilePath);
  let free = getFreeDiskBytes(dir);
  if (free !== null && free < needed) {
    const removed = pruneIsoBackupsToBudget(dbFilePath, {
      maxCount: 0,
      maxTotalBytes: 0,
      keepNewest: true,
    });
    free = getFreeDiskBytes(dir) ?? free;
    log.warn(
      JSON.stringify({
        event: 'localDb.migrate.diskLow',
        neededBytes: needed,
        freeBytes: free,
        removedOldBackups: removed.length,
      }),
    );
  }
  if (free !== null && free < needed) {
    return `（磁盘空间不足：剩余 ${formatGB(free)}，备份约需 ${formatGB(needed)}；已自动清理旧备份仍不足，请清理磁盘后重新启动。数据目录：${dir}）`;
  }
  return '';
}

export function pruneMigrationBackupsToBudget(dbFilePath: string): string[] {
  return pruneIsoBackupsToBudget(dbFilePath, {
    maxCount: MAX_ISO_BACKUPS,
    maxTotalBytes: isoBackupTotalBudgetBytes(estimateDbSizeBytes(dbFilePath)),
  });
}
