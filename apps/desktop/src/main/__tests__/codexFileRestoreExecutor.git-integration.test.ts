import { existsSync, promises as fs, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TestDirectoryTemplate } from '../../test/vitest/testDirectoryTemplate';
import {
  executeCodexFileRestorePlan,
  executeCodexFileRestorePlanWithThreadRollback,
} from '../git-snapshot/codexFileRestoreExecutor';
import type { CodexFileRestorePlan } from '../git-snapshot/codexFileRewindPlanner';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import { createShadowSavepoint, listShadowSavepoints } from '../git-snapshot/gitSnapshotService';
import { readSavepointTip, savepointRefForSession } from '../git-snapshot/savepointRefs';
import { parseSnapshotCommit } from '../git-snapshot/snapshotTrailers';
import { gitExec } from '../worktree/gitExec';

const REAL_GIT_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 20_000;
const SESSION = 'sess-1';

let repoPath: string;

const repoTemplate = new TestDirectoryTemplate('xdt-codex-restore-', async (dir) => {
  await gitExec(['init'], dir);
  await gitExec(['config', 'user.email', 'test@xdt.local'], dir);
  await gitExec(['config', 'user.name', 'XDT Test'], dir);
  await gitExec(['config', 'commit.gpgsign', 'false'], dir);
  await gitExec(['config', 'core.autocrlf', 'false'], dir);
  await gitExec(['config', 'core.hooksPath', '.git/hooks'], dir);
});

async function initRepo(): Promise<string> {
  const dir = await repoTemplate.createCopy();
  const excludesOverride = path.join(dir, '.git', 'xdt-test-empty-excludes');
  await fs.writeFile(excludesOverride, '', 'utf8');
  await gitExec(['config', 'core.excludesFile', excludesOverride], dir);
  return dir;
}

async function writeFile(gitPath: string, content: string): Promise<void> {
  const file = path.join(repoPath, ...gitPath.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

async function readFile(gitPath: string): Promise<string> {
  return fs.readFile(path.join(repoPath, ...gitPath.split('/')), 'utf8');
}

async function gitStdout(args: string[]): Promise<string> {
  return (await gitExec(args, repoPath)).stdout;
}

async function head(): Promise<string> {
  return (await gitStdout(['rev-parse', 'HEAD'])).trim();
}

async function gitInternalPath(gitPath: string): Promise<string> {
  const resolved = (await gitStdout(['rev-parse', '--git-path', gitPath])).trim();
  return path.isAbsolute(resolved) ? resolved : path.resolve(repoPath, resolved);
}

async function commitAll(message: string): Promise<string> {
  await gitExec(['add', '-A'], repoPath);
  await gitExec(['commit', '--no-gpg-sign', '-m', message], repoPath);
  return head();
}

async function shadowSavepoint(
  kind: 'turn-start' | 'after-edit',
  extraMeta: { baselineCommit?: string } = {},
): Promise<string> {
  const result = await createShadowSavepoint(repoPath, {
    sessionId: SESSION,
    label: kind === 'turn-start' ? '本轮开始时的工作区基线' : 'after m1',
    meta: { kind, anchor: 'm1', ...extraMeta },
  });
  if (!result.commit) throw new Error(`expected ${kind} savepoint commit`);
  return result.commit;
}

function buildPlan(
  turns: Array<{ commit: string; baselineCommit: string }>,
  currentHead: string,
): CodexFileRestorePlan {
  return {
    mode: 'file-restore',
    sessionId: SESSION,
    targetMessageClientId: 'm1',
    targetMessageCreatedAt: 100,
    tailTurnsToDrop: turns.length,
    conversationWillRewind: true,
    repoRoot: repoPath,
    currentHead,
    baselineCommit: turns[turns.length - 1].baselineCommit,
    restoreCommitsNewestFirst: turns.map((turn) => ({ ...turn, anchor: 'm1' })),
  };
}

async function seedTurnFixture(): Promise<{
  turnStart: string;
  afterEdit: string;
  plan: CodexFileRestorePlan;
}> {
  await writeFile('app.txt', 'base\n');
  await writeFile('keep.txt', 'keep base\n');
  await writeFile('gone.txt', 'gone base\n');
  await commitAll('seed');

  await writeFile('keep.txt', 'keep dirty\n');
  await gitExec(['add', 'keep.txt'], repoPath);

  const turnStart = await shadowSavepoint('turn-start');
  await writeFile('app.txt', 'edited\n');
  await writeFile('nested/new.txt', 'created\n');
  await fs.rm(path.join(repoPath, 'gone.txt'));
  const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });

  return {
    turnStart,
    afterEdit,
    plan: buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], await head()),
  };
}

