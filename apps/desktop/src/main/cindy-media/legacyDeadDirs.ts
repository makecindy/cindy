import path from 'node:path';
import { removePinnedMediaPath } from './stagedAttachmentCore.js';
import fs from 'node:fs/promises';

import { createLogger } from '../logger';

const log = createLogger('cindy-media-dead-dirs');

export const DEAD_DIR_NAMES = ['@cindy/image-media', 'mivo-media', 'mivo'] as const;
export type DeadDirName = (typeof DEAD_DIR_NAMES)[number];

export const DEAD_DIR_MIN_STALE_MS = 30 * 24 * 60 * 60 * 1000;

export function legacyMediaRoot(profileDir: string): string {
  return path.join(profileDir, 'cc-agent');
}

export interface DeadDirStatus {
  name: DeadDirName;
  exists: boolean;
  bytes: number;
  fileCount: number;
  newestMtimeMs: number;
  eligible: boolean;
}

async function walkDir(
  dir: string,
  acc: { bytes: number; fileCount: number; newestMtimeMs: number },
): Promise<void> {
  let entries;
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return;
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(abs, acc);
    } else if (entry.isFile()) {
      try {
        const st = await fs.lstat(abs);
        if (!st.isFile()) continue;
        acc.bytes += st.size;
        acc.fileCount++;
        if (st.mtimeMs > acc.newestMtimeMs) acc.newestMtimeMs = st.mtimeMs;
      } catch {
      }
    }
  }
}

async function scanOne(rootDir: string, name: DeadDirName, now: number): Promise<DeadDirStatus> {
  const dir = path.join(rootDir, name);
  const parent = path.dirname(dir);
  const exists = await fs.lstat(rootDir).then(stat => stat.isDirectory(), () => false)
    && (parent === rootDir || await fs.lstat(parent).then(stat => stat.isDirectory(), () => false))
    && await fs.lstat(dir).then(stat => stat.isDirectory(), () => false);
  if (!exists) {
    return { name, exists: false, bytes: 0, fileCount: 0, newestMtimeMs: 0, eligible: false };
  }
  const acc = { bytes: 0, fileCount: 0, newestMtimeMs: 0 };
  await walkDir(dir, acc);
  const stale = acc.fileCount === 0 || now - acc.newestMtimeMs > DEAD_DIR_MIN_STALE_MS;
  return { name, exists: true, ...acc, eligible: stale };
}

export async function scanDeadDirs(rootDir: string): Promise<DeadDirStatus[]> {
  const now = Date.now();
  return Promise.all(DEAD_DIR_NAMES.map((name) => scanOne(rootDir, name, now)));
}

export interface DeadDirCleanResult {
  removed: DeadDirName[];
  skipped: string[];
  freedBytes: number;
}

export async function cleanDeadDirs(
  names: string[],
  rootDir: string,
  assertWritable: () => void = () => {},
): Promise<DeadDirCleanResult> {
  const result: DeadDirCleanResult = { removed: [], skipped: [], freedBytes: 0 };
  const now = Date.now();
  for (const raw of names) {
    const name = DEAD_DIR_NAMES.find((n) => n === raw);
    if (!name) {
      result.skipped.push(raw);
      continue;
    }
    const status = await scanOne(rootDir, name, now);
    if (!status.exists || !status.eligible) {
      result.skipped.push(name);
      continue;
    }
    try {
      await removePinnedMediaPath(rootDir, path.join(rootDir, name), true, assertWritable);
      result.removed.push(name);
      result.freedBytes += status.bytes;
      log.info('removed legacy dead dir', { name, bytes: status.bytes, files: status.fileCount });
    } catch (err) {
      result.skipped.push(name);
      log.warn('failed to remove legacy dead dir', {
        name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}

export async function getLegacyRootUsage(
  rootDir: string,
): Promise<{ bytes: number; fileCount: number }> {
  const acc = { bytes: 0, fileCount: 0, newestMtimeMs: 0 };
  await walkDir(rootDir, acc);
  return { bytes: acc.bytes, fileCount: acc.fileCount };
}
