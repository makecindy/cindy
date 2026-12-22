import path from 'node:path';
import fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

export const CACHE_CONTROL_SUFFIX = '.control';
const CLEARED_DIR = 'cleared';
export const CLEARED_ANY = '_any';
export const CLEARED_ACCOUNT = '_account';

export type ClearCounter = number | 'denied' | 'unknown';

export function controlDir(root: string): string {
  return `${root}${CACHE_CONTROL_SUFFIX}`;
}

export function cacheLockPath(root: string): string {
  return path.join(controlDir(root), 'lock');
}

export function clearedMarkPath(root: string, key: string): string {
  return path.join(controlDir(root), CLEARED_DIR, key);
}

const PENDING_DIR = 'pending';

export function pendingClearDir(root: string): string {
  return path.join(controlDir(root), PENDING_DIR);
}

export async function markClearPending(root: string, scope: string): Promise<void> {
  const dir = pendingClearDir(root);
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, scope);
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, String(Date.now()), 'utf8');
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function clearPendingMark(root: string, scope: string): Promise<void> {
  await fsp.rm(path.join(pendingClearDir(root), scope), { force: true });
}

export async function hasPendingClears(root: string): Promise<boolean> {
  try {
    const names = await fsp.readdir(pendingClearDir(root));
    return names.some((name) => !name.endsWith('.tmp'));
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
}

export function numericCounter(value: ClearCounter): number {
  return typeof value === 'number' ? value : -1;
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

export async function readClearCounter(root: string, key: string): Promise<ClearCounter> {
  try {
    const raw = await fsp.readFile(clearedMarkPath(root, key), 'utf8');
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) ? value : 'unknown';
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
    if (code === 'EACCES' || code === 'EPERM') return 'denied';
    return 'unknown';
  }
}

export async function listClearCounterKeys(root: string): Promise<string[]> {
  const dir = path.join(controlDir(root), CLEARED_DIR);
  try {
    const names = await fsp.readdir(dir);
    return names.filter((name) => !name.endsWith('.tmp'));
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw err;
  }
}

export async function listPendingClearScopes(root: string): Promise<string[]> {
  try {
    const names = await fsp.readdir(pendingClearDir(root));
    return names.filter((name) => !name.endsWith('.tmp'));
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw err;
  }
}

export async function bumpClearedCounter(root: string, key: string): Promise<void> {
  const file = clearedMarkPath(root, key);
  const read = await readClearCounter(root, key);
  if (typeof read !== 'number') {
    throw new Error(`mirror cache: clear counter unreadable (${read}) for ${key}`);
  }
  await fsp.mkdir(path.dirname(file), { recursive: true }).catch(() => undefined);
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, String(read + 1), 'utf8');
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
