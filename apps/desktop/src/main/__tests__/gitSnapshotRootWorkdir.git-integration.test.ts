import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TestDirectoryTemplate } from '../../test/vitest/testDirectoryTemplate';
import { executeCodexFileRestorePlan } from '../git-snapshot/codexFileRestoreExecutor';
import type { CodexFileRestorePlan } from '../git-snapshot/codexFileRewindPlanner';
import { createShadowSavepoint, writeWorktreeTreeForPaths } from '../git-snapshot/gitSnapshotService';
import { isSameOrInside } from '../git-snapshot/pathContainment';
import { gitExec } from '../worktree/gitExec';

const REAL_GIT_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 20_000;
const SESSION = 'root-workdir';
const itWindows = it.skipIf(process.platform !== 'win32');

const repoTemplate = new TestDirectoryTemplate('xdt-root-workdir-', async (dir) => {
  await gitExec(['init'], dir);
  await gitExec(['config', 'user.email', 'test@xdt.local'], dir);
  await gitExec(['config', 'user.name', 'XDT Test'], dir);
  await gitExec(['config', 'commit.gpgsign', 'false'], dir);
  await gitExec(['config', 'core.autocrlf', 'false'], dir);
  await gitExec(['config', 'core.hooksPath', '.git/hooks'], dir);
  const excludes = path.join(dir, '.git', 'xdt-test-empty-excludes');
  await fs.writeFile(excludes, '');
  await gitExec(['config', 'core.excludesFile', excludes], dir);
});

let repoPath: string;

beforeEach(async () => {
  repoPath = await fs.realpath(await repoTemplate.createCopy());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

afterAll(async () => {
  await repoTemplate.dispose();
});

async function writeRepoFile(gitPath: string, content: string): Promise<void> {
  const file = path.join(repoPath, ...gitPath.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function commitAll(message: string): Promise<string> {
  await gitExec(['add', '-A'], repoPath);
  await gitExec(['commit', '--no-gpg-sign', '-m', message], repoPath);
  return (await gitExec(['rev-parse', 'HEAD'], repoPath)).stdout.trim();
}

async function treeNames(treeish: string): Promise<string[]> {
  const { stdout } = await gitExec(['ls-tree', '-r', '--name-only', treeish], repoPath);
  return stdout.trim().split(/\r?\n/).sort();
}

function buildPlan(baselineCommit: string, commit: string): CodexFileRestorePlan {
  return {
    mode: 'file-restore',
    sessionId: SESSION,
    targetMessageClientId: 'm1',
    targetMessageCreatedAt: 100,
    tailTurnsToDrop: 1,
    conversationWillRewind: true,
    repoRoot: repoPath,
    currentHead: commit,
    baselineCommit,
    restoreCommitsNewestFirst: [{ commit, baselineCommit, anchor: 'm1' }],
  };
}

async function mountRepoAtHostRoot(): Promise<{ removedFiles: string[]; removedDirs: string[] }> {
  const root = path.parse(repoPath).root;
  const tempRoots = [path.resolve(os.tmpdir()), await fs.realpath(os.tmpdir())];
  const actualRealpath = fs.realpath.bind(fs) as (target: string) => Promise<string>;
  const actualRm = fs.rm.bind(fs);
  const actualRmdir = fs.rmdir.bind(fs);
  const removedFiles: string[] = [];
  const removedDirs: string[] = [];
  const isTempPath = (target: string) => tempRoots.some((temp) => isSameOrInside(temp, target));
  const toRepoPath = (target: string) => path.join(repoPath, path.relative(root, target));

  vi.spyOn(fs, 'realpath').mockImplementation((async (target: string) => {
    const real = await actualRealpath(target);
    return isSameOrInside(repoPath, real) ? path.join(root, path.relative(repoPath, real)) : real;
  }) as typeof fs.realpath);
  vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
    const file = String(target);
    if (isTempPath(file)) return actualRm(file, options);
    removedFiles.push(path.relative(root, file).split(path.sep).join('/'));
    return actualRm(toRepoPath(file), options);
  });
  vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
    const dir = String(target);
    if (isTempPath(dir)) return actualRmdir(dir);
    removedDirs.push(path.relative(root, dir).split(path.sep).join('/'));
    return actualRmdir(toRepoPath(dir));
  });
  return { removedFiles, removedDirs };
}

