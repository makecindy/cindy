import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readCodexRolloutModelProvider } from './rollout-sanitize.js';

export async function hasLinkedCodexSessions(threadId: string | undefined, storage: {
  sqliteHome: string;
  historyHome: string;
  rolloutPath?: string;
} | undefined): Promise<boolean> {
  if (process.platform !== 'win32' || !threadId || !storage?.rolloutPath || storage.sqliteHome === storage.historyHome) return false;
  const { historyHome, sqliteHome, rolloutPath } = storage;
  if (![historyHome, sqliteHome, rolloutPath].every(value => /^(?:\\\\\?\\)?[a-z]:[\\/]/i.test(value))) return false;
  const physical = path.join(historyHome, 'sessions');
  const relative = path.relative(physical, rolloutPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const linked = path.join(sqliteHome, 'sessions');
  try {
    if (!(await fs.lstat(linked)).isSymbolicLink()) return false;
    if (path.toNamespacedPath(await fs.readlink(linked)) !== path.toNamespacedPath(physical)) return false;
    const [file, resolved] = await Promise.all([fs.lstat(rolloutPath), fs.realpath(path.join(linked, relative))]);
    if (!file.isFile() || !file.size || path.toNamespacedPath(resolved) !== path.toNamespacedPath(rolloutPath)) return false;
    await readCodexRolloutModelProvider(rolloutPath, threadId);
    return true;
  } catch {
    return false;
  }
}
