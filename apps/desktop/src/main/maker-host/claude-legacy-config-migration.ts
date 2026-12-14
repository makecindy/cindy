import { randomUUID } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { app } from 'electron';

import { createLogger } from '../logger.js';

const log = createLogger('claude-legacy-config-migration');

const LEGACY_DIR_NAME = 'claude-home';
const MIGRATED_SUBDIRS = ['projects', 'file-history'] as const;
const MARKER_FILE = '.cindy-migrated-to-default-config';
const SPAWN_WAIT_MS = 15_000;

interface CopyStats {
  copied: number;
  skipped: number;
  failed: number;
}

export interface LegacyClaudeConfigMigrationPaths {
  legacyDir: string;
  targetDir: string;
}

const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

let migration: Promise<void> | null = null;
let migrationSettled = false;
let spawnWaitExpired = false;

function legacyMigrationPaths(): LegacyClaudeConfigMigrationPaths | null {
  if (!process.env.XDT_USER_DATA_DIR || app.isPackaged) return null;
  return {
    legacyDir: path.join(app.getPath('userData'), LEGACY_DIR_NAME),
    targetDir: path.join(os.homedir(), '.claude'),
  };
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
}

async function copyFileIfMissing(from: string, to: string, stats: CopyStats): Promise<void> {
  if (await pathExists(to)) {
    stats.skipped += 1;
    return;
  }
  await fsp.mkdir(path.dirname(to), { recursive: true });
  const temp = `${to}.cindy-migrate-${process.pid}-${randomUUID()}.tmp`;
  try {
    await fsp.copyFile(from, temp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    const source = await fsp.stat(from);
    await fsp.utimes(temp, source.atime, source.mtime);
    try {
      await fsp.link(temp, to);
    } catch (err) {
      if (!LINK_UNSUPPORTED_CODES.has(errorCode(err) ?? '')) throw err;
      await fsp.copyFile(temp, to, fs.constants.COPYFILE_EXCL);
      await fsp.utimes(to, source.atime, source.mtime);
    }
    stats.copied += 1;
  } catch (err) {
    if (errorCode(err) === 'EEXIST') {
      stats.skipped += 1;
      return;
    }
    throw err;
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
  }
}

async function copyTreeIfMissing(from: string, to: string, stats: CopyStats): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(from, { withFileTypes: true });
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    try {
      if (entry.isDirectory()) await copyTreeIfMissing(source, target, stats);
      else if (entry.isFile()) await copyFileIfMissing(source, target, stats);
    } catch (err) {
      stats.failed += 1;
      log.debug('legacy claude file copy failed', { code: errorCode(err) });
    }
  }
}

export async function migrateLegacyClaudeConfigDir(
  paths: LegacyClaudeConfigMigrationPaths,
): Promise<CopyStats | null> {
  const markerPath = path.join(paths.legacyDir, MARKER_FILE);
  if (await pathExists(markerPath)) return null;
  if (!(await pathExists(paths.legacyDir))) return null;
  const stats: CopyStats = { copied: 0, skipped: 0, failed: 0 };
  for (const subdir of MIGRATED_SUBDIRS) {
    await copyTreeIfMissing(
      path.join(paths.legacyDir, subdir),
      path.join(paths.targetDir, subdir),
      stats,
    );
  }
  if (stats.failed === 0) {
    await fsp.writeFile(
      markerPath,
      `${JSON.stringify({ migratedAt: new Date().toISOString() })}\n`,
      'utf-8',
    );
  }
  return stats;
}

function startMigration(): Promise<void> | null {
  if (migration) return migration;
  let paths: LegacyClaudeConfigMigrationPaths | null;
  try {
    paths = legacyMigrationPaths();
  } catch (err) {
    log.warn('legacy dev claude config paths unavailable', {
      message: err instanceof Error ? err.message : String(err),
    });
    migration = Promise.resolve();
    migrationSettled = true;
    return migration;
  }
  if (!paths) return null;
  migration = migrateLegacyClaudeConfigDir(paths)
    .then(
      (stats) => {
        if (stats) log.info('migrated legacy dev claude config dir', { ...stats });
      },
      (err: unknown) => {
        log.warn('legacy dev claude config migration failed', {
          message: err instanceof Error ? err.message : String(err),
        });
      },
    )
    .finally(() => {
      migrationSettled = true;
    });
  return migration;
}

export function startLegacyClaudeConfigMigration(): void {
  void startMigration();
}

export async function ensureLegacyClaudeConfigMigrated(waitMs = SPAWN_WAIT_MS): Promise<void> {
  const pending = startMigration();
  if (!pending || migrationSettled || spawnWaitExpired) return;
  let timer: NodeJS.Timeout | undefined;
  const finished = await Promise.race([
    pending.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!finished) spawnWaitExpired = true;
}

export function resetLegacyClaudeConfigMigrationForTest(): void {
  migration = null;
  migrationSettled = false;
  spawnWaitExpired = false;
}