async function appendSeparatorToRepoRealpath(): Promise<void> {
  const actualRealpath = fs.realpath.bind(fs) as (target: string) => Promise<string>;
  vi.spyOn(fs, 'realpath').mockImplementation((async (target: string) => {
    const real = await actualRealpath(target);
    return real === repoPath ? `${repoPath}${path.sep}` : real;
  }) as typeof fs.realpath);
}

async function assertUncRootPrune(uncRoot: string): Promise<void> {
  await writeRepoFile('keep.txt', 'keep\n');
  const baseline = await commitAll('baseline');
  await writeRepoFile('created/deep/file.txt', 'created\n');
  const plan = buildPlan(baseline, await commitAll('create'));
  const fakeRoot = uncRoot;
  const normalizedFakeRoot = path.resolve(fakeRoot);
  const actualRealpath = fs.realpath.bind(fs) as (target: string) => Promise<string>;
  const actualRm = fs.rm.bind(fs);
  const removedDirs: string[] = [];
  const toFake = (real: string) =>
    real === repoPath ? fakeRoot : path.join(normalizedFakeRoot, path.relative(repoPath, real));
  const fromFake = (fake: string) =>
    path.join(repoPath, path.relative(normalizedFakeRoot, fake));
  vi.spyOn(fs, 'realpath').mockImplementation((async (target: string) => {
    const real = await actualRealpath(target);
    return isSameOrInside(repoPath, real) ? toFake(real) : real;
  }) as typeof fs.realpath);
  vi.spyOn(fs, 'rm').mockImplementation((async (target, options) => {
    const file = String(target);
    return actualRm(isSameOrInside(normalizedFakeRoot, file) ? fromFake(file) : file, options);
  }) as typeof fs.rm);
  vi.spyOn(fs, 'rmdir').mockImplementation((async (target) => {
    const dir = String(target);
    removedDirs.push(path.relative(normalizedFakeRoot, dir).split(path.sep).join('/'));
  }) as typeof fs.rmdir);

  const result = await executeCodexFileRestorePlan(plan);

  expect(result?.deletedFiles).toEqual(['created/deep/file.txt']);
  expect(removedDirs).toEqual(['created/deep', 'created']);
  expect(removedDirs).not.toContain('');
}

async function withEscapingLink(run: (outside: string) => Promise<void>): Promise<void> {
  const outside = `${repoPath}-outside`;
  await fs.mkdir(outside);
  try {
    await fs.writeFile(path.join(outside, 'target.txt'), 'external data\n');
    await fs.symlink(outside, path.join(repoPath, 'linked'), 'junction');
    await run(outside);
    expect(await fs.readFile(path.join(outside, 'target.txt'), 'utf8')).toBe('external data\n');
    expect((await fs.lstat(path.join(repoPath, 'linked'))).isSymbolicLink()).toBe(true);
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }
}

describe('git snapshots for a repository at the filesystem root', () => {
  it('records nested changes in shadow savepoints', async () => {
    await writeRepoFile('root.txt', 'root base\n');
    await writeRepoFile('dir/nested.txt', 'nested base\n');
    await commitAll('seed');
    await writeRepoFile('root.txt', 'root changed\n');
    await writeRepoFile('dir/nested.txt', 'nested changed\n');
    await mountRepoAtHostRoot();

    const { commit } = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'root snapshot',
      meta: { kind: 'turn-start', anchor: 'm1' },
    });

    expect(await treeNames(commit!)).toEqual(['dir/nested.txt', 'root.txt']);
    expect((await gitExec(['show', `${commit}:dir/nested.txt`], repoPath)).stdout).toBe(
      'nested changed\n',
    );
    expect(await fs.readFile(path.join(repoPath, 'dir', 'nested.txt'), 'utf8')).toBe(
      'nested changed\n',
    );
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps nested files in worktree trees', async () => {
    await writeRepoFile('root.txt', 'root base\n');
    await writeRepoFile('dir/nested.txt', 'nested base\n');
    await commitAll('seed');
    await mountRepoAtHostRoot();

    const tree = await writeWorktreeTreeForPaths(repoPath, ['root.txt', 'dir/nested.txt']);

    expect(await treeNames(tree)).toEqual(['dir/nested.txt', 'root.txt']);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('omits escaping symlink descendants from worktree trees', async () => {
    await writeRepoFile('dir/nested.txt', 'nested base\n');
    await commitAll('seed');
    await withEscapingLink(async () => {
      await appendSeparatorToRepoRealpath();
      const tree = await writeWorktreeTreeForPaths(repoPath, ['dir/nested.txt', 'linked/target.txt']);
      expect(await treeNames(tree)).toEqual(['dir/nested.txt']);
    });
  }, REAL_GIT_TEST_TIMEOUT_MS);
});

