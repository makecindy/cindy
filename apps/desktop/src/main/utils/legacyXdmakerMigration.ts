import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../logger.js';

const log = createLogger('legacy-xdmaker-migration');

export const LEGACY_DIR_NAME = '.xdmaker';
export const CINDY_DIR_NAME = '.cindy';

export interface MigrationResult {
  complete: boolean;
}

const migrating = new Map<string, Promise<MigrationResult>>();

export async function migrateLegacyXdmakerDir(rootDir: string, bind?: (file: string) => string): Promise<MigrationResult> {
  if (!rootDir) return { complete: true };
  const key = path.resolve(rootDir);
  if (bind) return doMigrate(key, bind);
  const existing = migrating.get(key);
  if (existing) return existing;

  const promise = doMigrate(key);
  migrating.set(key, promise);
  return promise;
}

async function mergeDir(src: string, dst: string, bind: (file: string) => string): Promise<void> {
  const entries = await fs.readdir(bind(src));
  for (const entry of entries) {
    const from = path.join(src, entry);
    const to = path.join(dst, entry);
    const toStat = await fs.lstat(bind(to)).catch(() => null);
    if (!toStat) {
      await fs.rename(bind(from), bind(to));
    } else if (toStat.isDirectory() && (await fs.lstat(bind(from))).isDirectory()) {
      await mergeDir(from, to, bind);
    }
  }
  if ((await fs.readdir(bind(src))).length === 0) await fs.rmdir(bind(src));
}

async function doMigrate(key: string, bind = (file: string) => file): Promise<MigrationResult> {
  const oldRoot = path.join(key, LEGACY_DIR_NAME);
  const newRoot = path.join(key, CINDY_DIR_NAME);
  try {
    const oldStat = await fs.lstat(bind(oldRoot)).catch(() => null);
    if (!oldStat?.isDirectory()) return { complete: true };

    const newExists = await fs
      .lstat(bind(newRoot))
      .then(() => true)
      .catch(() => false);
    if (!newExists) {
      await fs.rename(bind(oldRoot), bind(newRoot));
      log.info('migrated legacy .xdmaker dir to .cindy', { rootDir: key });
      return { complete: true };
    }

    await mergeDir(oldRoot, newRoot, bind);

    const oldExists = await fs
      .lstat(bind(oldRoot))
      .then(() => true)
      .catch(() => false);
    if (!oldExists) {
      log.info('merged legacy .xdmaker dir into existing .cindy', { rootDir: key });
      return { complete: true };
    }

    migrating.delete(key);
    const leftover = await fs.readdir(bind(oldRoot));
    log.warn('legacy .xdmaker dir left non-empty after merge (file conflicts in .cindy)', {
      rootDir: key,
      leftover,
    });
    return { complete: false };
  } catch (err) {
    migrating.delete(key);
    log.warn('failed to migrate legacy .xdmaker dir', {
      rootDir: key,
      error: err instanceof Error ? err.message : String(err),
    });
    return { complete: false };
  }
}

export function resetLegacyXdmakerMigrationCacheForTest(): void {
  migrating.clear();
}
