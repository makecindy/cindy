import fs from 'node:fs/promises';
import path from 'node:path';
import {
  hasManagedWorktreePath,
  type ArchiveCandidateRow,
} from './eligibility.js';

const PARENT_SEGMENT_PATTERN = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const WINDOWS_ONLY_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\)/;

function normalizePhysicalResult(real: string): string {
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function isNonNativeWindowsPath(value: string): boolean {
  return process.platform !== 'win32' && WINDOWS_ONLY_PATH_PATTERN.test(value);
}

function splitTrailingSegment(raw: string): { parent: string; segment: string } | null {
  const sep = process.platform === 'win32' ? /[\\/]+$/ : /\/+$/;
  const trimmedEnd = raw.replace(sep, '');
  if (!trimmedEnd) return null;
  const lastSep = process.platform === 'win32'
    ? Math.max(trimmedEnd.lastIndexOf('/'), trimmedEnd.lastIndexOf('\\'))
    : trimmedEnd.lastIndexOf('/');
  if (lastSep < 0) return null;
  const segment = trimmedEnd.slice(lastSep + 1);
  if (!segment || segment === '..') return null;
  const parent = lastSep === 0 ? trimmedEnd.slice(0, 1) : trimmedEnd.slice(0, lastSep);
  if (parent === trimmedEnd) return null;
  return { parent, segment };
}

async function assertNotDanglingSymlink(target: string, originalError: unknown): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw originalError;
}

export async function resolvePhysicalPath(value: string): Promise<string> {
  try {
    return normalizePhysicalResult(await fs.realpath(value));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await assertNotDanglingSymlink(value, error);
  }
  if (PARENT_SEGMENT_PATTERN.test(value)) {
    let cursor = value;
    const suffix: string[] = [];
    for (;;) {
      const split = splitTrailingSegment(cursor);
      if (!split) throw Object.assign(new Error('Unverifiable parent traversal path'), { code: 'ENOENT' });
      suffix.unshift(split.segment);
      cursor = split.parent;
      try {
        return normalizePhysicalResult(path.join(await fs.realpath(cursor), ...suffix));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await assertNotDanglingSymlink(cursor, error);
      }
    }
  }
  let cursor = path.resolve(value);
  const suffix: string[] = [];
  for (;;) {
    try {
      return normalizePhysicalResult(path.join(await fs.realpath(cursor), ...suffix));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await assertNotDanglingSymlink(cursor, error);
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

export async function inspectPhysicalWorktree(
  row: Pick<ArchiveCandidateRow, 'workingDir' | 'remoteHostId'> | undefined,
): Promise<'worktree' | 'unknown' | null> {
  if (!row || row.remoteHostId) return null;
  const raw = row.workingDir;
  if (!raw || !raw.trim()) return null;
  if (hasManagedWorktreePath(raw)) return 'worktree';
  if (isNonNativeWindowsPath(raw)) return null;
  try {
    const physical = await resolvePhysicalPath(raw);
    return hasManagedWorktreePath(physical) ? 'worktree' : null;
  } catch {
    return 'unknown';
  }
}
