import { promises as fs } from 'node:fs';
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

  it('preserves editor saves to the target and unrelated file when the first revert cannot start', async () => {
    await commitFile('notes.txt', 'original notes\n', 'notes');
    const savepoint = await editedSavepoint();
    const original = await head();
    let saved = false;
    const run = async (args: readonly string[], cwd?: string) => {
      if (args[0] === 'revert' && args[1] === '--no-commit') {
        await writeFile('app.txt', 'new target\n');
        await writeFile('notes.txt', 'new notes\n');
        saved = true;
      }
      return gitExec(args, cwd);
    };
    await expect(executeCodexFileRewindPlan(await plan(savepoint), { gitExec: run }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    expect(saved).toBe(true);
    expect(await head()).toBe(original);
    expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('new target\n');
    expect(await fs.readFile(path.join(repoPath, 'notes.txt'), 'utf8')).toBe('new notes\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('unwinds a later conflict without consuming unrelated staging and working edits', async () => {
    await commitFile('notes.txt', 'original notes\n', 'notes');
    await commitFile('other.txt', 'original other\n', 'other');
    const older = await editedSavepoint();
    const newer = await commitFile('other.txt', 'newer\n', 'newer');
    const original = await commitFile('app.txt', 'user change\n', 'user');
    const run = async (args: readonly string[], cwd?: string) => {
      const result = await gitExec(args, cwd);
      if (args[1] === '--no-commit' && args[2] === newer) {
        await writeFile('notes.txt', 'staged\n');
        await gitExec(['add', 'notes.txt'], repoPath);
        await writeFile('notes.txt', 'not staged\n');
      }
      return result;
    };
    await expect(executeCodexFileRewindPlan(await planFor([newer, older]), { gitExec: run }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
    expect(await head()).toBe(original);
    expect(await gitStdout(['show', ':notes.txt'])).toBe('staged\n');
    expect(await fs.readFile(path.join(repoPath, 'notes.txt'), 'utf8')).toBe('not staged\n');
    expect(await gitStdout(['status', '--porcelain=v1'])).toBe('MM notes.txt\n');
    expect(await findBlockedGitOperationMarker(repoPath, gitExec)).toBeNull();
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('preserves an editor replacement before the cleanup Git process starts', async () => {
    const savepoint = await editedSavepoint();
    const original = await head();
    let saved = false;
    const run: typeof gitExec = async (args, cwd, options) => {
      if (args.includes('commit')) throw new GitExecError({ args, exitCode: 1, stderr: 'blocked', stdout: '' });
      if (args[0] === 'restore') {
        await writeFile('app.txt', 'late save\n');
        saved = true;
      }
      return gitExec(args, cwd, options);
    };
    await expect(executeCodexFileRewindPlan(await plan(savepoint), { gitExec: run, createRollbackId: () => 'race' }))
      .rejects.toThrow('refs/xdt/pre-rollback/race');
    expect(saved).toBe(true);
    expect(await head()).toBe(original);
    expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('late save\n');
    expect(await refExists('refs/xdt/pre-rollback/race')).toBe(true);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['rollback', 'compensation'])('keeps recovery evidence when %s commit and cleanup fail', async kind => {
    const savepoint = await editedSavepoint();
    const input = await plan(savepoint);
    const execution = kind === 'compensation' ? await executeCodexFileRewindPlan(input) : null;
    const original = await head();
    const ref = 'refs/xdt/' + (execution ? 'pre-undo-rollback' : 'pre-rollback') + '/blocked';
    const commands: string[] = [];
    const run = async (args: readonly string[], cwd?: string) => {
      commands.push(args.join(' '));
      if (args.includes('commit') || args.includes('restore') || args[0] === 'reset' || args[1] === '--quit') {
        throw new GitExecError({ args, exitCode: 1, stderr: 'blocked', stdout: '' });
      }
      return gitExec(args, cwd);
    };
    const deps = { gitExec: run, createRollbackId: () => 'blocked' };
    const action = execution ? compensateCodexFileRewindExecution(execution, 'sess-1', deps) : executeCodexFileRewindPlan(input, deps);
    await expect(action).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    await expect(action).rejects.toThrow(ref);
    expect(await head()).toBe(original);
    expect((await gitStdout(['rev-parse', ref])).trim()).toBe(original);
    expect(commands.some(cmd => cmd.startsWith('reset --hard') || cmd === 'revert --abort')).toBe(false);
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

  it('does not accept a user-staged replacement as the three-way revert result', async () => {
    const savepoint = await editedSavepoint();
    const original = await head();
    const run: typeof gitExec = async (args, cwd, options) => {
      if (args.includes('commit')) {
        await writeFile('app.txt', 'staged by user\n');
        await gitExec(['add', 'app.txt'], repoPath);
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: 'commit failed' });
      }
      return gitExec(args, cwd, options);
    };
    await expect(executeCodexFileRewindPlan(await plan(savepoint), { gitExec: run, createRollbackId: () => 'external' }))
      .rejects.toThrow('refs/xdt/pre-rollback/external');
    expect(await head()).toBe(original);
    expect(await gitStdout(['show', ':app.txt'])).toBe('staged by user\n');
    expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('staged by user\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps a staged parent blob that replaced a completed three-way revert before failure', async () => {
    const middle = 'one\ntwo\nthree\nfour\nfive\n';
    const parent = 'base\n' + middle + 'end\n';
    await commitFile('other.txt', parent, 'seed other');
    const older = await editedSavepoint();
    await writeFile('other.txt', 'turn\n' + middle + 'end\n');
    const newer = await snapshot();
    const original = await commitFile('other.txt', 'turn\n' + middle + 'user\n', 'user edit');
    const run: typeof gitExec = async (args, cwd, options) => {
      if (args[1] === '--no-commit' && args[2] === older) {
        await writeFile('other.txt', parent);
        await gitExec(['add', 'other.txt'], repoPath);
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: 'next step failed' });
      }
      return gitExec(args, cwd, options);
    };
    await expect(executeCodexFileRewindPlan(await planFor([newer, older]), { gitExec: run, createRollbackId: () => 'late-index' }))
      .rejects.toThrow('refs/xdt/pre-rollback/late-index');
    expect(await head()).toBe(original);
    expect(await gitStdout(['show', ':other.txt'])).toBe(parent);
    expect(await fs.readFile(path.join(repoPath, 'other.txt'), 'utf8')).toBe(parent);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('cleans a three-way revert after a later nonconflicting user commit and a conflict', async () => {
    const middle = 'one\ntwo\nthree\nfour\nfive\n';
    await commitFile('other.txt', 'base\n' + middle + 'end\n', 'seed other');
    const older = await editedSavepoint();
    await writeFile('other.txt', 'turn\n' + middle + 'end\n');
    const newer = await snapshot();
    const user = 'turn\n' + middle + 'user\n';
    await writeFile('other.txt', user);
    const original = await commitFile('app.txt', 'conflict\n', 'user edits both files');
    await expect(executeCodexFileRewindPlan(await planFor([newer, older]), { createRollbackId: () => 'three-way' }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
    expect(await head()).toBe(original);
    expect(await fs.readFile(path.join(repoPath, 'other.txt'), 'utf8')).toBe(user);
    expect(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8')).toBe('conflict\n');
    expect(await gitStdout(['status', '--porcelain'])).toBe('');
    expect(await findBlockedGitOperationMarker(repoPath, gitExec)).toBeNull();
    expect(await refExists('refs/xdt/pre-rollback/three-way')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('cleans a tracked symlink revert without changing its destination', async () => {
    const native = process.platform !== 'win32';
    await gitExec(['config', 'core.symlinks', String(native)], repoPath);
    await writeFile('first', 'first contents');
    await writeFile('second', 'second contents');
    const link = path.join(repoPath, 'link');
    const commitLink = async (target: string) => {
      await writeFile('link-text', target);
      const oid = (await gitStdout(['hash-object', '-w', 'link-text'])).trim();
      await fs.rm(path.join(repoPath, 'link-text'));
      await gitExec(['update-index', '--add', '--cacheinfo', '120000,' + oid + ',link'], repoPath);
      await gitExec(['checkout-index', '-f', 'link'], repoPath);
      await gitExec(['commit', '--no-gpg-sign', '-m', 'link target'], repoPath);
      return head();
    };
    await commitLink('first');
    const older = await editedSavepoint();
    const newer = await commitLink('second');
    const original = await commitFile('app.txt', 'conflict\n', 'user edit');
    await expect(executeCodexFileRewindPlan(await planFor([newer, older])))
      .rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
    expect(await head()).toBe(original);
    expect(await gitStdout(['ls-files', '--stage', 'link'])).toMatch(/^120000 /);
    expect(native ? await fs.readlink(link) : await fs.readFile(link, 'utf8')).toBe('second');
    expect(await fs.readFile(path.join(repoPath, 'first'), 'utf8')).toBe('first contents');
    expect(await fs.readFile(path.join(repoPath, 'second'), 'utf8')).toBe('second contents');
    expect(await gitStdout(['status', '--porcelain'])).toBe('');
    expect(await findBlockedGitOperationMarker(repoPath, gitExec)).toBeNull();
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each([false, true])('protects earlier reverts if quitting an empty revert fails (persistent: %s)', async persistent => {
    const older = await editedSavepoint();
    const newer = await commitFile('new.txt', 'new\n', 'new file');
    const original = await head();
    let quits = 0;
    const run: typeof gitExec = async (args, cwd, options) => {
      if (args[1] === '--no-commit' && args[2] === older) {
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: 'nothing to commit' });
      }
      if (args[1] === '--quit' && (++quits === 1 || persistent)) {
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: 'quit failed' });
      }
      return gitExec(args, cwd, options);
    };
    const result = executeCodexFileRewindPlan(await planFor([newer, older]), {
      gitExec: run, createRollbackId: () => 'empty-quit',
    });
    await expect(result).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    const ref = 'refs/xdt/pre-rollback/empty-quit';
    if (persistent) await expect(result).rejects.toThrow(ref);
    expect(await refExists(ref)).toBe(persistent);
    expect(await head()).toBe(original);
    expect(await gitStdout(['status', '--porcelain'])).toBe('');
    expect(quits).toBe(2);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('restores prior no-commit reverts when a later savepoint conflicts', async () => {
    await commitFile('app.txt', 'base\n', 'seed app');
    await commitFile('other.txt', 'other base\n', 'seed other');
    await writeFile('app.txt', 'snapshot\n');
    const olderSavepoint = await snapshot();
    await writeFile('other.txt', 'other snapshot\n');
    const newerSavepoint = await snapshot();
    const userHead = await commitFile('app.txt', 'user change\n', 'user change');

    const reads: Array<readonly string[]> = [];
    const run: typeof gitExec = (args, cwd, options) => {
      if (args.includes('diff') || args.includes('diff-tree')) reads.push(args);
      return gitExec(args, cwd, options);
    };
    await expect(executeCodexFileRewindPlan(await planFor([newerSavepoint, olderSavepoint]), {
      createRollbackId: () => 'rb-multi-conflict', gitExec: run,
    }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
    expect(await head()).toBe(userHead);
    expect(await gitStdout(['show', 'HEAD:app.txt'])).toBe('user change\n');
    expect(await gitStdout(['show', 'HEAD:other.txt'])).toBe('other snapshot\n');
    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');
    expect(reads.some(args => args.includes('diff-tree'))).toBe(true);
    expect(reads.some(args => args.includes('AUTO_MERGE'))).toBe(true);
    for (const args of reads) expect(args).toContain('--no-optional-locks');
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
      if (args[0] === 'update-ref') return { stdout: '', stderr: '' };
      if (args[0] === 'revert' && args[1] === '--no-commit' && args[2] === 'newer') {
        staged = true; return { stdout: '', stderr: '' };
      }
      if (args[0] === 'revert' && args[1] === '--no-commit' && args[2] === 'older') {
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: 'nothing to commit, working tree clean' });
      }
      if (args[0] === 'revert' && args[1] === '--quit') return { stdout: '', stderr: '' };
      if (args.includes('diff') && args.includes('--raw')) return { stdout: '', stderr: '' };
      if (args.includes('diff') && args.includes('--cached') && args.includes('--quiet')) {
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
    const failingGitExec = (args: readonly string[], cwd?: string) =>
      args.includes('commit')
        ? Promise.reject(new GitExecError({ args, exitCode: 1, stderr: 'commit failed', stdout: '' }))
        : gitExec(args, cwd);

    await expect(compensateCodexFileRewindExecution(result, 'sess-1', { createRollbackId: () => 'rb-comp-fail', gitExec: failingGitExec })).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

    expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');
    expect(await gitStdout(['show', 'HEAD:app.txt'])).toBe('base\n');
    expect(await refExists('refs/xdt/pre-undo-rollback/rb-comp-fail')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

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
