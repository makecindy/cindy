import { win32 as path } from 'node:path';
import { expect, it, vi } from 'vitest';

import { detectWorktreeGitLock } from '../resourceSafety';

const fixture = vi.hoisted(() => ({ files: new Map<string, string>(), accessed: new Set<string>() }));

vi.mock('node:path', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:path')>();
  return { ...original, default: original.win32 };
});

vi.mock('node:fs/promises', () => ({
  default: {
    async lstat(file: string) {
      fixture.accessed.add(file);
      if (path.basename(file) === 'locked' && !fixture.files.has(file)) {
        throw Object.assign(new Error('Missing lock'), { code: 'ENOENT' });
      }
      return {
        isFile: () => fixture.files.has(file),
        isDirectory: () => !fixture.files.has(file),
        isSymbolicLink: () => false,
        size: 100n,
      };
    },
    async readFile(file: string) {
      fixture.accessed.add(file);
      return fixture.files.get(file);
    },
    async realpath(file: string) {
      fixture.accessed.add(file);
      return file;
    },
  },
}));

const pointers = ['valid', 'separate', 'gitdir', 'commondir', 'backlink', 'base-gitdir', 'sibling'];

it.each(pointers)('checks trusted UNC worktree locks with %s pointers', async (pointer) => {
  const baseRepo = path.resolve('//server/share/repo');
  const worktree = path.join(baseRepo, '.cindy-worktrees', 'probe');
  const link = path.join(worktree, '.git');
  const baseLink = path.join(baseRepo, '.git');
  const common = pointer === 'separate' ? path.join(baseRepo, 'metadata') : baseLink;
  const admin = path.join(common, 'worktrees', 'probe');
  const foreign = path.resolve(pointer === 'sibling' ? '//server/share/repo-other/.git' : '//server/other/repo/.git');
  const foreignAdmin = path.join(foreign, 'worktrees', 'probe');
  fixture.files.clear();
  fixture.accessed.clear();
  const foreignBase = pointer === 'base-gitdir' || pointer === 'sibling';
  if (foreignBase) fixture.files.set(baseLink, `gitdir: ${foreign}`);
  if (pointer === 'separate') fixture.files.set(baseLink, `gitdir: ${common}`);
  fixture.files.set(link, `gitdir: ${pointer === 'gitdir' || foreignBase ? foreignAdmin : admin}`);
  fixture.files.set(path.join(admin, 'commondir'), pointer === 'commondir' ? foreign : '../..');
  fixture.files.set(path.join(admin, 'gitdir'), pointer === 'backlink' ? foreign : link);
  fixture.files.set(path.join(admin, 'locked'), '');

  const lock = await detectWorktreeGitLock({ baseRepo, path: worktree });
  expect(lock).toBe(pointer === 'valid' || pointer === 'separate' ? 'locked' : null);
  expect([...fixture.accessed].filter(file => !file.startsWith(baseRepo + path.sep) && file !== baseRepo)).toEqual([]);
});
