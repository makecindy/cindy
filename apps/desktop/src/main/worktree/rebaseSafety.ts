import path from 'node:path';
import type { BigIntStats, Dirent } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';

type GitRead = (...args: string[]) => Promise<string>;

const MAX_CANDIDATE_PATHS = 200;
const KEEP_PATHSPEC_MAGIC = '--no-literal-pathspecs';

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

async function isStandardGitLfs(git: GitRead, files: string[]): Promise<boolean> {
  if (Object.keys(process.env).some(key => key.toUpperCase() === 'GIT_CONFIG')) return false;
  const lfs = new Set((await git(KEEP_PATHSPEC_MAGIC, 'ls-files', '-z', '--', ':(attr:filter=lfs)')).split('\0'));
  if (!files.every(file => lfs.has(file))) return false;
  const config = new Map((await git('config', '-z', '--get-regexp', '^(filter\\.lfs|lfs)\\.'))
    .split('\0').filter(Boolean).map(entry => {
      const [key, ...value] = entry.split('\n');
      return [key, value.join('\n')];
    }));
  const longRunning = config.get('filter.lfs.process');
  return config.get('filter.lfs.clean') === 'git-lfs clean -- %f'
    && (longRunning === undefined || longRunning === 'git-lfs filter-process')
    && ![...config.keys()].some(key => key.toLowerCase().startsWith('lfs.extension.'));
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
    const [remoteAdditions, absentLocally, indexFlags, localLog, filtered] = await Promise.all([
      addedSince(base),
      addedSince(localRef),
      git('ls-files', '-v', '-z'),
      git('log', '-z', '--format=', '--raw', '--no-abbrev', '--no-renames', '--no-show-signature',
        '--ignore-submodules=none', `${base}..${localRef}`),
      git(KEEP_PATHSPEC_MAGIC, 'ls-files', '-z', '--',
        ':(exclude,attr:!filter)', ':(exclude,attr:-filter)'),
    ]);
    if (/(?:^|\0)[a-rt-z] /.test(indexFlags)) return false;
    const split = (paths: string) => paths.split('\0').filter(Boolean);
    const index = split(indexFlags);
    const hidden = new Set(index.filter(entry => /^s /i.test(entry)).map(entry => entry.slice(2)));
    const replayed = replayedPaths(localLog, hidden);
    if (!replayed) return false;
    const filteredFiles = split(filtered).filter(file => !hidden.has(file));
    if (hidden.size > 0 || filteredFiles.length > 0) {
      const upstream = split(await git('diff', '--no-renames', '--name-only', '-z', base, remoteRef));
      const rewritten = new Set([...upstream, ...split(localLog).filter((_, i) => i % 2)]);
      const rewrittenFiltered = filteredFiles.filter(file => rewritten.has(file));
      if (rewrittenFiltered.length > 0 && !(await isStandardGitLfs(git, rewrittenFiltered))) return false;
      for (const file of upstream.filter(file => hidden.has(file))) {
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
    if (candidates.some(file => file.includes('\uFFFD'))) return false;
    const contents: string[] = [];
    const occupied = await Promise.all(candidates.map(file => occupiedPath(checkoutPath, file, contents)));
    const existing = [...new Set(occupied.filter((file): file is string => file !== null))];
    if (existing.length > MAX_CANDIDATE_PATHS) return false;
    if (existing.length === 0) return true;
    const ignored = await git(
      KEEP_PATHSPEC_MAGIC, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--',
      ...existing.map(file => `:(literal,icase)${file}`),
    );
    if (ignored.length > 0) return false;
    const untracked = await git(
      KEEP_PATHSPEC_MAGIC, '-c', 'core.ignorecase=false', 'ls-files', '--others', '-z', '--',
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