async function chainTip(): Promise<string | null> {
  return readSavepointTip(repoPath, SESSION);
}

async function commitMessageOf(commitish: string): Promise<string> {
  return gitStdout(['log', '-1', '--format=%B', commitish]);
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

beforeEach(async () => {
  repoPath = await initRepo();
});

afterEach(async () => {
  await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

afterAll(async () => {
  await repoTemplate.dispose();
});

describe('executeCodexFileRestorePlan', () => {
  it('stops when a deletion candidate becomes a directory after Git lists it', async () => {
    const { plan } = await seedTurnFixture();
    let replaced = false;
    const run = async (args: readonly string[], cwd?: string) => {
      const result = await gitExec(args, cwd);
      if (!replaced && args.includes('--name-status')) {
        await fs.rename(path.join(repoPath, 'nested/new.txt'), path.join(repoPath, 'moved.txt'));
        await writeFile('nested/new.txt/draft.txt', 'external draft');
        replaced = true;
      }
      return result;
    };
    await expect(executeCodexFileRestorePlan(plan, { gitExec: run })).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    expect(replaced).toBe(true);
    expect(await readFile('nested/new.txt/draft.txt')).toBe('external draft');
    expect(await readFile('moved.txt')).toBe('created\n');
    expect(await readFile('app.txt')).toBe('edited\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps a hidden file added after the collision directory passes inspection', async () => {
    await writeFile('swap', 'baseline');
    await commitAll('seed');
    const baselineCommit = await shadowSavepoint('turn-start');
    await fs.rm(path.join(repoPath, 'swap'));
    await writeFile('swap/child', 'turn file');
    const commit = await shadowSavepoint('after-edit', { baselineCommit });
    const plan = buildPlan([{ commit, baselineCommit }], await head());
    let planned = false;
    let saved = false;
    const result = executeCodexFileRestorePlan(plan, {
      async gitExec(args, cwd) {
        const output = await gitExec(args, cwd);
        if (args.includes('--name-status')) planned = true;
        return output;
      },
      beforeWrite() {
        if (planned && !saved && !existsSync(path.join(repoPath, 'swap/child'))) {
          writeFileSync(path.join(repoPath, 'swap/.draft'), 'late save');
          saved = true;
        }
      },
    });
    await expect(result).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    expect(saved).toBe(true);
    expect(await readFile('swap/.draft')).toBe('late save');
    expect(await gitStdout(['show', (await chainTip()) + ':swap/child'])).toBe('turn file');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('reports partial deletion and preserves a replacement, unrelated edits and the index', async () => {
    await writeFile('notes', 'original');
    await commitAll('seed');
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile('a.txt', 'first');
    await writeFile('b.txt', 'second');
    const commit = await shadowSavepoint('after-edit', { baselineCommit });
    await writeFile('notes', 'staged');
    await gitExec(['add', 'notes'], repoPath);
    await writeFile('notes', 'unstaged');
    const plan = buildPlan([{ commit, baselineCommit }], await head());
    let saved = false;
    const result = executeCodexFileRestorePlan(plan, {
      beforeWrite() {
        if (!saved && !existsSync(path.join(repoPath, 'a.txt'))) {
          renameSync(path.join(repoPath, 'b.txt'), path.join(repoPath, 'moved.txt'));
          writeFileSync(path.join(repoPath, 'b.txt'), 'new version');
          saved = true;
        }
      },
    });
    await expect(result).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    const tip = await chainTip();
    expect(tip).toBeTruthy();
    await expect(result).rejects.toThrow(tip!);
    expect(saved).toBe(true);
    expect(await readFile('b.txt')).toBe('new version');
    expect(await readFile('moved.txt')).toBe('second');
    expect(await readFile('notes')).toBe('unstaged');
    expect(await gitStdout(['show', ':notes'])).toBe('staged');
    expect(await gitStdout(['show', tip + ':a.txt'])).toBe('first');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('restores edits, deletes turn-created files, recreates missing baseline files and keeps unrelated dirty state', async () => {
    const { turnStart, afterEdit, plan } = await seedTurnFixture();
    const headBefore = await head();
    const branchBefore = await gitStdout(['branch', '--show-current']);
    const cachedDiffBefore = await gitStdout(['diff', '--cached']);
    expect(cachedDiffBefore).toContain('keep dirty');

    const result = await executeCodexFileRestorePlan(plan, {
      createRollbackId: () => 'rb-restore',
    });

    expect(await readFile('app.txt')).toBe('base\n');
    expect(await readFile('gone.txt')).toBe('gone base\n');
    await expect(readFile('nested/new.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(repoPath, 'nested'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile('keep.txt')).toBe('keep dirty\n');

    expect(await head()).toBe(headBefore);
    expect(await gitStdout(['branch', '--show-current'])).toBe(branchBefore);
    expect(await gitStdout(['diff', '--cached'])).toBe(cachedDiffBefore);

    expect(result).toBeTruthy();
    expect(result?.rollbackId).toBe('rb-restore');
    expect([...(result?.restoredFiles ?? [])].sort()).toEqual(['app.txt', 'gone.txt']);
    expect(result?.deletedFiles).toEqual(['nested/new.txt']);
    expect([...(result?.affectedPaths ?? [])].sort()).toEqual([
      'app.txt',
      'gone.txt',
      'nested/new.txt',
    ]);
    expect(result?.preRollbackCommit).toBeTruthy();
    expect(result?.rollbackCommit).toBeTruthy();
    expect(result?.preRollbackCommit).not.toBe(turnStart);
    expect(result?.preRollbackCommit).not.toBe(afterEdit);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('puts a pre-rollback savepoint on the chain whose tree equals the pre-restore worktree', async () => {
    const { plan } = await seedTurnFixture();
    const probe = await createShadowSavepoint(repoPath, {
      sessionId: 'ref-probe',
      label: 'pre-exec reference',
      meta: { kind: 'turn-start' },
    });
    const expectedTree = probe.tree;

    const result = await executeCodexFileRestorePlan(plan, {
      createRollbackId: () => 'rb-pre',
    });

    const preRollbackCommit = result?.preRollbackCommit as string;
    expect((await gitStdout(['rev-parse', `${preRollbackCommit}^{tree}`])).trim()).toBe(
      expectedTree,
    );
    const { entries } = await listShadowSavepoints(repoPath, SESSION);
    expect(entries.map((entry) => entry.kind)).toContain('pre-rollback');
    expect(entries.find((entry) => entry.kind === 'pre-rollback')?.commit).toBe(
      preRollbackCommit,
    );
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('records a rollback marker with preRollbackCommit and reverts trailers as the chain tip', async () => {
    const { afterEdit, plan } = await seedTurnFixture();

    const result = await executeCodexFileRestorePlan(plan, {
      createRollbackId: () => 'rb-marker',
    });

    expect(result?.rollbackCommit).toBeTruthy();
    expect(await chainTip()).toBe(result?.rollbackCommit);
    const parsed = parseSnapshotCommit(await commitMessageOf(result?.rollbackCommit as string));
    expect(parsed).toMatchObject({
      source: 'cindy',
      sessionId: SESSION,
      kind: 'rollback',
      rollbackId: 'rb-marker',
      preRollbackCommit: result?.preRollbackCommit,
      reverts: [afterEdit],
    });
    const { entries } = await listShadowSavepoints(repoPath, SESSION);
    expect(entries.map((entry) => entry.commit)).not.toContain(result?.rollbackCommit);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rewinds a turn that replaced a file with a directory', async () => {
    await writeFile('swap', 'was a file\n');
    await commitAll('seed swap');
    const turnStart = await shadowSavepoint('turn-start');
    await fs.rm(path.join(repoPath, 'swap'));
    await writeFile('swap/child.txt', 'child\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
    const plan = buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], await head());

    const result = await executeCodexFileRestorePlan(plan, {
      createRollbackId: () => 'rb-swap',
    });

    expect(await readFile('swap')).toBe('was a file\n');
    await expect(fs.lstat(path.join(repoPath, 'swap/child.txt'))).rejects.toMatchObject({
      code: expect.stringMatching(/^(?:ENOENT|ENOTDIR)$/),
    });
    expect(result?.restoredFiles).toContain('swap');
    expect(result?.deletedFiles).toContain('swap/child.txt');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rewinds a turn that replaced a directory with a file (reverse D/F conversion)', async () => {
    await writeFile('swap/child.txt', 'child base\n');
    await commitAll('seed dir');
    const turnStart = await shadowSavepoint('turn-start');
    await fs.rm(path.join(repoPath, 'swap'), { recursive: true });
    await writeFile('swap', 'now a file\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
    const plan = buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], await head());

    const result = await executeCodexFileRestorePlan(plan, {
      createRollbackId: () => 'rb-swap-back',
    });

    expect(await readFile('swap/child.txt')).toBe('child base\n');
    expect(result?.deletedFiles).toContain('swap');
    expect(result?.restoredFiles).toContain('swap/child.txt');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('never deletes through a symlinked parent that escapes the repository', async () => {
    await writeFile('a.txt', 'base\n');
    await commitAll('seed');
    const turnStart = await shadowSavepoint('turn-start');
    await writeFile('evil/target.txt', 'turn created\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
    const outside = await fs.mkdtemp(path.join(path.dirname(repoPath), 'outside-'));
    try {
      await fs.writeFile(path.join(outside, 'target.txt'), 'precious external data\n', 'utf8');
      await fs.rm(path.join(repoPath, 'evil'), { recursive: true });
      await fs.symlink(
        outside,
        path.join(repoPath, 'evil'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      const plan = buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], await head());
      const result = await executeCodexFileRestorePlan(plan, {
        createRollbackId: () => 'rb-symlink',
      });

      expect(result?.deletedFiles).toEqual([]);
      expect(result?.restoredFiles).toEqual([]);
      expect(await fs.readFile(path.join(outside, 'target.txt'), 'utf8')).toBe(
        'precious external data\n',
      );
      const evilStats = await fs.lstat(path.join(repoPath, 'evil'));
      expect(evilStats.isSymbolicLink()).toBe(true);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('never restores through a symlinked parent that escapes the repository', async () => {
    await writeFile('evil/target.txt', 'baseline\n');
    await commitAll('seed evil');
    const turnStart = await shadowSavepoint('turn-start');
    await fs.rm(path.join(repoPath, 'evil'), { recursive: true });
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
    const outside = await fs.mkdtemp(path.join(path.dirname(repoPath), 'outside-'));
    try {
      await fs.writeFile(path.join(outside, 'target.txt'), 'external data\n', 'utf8');
      await fs.symlink(
        outside,
        path.join(repoPath, 'evil'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      const plan = buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], await head());
      await expect(
        executeCodexFileRestorePlan(plan, { createRollbackId: () => 'rb-restore-symlink' }),
      ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

      expect(await fs.readFile(path.join(outside, 'target.txt'), 'utf8')).toBe('external data\n');
      const evilStats = await fs.lstat(path.join(repoPath, 'evil'));
      expect(evilStats.isSymbolicLink()).toBe(true);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('aborts when a collision directory contains files outside the rewind scope', async () => {
    await writeFile('swap', 'base\n');
    await commitAll('seed swap file');
    const turnStart = await shadowSavepoint('turn-start');
    await writeFile('swap', 'edited\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
    await fs.rm(path.join(repoPath, 'swap'));
    await writeFile('swap/notes.txt', 'manual notes\n');
    const plan = buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], await head());

    await expect(
      executeCodexFileRestorePlan(plan, { createRollbackId: () => 'rb-scope' }),
    ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

    expect(await readFile('swap/notes.txt')).toBe('manual notes\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('aborts before mutating when an affected file is currently skipped by the safety filter', async () => {
    await writeFile('grow.txt', 'base\n');
    await commitAll('seed grow');
    const turnStart = await shadowSavepoint('turn-start');
    await writeFile('grow.txt', 'edited by turn\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
    const bigContent = 'x'.repeat(128);
    await writeFile('grow.txt', bigContent);
    const plan = buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], await head());

    await expect(
      executeCodexFileRestorePlan(plan, {
        createRollbackId: () => 'rb-skip',
        createShadowSavepoint: (repo, input) =>
          createShadowSavepoint(repo, { ...input, fileFilter: { maxFileBytes: 64 } }),
      }),
    ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

    expect(await readFile('grow.txt')).toBe(bigContent);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('compensates files back to the pre-restore state when thread rollback fails', async () => {
    const { plan } = await seedTurnFixture();
    const headBefore = await head();

    await expect(
      executeCodexFileRestorePlanWithThreadRollback(
        plan,
        SESSION,
        {
          commitThreadRollback: async () => {
            expect(await readFile('app.txt')).toBe('base\n');
            throw new Error('thread rollback failed');
          },
        },
        { createRollbackId: () => 'rb-comp' },
      ),
    ).rejects.toThrow('thread rollback failed');

    expect(await readFile('app.txt')).toBe('edited\n');
    expect(await readFile('nested/new.txt')).toBe('created\n');
    await expect(readFile('gone.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile('keep.txt')).toBe('keep dirty\n');
    expect(await head()).toBe(headBefore);

    const tip = await chainTip();
    const parsedTip = parseSnapshotCommit(await commitMessageOf(tip as string));
    expect(parsedTip).toMatchObject({
      source: 'cindy',
      sessionId: SESSION,
      kind: 'rollback-undo',
    });
    expect(parsedTip?.preRollbackCommit).toBeTruthy();
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('rejects while a merge is in progress and leaves the worktree and chain untouched', async () => {
    const { plan } = await seedTurnFixture();
    const tipBefore = await chainTip();
    const mergeHeadPath = await gitInternalPath('MERGE_HEAD');
    await fs.writeFile(mergeHeadPath, `${await head()}\n`, 'utf8');

    await expect(
      executeCodexFileRestorePlan(plan, { createRollbackId: () => 'rb-merge' }),
    ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

    expect(await readFile('app.txt')).toBe('edited\n');
    expect(await readFile('nested/new.txt')).toBe('created\n');
    await expect(readFile('gone.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await chainTip()).toBe(tipBefore);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('waits for the shared repo write queue before mutating any state', async () => {
    const { plan } = await seedTurnFixture();
    const tipBefore = await chainTip();
    let release: (() => void) | undefined;
    const blocker = enqueueGitRepoWrite(repoPath, () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await waitFor(() => Boolean(release));

    const resultPromise = executeCodexFileRestorePlan(plan, {
      createRollbackId: () => 'rb-queued',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await chainTip()).toBe(tipBefore);
    expect(await readFile('app.txt')).toBe('edited\n');

    release?.();
    await blocker;
    const result = await resultPromise;
    expect(result?.rollbackCommit).toBeTruthy();
    expect(await chainTip()).toBe(result?.rollbackCommit);
    expect(await readFile('app.txt')).toBe('base\n');
    await expect(
      gitExec(['show-ref', '--verify', '--quiet', savepointRefForSession(SESSION)], repoPath),
    ).resolves.toBeTruthy();
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('batches fallback active-operation git-path checks into a single rev-parse call', async () => {
    const { plan } = await seedTurnFixture();
    const mergeHeadPath = await gitInternalPath('MERGE_HEAD');
    await fs.writeFile(mergeHeadPath, `${await head()}\n`, 'utf8');

    const revParseCalls: string[][] = [];
    const trackingGitExec = async (args: readonly string[], cwd?: string) => {
      if (args[0] === 'rev-parse') revParseCalls.push([...args]);
      return gitExec(args, cwd);
    };

    await expect(
      executeCodexFileRestorePlan(plan, {
        createRollbackId: () => 'rb-batched-blocked',
        gitExec: trackingGitExec,
      }),
    ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

    expect(revParseCalls).toHaveLength(1);
    expect(revParseCalls[0]).toEqual([
      'rev-parse',
      '--git-path', 'MERGE_HEAD',
      '--git-path', 'rebase-merge',
      '--git-path', 'rebase-apply',
      '--git-path', 'CHERRY_PICK_HEAD',
      '--git-path', 'REVERT_HEAD',
    ]);
  }, REAL_GIT_TEST_TIMEOUT_MS);
});
