import path from 'node:path';
import { promises as fsp } from 'node:fs';

export type ManagedLinkStatus = 'linked' | 'kept' | 'missing' | 'conflict' | 'skipped' | 'error';

export interface ManagedLinkResult {
  status: ManagedLinkStatus;
  changed: boolean;
  reason?: string;
  symlinkErrorCode?: string;
}

export function normalizeForCompare(value: string): string {
  const withoutWindowsNamespace =
    process.platform === 'win32'
      ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
      : value;
  const resolved = path.resolve(withoutWindowsNamespace);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function realPathOrNull(value: string): Promise<string | null> {
  try {
    return normalizeForCompare(await fsp.realpath(value));
  } catch {
    return null;
  }
}

export async function isDirectory(value: string): Promise<boolean> {
  try {
    return (await fsp.stat(value)).isDirectory();
  } catch {
    return false;
  }
}

export function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function removeManagedLink(linkPath: string): Promise<boolean> {
  try {
    const stat = await fsp.lstat(linkPath);
    if (!stat.isSymbolicLink()) return false;
    const originalTarget = await fsp.readlink(linkPath);
    try {
      await fsp.unlink(linkPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EISDIR')) throw err;
      const current = await fsp.lstat(linkPath);
      if (!current.isSymbolicLink() || (await fsp.readlink(linkPath)) !== originalTarget) throw err;
      await fsp.rmdir(linkPath);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export async function ensureDirectoryLink(
  linkPath: string,
  targetPath: string,
): Promise<ManagedLinkResult> {
  const [existingReal, targetReal] = await Promise.all([
    realPathOrNull(linkPath),
    realPathOrNull(targetPath),
  ]);
  if (existingReal && targetReal && existingReal === targetReal) {
    return { status: 'kept', changed: false };
  }

  try {
    const stat = await fsp.lstat(linkPath);
    if (!stat.isSymbolicLink()) {
      return {
        status: 'conflict',
        changed: false,
        reason: 'path exists and is not a managed symlink/junction',
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { status: 'error', changed: false, reason: (err as Error).message };
    }
  }

  try {
    await removeManagedLink(linkPath);
    await fsp.symlink(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return { status: 'linked', changed: true };
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    return {
      status: 'error',
      changed: false,
      reason: error.message,
      ...(error.syscall === 'symlink' && error.code ? { symlinkErrorCode: error.code } : {}),
    };
  }
}
