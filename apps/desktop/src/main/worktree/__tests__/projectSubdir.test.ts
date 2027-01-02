import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isSafeProjectSubdir, relativeProjectSubdir, worktreeSubdirPath } from '../projectSubdir';

describe('project subdirectory context', () => {
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-project-subdir-'));
  });
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it('derives the repository-relative subdirectory for project directories and worktree checkouts', async () => {
    const repo = path.join(root, 'repo');
    const worktree = path.join(repo, '.cindy-worktrees', 'task');
    const project = path.join(repo, 'group-a', 'project-a');
    await fs.mkdir(path.join(worktree, 'group-a', 'project-a'), { recursive: true });
    await fs.mkdir(project, { recursive: true });
    expect(await relativeProjectSubdir(repo, project)).toBe('group-a/project-a');
    expect(await relativeProjectSubdir(repo, repo)).toBeUndefined();
    expect(await relativeProjectSubdir(repo, path.join(root, 'elsewhere'))).toBeUndefined();
    expect(await relativeProjectSubdir(repo, path.join(worktree, 'group-a', 'project-a'))).toBeUndefined();
    expect(await relativeProjectSubdir(repo, path.join(worktree, 'group-a', 'project-a'), [worktree]))
      .toBe('group-a/project-a');
    expect(worktreeSubdirPath(worktree, 'group-a/project-a')).toBe(path.join(worktree, 'group-a', 'project-a'));
    expect(worktreeSubdirPath(worktree, undefined)).toBe(worktree);
  });

  it('rejects unsafe subdirectory spellings', () => {
    expect(isSafeProjectSubdir('group-a/project-a')).toBe(true);
    for (const value of ['', '.', '..', '../outside', 'a/../b', 'a/.git', 'a\\b', 'C:foo', 'a/ /b', 'a/b.']) {
      expect(isSafeProjectSubdir(value)).toBe(false);
    }
  });
});
