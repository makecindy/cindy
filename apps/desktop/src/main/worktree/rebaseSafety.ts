import path from 'node:path';
import type { BigIntStats, Dirent } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';

type GitRead = (...args: string[]) => Promise<string>;

const MAX_CANDIDATE_PATHS = 200;

function checkRebaseNode(node: BigIntStats | Dirent): void {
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
      stat = await lstat(location, { bigint: true });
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
    if (!stat.isDirectory() && (stat.isSymbolicLink() ? current === file : !link)) contents.push(current);
    if (current !== file && stat.isSymbolicLink()) link ??= current;
    else if (current === file || !stat.isDirectory()) return link ?? current;
  }
  return link;
}

function replayedPaths(rawLog: string, hidden: Set<string>): string[] | null {
  const kindOf = (mode: string) => (mode === '000000' || mode === '160000' ? mode : 'file');
  const newest = new Map<string, string>();
  const replayed = new Set<string>();
  const fields = rawLog.split('\0').filter(Boolean);
  for (let i = 0; i < fields.length; i += 2) {
    const kind = kindOf(fields[i].split(' ')[1]);
    const file = fields[i + 1];
    if (hidden.has(file)) return null;
    const last = newest.get(file);
    if (last === undefined) newest.set(file, kind);
    else if (last !== 'file' && kind !== last && kind !== '000000') replayed.add(file);
  }
  return [...replayed];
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
      git('diff', '--no-renames', '--diff-filter=AT', '--name-only', '-z', ref, remoteRef);
    const [remoteAdditions, absentLocally, indexFlags, localLog] = await Promise.all([
      addedSince(base),
      addedSince(localRef),
      git('ls-files', '-v', '-z'),
      git('log', '-z', '--format=', '--raw', '--no-abbrev', '--no-renames', '--no-show-signature',
        '--ignore-submodules=none', `${base}..${localRef}`),
    ]);
    if (/(?:^|\0)[a-rt-z] /.test(indexFlags)) return false;
    const split = (paths: string) => paths.split('\0').filter(Boolean);
    const index = split(indexFlags);
    const hidden = new Set(index.filter(entry => /^s /i.test(entry)).map(entry => entry.slice(2)));
    const replayed = replayedPaths(localLog, hidden);
    if (!replayed) return false;
    if (hidden.size > 0) {
      const upstream = await git('diff', '--no-renames', '--name-only', '-z', base, remoteRef);
      const affected = split(upstream).filter(file => hidden.has(file));
      for (const file of affected) {
        if (file.includes('\uFFFD')) return false;
        try {
          await lstat(path.join(checkoutPath, file), { bigint: true });
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
    const added = split(remoteAdditions);
    if (added.length > MAX_CANDIDATE_PATHS) return false;
    const candidates = [...new Set([...added, ...split(absentLocally), ...replayed])];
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
    const listed = index.map(entry => entry.slice(2));
    const tracked = new Set(listed);
    const spellings = new Map(listed.map(file => [file.toLowerCase(), file]));
    const entryId = (file: string) =>
      lstat(path.join(checkoutPath, file), { bigint: true }).then(stat => `${stat.dev}:${stat.ino}`);
    for (const file of contents) {
      const spelling = tracked.has(file) ? file : spellings.get(file.toLowerCase());
      if (!spelling || (spelling !== file && (await entryId(spelling)) !== (await entryId(file)))) return false;
    }
    return true;
  } catch {
    return false;
  }
}