describe('Codex file restore for a repository at the filesystem root', () => {
  it('restores a modified nested file', async () => {
    await writeRepoFile('dir/nested.txt', 'nested base\n');
    const baseline = await commitAll('baseline');
    await writeRepoFile('dir/nested.txt', 'nested changed\n');
    const plan = buildPlan(baseline, await commitAll('edit'));
    await mountRepoAtHostRoot();

    const result = await executeCodexFileRestorePlan(plan);

    expect(result?.restoredFiles).toEqual(['dir/nested.txt']);
    expect(await fs.readFile(path.join(repoPath, 'dir', 'nested.txt'), 'utf8')).toBe(
      'nested base\n',
    );
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('deletes a created nested file and prunes parents without removing the root', async () => {
    await writeRepoFile('keep.txt', 'keep\n');
    const baseline = await commitAll('baseline');
    await writeRepoFile('created/deep/file.txt', 'created\n');
    const plan = buildPlan(baseline, await commitAll('create'));
    const { removedFiles, removedDirs } = await mountRepoAtHostRoot();

    const result = await executeCodexFileRestorePlan(plan);

    expect(result?.deletedFiles).toEqual(['created/deep/file.txt']);
    expect(removedFiles).toEqual(['created/deep/file.txt']);
    expect(removedDirs).toEqual(['created/deep', 'created']);
    expect((await fs.readdir(repoPath)).sort()).toEqual(['.git', 'keep.txt']);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('prunes only strict subdirectories when realpath ends with a trailing separator', async () => {
    await writeRepoFile('keep.txt', 'keep\n');
    const baseline = await commitAll('baseline');
    await writeRepoFile('created/deep/file.txt', 'created\n');
    const plan = buildPlan(baseline, await commitAll('create'));
    const actualRealpath = fs.realpath.bind(fs) as (target: string) => Promise<string>;
    const rootRealpath = (real: string) => (real === repoPath ? `${repoPath}${path.sep}` : real);
    const removedDirs: string[] = [];
    vi.spyOn(fs, 'realpath').mockImplementation((async (target: string) => {
      const real = await actualRealpath(target);
      return rootRealpath(real);
    }) as typeof fs.realpath);
    vi.spyOn(fs, 'rmdir').mockImplementation((async (target) => {
      removedDirs.push(path.relative(repoPath, String(target)).split(path.sep).join('/'));
    }) as typeof fs.rmdir);

    const result = await executeCodexFileRestorePlan(plan);

    expect(result?.deletedFiles).toEqual(['created/deep/file.txt']);
    expect(removedDirs).toEqual(['created/deep', 'created']);
    expect(removedDirs).not.toContain('');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  itWindows('prunes only strict subdirectories for a UNC root without a trailing separator', async () => {
    await assertUncRootPrune('\\\\xdt-server\\share');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  itWindows('prunes only strict subdirectories for a UNC root with a trailing separator', async () => {
    await assertUncRootPrune('\\\\xdt-server\\share\\');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('aborts restoration through a symlink that leaves the repository', async () => {
    await writeRepoFile('linked/target.txt', 'baseline\n');
    const baseline = await commitAll('baseline');
    await fs.rm(path.join(repoPath, 'linked'), { recursive: true });
    const plan = buildPlan(baseline, await commitAll('delete'));
    await withEscapingLink(async () => {
      await appendSeparatorToRepoRealpath();
      await expect(executeCodexFileRestorePlan(plan)).rejects.toMatchObject({
        code: 'REWIND_GIT_FAILED',
        message: expect.stringContaining('恢复目标的真实父目录已在仓库外'),
      });
    });
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('aborts deletion through a symlink that leaves the repository', async () => {
    await writeRepoFile('keep.txt', 'keep\n');
    const baseline = await commitAll('baseline');
    await writeRepoFile('linked/target.txt', 'created\n');
    const commit = await commitAll('create');
    await fs.rm(path.join(repoPath, 'linked'), { recursive: true });
    await withEscapingLink(async () => {
      await appendSeparatorToRepoRealpath();
      await expect(
        executeCodexFileRestorePlan(buildPlan(baseline, commit), {
          writeWorktreeTree: async () => `${commit}^{tree}`,
        }),
      ).rejects.toMatchObject({
        code: 'REWIND_GIT_FAILED',
        message: expect.stringContaining('待删除路径的真实父目录已在仓库外'),
      });
    });
  }, REAL_GIT_TEST_TIMEOUT_MS);
});
