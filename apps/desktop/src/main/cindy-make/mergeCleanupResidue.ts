import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import originalFs from 'original-fs';
import type { ContentGit } from './sourceContent.js';

const fs = originalFs.promises;
const samePath = (left: string, right: string) =>
  process.platform === 'win32'
    ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right);

type Entry = { target: string; identity: BigIntStats };

export async function unlinkIgnoredWorkspaceLinks(
  root: string,
  git: ContentGit,
  canCleanup: () => boolean,
): Promise<boolean> {
  const ignored = await git(
    [
      'ls-files',
      '-t',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '--',
      ':(glob)**/node_modules',
    ],
    root,
  );
  if (ignored && !ignored.endsWith('\0')) return false;
  const links: Entry[] = [];
  const inspect = async (dir: string, allowScope: boolean): Promise<boolean> => {
    if (
      !canCleanup() ||
      !(await fs.lstat(dir, { bigint: true })).isDirectory() ||
      !samePath(await fs.realpath(dir), dir)
    )
      return false;
    for (const name of await fs.readdir(dir)) {
      if (!canCleanup() || name.toLowerCase() === '.git') return false;
      const target = path.join(dir, name);
      const identity = await fs.lstat(target, { bigint: true });
      if (identity.isSymbolicLink()) links.push({ target, identity });
      else if (
        allowScope &&
        name.startsWith('@') &&
        identity.isDirectory() &&
        !(await inspect(target, false))
      )
        return false;
    }
    return true;
  };
  for (const record of ignored.split('\0')) {
    if (!record.endsWith('/')) continue;
    if (!record.startsWith('? ')) return false;
    const parts = record.slice(2, -1).split('/');
    if (parts.at(-1) !== 'node_modules') continue;
    if (
      parts.some(
        (p) => !p || p === '.' || p === '..' || p.toLowerCase() === '.git' || /[\\:]/.test(p),
      )
    )
      return false;
    if (!(await inspect(path.join(root, ...parts), true))) return false;
  }
  return removeVerifiedEntries(links, canCleanup);
}

export async function removeMergeWorktreeResidue(
  root: string,
  canCleanup: () => boolean,
): Promise<boolean> {
  const entries: Entry[] = [];
  const inspect = async (target: string): Promise<boolean> => {
    if (!canCleanup()) return false;
    const identity = await fs.lstat(target, { bigint: true });
    if (identity.isSymbolicLink()) {
      const parts = path.relative(root, target).split(path.sep);
      if (!parts.includes('node_modules')) return false;
    } else {
      if (!identity.isDirectory() || !samePath(await fs.realpath(target), target)) return false;
      for (const name of await fs.readdir(target)) {
        if (name.toLowerCase() === '.git' || !(await inspect(path.join(target, name))))
          return false;
      }
    }
    entries.push({ target, identity });
    return true;
  };
  if (!(await inspect(root))) return false;
  return removeVerifiedEntries(entries, canCleanup);
}

async function removeVerifiedEntries(
  entries: Entry[],
  canCleanup: () => boolean,
): Promise<boolean> {
  for (const { target, identity } of entries) {
    if (!canCleanup() || !samePath(await fs.realpath(path.dirname(target)), path.dirname(target)))
      return false;
    const current = await fs.lstat(target, { bigint: true });
    if (
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      current.isSymbolicLink() !== identity.isSymbolicLink() ||
      !canCleanup()
    )
      return false;
    if (identity.isSymbolicLink()) await fs.unlink(target);
    else await fs.rmdir(target);
  }
  return true;
}
