import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readCodexRolloutModelProvider } from './rollout-sanitize.js';

export function sameCodexWindowsPath(a: string, b: string): boolean {
  const normalize = (value: string): string =>
    process.platform === 'win32'
      ? path.toNamespacedPath(value).toLowerCase()
      : path.resolve(value);
  return normalize(a) === normalize(b);
}

export async function hasLinkedCodexSessions(threadId: string | undefined, storage: {
  sqliteHome: string;
  historyHome: string;
  rolloutPath?: string;
} | undefined): Promise<boolean> {
  if (process.platform !== 'win32' || !threadId || !storage?.rolloutPath
    || sameCodexWindowsPath(storage.sqliteHome, storage.historyHome)) return false;
  const { historyHome, sqliteHome, rolloutPath } = storage;
  if (![historyHome, sqliteHome, rolloutPath].every(value => /^(?:\\\\\?\\)?[a-z]:[\\/]/i.test(value))) return false;
  const physical = path.join(historyHome, 'sessions');
  const relative = path.relative(path.toNamespacedPath(physical), path.toNamespacedPath(rolloutPath));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const linked = path.join(sqliteHome, 'sessions');
  try {
    if (!(await fs.lstat(linked)).isSymbolicLink()) return false;
    const linkTarget = path.resolve(path.dirname(linked), await fs.readlink(linked));
    if (!sameCodexWindowsPath(linkTarget, physical)) return false;
    const [file, resolved] = await Promise.all([fs.lstat(rolloutPath), fs.realpath(path.join(linked, relative))]);
    if (!file.isFile() || !file.size || !sameCodexWindowsPath(resolved, rolloutPath)) return false;
    await readCodexRolloutModelProvider(rolloutPath, threadId);
    return true;
  } catch {
    return false;
  }
}
