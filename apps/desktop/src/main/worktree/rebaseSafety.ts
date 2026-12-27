import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Dirent, Stats } from 'node:fs';
import { lstat, opendir, readFile, readlink } from 'node:fs/promises';

type GitRead = (...args: string[]) => Promise<string>;

const MAX_CANDIDATE_PATHS = 200;

const split = (paths: string) => paths.split('\0').filter(Boolean);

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

async function matchesIndex(location: string, link: boolean, objectId: string): Promise<boolean> {
  const content = link ? Buffer.from(await readlink(location)) : await readFile(location);
  const normalized = Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
  return [content, normalized].some(bytes =>
    createHash(objectId.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === objectId);
}

async function isDeleted(checkoutPath: string, file: string): Promise<boolean> {
  for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) {
    try {
      return (await lstat(path.join(checkoutPath, parent))).isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return true;
}

async function hasHiddenEdits(checkoutPath: string, git: GitRead): Promise<boolean> {
  const hidden = split(await git('ls-files', '-v', '--stage', '-z')).filter(entry => /^[a-rt-z] /.test(entry));
  let compared = 0;
  for (const entry of hidden) {
    const [, mode, objectId] = entry.split(' ');
    if (mode === '160000') continue;
    if (entry.includes('\uFFFD')) return true;
    const file = entry.slice(entry.indexOf('\t') + 1);
    const location = path.join(checkoutPath, file);
    let stat;
    try {
      stat = await lstat(location);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (await isDeleted(checkoutPath, file)) continue;
      return true;
    }
    checkRebaseNode(stat);
    if (stat.isDirectory() || ++compared > MAX_CANDIDATE_PATHS) return true;
    if (!(await matchesIndex(location, stat.isSymbolicLink(), objectId))) return true;
  }
  return false;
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
    const [remoteAdditions, absentLocally, hiddenEdits] = await Promise.all([
      addedSince(base),
      addedSince(localRef),
      hasHiddenEdits(checkoutPath, git),
    ]);
    if (hiddenEdits) return false;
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
