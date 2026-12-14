import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { detectWorktreeGitLock } from '../resourceSafety';

function isUncPath(value: unknown): boolean {
  return String(value).startsWith('\\\\');
}

function blockedUncError(): NodeJS.ErrnoException {
  return Object.assign(new Error('blocked test UNC access'), { code: 'ENOENT' });
}

describe('detectWorktreeGitLock', () => {
  it.skipIf(process.platform !== 'win32')('does not access UNC gitdir, commondir, or backlink targets', async () => {
    const temporaryRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-unc-')));
    const unsafePaths: string[] = [];
    const outcomes: Array<string | null> = [];
    const originalLstat = fs.lstat.bind(fs);
    const originalRealpath = fs.realpath.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      const candidate = String(args[0]);
      if (isUncPath(candidate)) {
        unsafePaths.push(candidate);
        throw blockedUncError();
      }
      return originalLstat(...args);
    });
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(async (...args) => {
      const candidate = String(args[0]);
      if (isUncPath(candidate)) {
        unsafePaths.push(candidate);
        throw blockedUncError();
      }
      return originalRealpath(...args);
    });

    try {
      const uncTarget = '\\\\cindy-unc-probe.invalid\\share\\repo\\.git\\worktrees\\probe';
      for (const pointer of ['gitdir', 'commondir', 'backlink', 'base-gitdir'] as const) {
        const repoPath = path.join(temporaryRoot, pointer, 'repo');
        const worktreePath = path.join(repoPath, '.cindy-worktrees', 'probe');
        const gitDir = pointer === 'base-gitdir'
          ? path.join(repoPath, 'worktrees', 'probe')
          : path.join(repoPath, '.git', 'worktrees', 'probe');
        await fs.mkdir(gitDir, { recursive: true });
        await fs.mkdir(worktreePath, { recursive: true });
        await fs.writeFile(path.join(worktreePath, '.git'), 'gitdir: ' + (pointer === 'gitdir' ? uncTarget : gitDir) + '\n');
        if (pointer === 'base-gitdir') {
          await fs.writeFile(path.join(repoPath, '.git'), 'gitdir: ' + uncTarget + '\n');
        } else {
          await fs.writeFile(path.join(gitDir, 'commondir'), pointer === 'commondir' ? uncTarget : '../..\n');
        }
        await fs.writeFile(path.join(gitDir, 'gitdir'), pointer === 'backlink' ? uncTarget : path.join(worktreePath, '.git') + '\n');

        try {
          outcomes.push(await detectWorktreeGitLock({ path: worktreePath, baseRepo: repoPath }));
        } catch {
          outcomes.push('rejected');
        }
      }

      expect(unsafePaths).toEqual([]);
      expect(outcomes).toEqual([null, null, null, null]);
    } finally {
      lstatSpy.mockRestore();
      realpathSpy.mockRestore();
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('recognizes a locked worktree under a canonical separate Git directory', async () => {
    const temporaryRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-alias-')));
    const repoPath = path.join(temporaryRoot, 'repo');
    const worktreePath = path.join(temporaryRoot, 'worktree');
    const canonicalGitDir = path.join(temporaryRoot, 'canonical-git');
    const aliasGitDir = path.join(temporaryRoot, 'git-alias');
    const worktreeGitDir = path.join(canonicalGitDir, 'worktrees', 'probe');

    try {
      await fs.mkdir(repoPath, { recursive: true });
      await fs.mkdir(worktreeGitDir, { recursive: true });
      await fs.mkdir(worktreePath, { recursive: true });
      await fs.symlink(canonicalGitDir, aliasGitDir, process.platform === 'win32' ? 'junction' : 'dir');
      await fs.writeFile(path.join(repoPath, '.git'), 'gitdir: ' + aliasGitDir + '\n');
      await fs.writeFile(path.join(worktreePath, '.git'), 'gitdir: ' + worktreeGitDir + '\n');
      await fs.writeFile(path.join(worktreeGitDir, 'commondir'), '../..\n');
      await fs.writeFile(path.join(worktreeGitDir, 'gitdir'), path.join(worktreePath, '.git') + '\n');
      await fs.writeFile(path.join(worktreeGitDir, 'locked'), '');

      await expect(detectWorktreeGitLock({ path: worktreePath, baseRepo: repoPath })).resolves.toBe('locked');
    } finally {
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});
