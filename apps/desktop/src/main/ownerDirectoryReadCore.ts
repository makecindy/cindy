import fs from 'node:fs/promises';
import path from 'node:path';
import { readBoundedFileNoFollow } from './utils/readBoundedFile.js';
import { isSettingsRecord } from './maker-host/inspect-settings-json.js';

export function isAbsoluteDirectorySetting(value: unknown, maxLength = 32_768): value is string {
  return typeof value === 'string' && value.length <= maxLength && path.isAbsolute(value)
    && !value.includes('\0') && !value.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..');
}

/** Resolve through a missing suffix so missing directories do not hide redirects in a parent. */
export async function locateDirectory(candidate: string): Promise<{ physical: string; exists: boolean }> {
  const suffix: string[] = [];
  let current = candidate;
  for (;;) {
    try {
      const entry = await fs.lstat(current);
      const physical = await fs.realpath(current);
      const directory = entry.isDirectory() || (entry.isSymbolicLink() && (await fs.stat(physical)).isDirectory());
      if (!directory) throw new Error('Directory is unavailable');
      return { physical: path.join(physical, ...suffix), exists: suffix.length === 0 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A dangling link is a redirect, even when its destination is missing.
      if (await fs.lstat(current).then(() => true, (cause: NodeJS.ErrnoException) => {
        if (cause.code === 'ENOENT') return false;
        throw cause;
      })) throw new Error('Directory is unavailable');
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

export async function matchesPhysicalDirectory(physical: string, expected: string): Promise<boolean> {
  if (physical === expected) return true;
  if (process.platform !== 'win32' || path.relative(expected, physical) !== '') return false;
  if ((await locateDirectory(expected)).physical !== physical) return false;
  for (let current = expected; path.dirname(current) !== current; current = path.dirname(current)) {
    const entry = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (entry?.isSymbolicLink()) return false;
  }
  return true;
}

export async function readOwnerDirectorySettings(ownerRoot: string, file: string, maxBytes = 1024 * 1024) {
  try {
    const bytes = await readBoundedFileNoFollow(path.join(ownerRoot, file), maxBytes, {
      containWithin: ownerRoot, nonBlocking: true, rejectHardLinks: true,
    });
    if (!bytes) return null;
    const data: unknown = JSON.parse(bytes.toString('utf8'));
    return isSettingsRecord(data) ? data : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

export function isOwnerDirectoryPath(candidate: string, ownerRoot: string, ownerNamespaces: readonly string[]): boolean {
  const ownerKey = path.basename(ownerRoot);
  for (const namespace of ownerNamespaces) {
    const relative = path.relative(namespace, candidate);
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
      if (relative.split(path.sep)[0] !== ownerKey) return false;
    }
  }
  // Pickers may keep managed workspaces outside the profile, with their own account suffix.
  const parts = candidate.split(path.sep);
  return parts.every((segment, index) => {
    const namespace = segment.toLowerCase();
    if (namespace !== 'dialogues' && namespace !== 'buddy-workspaces') return true;
    const key = parts[index + 1];
    return !key || !/^[a-f0-9]{20}$/i.test(key) || key.toLowerCase() === ownerKey;
  });
}
