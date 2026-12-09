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
  readSchemaVersion,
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

  const currentVersion = readSchemaVersion(db);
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

  const dbSizeBytes = estimateDbSizeBytes(dbFilePath);
  const progressJob = beginDbMigrationStartupProgress({
    totalBytes: dbSizeBytes,
    totalMigrations: pending.length,
  });

  try {
    const diskHint = prepareBackupDiskSpace(dbFilePath);

    const backupResult = await backupDb(db, dbFilePath, {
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
      throw new Error(`schema migration 前的备份失败，阻断启动${diskHint}`);
    }
    const backupPath = typeof backupResult === 'string' ? backupResult : null;
    log.info(
      JSON.stringify({
        event: 'localDb.migrate.backup',
        backupPath: backupPath ?? '<no-db-to-backup>',
      }),
    );

    progressJob.update({
      phase: 'migrating',
      progress: 86,
      copiedBytes: dbSizeBytes,
      completedMigrations: 0,
    });
    if (hasDbMigrationStartupProgressListeners()) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assertConnectionAvailable?.();
    }

    let appliedCount = 0;
    try {
      const apply = () =>
        runMigrationReplay(db, {
          drizzleDir,
          currentVersion,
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
            progressJob.update({
              phase: 'migrating',
              completedMigrations: appliedCount,
              progress: 86 + Math.round((appliedCount / pending.length) * 11),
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
          },
        });
      if (currentVersion < 110) {
        db.transaction(() => {
          apply();
          initializeTaskTagPresets(db);
        })();
      } else {
        apply();
      }
    } catch (err) {
      log.error(
        JSON.stringify({
          event: 'localDb.migrate.apply.failed',
          message: err instanceof Error ? err.message : String(err),
          backupPath,
        }),
      );
      if (backupPath) {
        restoreDbFromBackup(db, dbFilePath, backupPath, err);
      }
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
    pruneMigrationBackupsToBudget(dbFilePath);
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

function restoreDbFromBackup(
  db: Database.Database,
  dbFilePath: string,
  backupPath: string,
  originalErr: unknown,
): void {
  try {
    db.close();
  } catch (closeErr) {
    log.warn('[localDb] migrate rollback: db.close() failed', closeErr);
  }
  try {
    fs.copyFileSync(backupPath, dbFilePath);
    log.warn(
      JSON.stringify({
        event: 'migrate_rollback.ok',
        backupPath,
        dbFilePath,
        originalErr: String(originalErr),
      }),
    );
  } catch (copyErr) {
    log.error(
      JSON.stringify({
        event: 'error.migrate_rollback_copy_failed',
        backupPath,
        dbFilePath,
        originalErr: String(originalErr),
        copyErr: String(copyErr),
      }),
    );
    throw new Error(
      `schema migration 失败后的备份回滚也失败：${String(copyErr)}（原始错误：${String(originalErr)}）`,
    );
  }
}
