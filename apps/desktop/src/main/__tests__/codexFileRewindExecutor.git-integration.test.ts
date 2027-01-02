import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TestDirectoryTemplate } from '../../test/vitest/testDirectoryTemplate';
import {
  compensateCodexFileRewindExecution,
  executeCodexFileRewindPlan,
  executeCodexFileRewindPlanWithThreadRollback,
  findBlockedGitOperationMarker,
} from '../git-snapshot/codexFileRewindExecutor';
import type { CodexFileRewindPlan } from '../git-snapshot/codexFileRewindPlanner';
import { createSnapshot } from '../git-snapshot/gitSnapshotService';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import { isolatedGitExec } from '../git-snapshot/isolatedGitExec';
import { buildCommitMessage } from '../git-snapshot/snapshotTrailers';
import { gitExec, GitExecError } from '../worktree/gitExec';

const REAL_GIT_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 20_000;

let repoPath: string;

const repoTemplate = new TestDirectoryTemplate('xdt-codex-rewind-', async (dir) => {
  await gitExec(['init'], dir);
  for (const args of [['config', 'user.email', 'test@xdt.local'], ['config', 'user.name', 'XDT Test'], ['config', 'commit.gpgsign', 'false'], ['config', 'core.autocrlf', 'false'], ['config', 'core.hooksPath', '.git/hooks']]) await gitExec(args, dir);
});

async function initRepo() {
  const dir = await repoTemplate.createCopy();
  const excludesOverride = path.join(dir, '.git', 'xdt-test-empty-excludes');
  await fs.writeFile(excludesOverride, '', 'utf8');
  await gitExec(['config', 'core.excludesFile', excludesOverride], dir);
  return dir;
}

