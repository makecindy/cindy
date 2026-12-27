import path from 'node:path';
import type { Dirent, Stats } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';

type GitRead = (...args: string[]) => Promise<string>;

const MAX_CANDIDATE_PATHS = 200;

function checkRebaseNode(node: Stats | Dirent): void {
  if (!node.isFile() && !node.isDirectory() && !node.isSymbolicLink()) throw new Error('Unsafe rebase path');
}

async function occupiedPath(checkoutPath: string, file: string, contents: string[]): Promise<string | null> {
  let current = '';
  let link: string | null = null;
  for (const part of file.split('/')) {
    current = current ? `${current}/${part}` : part;
    const location = path.join(checkoutPath, current);
    let stat;
    try {
      stat = await lstat(location);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return link;
      throw error;
    }
    checkRebaseNode(stat);
    if (current === file && stat.isDirectory()) {
      for await (const entry of await opendir(location, { recursive: true })) {
        checkRebaseNode(entry);
        if (!entry.isDirectory()) contents.push(path.relative(checkoutPath, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
      }
    }
    if (current === file && stat.isSymbolicLink()) contents.push(current);
    if (current !== file && stat.isSymbolicLink()) link ??= current;
    else if (current === file || !stat.isDirectory()) return link ?? current;
  }
  return link;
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
    const contents: string[] = [];
    const occupied = await Promise.all(candidates.map(file => occupiedPath(checkoutPath, file, contents)));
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
    if (untracked.length > 0) return false;
    if (contents.length === 0) return true;
    const tracked = new Set((await git('ls-files', '-z', '--', ...existing.map(file => `:(literal)${file}`))).split('\0'));
    return contents.every(file => tracked.has(file));
  } catch {
    return false;
  }
}
