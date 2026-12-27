import path from 'node:path';
import { lstat } from 'node:fs/promises';

type GitRead = (...args: string[]) => Promise<string>;

const MAX_CANDIDATE_PATHS = 200;

async function occupiedPath(checkoutPath: string, file: string): Promise<string | null> {
  let current = '';
  for (const part of file.split('/')) {
    current = current ? `${current}/${part}` : part;
    try {
      const stat = await lstat(path.join(checkoutPath, current));
      if (current === file || !stat.isDirectory()) return current;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
  }
  return null;
}

export async function isSafeAutomaticRebase(
  checkoutPath: string,
  localRef: string,
  remoteRef: string,
  git: GitRead,
): Promise<boolean> {
  try {
    const base = (await git('merge-base', localRef, remoteRef)).trim();
    if (!base) return false;
    if ((await git('rev-list', '--min-parents=2', `${base}..${localRef}`)).trim()) return false;
    const addedSince = (ref: string) =>
      git('diff', '--no-renames', '--diff-filter=A', '--name-only', '-z', ref, remoteRef);
    const [remoteAdditions, absentLocally] = await Promise.all([addedSince(base), addedSince(localRef)]);
    const split = (paths: string) => paths.split('\0').filter(Boolean);
    const added = split(remoteAdditions);
    if (added.length > MAX_CANDIDATE_PATHS) return false;
    const candidates = [...new Set([...added, ...split(absentLocally)])];
    const occupied = await Promise.all(candidates.map(file => occupiedPath(checkoutPath, file)));
    const existing = [...new Set(occupied.filter((file): file is string => file !== null))];
    if (existing.length > MAX_CANDIDATE_PATHS) return false;
    if (existing.length === 0) return true;
    const ignored = await git(
      'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--',
      ...existing.map(file => `:(literal,icase)${file}`),
    );
    if (ignored.length > 0) return false;
    const untracked = await git(
      '-c', 'core.ignorecase=false', 'ls-files', '--others', '-z', '--',
      ...existing.map(file => `:(literal)${file}`),
    );
    return untracked.length === 0;
  } catch {
    return false;
  }
}