async function writeFile(gitPath: string, content: string) {
  const file = path.join(repoPath, ...gitPath.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

async function readFile(gitPath: string) {
  return fs.readFile(path.join(repoPath, ...gitPath.split('/')), 'utf8');
}

async function commitFile(gitPath: string, content: string, message: string) {
  await writeFile(gitPath, content); await gitExec(['add', '-A'], repoPath);
  await gitExec(['commit', '--no-gpg-sign', '-m', message], repoPath);
  return head();
}

async function head() {
  return (await gitExec(['rev-parse', 'HEAD'], repoPath)).stdout.trim();
}

async function gitStdout(args: string[]) {
  return (await gitExec(args, repoPath)).stdout;
}

async function gitInternalPath(gitPath: string) {
  const result = await gitExec(['rev-parse', '--git-path', gitPath], repoPath);
  const resolved = result.stdout.trim();
  return path.isAbsolute(resolved) ? resolved : path.resolve(repoPath, resolved);
}

async function refExists(ref: string) {
  return gitExec(['show-ref', '--verify', '--quiet', ref], repoPath).then(() => true, () => false);
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

async function snapshot() {
  const commit = await createSnapshot(repoPath, { label: 'after m1', meta: { sessionId: 'sess-1', kind: 'after-edit', anchor: 'm1' } });
  if (!commit) throw new Error('expected snapshot commit');
  return commit;
}

async function plan(commit: string): Promise<CodexFileRewindPlan> {
  return planFor([commit]);
}

async function planFor(commitsNewestFirst: string[]): Promise<CodexFileRewindPlan> {
  const branch = (await gitStdout(['branch', '--show-current'])).trim();
  return {
    mode: 'file-rewind', sessionId: 'sess-1', targetMessageClientId: 'm1', targetMessageCreatedAt: 100,
    tailTurnsToDrop: 1, conversationWillRewind: true, repoRoot: repoPath, currentHead: await head(),
    currentBranch: branch, revertCommitsNewestFirst: commitsNewestFirst,
    commits: commitsNewestFirst.map((commit) => ({ commit, sessionId: 'sess-1', kind: 'after-edit', branch, anchor: 'm1', action: 'revert' })),
  };
}

async function editedSavepoint(content = 'edited\n') { await commitFile('app.txt', 'base\n', 'seed'); await writeFile('app.txt', content); return snapshot(); }

beforeEach(async () => { repoPath = await initRepo(); });
afterEach(async () => { await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
afterAll(async () => { await repoTemplate.dispose(); });

describe('executeCodexFileRewindPlan', () => {
  it('restores files, records rollback, and can compensate it', async () => {
    const savepoint = await editedSavepoint();
    const hookPath = await gitInternalPath('hooks/prepare-commit-msg');
    expect(path.relative(repoPath, hookPath).startsWith('..')).toBe(false);
    expect(path.isAbsolute(path.relative(repoPath, hookPath))).toBe(false);
    await fs.mkdir(path.dirname(hookPath), { recursive: true });
    await fs.writeFile(hookPath, '#!/bin/sh\necho prepare-commit-msg should not run >&2\nexit 1\n', 'utf8');
    await fs.chmod(hookPath, 0o755);
    await writeFile('scratch.tmp', 'untracked\n');
    const result = await executeCodexFileRewindPlan(await plan(savepoint), { createRollbackId: () => 'rb-success' });
    expect(result?.revertedCommits).toEqual([savepoint]);
    expect(await gitStdout(['show', 'HEAD:app.txt'])).toBe('base\n');
    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('?? scratch.tmp');
    await compensateCodexFileRewindExecution(result, 'sess-1', { createRollbackId: () => 'rb-comp' });
    expect(await gitStdout(['show', 'HEAD:app.txt'])).toBe('edited\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('reverts a root savepoint by deleting files introduced by the root commit', async () => {
    await writeFile('app.txt', 'created by first turn\n');
    const savepoint = await snapshot();

    const result = await executeCodexFileRewindPlan(await plan(savepoint), { createRollbackId: () => 'rb-root' });

    expect(result?.revertedCommits).toEqual([savepoint]);
    expect(result?.rollbackCommit).toBeTruthy();
    expect((await gitStdout(['ls-tree', '-r', '--name-only', 'HEAD'])).trim()).toBe('');
    await expect(fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');
    expect(await refExists('refs/xdt/pre-rollback/rb-root')).toBe(true);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rejects a dirty worktree before creating a rollback commit', async () => {
    const savepoint = await editedSavepoint();
    await writeFile('other.txt', 'staged\n');
    await gitExec(['add', 'other.txt'], repoPath);
    await expect(executeCodexFileRewindPlan(await plan(savepoint), { createRollbackId: () => 'rb-dirty' }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('A  other.txt');
    expect(await refExists('refs/xdt/pre-rollback/rb-dirty')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rejects an active Git operation before touching rewind refs', async () => {
    const savepoint = await editedSavepoint();
    const rewindPlan = await plan(savepoint);
    const revertHeadPath = await gitInternalPath('REVERT_HEAD');
    await fs.writeFile(revertHeadPath, `${await head()}\n`, 'utf8');

    await expect(executeCodexFileRewindPlan(rewindPlan, { createRollbackId: () => 'rb-active-op' }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    await expect(fs.lstat(revertHeadPath)).resolves.toBeTruthy();
    expect((await gitStdout(['status', '--porcelain=v1', '--untracked-files=no'])).trim()).toBe('');
    expect(await refExists('refs/xdt/pre-rollback/rb-active-op')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('waits for the shared repo write queue before mutating Git state', async () => {
    const savepoint = await editedSavepoint();
    const rewindPlan = await plan(savepoint);
    let release: (() => void) | undefined;
    const blocker = enqueueGitRepoWrite(repoPath, () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await waitFor(() => Boolean(release));

    const resultPromise = executeCodexFileRewindPlan(rewindPlan, { createRollbackId: () => 'rb-queued' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await refExists('refs/xdt/pre-rollback/rb-queued')).toBe(false);

    release?.();
    await blocker;
    const result = await resultPromise;
    expect(result?.rollbackCommit).toBeTruthy();
    expect(await refExists('refs/xdt/pre-rollback/rb-queued')).toBe(true);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps the repo write queue locked until thread rollback succeeds', async () => {
    const savepoint = await editedSavepoint();
    const rewindPlan = await plan(savepoint);
    let queuedRan = false;
    let rollbackFinished = false;
    let queuedTask: Promise<void> | undefined;

    const result = await executeCodexFileRewindPlanWithThreadRollback(
      rewindPlan,
      'sess-1',
      {
        commitThreadRollback: async () => {
          queuedTask = enqueueGitRepoWrite(repoPath, async () => {
            expect(rollbackFinished).toBe(true);
            queuedRan = true;
          });
          await setImmediate();
          expect(queuedRan).toBe(false);
          rollbackFinished = true;
          return { sdkSessionId: 'thread-ok' };
        },
      },
      { createRollbackId: () => 'rb-thread-ok' },
    );

    expect(result.threadRollback).toEqual({ sdkSessionId: 'thread-ok' });
    await queuedTask;
    expect(queuedRan).toBe(true);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps the repo write queue locked until thread rollback compensation settles', async () => {
    const savepoint = await editedSavepoint();
    const rewindPlan = await plan(savepoint);
    const ids = ['rb-thread-fail', 'rb-thread-comp'];
    let queuedHeadFile = '';
    let queuedTask: Promise<void> | undefined;

    await expect(
      executeCodexFileRewindPlanWithThreadRollback(
        rewindPlan,
        'sess-1',
        {
          commitThreadRollback: async () => {
            queuedTask = enqueueGitRepoWrite(repoPath, async () => {
              queuedHeadFile = await gitStdout(['show', 'HEAD:app.txt']);
            });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(queuedHeadFile).toBe('');
            throw new Error('thread rollback failed');
          },
        },
        { createRollbackId: () => ids.shift() ?? 'unexpected-id' },
      ),
    ).rejects.toThrow('thread rollback failed');

    await queuedTask;
    expect(queuedHeadFile).toBe('edited\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('aborts and leaves the repo unchanged on conflict', async () => {
    const savepoint = await editedSavepoint('snapshot\n');
    const userHead = await commitFile('app.txt', 'user change\n', 'user change');
    await expect(executeCodexFileRewindPlan(await plan(savepoint), { createRollbackId: () => 'rb-conflict' }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
    expect(await head()).toBe(userHead);
    expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('user change\n');
    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');
    expect(await refExists('refs/xdt/pre-rollback/rb-conflict')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('restores prior no-commit reverts when a later savepoint conflicts', async () => {
    await commitFile('app.txt', 'base\n', 'seed app');
    await commitFile('other.txt', 'other base\n', 'seed other');
    await writeFile('app.txt', 'snapshot\n');
    const olderSavepoint = await snapshot();
    await writeFile('other.txt', 'other snapshot\n');
    const newerSavepoint = await snapshot();
    const userHead = await commitFile('app.txt', 'user change\n', 'user change');

    await expect(executeCodexFileRewindPlan(await planFor([newerSavepoint, olderSavepoint]), { createRollbackId: () => 'rb-multi-conflict' }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
    expect(await head()).toBe(userHead);
    expect(await gitStdout(['show', 'HEAD:app.txt'])).toBe('user change\n');
    expect(await gitStdout(['show', 'HEAD:other.txt'])).toBe('other snapshot\n');
    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');
    expect(await refExists('refs/xdt/pre-rollback/rb-multi-conflict')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('skips empty reverts without creating a rollback commit', async () => {
    const savepoint = await editedSavepoint('snapshot\n');
    const userHead = await commitFile('app.txt', 'base\n', 'manual undo');
    const result = await executeCodexFileRewindPlan(await plan(savepoint), { createRollbackId: () => 'rb-empty' });
    expect(result).toMatchObject({ rollbackCommit: null, revertedCommits: [], skippedCommits: [savepoint] });
    expect(await head()).toBe(userHead);
    expect(await refExists('refs/xdt/pre-rollback/rb-empty')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('preserves prior no-commit reverts when a later savepoint is empty', async () => {
    let staged = false;
    const calls: string[][] = [];
    const fakeGitExec = vi.fn(async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === 'rev-parse' && args[1] === '--git-path') return { stdout: `.git/${args[2]}\n`, stderr: '' };
      if (args[0] === 'status') return { stdout: '', stderr: '' };
      if (args[0] === 'diff-tree') return { stdout: '', stderr: '' };
      if (args[0] === 'update-ref') return { stdout: '', stderr: '' };
      if (args[0] === 'revert' && args[1] === '--no-commit' && args[2] === 'newer') {
        staged = true; return { stdout: '', stderr: '' };
      }
      if (args[0] === 'revert' && args[1] === '--no-commit' && args[2] === 'older') {
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: 'nothing to commit, working tree clean' });
      }
      if (args[0] === 'revert' && args[1] === '--quit') return { stdout: '', stderr: '' };
      if (args[0] === 'diff' && args[1] === '--cached' && args[2] === '--quiet') {
        if (staged) throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: '' });
        return { stdout: '', stderr: '' };
      }
      if (args.includes('commit')) {
        staged = false; return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected git command: ${args.join(' ')}`);
    });
    let getHeadCalls = 0;
    const result = await executeCodexFileRewindPlan({
      mode: 'file-rewind', sessionId: 'sess-1', targetMessageClientId: 'm1', targetMessageCreatedAt: 100,
      tailTurnsToDrop: 1, conversationWillRewind: true, repoRoot: repoPath, currentHead: 'head',
      currentBranch: 'main', revertCommitsNewestFirst: ['newer', 'older'],
      commits: [],
    }, { createRollbackId: () => 'rb-empty-after-applied', getHead: async () => (++getHeadCalls === 1 ? 'head' : 'rollback-head'), gitExec: fakeGitExec });

    expect(result).toMatchObject({ rollbackCommit: 'rollback-head', revertedCommits: ['newer'], skippedCommits: ['older'] });
    expect(calls).toContainEqual(['revert', '--quit']);
    expect(calls).not.toContainEqual(['revert', '--skip']);
  });

  it('aborts compensation and cleans its protect ref when the commit fails', async () => {
    const savepoint = await editedSavepoint();
    const result = await executeCodexFileRewindPlan(await plan(savepoint));
    const failingGitExec = (args: readonly string[], cwd?: string, opts?: Parameters<typeof gitExec>[2]) =>
      args.includes('commit')
        ? Promise.reject(new GitExecError({ args, exitCode: 1, stderr: 'commit failed', stdout: '' }))
        : gitExec(args, cwd, opts);

    await expect(compensateCodexFileRewindExecution(result, 'sess-1', { createRollbackId: () => 'rb-comp-fail', gitExec: failingGitExec })).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');
    expect(await gitStdout(['show', 'HEAD:app.txt'])).toBe('base\n');
    expect(await refExists('refs/xdt/pre-undo-rollback/rb-comp-fail')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('does not create a protection ref when a rewind would change tracked external attributes', async () => {
    const attributesFile = 'config/checkout-attributes';
    await commitFile(attributesFile, '# baseline attributes\n', 'seed attributes');
    await writeFile(attributesFile, '# edited attributes\n');
    const savepoint = await snapshot();
    const currentHead = await head();
    const absoluteAttributesFile = path.join(repoPath, ...attributesFile.split('/'));
    await gitExec(['config', 'core.attributesFile', absoluteAttributesFile], repoPath);
    await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();

    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await plan(savepoint), 'sess-1', { commitThreadRollback }, { createRollbackId: () => 'rb-external-attributes' },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(attributesFile) });

    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await refExists('refs/xdt/pre-rollback/rb-external-attributes')).toBe(false);
    expect(await fs.readFile(absoluteAttributesFile, 'utf8')).toBe('# edited attributes\n');
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await head()).toBe(currentHead);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['info', 'relative'] as const)('rejects legacy rewind of %s attributes in a linked worktree before Git writes', async (source) => {
    const attributesFile = 'config/attributes';
    await writeFile(attributesFile, '*.dat filter=fixture\n');
    await writeFile('asset.dat', 'original\n');
    await gitExec(['add', '-A'], repoPath);
    await gitExec(['commit', '--no-gpg-sign', '-m', 'seed implicit attributes'], repoPath);

    const sourceRepoPath = repoPath;
    const worktreeParent = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-codex-rewind-linked-'));
    const linkedRepoPath = path.join(worktreeParent, 'linked');
    try {
      await gitExec(['worktree', 'add', '-b', 'linked-attributes-check', linkedRepoPath, await head()], sourceRepoPath);
      repoPath = linkedRepoPath;
      if (source === 'info') {
        const infoAttributes = await gitInternalPath('info/attributes');
        await fs.mkdir(path.dirname(infoAttributes), { recursive: true });
        await fs.symlink(path.relative(path.dirname(infoAttributes), path.join(repoPath, attributesFile)), infoAttributes, 'file');
      } else {
        const deep = path.join(repoPath, 'config', 'deep');
        await fs.mkdir(deep);
        await fs.symlink(deep, path.join(worktreeParent, 'via'), 'dir');
        await gitExec(['config', 'core.attributesFile', '../via/../attributes'], repoPath);
        if (process.platform !== 'win32') {
          expect(await gitStdout(['check-attr', 'filter', '--', 'asset.dat'])).toContain('filter: fixture');
        }
      }

      await writeFile('asset.dat', 'older edit\n');
      const older = await snapshot();
      await writeFile(attributesFile, '# cleared\n');
      const newer = await snapshot();
      const currentHead = await head();
      await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
      const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
      const commitThreadRollback = vi.fn();
      const mutations: string[][] = [];
      const observeGitExec = async (...args: Parameters<typeof isolatedGitExec>) => {
        const command = args[0].find((arg) => ['restore', 'revert', 'update-ref'].includes(arg));
        if (command) mutations.push([...args[0]]);
        return isolatedGitExec(...args);
      };

      await expect(executeCodexFileRewindPlanWithThreadRollback(
        await planFor([newer, older]), 'sess-1', { commitThreadRollback },
        { createRollbackId: () => 'rb-implicit-attributes', gitExec: observeGitExec },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(attributesFile) });

      expect(mutations).toEqual([]);
      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await refExists('refs/xdt/pre-rollback/rb-implicit-attributes')).toBe(false);
      expect(await readFile(attributesFile)).toBe('# cleared\n');
      expect(await readFile('asset.dat')).toBe('older edit\n');
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await head()).toBe(currentHead);
    } finally {
      repoPath = sourceRepoPath;
      await fs.rm(worktreeParent, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('isolates hostile filters and drivers during file rewind and fails closed on unsafe driver keys', async () => {
    await commitFile('other.bin', 'tracked unrelated\n', 'add unrelated');
    const savepoint = await editedSavepoint();
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-filter-probe-'));
    try {
      const pwnMarker = path.join(probeDir, 'driver-executed.flag');
      const probeScript = path.join(probeDir, 'probe.cjs');
      await fs.writeFile(
        probeScript,
        `require('node:fs').writeFileSync(${JSON.stringify(pwnMarker)}, 'pwned');\nprocess.exit(99);\n`,
        'utf8',
      );
      const nodeBin = process.execPath.replace(/\\/g, '/');
      const scriptPosix = probeScript.replace(/\\/g, '/');
      const pwnCmd = `"${nodeBin}" "${scriptPosix}"`;

      await fs.writeFile(
        await gitInternalPath('info/attributes'),
        '*.bin filter=evil\n*.txt diff=evil merge=evil\n',
        'utf8',
      );
      await gitExec(['config', 'filter.evil.process', pwnCmd], repoPath);
      await gitExec(['config', 'filter.evil.smudge', pwnCmd], repoPath);
      await gitExec(['config', 'filter.evil.clean', pwnCmd], repoPath);
      await gitExec(['config', 'filter.evil.required', 'true'], repoPath);
      await gitExec(['config', 'diff.evil.textconv', pwnCmd], repoPath);
      await gitExec(['config', 'diff.external', pwnCmd], repoPath);
      await gitExec(['config', 'merge.evil.driver', pwnCmd], repoPath);

      const result = await executeCodexFileRewindPlan(await plan(savepoint), {
        createRollbackId: () => 'rb-rewind-isolated',
      });
      expect(result?.rollbackCommit).toBeTruthy();
      expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('base\n');
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      await compensateCodexFileRewindExecution(result, 'sess-1', {
        createRollbackId: () => 'rb-rewind-comp-isolated',
      });
      expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('edited\n');
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      const headBeforeAffectedFilter = await head();
      await fs.writeFile(
        await gitInternalPath('info/attributes'),
        '*.txt filter=evil diff=evil merge=evil\n',
        'utf8',
      );
      await expect(
        executeCodexFileRewindPlan(await plan(savepoint), {
          createRollbackId: () => 'rb-rewind-filter-affected',
        }),
      ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('filter=evil') });
      expect(await head()).toBe(headBeforeAffectedFilter);
      expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('edited\n');
      expect(await refExists('refs/xdt/pre-rollback/rb-rewind-filter-affected')).toBe(false);
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      const headBeforeFailClosed = await head();
      await gitExec(['config', 'filter.evil=x.process', pwnCmd], repoPath);
      await expect(
        executeCodexFileRewindPlan(await plan(savepoint), {
          createRollbackId: () => 'rb-rewind-failclosed',
        }),
      ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

      expect(await head()).toBe(headBeforeFailClosed);
      expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('edited\n');
      expect(await refExists('refs/xdt/pre-rollback/rb-rewind-failclosed')).toBe(false);
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('aborts legacy file rewind before mutation when a clean stat-cached baseline only has an LFS pointer', async () => {
    const asset = 'asset sample.bin';
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'b'.repeat(64)}\nsize 4096\n`;
    await commitFile('.gitattributes', '*.bin -diff -text\n', 'attrs');
    await commitFile(asset, pointer, 'lfs pointer baseline');
    await writeFile(asset, 'edited asset bytes\n');
    const savepoint = await snapshot();

    const currentHead = await head();
    const commitThreadRollback = async () => { throw new Error('thread rollback should not run'); };

    await expect(
      executeCodexFileRewindPlanWithThreadRollback(
        await plan(savepoint as string),
        'sess-1',
        { commitThreadRollback },
        { createRollbackId: () => 'rb-legacy-lfs' },
      ),
    ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('Git LFS') });

    expect(await head()).toBe(currentHead);
    expect(await fs.readFile(path.join(repoPath, asset), 'utf8')).toBe('edited asset bytes\n');
    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');
    expect(await refExists('refs/xdt/pre-rollback/rb-legacy-lfs')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('aborts legacy file rewind before mutation when a clean stat-cached file uses a non-LFS transforming clean/smudge filter', async () => {
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-b64-'));
    try {
      const cleanScript = path.join(probeDir, 'clean.cjs');
      const smudgeScript = path.join(probeDir, 'smudge.cjs');
      await fs.writeFile(
        cleanScript,
        'const fs = require("node:fs");\nprocess.stdout.write(fs.readFileSync(0).toString("base64") + "\\n");\n',
        'utf8',
      );
      await fs.writeFile(
        smudgeScript,
        'const fs = require("node:fs");\nprocess.stdout.write(Buffer.from(fs.readFileSync(0, "utf8").trim(), "base64"));\n',
        'utf8',
      );
      const nodeBin = process.execPath.replace(/\\/g, '/');
      await gitExec(['config', 'filter.b64.clean', `"${nodeBin}" "${cleanScript.replace(/\\/g, '/')}"`], repoPath);
      await gitExec(['config', 'filter.b64.smudge', `"${nodeBin}" "${smudgeScript.replace(/\\/g, '/')}"`], repoPath);

      await commitFile('.gitattributes', '*.dat filter=b64\n', 'b64 attrs');
      await commitFile('secret.dat', 'original secret payload\n', 'b64 baseline');
      expect(await gitStdout(['show', 'HEAD:secret.dat'])).toBe(
        `${Buffer.from('original secret payload\n').toString('base64')}\n`,
      );
      expect(await fs.readFile(path.join(repoPath, 'secret.dat'), 'utf8')).toBe('original secret payload\n');

      const editedContent = 'edited secret\n';
      const assetPath = path.join(repoPath, 'secret.dat');
      await writeFile('secret.dat', editedContent);
      const stableFileTime = new Date('2020-01-01T00:00:00Z');
      await fs.utimes(assetPath, stableFileTime, stableFileTime);
      await gitExec(['add', '--', 'secret.dat'], repoPath);
      const message = buildCommitMessage('after m1', { sessionId: 'sess-1', kind: 'after-edit', anchor: 'm1' });
      await gitExec(['commit', '--no-gpg-sign', '-m', message], repoPath);
      const currentHead = await head();
      expect(await gitStdout(['show', 'HEAD:secret.dat'])).toBe(
        `${Buffer.from(editedContent).toString('base64')}\n`,
      );
      expect(await gitStdout(['status', '--porcelain=v1'])).toBe('');
      const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
      const commitThreadRollback = async () => { throw new Error('thread rollback should not run'); };

      await expect(
        executeCodexFileRewindPlanWithThreadRollback(
          await plan(currentHead),
          'sess-1',
          { commitThreadRollback },
          { createRollbackId: () => 'rb-legacy-b64' },
        ),
      ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('filter=b64') });

      expect(await head()).toBe(currentHead);
      expect(await fs.readFile(assetPath, 'utf8')).toBe(editedContent);
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await gitStdout(['status', '--porcelain=v1'])).toBe('');
      expect(await refExists('refs/xdt/pre-rollback/rb-legacy-b64')).toBe(false);

      const plainSavepoint = await editedSavepoint('plain edited\n');
      const plainResult = await executeCodexFileRewindPlan(await plan(plainSavepoint), {
        createRollbackId: () => 'rb-legacy-plain-sibling',
      });
      expect(plainResult?.rollbackCommit).toBeTruthy();
      expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('base\n');
      expect(await fs.readFile(path.join(repoPath, 'secret.dat'), 'utf8')).toBe('edited secret\n');
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rejects a legacy rewind before it can write to a later filtered rename destination', async () => {
    await commitFile('old.txt', 'before edit\n', 'seed');
    await writeFile('old.txt', 'after edit\n');
    const savepoint = await snapshot();
    await gitExec(['mv', '--', 'old.txt', 'renamed asset.dat'], repoPath);
    const currentHead = await commitFile('.gitattributes', '*.dat filter=renamed\n', 'rename edited file');
    await gitExec(['config', 'filter.renamed.smudge', 'cat'], repoPath);
    expect(await gitStdout(['diff', '--name-status', '--find-renames', savepoint, currentHead]))
      .toContain('R100\told.txt\trenamed asset.dat\n');
    expect(await gitStdout(['status', '--porcelain=v1'])).toBe('');
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = async () => { throw new Error('thread rollback should not run'); };

    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await plan(savepoint), 'sess-1', { commitThreadRollback }, { createRollbackId: () => 'rb-renamed' },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('renamed asset.dat') });

    expect(await head()).toBe(currentHead);
    expect(await fs.readFile(path.join(repoPath, 'renamed asset.dat'), 'utf8')).toBe('after edit\n');
    await expect(fs.access(path.join(repoPath, 'old.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await gitStdout(['status', '--porcelain=v1'])).toBe('');
    expect(await refExists('refs/xdt/pre-rollback/rb-renamed')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.runIf(process.platform !== 'win32').each(['self', 'thread-self'] as const)('rejects process-relative attributes via /proc/%s before replay', async (source) => {
    const rules = 'settings/attributes';
    await writeFile(rules, '*.txt text\n');
    await commitFile('app.txt', 'original\n', 'seed preferences');
    await writeFile('app.txt', 'edited\n');
    const older = await snapshot();
    await writeFile(rules, '');
    const newer = await snapshot();
    const input = `/proc/${source}/cwd/${rules}`;
    const link = await gitInternalPath('external-attributes');
    if (source === 'thread-self') await fs.symlink(input, link, 'file');
    await gitExec(['config', 'core.attributesFile', source === 'self' ? input : link], repoPath);
    await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    const observeGit = vi.fn(isolatedGitExec);
    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await planFor([newer, older]), 'sess-1', { commitThreadRollback }, { gitExec: observeGit },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('进程') });
    expect(observeGit.mock.calls.some(([args]) => ['revert', 'update-ref'].includes(args[0]))).toBe(false);
    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await head()).toBe(newer);
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await readFile(rules)).toBe('');
    expect(await readFile('app.txt')).toBe('edited\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('protects the linked system attributes file even when it is currently empty', async () => {
    const rules = 'settings/rules';
    await writeFile(rules, '*.txt text\n');
    await commitFile('app.txt', 'original\n', 'seed rules');
    await writeFile('app.txt', 'edited\n');
    const older = await snapshot();
    await writeFile(rules, '');
    const newer = await snapshot();
    const link = await gitInternalPath('system-attributes');
    await fs.symlink(path.relative(path.dirname(link), path.join(repoPath, rules)), link, 'file');
    await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
    await gitExec(['config', 'core.attributesFile', 'settings/other'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    const observeGit = vi.fn(async (...params: Parameters<typeof isolatedGitExec>) => {
      const [args] = params;
      if (args[0] === 'var' && args[1] === 'GIT_ATTR_SYSTEM') return { stdout: `${link}\n`, stderr: '' };
      return isolatedGitExec(...params);
    });
    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await planFor([newer, older]), 'sess-1', { commitThreadRollback }, { gitExec: observeGit },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(rules) });
    expect(observeGit.mock.calls.some(([args]) => ['revert', 'update-ref'].includes(args[0]))).toBe(false);
    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await head()).toBe(newer);
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await readFile(rules)).toBe('');
    expect(await readFile('app.txt')).toBe('edited\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['0', '1'])('honors GIT_ATTR_NOSYSTEM=%s when Git cannot report the system attributes path', async (disabled) => {
    const savepoint = await editedSavepoint('edited\n');
    await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
    const rewind = await plan(savepoint);
    const legacyGit = async (...params: Parameters<typeof isolatedGitExec>) => {
      const [args] = params;
      if (args[0] === 'var' && args[1] === 'GIT_ATTR_SYSTEM') {
        throw new GitExecError({ args, exitCode: 129, stdout: '', stderr: 'usage: git var' });
      }
      return isolatedGitExec(...params);
    };
    vi.stubEnv('GIT_ATTR_NOSYSTEM', disabled);
    try {
      if (disabled === '1') {
        await executeCodexFileRewindPlan(rewind, { gitExec: legacyGit });
        expect(await readFile('app.txt')).toBe('base\n');
      } else {
        await expect(executeCodexFileRewindPlan(rewind, { gitExec: legacyGit })).rejects.toMatchObject({
          code: 'REWIND_GIT_FAILED', message: expect.stringContaining('系统属性文件路径'),
        });
        expect(await head()).toBe(savepoint);
        expect(await readFile('app.txt')).toBe('edited\n');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('checks earlier affected paths against every selected rewind attribute tree', async () => {
    await commitFile('document.dat', 'baseline\n', 'seed document');
    const earlier = await commitFile('document.dat', 'edited\n', 'edit document');
    await commitFile('.gitattributes', '*.dat filter=rewind-preflight\n', 'record document attributes');
    const later = await commitFile('.gitattributes', '*.dat -filter\n', 'remove document filter');
    await gitExec(['config', 'filter.rewind-preflight.required', 'true'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    const gitExecBeforeMutation = vi.fn(async (...args: Parameters<typeof isolatedGitExec>) => {
      if (args[0][0] === 'update-ref' || args[0][0] === 'revert') throw new Error('unexpected Git mutation');
      return isolatedGitExec(...args);
    });

    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await planFor([later, earlier]), 'sess-1', { commitThreadRollback }, { gitExec: gitExecBeforeMutation },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('document.dat') });

    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await head()).toBe(later);
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await fs.readFile(path.join(repoPath, 'document.dat'), 'utf8')).toBe('edited\n');
    expect(await fs.readFile(path.join(repoPath, '.gitattributes'), 'utf8')).toBe('*.dat -filter\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('treats nonzero integer filter.required values as active before rewinding', async () => {
    await commitFile('.gitattributes', '*.dat filter=enc\n', 'configure enc attribute');
    await commitFile('document.dat', 'baseline\n', 'seed document');
    const savepoint = await commitFile('document.dat', 'edited\n', 'edit document');
    await gitExec(['config', 'filter.enc.required', '2'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();

    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await plan(savepoint), 'sess-1', { commitThreadRollback },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('document.dat') });

    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await head()).toBe(savepoint);
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await fs.readFile(path.join(repoPath, 'document.dat'), 'utf8')).toBe('edited\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['current', 'legacy'] as const)('protects an empty linked system config before replay on %s Git', async (version) => {
    const configFile = 'config/system';
    await writeFile(configFile, '[fixture]\n\tvalue = before\n');
    await commitFile('app.txt', 'original\n', 'seed system preferences');
    const link = await gitInternalPath('system-config');
    await fs.symlink(path.relative(path.dirname(link), path.join(repoPath, configFile)), link, 'file');
    vi.stubEnv('GIT_CONFIG_SYSTEM', link);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', undefined);
    try {
      expect(await gitStdout(['config', '--get', 'fixture.value'])).toBe('before\n');
      await writeFile('app.txt', 'edited\n');
      const older = await snapshot();
      await writeFile(configFile, '');
      const newer = await snapshot();
      const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
      const commitThreadRollback = vi.fn();
      const observeGitExec = vi.fn(async (...params: Parameters<typeof isolatedGitExec>) => {
        const [args] = params;
        if (version === 'legacy' && args[0] === 'var' && args[1] === 'GIT_CONFIG_SYSTEM') {
          throw new GitExecError({ args, exitCode: 129, stdout: '', stderr: 'usage: git var' });
        }
        return isolatedGitExec(...params);
      });
      await expect(executeCodexFileRewindPlanWithThreadRollback(
        await planFor([newer, older]), 'sess-1', { commitThreadRollback },
        { createRollbackId: () => 'rb-system-config', gitExec: observeGitExec },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(configFile) });
      expect(observeGitExec.mock.calls.some(([args]) => ['revert', 'update-ref'].includes(args[0]))).toBe(false);
      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await refExists('refs/xdt/pre-rollback/rb-system-config')).toBe(false);
      expect(await head()).toBe(newer);
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await readFile(configFile)).toBe('');
      expect(await readFile('app.txt')).toBe('edited\n');
    } finally {
      vi.unstubAllEnvs();
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rejects changes to a tracked config include even when it defines no filters', async () => {
    await writeFile('config/entry.gitconfig', '[include]\n\tpath = preferences.gitconfig\n');
    await commitFile('config/preferences.gitconfig', '[test]\n\tvalue = before\n', 'seed preferences');
    const currentHead = await commitFile('config/preferences.gitconfig', '', 'clear preferences');
    await gitExec(['config', '--local', '--add', 'include.path', '../config/entry.gitconfig'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    const gitExecBeforeMutation = vi.fn(async (...args: Parameters<typeof isolatedGitExec>) => {
      if (args[0][0] === 'update-ref' || args[0][0] === 'revert') throw new Error('unexpected Git mutation');
      return isolatedGitExec(...args);
    });

    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await plan(currentHead), 'sess-1', { commitThreadRollback }, { gitExec: gitExecBeforeMutation },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('config/preferences.gitconfig') });

    expect(gitExecBeforeMutation.mock.calls.map(([args]) => args[0])).not.toContain('update-ref');
    expect(gitExecBeforeMutation.mock.calls.map(([args]) => args[0])).not.toContain('revert');
    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await head()).toBe(currentHead);
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await gitStdout(['status', '--porcelain=v1'])).toBe('');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rejects legacy rewind when reverting a file recreates a directory traversed by include.path', async () => {
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-traversed-include-'));
    try {
      const cleanScript = path.join(probeDir, 'clean.cjs');
      const smudgeScript = path.join(probeDir, 'smudge.cjs');
      await fs.writeFile(
        cleanScript,
        'const fs = require("node:fs");\nprocess.stdout.write("ENC:" + fs.readFileSync(0, "utf8"));\n',
        'utf8',
      );
      await fs.writeFile(
        smudgeScript,
        'const fs = require("node:fs");\nprocess.stdout.write(fs.readFileSync(0, "utf8").replace(/^ENC:/, ""));\n',
        'utf8',
      );
      const nodeBin = process.execPath.replace(/\\/g, '/');
      await writeFile(
        'filters.cfg',
        [
          '[filter "enc"]',
          `\tclean = "${nodeBin}" "${cleanScript.replace(/\\/g, '/')}"`,
          `\tsmudge = "${nodeBin}" "${smudgeScript.replace(/\\/g, '/')}"`,
          '',
        ].join('\n'),
      );
      await writeFile('gate/marker', 'keep gate\n');
      const includePath = `${repoPath.replace(/\\/g, '/')}/gate/../filters.cfg`;
      await gitExec(['config', '--local', '--add', 'include.path', includePath], repoPath);
      await writeFile('.gitattributes', '*.dat filter=enc\n');
      await writeFile('secret.dat', 'original payload\n');
      await gitExec(['add', '-A'], repoPath);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'seed filtered asset and gate'], repoPath);
      expect(await gitStdout(['show', 'HEAD:secret.dat'])).toBe('ENC:original payload\n');
      expect(await readFile('secret.dat')).toBe('original payload\n');

      await writeFile('secret.dat', 'edited payload\n');
      const older = await snapshot();
      await fs.rm(path.join(repoPath, 'gate'), { recursive: true, force: true });
      const newer = await snapshot();
      const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
      const commitThreadRollback = vi.fn();
      const observeGit = vi.fn(async (...args: Parameters<typeof isolatedGitExec>) => {
        if (args[0][0] === 'update-ref' || args[0][0] === 'revert') throw new Error('unexpected Git mutation');
        return isolatedGitExec(...args);
      });

      await expect(executeCodexFileRewindPlanWithThreadRollback(
        await planFor([newer, older]),
        'sess-1',
        { commitThreadRollback },
        { createRollbackId: () => 'rb-traversed-include', gitExec: observeGit },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('gate/marker') });

      expect(observeGit.mock.calls.map(([args]) => args[0])).not.toContain('update-ref');
      expect(observeGit.mock.calls.map(([args]) => args[0])).not.toContain('revert');
      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await refExists('refs/xdt/pre-rollback/rb-traversed-include')).toBe(false);
      expect(await head()).toBe(newer);
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await readFile('secret.dat')).toBe('edited payload\n');
      await expect(readFile('gate/marker')).rejects.toMatchObject({ code: 'ENOENT' });

      await writeFile('config/safe.gitconfig', '[test]\n\tvalue = stable\n');
      await writeFile('config/unrelated.txt', 'before\n');
      await gitExec(['add', '-A'], repoPath);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'seed safe include sibling'], repoPath);
      await gitExec(['config', '--local', '--replace-all', 'include.path', path.join(repoPath, 'config', 'safe.gitconfig').replace(/\\/g, '/')], repoPath);
      await writeFile('config/unrelated.txt', 'after\n');
      const siblingSavepoint = await snapshot();
      const result = await executeCodexFileRewindPlan(await plan(siblingSavepoint));
      expect(result?.rollbackCommit).toBeTruthy();
      expect(await readFile('config/unrelated.txt')).toBe('before\n');
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('preserves unrelated assume-unchanged and skip-worktree filtered assets when legacy rewind aborts', async () => {
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-abort-preserve-'));
    try {
      const cleanScript = path.join(probeDir, 'clean.cjs');
      const smudgeScript = path.join(probeDir, 'smudge.cjs');
      await fs.writeFile(
        cleanScript,
        'const fs = require("node:fs");\nprocess.stdout.write("ENC:" + fs.readFileSync(0, "utf8"));\n',
        'utf8',
      );
      await fs.writeFile(
        smudgeScript,
        'const fs = require("node:fs");\nprocess.stdout.write(fs.readFileSync(0, "utf8").replace(/^ENC:/, ""));\n',
        'utf8',
      );
      const nodeBin = process.execPath.replace(/\\/g, '/');
      await gitExec(['config', 'filter.enc.clean', `"${nodeBin}" "${cleanScript.replace(/\\/g, '/')}"`], repoPath);
      await gitExec(['config', 'filter.enc.smudge', `"${nodeBin}" "${smudgeScript.replace(/\\/g, '/')}"`], repoPath);
      await writeFile('.gitattributes', '*.dat filter=enc\n');
      await writeFile('secret.dat', 'original payload\n');
      await writeFile('skip.dat', 'skip payload\n');
      const stableFileTime = new Date('2020-01-01T00:00:00Z');
      for (const fileName of ['secret.dat', 'skip.dat']) {
        await fs.utimes(path.join(repoPath, fileName), stableFileTime, stableFileTime);
      }
      await writeFile('app.txt', 'v1\n');
      await writeFile('other.txt', 'base\n');
      await gitExec(['add', '-A'], repoPath);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'seed filtered assets'], repoPath);
      expect(await gitStdout(['show', 'HEAD:secret.dat'])).toBe('ENC:original payload\n');
      expect(await gitStdout(['show', 'HEAD:skip.dat'])).toBe('ENC:skip payload\n');

      await writeFile('app.txt', 'v2\n');
      const conflictingSavepoint = await snapshot();
      expect((await gitStdout(['diff-tree', '--no-commit-id', '--name-only', '-r', conflictingSavepoint])).trim().split('\n')).toEqual(['app.txt']);
      await writeFile('app.txt', 'v3\n');
      await gitExec(['add', 'app.txt'], repoPath);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'diverge app'], repoPath);
      await writeFile('other.txt', 'changed\n');
      const stagedBeforeConflict = await snapshot();
      expect((await gitStdout(['diff-tree', '--no-commit-id', '--name-only', '-r', stagedBeforeConflict])).trim().split('\n')).toEqual(['other.txt']);

      await gitExec(['update-index', '--assume-unchanged', 'secret.dat'], repoPath);
      await gitExec(['update-index', '--skip-worktree', 'skip.dat'], repoPath);
      for (const fileName of ['secret.dat', 'skip.dat']) {
        const absPath = path.join(repoPath, fileName);
        const stat = await fs.stat(absPath);
        await fs.utimes(absPath, new Date(stat.atimeMs + 10_000), new Date(stat.mtimeMs + 10_000));
      }

      const currentHead = await head();
      const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
      const commitThreadRollback = vi.fn();

      await expect(executeCodexFileRewindPlanWithThreadRollback(
        await planFor([stagedBeforeConflict, conflictingSavepoint]),
        'sess-1',
        { commitThreadRollback },
        { createRollbackId: () => 'rb-abort-assume-unchanged' },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });

      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await refExists('refs/xdt/pre-rollback/rb-abort-assume-unchanged')).toBe(false);
      expect(await head()).toBe(currentHead);
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await readFile('app.txt')).toBe('v3\n');
      expect(await readFile('other.txt')).toBe('changed\n');
      expect(await readFile('secret.dat')).toBe('original payload\n');
      expect(await readFile('skip.dat')).toBe('skip payload\n');

      let getHeadCalls = 0;
      await expect(executeCodexFileRewindPlan(
        await plan(stagedBeforeConflict),
        {
          createRollbackId: () => 'rb-commit-fail-assume-unchanged',
          getHead: async () => {
            getHeadCalls += 1;
            if (getHeadCalls === 1) return currentHead;
            throw new Error('simulated post-commit head read failure');
          },
        },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

      expect(await refExists('refs/xdt/pre-rollback/rb-commit-fail-assume-unchanged')).toBe(false);
      expect(await head()).toBe(currentHead);
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await readFile('other.txt')).toBe('changed\n');
      expect(await readFile('secret.dat')).toBe('original payload\n');
      expect(await readFile('skip.dat')).toBe('skip payload\n');
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rejects legacy rewind before mutation when info/sparse-checkout links to a tracked rules file', async () => {
    const lfsPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 12\n`;
    await writeFile('sparse.rules', '/*\n');
    await writeFile('app.txt', 'v1\n');
    await writeFile('assets/logo.bin', lfsPointer);
    await gitExec(['add', '-A'], repoPath);
    await gitExec(['commit', '--no-gpg-sign', '-m', 'seed sparse checkout repo'], repoPath);

    await writeFile('sparse.rules', '/*\n!/assets/\n');
    const narrowRulesSavepoint = await snapshot();

    await gitExec(['config', 'core.sparseCheckout', 'true'], repoPath);
    const sparsePath = await gitInternalPath('info/sparse-checkout');
    await fs.mkdir(path.dirname(sparsePath), { recursive: true });
    await fs.rm(sparsePath, { force: true });
    await fs.symlink(
      path.relative(path.dirname(sparsePath), path.join(repoPath, 'sparse.rules')),
      sparsePath,
      process.platform === 'win32' ? 'file' : undefined,
    );
    await gitExec(['read-tree', '-mu', 'HEAD'], repoPath);
    await expect(fs.access(path.join(repoPath, 'assets/logo.bin'))).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile('app.txt', 'v2\n');
    const editSavepoint = await snapshot();

    const currentHead = await head();
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const observeGit = vi.fn(isolatedGitExec);
    const commitThreadRollback = vi.fn();

    await expect(executeCodexFileRewindPlanWithThreadRollback(
      await planFor([narrowRulesSavepoint, editSavepoint]),
      'sess-1',
      { commitThreadRollback },
      { createRollbackId: () => 'rb-sparse-link', gitExec: observeGit },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('sparse-checkout') });

    expect(observeGit.mock.calls.some(([args]) => ['revert', 'update-ref'].includes(args[0]))).toBe(false);
    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await head()).toBe(currentHead);
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await readFile('app.txt')).toBe('v2\n');
    await expect(fs.access(path.join(repoPath, 'assets/logo.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('preserves untouched submodule LFS assets when submodule.recurse is enabled and legacy rewind aborts', async () => {
    const subSource = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-submodule-src-'));
    try {
      const lfsPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'b'.repeat(64)}\nsize 13\n`;
      await gitExec(['init'], subSource);
      await gitExec(['config', 'user.email', 'test@xdt.local'], subSource);
      await gitExec(['config', 'user.name', 'XDT Test'], subSource);
      await gitExec(['config', 'commit.gpgsign', 'false'], subSource);
      await gitExec(['config', 'core.autocrlf', 'false'], subSource);
      await fs.writeFile(path.join(subSource, 'asset.bin'), lfsPointer, 'utf8');
      await gitExec(['add', '-A'], subSource);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'seed submodule pointer'], subSource);

      await gitExec(['-c', 'protocol.file.allow=always', 'submodule', 'add', subSource.replace(/\\/g, '/'), 'sub'], repoPath);
      await writeFile('app.txt', 'v1\n');
      await gitExec(['add', '-A'], repoPath);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'add submodule'], repoPath);

      const subAssetPath = path.join(repoPath, 'sub', 'asset.bin');
      await fs.writeFile(subAssetPath, 'real payload\n', 'utf8');
      const bumpedTime = new Date(Date.now() + 10_000);
      await fs.utimes(subAssetPath, bumpedTime, bumpedTime);
      await gitExec(['config', 'submodule.recurse', 'true'], repoPath);
      await gitExec(['config', 'submodule.sub.ignore', 'all'], repoPath);

      await writeFile('app.txt', 'v2\n');
      const conflictingSavepoint = await snapshot();
      await writeFile('app.txt', 'v3\n');
      await gitExec(['add', 'app.txt'], repoPath);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'diverge app'], repoPath);

      const currentHead = await head();
      const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
      const commitThreadRollback = vi.fn();

      await expect(executeCodexFileRewindPlanWithThreadRollback(
        await plan(conflictingSavepoint),
        'sess-1',
        { commitThreadRollback },
        { createRollbackId: () => 'rb-submodule-recurse-abort' },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });

      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await refExists('refs/xdt/pre-rollback/rb-submodule-recurse-abort')).toBe(false);
      expect(await head()).toBe(currentHead);
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await readFile('app.txt')).toBe('v3\n');
      expect(await fs.readFile(subAssetPath, 'utf8')).toBe('real payload\n');
    } finally {
      await fs.rm(subSource, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['config', 'config.worktree', 'HOME', 'XDG_CONFIG_HOME', 'default XDG', 'GIT_CONFIG_GLOBAL'] as const)(
    'rejects legacy rewind when %s links to a tracked file with changed filter drivers',
    async (configKind) => {
      const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-tracked-config-'));
      try {
        const cleanScript = path.join(probeDir, 'clean.cjs');
        const smudgeScript = path.join(probeDir, 'smudge.cjs');
        await fs.writeFile(
          cleanScript,
          'const fs = require("node:fs");\nprocess.stdout.write(fs.readFileSync(0).toString("base64") + "\\n");\n',
          'utf8',
        );
        await fs.writeFile(
          smudgeScript,
          'const fs = require("node:fs");\nprocess.stdout.write(Buffer.from(fs.readFileSync(0, "utf8").trim(), "base64"));\n',
          'utf8',
        );
        const nodeBin = process.execPath.replace(/\\/g, '/');
        const filterSection = [
          '[filter "b64"]',
          `\tclean = "${nodeBin}" "${cleanScript.replace(/\\/g, '/')}"`,
          `\tsmudge = "${nodeBin}" "${smudgeScript.replace(/\\/g, '/')}"`,
          '',
        ].join('\n');
        const configFile = configKind === 'config' ? 'config/repo.gitconfig' : 'config/worktree.gitconfig';
        let baseConfig = '';
        if (configKind === 'config') {
          const localConfig = await gitInternalPath('config');
          baseConfig = await fs.readFile(localConfig, 'utf8');
          await writeFile(configFile, `${baseConfig}${baseConfig.endsWith('\n') ? '' : '\n'}${filterSection}`);
          await fs.rm(localConfig);
          await fs.symlink(
            path.relative(path.dirname(localConfig), path.join(repoPath, ...configFile.split('/'))),
            localConfig,
            process.platform === 'win32' ? 'file' : undefined,
          );
        } else {
          await writeFile(configFile, filterSection);
          let configPath: string;
          if (configKind === 'config.worktree') {
            await gitExec(['config', 'extensions.worktreeConfig', 'true'], repoPath);
            configPath = await gitInternalPath('config.worktree');
          } else {
            const xdg = path.join(probeDir, 'xdg');
            const override = path.join(probeDir, 'custom.gitconfig');
            vi.stubEnv('HOME', probeDir);
            vi.stubEnv('XDG_CONFIG_HOME', configKind === 'default XDG' ? undefined : xdg);
            vi.stubEnv('GIT_CONFIG_GLOBAL', configKind === 'GIT_CONFIG_GLOBAL' ? override : undefined);
            configPath = {
              HOME: path.join(probeDir, '.gitconfig'),
              XDG_CONFIG_HOME: path.join(xdg, 'git', 'config'),
              'default XDG': path.join(probeDir, '.config', 'git', 'config'),
              GIT_CONFIG_GLOBAL: override,
            }[configKind];
          }
          await fs.mkdir(path.dirname(configPath), { recursive: true });
          await fs.symlink(path.relative(path.dirname(configPath), path.join(repoPath, configFile)), configPath, 'file');
        }

        await writeFile('.gitattributes', '*.dat filter=b64\n');
        await writeFile('secret.dat', 'original payload\n');
        await gitExec(['add', '-A'], repoPath);
        await gitExec(['commit', '--no-gpg-sign', '-m', 'seed filtered asset and config'], repoPath);
        expect(await gitStdout(['show', 'HEAD:secret.dat'])).toBe(
          `${Buffer.from('original payload\n').toString('base64')}\n`,
        );
        expect(await readFile('secret.dat')).toBe('original payload\n');

        await writeFile('secret.dat', 'older edit\n');
        const older = await snapshot();
        await writeFile(configFile, baseConfig);
        const newer = await snapshot();
        const currentHead = await head();
        const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
        const commitThreadRollback = vi.fn();
        const mutations: string[][] = [];
        const observeGitExec = async (...args: Parameters<typeof isolatedGitExec>) => {
          const command = args[0].find((arg) => ['restore', 'revert', 'update-ref'].includes(arg));
          if (command) mutations.push([...args[0]]);
          return isolatedGitExec(...args);
        };

        await expect(executeCodexFileRewindPlanWithThreadRollback(
          await planFor([newer, older]), 'sess-1', { commitThreadRollback },
          { createRollbackId: () => 'rb-tracked-config', gitExec: observeGitExec },
        )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(configFile) });

        expect(mutations).toEqual([]);
        expect(commitThreadRollback).not.toHaveBeenCalled();
        expect(await refExists('refs/xdt/pre-rollback/rb-tracked-config')).toBe(false);
        expect(await readFile(configFile)).toBe(baseConfig);
        expect(await readFile('secret.dat')).toBe('older edit\n');
        expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
        expect(await head()).toBe(currentHead);
      } finally {
        vi.unstubAllEnvs();
        await fs.rm(probeDir, { recursive: true, force: true });
      }
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  );

  it.each(['system', 'linked global', 'outside'] as const)('checks %s config during directory relocation without filters', async (source) => {
    await writeFile('docs/preferences', '[fixture]\n\tvalue = before\n');
    await commitFile('docs/guide.txt', 'guide\n', 'seed documents');
    await fs.unlink(path.join(repoPath, 'docs', 'preferences'));
    const deleted = await snapshot();
    await gitExec(['mv', 'docs', 'manual'], repoPath);
    await gitExec(['commit', '-m', 'move documents'], repoPath);
    await gitExec(['config', 'merge.directoryRenames', 'true'], repoPath);
    const currentHead = await head();
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const globalConfig = await gitInternalPath('test-global');
    const destination = 'manual/preferences';
    if (source === 'linked global') {
      await fs.symlink(path.relative(path.dirname(globalConfig), path.join(repoPath, destination)), globalConfig, 'file');
    }
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    vi.stubEnv('GIT_CONFIG_SYSTEM', source === 'system' ? destination : await gitInternalPath('test-system'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    try {
      const rewind = await plan(deleted);
      if (source === 'outside') {
        await executeCodexFileRewindPlan(rewind);
        expect(await readFile(destination)).toBe('[fixture]\n\tvalue = before\n');
        return;
      }
      const commitThreadRollback = vi.fn();
      const observeGit = vi.fn(isolatedGitExec);
      await expect(executeCodexFileRewindPlanWithThreadRollback(
        rewind, 'sess-1', { commitThreadRollback }, { gitExec: observeGit },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('目录重命名') });
      expect(observeGit.mock.calls.some(([args]) => ['revert', 'update-ref'].includes(args[0]))).toBe(false);
      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await head()).toBe(currentHead);
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.unstubAllEnvs();
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['current', 'revert'] as const)(
    'stops before mutation when the %s side can relocate a path and filters are configured',
    async (side) => {
      const currentHead = await commitFile('app.txt', 'current\n', 'seed');
      await gitExec(['config', 'filter.asset.required', 'true'], repoPath);
      const move = 'D\0docs/guide.txt\0A\0manual/guide.txt\0';
      const gitExecBeforeMutation = vi.fn(async (args: readonly string[]) => {
        switch (args[0]) {
          case 'rev-parse': return { stdout: `.git/${args[2]}\n`, stderr: '' };
          case 'status': return { stdout: '', stderr: '' };
          case 'diff-tree': {
            const currentDiff = args.includes('--diff-filter=AD');
            const stdout = side === 'current'
              ? (currentDiff ? move : 'D\0docs/intro.txt\0')
              : (currentDiff ? 'A\0manual/intro.txt\0' : move);
            return { stdout, stderr: '' };
          }
          default: throw new Error(`unexpected git command before safety check: ${args[0]}`);
        }
      });
      const commitThreadRollback = vi.fn();

      await expect(executeCodexFileRewindPlanWithThreadRollback(
        await plan('savepoint'), 'sess-1', { commitThreadRollback }, { gitExec: gitExecBeforeMutation },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('目录重命名') });

      expect(gitExecBeforeMutation.mock.calls.map(([args]) => args[0])).not.toContain('update-ref');
      expect(gitExecBeforeMutation.mock.calls.map(([args]) => args[0])).not.toContain('revert');
      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await head()).toBe(currentHead);
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  );

  it('reports an overlapping revert as a conflict instead of accepting a configured merge driver', async () => {
    const savepoint = await editedSavepoint('snapshot\n');
    const currentHead = await commitFile('app.txt', 'later edit\n', 'later edit');
    await fs.writeFile(await gitInternalPath('info/attributes'), 'app.txt merge=keep-current\n', 'utf8');
    await gitExec(['config', 'merge.keep-current.driver', 'true'], repoPath);

    await expect(executeCodexFileRewindPlan(await plan(savepoint), {
      createRollbackId: () => 'rb-overlapping-revert',
    })).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT', conflictFiles: ['app.txt'] });

    expect(await head()).toBe(currentHead);
    expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('later edit\n');
    expect(await gitStdout(['status', '--porcelain=v1'])).toBe('');
    expect(await refExists('refs/xdt/pre-rollback/rb-overlapping-revert')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === 'win32')(
    'disables post-checkout and reference-transaction hooks across file rewind, compensation, and conflict abort',
    async () => {
      const savepoint = await editedSavepoint('snapshot\n');
      const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-hook-probe-'));
      try {
        const hooksDir = path.join(probeDir, 'hooks');
        const postCheckoutFlag = path.join(probeDir, 'post-checkout.flag');
        const refTxFlag = path.join(probeDir, 'reference-transaction.flag');
        await fs.mkdir(hooksDir, { recursive: true });
        await fs.writeFile(
          path.join(hooksDir, 'post-checkout'),
          `#!/bin/sh\nprintf 'post-checkout' > "${postCheckoutFlag}"\nexit 99\n`,
          { mode: 0o755 },
        );
        await fs.writeFile(
          path.join(hooksDir, 'reference-transaction'),
          `#!/bin/sh\nprintf 'ref-tx' > "${refTxFlag}"\nexit 99\n`,
          { mode: 0o755 },
        );
        await gitExec(['config', 'core.hooksPath', hooksDir], repoPath);

        const result = await executeCodexFileRewindPlan(await plan(savepoint), {
          createRollbackId: () => 'rb-rewind-hooks',
        });
        expect(result?.rollbackCommit).toBeTruthy();
        expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('base\n');
        await expect(fs.access(postCheckoutFlag)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(refTxFlag)).rejects.toMatchObject({ code: 'ENOENT' });

        await compensateCodexFileRewindExecution(result, 'sess-1', {
          createRollbackId: () => 'rb-rewind-hooks-comp',
        });
        expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('snapshot\n');
        await expect(fs.access(postCheckoutFlag)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(refTxFlag)).rejects.toMatchObject({ code: 'ENOENT' });

        await gitExec(['config', '--unset', 'core.hooksPath'], repoPath);
        await commitFile('app.txt', 'user conflict\n', 'user conflict');
        await gitExec(['config', 'core.hooksPath', hooksDir], repoPath);

        await expect(
          executeCodexFileRewindPlan(await plan(savepoint), {
            createRollbackId: () => 'rb-rewind-hooks-conflict',
          }),
        ).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
        expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('user conflict\n');
        expect(await refExists('refs/xdt/pre-rollback/rb-rewind-hooks-conflict')).toBe(false);
        await expect(fs.access(postCheckoutFlag)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(refTxFlag)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await fs.rm(probeDir, { recursive: true, force: true });
      }
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  );

  it('detects blocked operations directly across .git dirs and linked worktree gitfiles, and batches fallback rev-parse into one call', async () => {
    const wtRoot = path.join(path.dirname(repoPath), `${path.basename(repoPath)}-wt-check`);
    const relGitDir = path.join(wtRoot, 'main', '.git', 'worktrees', 'rel');
    const relWt = path.join(wtRoot, 'rel-wt');
    const absGitDir = path.join(wtRoot, 'main', '.git', 'worktrees', 'abs');
    const absWt = path.join(wtRoot, 'abs-wt');
    try {
      await fs.mkdir(relGitDir, { recursive: true });
      await fs.mkdir(relWt, { recursive: true });
      await fs.writeFile(path.join(relWt, '.git'), 'gitdir: ../main/.git/worktrees/rel\n');
      await fs.mkdir(path.join(relGitDir, 'rebase-merge'), { recursive: true });

      await fs.mkdir(absGitDir, { recursive: true });
      await fs.mkdir(absWt, { recursive: true });
      await fs.writeFile(path.join(absWt, '.git'), `gitdir: ${absGitDir.replace(/\\/g, '/')}\r\n`);
      await fs.writeFile(path.join(absGitDir, 'CHERRY_PICK_HEAD'), 'abcdef\n');

      expect(await findBlockedGitOperationMarker(repoPath)).toBeNull();
      expect(await findBlockedGitOperationMarker(relWt)).toBe('rebase-merge');
      expect(await findBlockedGitOperationMarker(absWt)).toBe('CHERRY_PICK_HEAD');

      const revParseCalls: string[][] = [];
      const customGitExec = vi.fn(async (args: readonly string[]) => {
        revParseCalls.push([...args]);
        const markers = args.filter((_, idx) => args[idx - 1] === '--git-path');
        return {
          stdout: `${markers.map((marker) => path.join(absGitDir, marker)).join('\n')}\n`,
          stderr: '',
        };
      });
      expect(await findBlockedGitOperationMarker(repoPath, customGitExec)).toBe('CHERRY_PICK_HEAD');
      expect(revParseCalls).toEqual([[
        'rev-parse',
        '--git-path', 'MERGE_HEAD',
        '--git-path', 'rebase-merge',
        '--git-path', 'rebase-apply',
        '--git-path', 'CHERRY_PICK_HEAD',
        '--git-path', 'REVERT_HEAD',
      ]]);
    } finally {
      await fs.rm(wtRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);
});
