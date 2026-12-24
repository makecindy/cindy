import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameSyncWithRetry } from '../../utils/atomicWriteFile.js';

const TRANSIENT_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_RENAME_RETRY_DELAYS_MS = [20, 50, 100];
export const DEFAULT_STALE_TMP_AGE_MS = 10 * 60_000;

export interface AtomicWriteOptions {
  mode?: number;
  assertWritable?: () => void;
  activeTmpFiles?: Set<string>;
}

export interface StaleTmpCleanupOptions {
  activeTmpFiles?: ReadonlySet<string>;
  staleAgeMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function renameAtomicFile(tmpPath: string, targetPath: string, beforeRename?: () => void): Promise<void> {
  const maxRetries = process.platform === 'win32' ? WIN_RENAME_RETRY_DELAYS_MS.length : 0;
  for (let attempt = 0; ; attempt++) {
    beforeRename?.();
    try {
      await fsp.rename(tmpPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (attempt >= maxRetries || !code || !TRANSIENT_WIN_RENAME_CODES.has(code)) throw error;
      await new Promise<void>((resolve) => { setTimeout(resolve, WIN_RENAME_RETRY_DELAYS_MS[attempt]!); });
    }
  }
}

export async function writeAtomicJsonFile(
  targetPath: string,
  body: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  options.assertWritable?.();
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  options.activeTmpFiles?.add(tmpPath);
  try {
    options.assertWritable?.();
    if (options.mode !== undefined) {
      await fsp.writeFile(tmpPath, body, { encoding: 'utf8', mode: options.mode });
    } else {
      await fsp.writeFile(tmpPath, body, 'utf8');
    }
    if (options.assertWritable) renameSyncWithRetry(tmpPath, targetPath, true, options.assertWritable);
    else await renameAtomicFile(tmpPath, targetPath);
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    options.activeTmpFiles?.delete(tmpPath);
  }
}

function parseTmpPid(baseName: string, entryName: string): number | null {
  const prefix = `${baseName}.`;
  if (!entryName.startsWith(prefix) || !entryName.endsWith('.tmp')) return null;
  let rest = entryName.slice(prefix.length, -'.tmp'.length);
  if (rest.startsWith('delta.json.')) rest = rest.slice('delta.json.'.length);
  const match = /^(\d+)\./.exec(rest);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export async function cleanupStaleTmpFiles(
  targetPath: string,
  options: StaleTmpCleanupOptions = {},
): Promise<number> {
  const dir = path.dirname(targetPath);
  const baseName = path.basename(targetPath);
  const prefix = `${baseName}.`;
  const staleAgeMs = options.staleAgeMs ?? DEFAULT_STALE_TMP_AGE_MS;
  const now = options.now ?? Date.now;
  const pidAlive = options.isPidAlive ?? isProcessAlive;
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith('.tmp')) continue;
    const fullPath = path.join(dir, entry);
    if (options.activeTmpFiles?.has(fullPath)) continue;
    try {
      const stat = await fsp.lstat(fullPath);
      if (!stat.isFile()) continue;
      const pid = parseTmpPid(baseName, entry);
      const deadOtherProcess = pid !== null && pid !== process.pid && !pidAlive(pid);
      const expired = now() - stat.mtimeMs >= staleAgeMs;
      if (!deadOtherProcess && !expired) continue;
      await fsp.rm(fullPath, { force: true });
      removed++;
    } catch {
    }
  }
  return removed;
}
