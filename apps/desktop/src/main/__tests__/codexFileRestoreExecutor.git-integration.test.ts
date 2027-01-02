import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TestDirectoryTemplate } from '../../test/vitest/testDirectoryTemplate';
import {
  compensateCodexFileRestoreExecution,
  executeCodexFileRestorePlan,
  executeCodexFileRestorePlanWithThreadRollback,
} from '../git-snapshot/codexFileRestoreExecutor';
import type { CodexFileRestorePlan } from '../git-snapshot/codexFileRewindPlanner';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import { createShadowSavepoint, listShadowSavepoints } from '../git-snapshot/gitSnapshotService';
import { isolatedGitExec } from '../git-snapshot/isolatedGitExec';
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
  it.each(['baseline', 'pre-rollback'] as const)(
    'keeps the worktree and index intact when the %s snapshot only has an LFS pointer',
    async (pointerSource) => {
      const asset = 'asset sample.bin';
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 4096\n`;
      const isBaseline = pointerSource === 'baseline';
      await writeFile('.gitattributes', '*.bin -diff -text\n');
      await writeFile('app.txt', 'original\n');
      if (isBaseline) await writeFile(asset, pointer);
      await commitAll('baseline');
      const turnStart = await shadowSavepoint('turn-start');

      await writeFile(asset, isBaseline ? 'edited asset bytes\n' : pointer);
      await writeFile('app.txt', 'edited\n');
      await writeFile('turn-created.txt', 'new\n');
      if (!isBaseline) await commitAll('after-edit');
      const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
      const currentHead = await head();
      const indexBefore = await gitStdout(['ls-files', '--stage']);
      const commitThreadRollback = async () => { throw new Error('thread rollback should not run'); };

      await expect(executeCodexFileRestorePlanWithThreadRollback(
        buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], currentHead),
        SESSION,
        { commitThreadRollback },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('Git LFS') });

      expect(await readFile(asset)).toBe(isBaseline ? 'edited asset bytes\n' : pointer);
      expect(await readFile('app.txt')).toBe('edited\n');
      expect(await readFile('turn-created.txt')).toBe('new\n');
      expect(await head()).toBe(currentHead);
      expect(await gitStdout(['ls-files', '--stage'])).toBe(indexBefore);
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  );

  it.each(['b64', 'set', 'unset', 'unspecified'])('aborts before restoring a clean file stored with filter=%s', async (driver) => {
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-restore-b64-'));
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
      await gitExec(['config', `filter.${driver}.clean`, `"${nodeBin}" "${cleanScript.replace(/\\/g, '/')}"`], repoPath);
      await gitExec(['config', `filter.${driver}.smudge`, `"${nodeBin}" "${smudgeScript.replace(/\\/g, '/')}"`], repoPath);

      const attrs = `*.dat filter=${driver}\n`;
      await writeFile('.gitattributes', attrs);
      await writeFile('secret.dat', 'original secret payload\n');
      await writeFile('plain.txt', 'plain base\n');
      await commitAll('baseline with b64 filter');

      const storedBlob = await gitStdout(['show', 'HEAD:secret.dat']);
      expect(storedBlob).toBe(`${Buffer.from('original secret payload\n').toString('base64')}\n`);
      expect(await readFile('secret.dat')).toBe('original secret payload\n');
      expect((await gitStdout(['status', '--porcelain=v1'])).trim()).toBe('');

      const turnStart = await shadowSavepoint('turn-start');
      await writeFile('secret.dat', 'edited secret\n');
      await writeFile('plain.txt', 'plain edited\n');
      const afterEdit = await shadowSavepoint('after-edit', { baselineCommit: turnStart });
      const currentHead = await head();
      const indexBefore = await gitStdout(['ls-files', '--stage']);
      if (driver === 'unset') await writeFile('.gitattributes', '');
      const commitThreadRollback = async () => { throw new Error('thread rollback should not run'); };

      await expect(executeCodexFileRestorePlanWithThreadRollback(
        buildPlan([{ commit: afterEdit, baselineCommit: turnStart }], currentHead),
        SESSION,
        { commitThreadRollback },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(`filter=${driver}`) });

      expect(await readFile('secret.dat')).toBe('edited secret\n');
      expect(await readFile('plain.txt')).toBe('plain edited\n');
      expect(await head()).toBe(currentHead);
      expect(await gitStdout(['ls-files', '--stage'])).toBe(indexBefore);

      if (driver === 'unset') await writeFile('.gitattributes', attrs);
      await writeFile('secret.dat', 'original secret payload\n');
      const plainBaseline = await shadowSavepoint('turn-start');
      await writeFile('plain.txt', 'plain turn 2\n');
      const plainAfterEdit = await shadowSavepoint('after-edit', { baselineCommit: plainBaseline });
      const plainResult = await executeCodexFileRestorePlan(
        buildPlan([{ commit: plainAfterEdit, baselineCommit: plainBaseline }], await head()),
        { createRollbackId: () => 'rb-plain-sibling' },
      );
      expect(plainResult?.restoredFiles).toEqual(['plain.txt']);
      expect(await readFile('plain.txt')).toBe('plain edited\n');
      expect(await readFile('secret.dat')).toBe('original secret payload\n');
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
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

  it('checks a deleted path against target attributes before file restore starts', async () => {
    await writeFile('.gitattributes', '*.dat filter=restore-preflight\n');
    const currentHead = await commitAll('seed attributes');
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile('.gitattributes', '*.dat -filter\n');
    await writeFile('created.dat', 'keep until safe\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
    await gitExec(['config', 'filter.restore-preflight.required', 'true'], repoPath);
    const plan = buildPlan([{ commit: afterEdit, baselineCommit }], currentHead);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn(async () => 'thread rollback');

    await expect(executeCodexFileRestorePlanWithThreadRollback(plan, SESSION, { commitThreadRollback }))
      .rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('created.dat') });

    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await readFile('created.dat')).toBe('keep until safe\n');
    expect(await readFile('.gitattributes')).toBe('*.dat -filter\n');
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await head()).toBe(currentHead);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['direct', 'symlink parent', 'nested proc'] as const)('preserves tracked external attributes and the conversation for %s paths', async (source) => {
    const attributesFile = source === 'nested proc' ? 'config/proc/self/attributes' : 'config/working tree attributes';
    await writeFile(attributesFile, '# baseline attributes\n');
    const currentHead = await commitAll('seed attributes');
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile(attributesFile, '# edited attributes\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
    if (source === 'symlink parent') {
      const deep = path.join(repoPath, 'config', 'deep');
      await fs.mkdir(deep);
      await fs.symlink(deep, path.join(repoPath, 'via'), 'dir');
    }
    const configuredPath = source === 'symlink parent' ? 'via/../working tree attributes' : attributesFile;
    await gitExec(['config', 'core.attributesFile', configuredPath], repoPath);
    await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    const restoreCalls: string[][] = [];
    const observeGitExec = (...args: Parameters<typeof isolatedGitExec>) => {
      if (args[0][0] === 'restore') restoreCalls.push([...args[0]]);
      return isolatedGitExec(...args);
    };

    await expect(executeCodexFileRestorePlanWithThreadRollback(
      buildPlan([{ commit: afterEdit, baselineCommit }], currentHead), SESSION,
      { commitThreadRollback }, { gitExec: observeGitExec },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(attributesFile) });

    expect(restoreCalls).toEqual([]);
    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await readFile(attributesFile)).toBe('# edited attributes\n');
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await head()).toBe(currentHead);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each([
    ['GIT_CONFIG_GLOBAL', 'config/override'],
    ['GIT_CONFIG_SYSTEM', 'config/override'],
    ['GIT_CONFIG_SYSTEM', 'config/shortcut/../override'],
  ] as const)('protects an empty relative %s at %s before restoring', async (source, override) => {
    const configFile = 'config/override';
    await writeFile(configFile, '[filter "fixture"]\n\trequired = true\n');
    const currentHead = await commitAll('seed config override');
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile(configFile, '');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    if (override !== configFile) {
      await fs.mkdir(path.join(repoPath, 'config', 'nested', 'dir'), { recursive: true });
      await fs.symlink(path.join('nested', 'dir'), path.join(repoPath, 'config', 'shortcut'), 'dir');
    }
    vi.stubEnv(source, override);
    if (source === 'GIT_CONFIG_SYSTEM') vi.stubEnv('GIT_CONFIG_NOSYSTEM', 'false');
    try {
      await expect(executeCodexFileRestorePlanWithThreadRollback(
        buildPlan([{ commit: afterEdit, baselineCommit }], currentHead), SESSION, { commitThreadRollback },
      )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(configFile) });
      expect(commitThreadRollback).not.toHaveBeenCalled();
      expect(await readFile(configFile)).toBe('');
      expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
      expect(await head()).toBe(currentHead);
      const { entries } = await listShadowSavepoints(repoPath, SESSION);
      expect(entries.slice(0, 2)).toMatchObject([{ kind: 'pre-rollback' }, { commit: afterEdit }]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('protects the default system config path reported by Git', async () => {
    const { plan, afterEdit } = await seedTurnFixture();
    vi.stubEnv('GIT_CONFIG_SYSTEM', undefined);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    try {
      await expect(executeCodexFileRestorePlan(plan, {
        gitExec: async (args, cwd, opts) => {
          if (args[0] === 'var' && args[1] === 'GIT_CONFIG_SYSTEM') {
            return { stdout: `${path.join(repoPath, 'app.txt')}\n`, stderr: '' };
          }
          return isolatedGitExec(args, cwd, opts);
        },
      })).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('app.txt') });
      expect(await readFile('app.txt')).toBe('edited\n');
      const { entries } = await listShadowSavepoints(repoPath, SESSION);
      expect(entries.slice(0, 2)).toMatchObject([{ kind: 'pre-rollback' }, { commit: afterEdit }]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('allows restoring a disabled system config', async () => {
    const configFile = 'config/system';
    const original = '[fixture]\n\tvalue = before\n';
    await writeFile(configFile, original);
    const currentHead = await commitAll('seed inactive system config');
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile(configFile, '');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
    vi.stubEnv('GIT_CONFIG_SYSTEM', path.join(repoPath, configFile));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', 'true');
    try {
      const result = await executeCodexFileRestorePlan(buildPlan([{ commit: afterEdit, baselineCommit }], currentHead));
      expect(result?.restoredFiles).toEqual([configFile]);
      expect(await readFile(configFile)).toBe(original);
    } finally {
      vi.unstubAllEnvs();
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('allows restoring a home config excluded by an explicit global override', async () => {
    const configFile = 'home/.gitconfig';
    await writeFile(configFile, '[fixture]\n\tvalue = before\n');
    const currentHead = await commitAll('seed inactive config');
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile(configFile, '');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
    vi.stubEnv('HOME', path.join(repoPath, 'home'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(repoPath, '.git', 'custom-config'));
    try {
      const result = await executeCodexFileRestorePlan(buildPlan([{ commit: afterEdit, baselineCommit }], currentHead));
      expect(result?.restoredFiles).toEqual([configFile]);
      expect(await readFile(configFile)).toBe('[fixture]\n\tvalue = before\n');
    } finally {
      vi.unstubAllEnvs();
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['info', 'system'] as const)('rejects restoring a tracked implicit attribute source through the %s attributes symlink', async (source) => {
    const attributesFile = 'config/attributes';
    await writeFile(attributesFile, '*.dat filter=fixture\n');
    await writeFile('asset.dat', 'baseline\n');
    await commitAll('seed implicit attributes');
    const link = await gitInternalPath(source === 'info' ? 'info/attributes' : 'system-attributes');
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(path.relative(path.dirname(link), path.join(repoPath, attributesFile)), link);
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile(attributesFile, '# cleared\n');
    await writeFile('asset.dat', 'edited\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
    const currentHead = await head();
    await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    const restoreCalls: string[][] = [];
    const observeGitExec = async (...args: Parameters<typeof isolatedGitExec>) => {
      if (source === 'system' && args[0][0] === 'var' && args[0][1] === 'GIT_ATTR_SYSTEM') {
        return { stdout: `${link}\n`, stderr: '' };
      }
      if (args[0][0] === 'restore') restoreCalls.push([...args[0]]);
      return isolatedGitExec(...args);
    };

    await expect(executeCodexFileRestorePlanWithThreadRollback(
      buildPlan([{ commit: afterEdit, baselineCommit }], currentHead), SESSION,
      { commitThreadRollback }, { gitExec: observeGitExec },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(attributesFile) });

    expect(restoreCalls).toEqual([]);
    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await readFile(attributesFile)).toBe('# cleared\n');
    expect(await readFile('asset.dat')).toBe('edited\n');
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await head()).toBe(currentHead);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['config', 'config.worktree'] as const)(
    'rejects restoring when the %s is symlinked to a tracked file with changed filter drivers',
    async (configKind) => {
      const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-restore-tracked-config-'));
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
          await gitExec(['config', 'extensions.worktreeConfig', 'true'], repoPath);
          await writeFile(configFile, filterSection);
          const worktreeConfig = await gitInternalPath('config.worktree');
          await fs.mkdir(path.dirname(worktreeConfig), { recursive: true });
          await fs.symlink(
            path.relative(path.dirname(worktreeConfig), path.join(repoPath, ...configFile.split('/'))),
            worktreeConfig,
            process.platform === 'win32' ? 'file' : undefined,
          );
        }

        await writeFile('.gitattributes', '*.dat filter=b64\n');
        await writeFile('secret.dat', 'original payload\n');
        await commitAll('seed filtered asset and config');
        expect(await gitStdout(['show', 'HEAD:secret.dat'])).toBe(
          `${Buffer.from('original payload\n').toString('base64')}\n`,
        );
        expect(await readFile('secret.dat')).toBe('original payload\n');

        const baselineCommit = await shadowSavepoint('turn-start');
        await writeFile('secret.dat', 'edited payload\n');
        await writeFile(configFile, baseConfig);
        const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
        const currentHead = await head();
        const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
        const commitThreadRollback = vi.fn();
        const restoreCalls: string[][] = [];
        const observeGitExec = (...args: Parameters<typeof isolatedGitExec>) => {
          if (args[0][0] === 'restore') restoreCalls.push([...args[0]]);
          return isolatedGitExec(...args);
        };

        await expect(executeCodexFileRestorePlanWithThreadRollback(
          buildPlan([{ commit: afterEdit, baselineCommit }], currentHead), SESSION,
          { commitThreadRollback }, { gitExec: observeGitExec },
        )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining(configFile) });

        expect(restoreCalls).toEqual([]);
        expect(commitThreadRollback).not.toHaveBeenCalled();
        expect(await readFile(configFile)).toBe(baseConfig);
        expect(await readFile('secret.dat')).toBe('edited payload\n');
        expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
        expect(await head()).toBe(currentHead);
      } finally {
        await fs.rm(probeDir, { recursive: true, force: true });
      }
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  );

  it('rejects scoped attribute changes before restoring with an active filter', async () => {
    await writeFile('.gitattributes', '*.dat filter=fixture\n');
    await writeFile('nested/.gitattributes', '*.dat -filter\n');
    await writeFile('nested/data.dat', 'baseline\n');
    const currentHead = await commitAll('seed data and attributes');
    const baselineCommit = await shadowSavepoint('turn-start');
    await writeFile('.gitattributes', '*.dat -filter\n');
    await writeFile('nested/data.dat', 'edited\n');
    const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
    await writeFile('nested/.gitattributes', '# retained workspace edit\n');
    await gitExec(['config', 'filter.fixture.required', 'true'], repoPath);
    const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
    const commitThreadRollback = vi.fn();
    const gitExecBeforeMutation = vi.fn(async (...args: Parameters<typeof isolatedGitExec>) => {
      if (args[0][0] === 'restore') throw new Error('unexpected worktree write');
      return isolatedGitExec(...args);
    });

    await expect(executeCodexFileRestorePlanWithThreadRollback(
      buildPlan([{ commit: afterEdit, baselineCommit }], currentHead), SESSION,
      { commitThreadRollback }, { gitExec: gitExecBeforeMutation },
    )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('属性规则') });

    expect(gitExecBeforeMutation.mock.calls.map(([args]) => args[0])).not.toContain('restore');
    expect(commitThreadRollback).not.toHaveBeenCalled();
    expect(await readFile('.gitattributes')).toBe('*.dat -filter\n');
    expect(await readFile('nested/.gitattributes')).toBe('# retained workspace edit\n');
    expect(await readFile('nested/data.dat')).toBe('edited\n');
    expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
    expect(await head()).toBe(currentHead);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('ignores inherited GIT_CONFIG when discovering active filters and drivers during restore', async () => {
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-restore-git-config-env-'));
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
      await writeFile('secret.dat', 'original asset\n');
      await writeFile('plain.txt', 'plain base\n');
      await commitAll('seed filtered asset');
      expect(await gitStdout(['show', 'HEAD:secret.dat'])).toBe('ENC:original asset\n');
      expect(await readFile('secret.dat')).toBe('original asset\n');

      const baselineCommit = await shadowSavepoint('turn-start');
      await writeFile('secret.dat', 'edited asset\n');
      const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });
      const currentHead = await head();
      const indexBefore = await gitStdout(['ls-files', '--stage', '-z']);
      const commitThreadRollback = vi.fn();

      const altConfig = path.join(probeDir, 'override.gitconfig');
      await fs.writeFile(altConfig, '[filter "enc"]\n\tclean =\n\tsmudge =\n', 'utf8');
      vi.stubEnv('GIT_CONFIG', altConfig);
      try {
        await expect(executeCodexFileRestorePlanWithThreadRollback(
          buildPlan([{ commit: afterEdit, baselineCommit }], currentHead), SESSION,
          { commitThreadRollback },
        )).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('filter=enc') });

        expect(commitThreadRollback).not.toHaveBeenCalled();
        expect(await readFile('secret.dat')).toBe('edited asset\n');
        expect(await gitStdout(['ls-files', '--stage', '-z'])).toBe(indexBefore);
        expect(await head()).toBe(currentHead);

        const pwnMarker = path.join(probeDir, 'hostile-driver.flag');
        const probeScript = path.join(probeDir, 'probe.cjs');
        await fs.writeFile(
          probeScript,
          `require('node:fs').writeFileSync(${JSON.stringify(pwnMarker)}, 'pwned');\nprocess.exit(99);\n`,
          'utf8',
        );
        const pwnCmd = `"${nodeBin}" "${probeScript.replace(/\\/g, '/')}"`;
        await gitExec(['config', 'filter.evil.process', pwnCmd], repoPath, { unsetEnv: ['GIT_CONFIG'] });
        await gitExec(['config', 'filter.evil.clean', pwnCmd], repoPath, { unsetEnv: ['GIT_CONFIG'] });
        await gitExec(['config', 'filter.evil.smudge', pwnCmd], repoPath, { unsetEnv: ['GIT_CONFIG'] });
        await gitExec(['config', 'filter.evil.required', 'true'], repoPath, { unsetEnv: ['GIT_CONFIG'] });
        await fs.writeFile(await gitInternalPath('info/attributes'), '*.bin filter=evil\n', 'utf8');
        await writeFile('other.bin', 'hostile filter input\n');

        const plainBaseline = await shadowSavepoint('turn-start');
        await writeFile('plain.txt', 'plain edited\n');
        const plainAfterEdit = await shadowSavepoint('after-edit', { baselineCommit: plainBaseline });
        const plainResult = await executeCodexFileRestorePlan(
          buildPlan([{ commit: plainAfterEdit, baselineCommit: plainBaseline }], currentHead),
          { createRollbackId: () => 'rb-git-config-env-plain' },
        );
        expect(plainResult?.restoredFiles).toEqual(['plain.txt']);
        expect(await readFile('plain.txt')).toBe('plain base\n');
        await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        vi.unstubAllEnvs();
      }
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('isolates hostile smudge/process filters and diff drivers during file restore and compensation', async () => {
    await writeFile('other.bin', 'tracked unrelated\n');
    const { plan } = await seedTurnFixture();
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-restore-filter-probe-'));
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
        '*.bin filter=evil\n*.txt diff=evil\n',
        'utf8',
      );
      await gitExec(['config', 'filter.evil.process', pwnCmd], repoPath);
      await gitExec(['config', 'filter.evil.smudge', pwnCmd], repoPath);
      await gitExec(['config', 'filter.evil.clean', pwnCmd], repoPath);
      await gitExec(['config', 'filter.evil.required', 'true'], repoPath);
      await gitExec(['config', 'diff.evil.textconv', pwnCmd], repoPath);
      await gitExec(['config', 'diff.external', pwnCmd], repoPath);

      expect(await gitStdout(['check-attr', '-z', 'filter', '--', 'other.bin']))
        .toBe(['other.bin', 'filter', 'evil', ''].join('\0'));
      expect(await gitStdout(['check-attr', '-z', 'diff', '--', 'app.txt']))
        .toBe(['app.txt', 'diff', 'evil', ''].join('\0'));
      expect((await gitStdout(['config', '--get', 'filter.evil.process'])).trim()).toBe(pwnCmd);

      const result = await executeCodexFileRestorePlan(plan, {
        createRollbackId: () => 'rb-filter-isolated',
      });

      expect(result?.rollbackCommit).toBeTruthy();
      expect(await readFile('app.txt')).toBe('base\n');
      expect(await readFile('gone.txt')).toBe('gone base\n');
      await expect(readFile('nested/new.txt')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile('keep.txt')).toBe('keep dirty\n');
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      await compensateCodexFileRestoreExecution(result, SESSION, {
        createRollbackId: () => 'rb-filter-comp',
      });
      expect(await readFile('app.txt')).toBe('edited\n');
      expect(await readFile('nested/new.txt')).toBe('created\n');
      await expect(readFile('gone.txt')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      await fs.writeFile(
        await gitInternalPath('info/attributes'),
        '*.txt filter=evil diff=evil\n',
        'utf8',
      );
      await expect(
        executeCodexFileRestorePlan(plan, { createRollbackId: () => 'rb-filter-affected' }),
      ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED', message: expect.stringContaining('filter=evil') });
      expect(await readFile('app.txt')).toBe('edited\n');
      expect(await readFile('nested/new.txt')).toBe('created\n');
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === 'win32')(
    'disables repository post-checkout and reference-transaction hooks during file restore and compensation',
    async () => {
      const { plan } = await seedTurnFixture();
      const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-restore-hook-probe-'));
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

        const result = await executeCodexFileRestorePlan(plan, {
          createRollbackId: () => 'rb-hooks-isolated',
        });

        expect(result?.rollbackCommit).toBeTruthy();
        expect(await readFile('app.txt')).toBe('base\n');
        expect(await readFile('gone.txt')).toBe('gone base\n');
        await expect(readFile('nested/new.txt')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(postCheckoutFlag)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(refTxFlag)).rejects.toMatchObject({ code: 'ENOENT' });

        await compensateCodexFileRestoreExecution(result, SESSION, {
          createRollbackId: () => 'rb-hooks-comp',
        });
        expect(await readFile('app.txt')).toBe('edited\n');
        await expect(fs.access(postCheckoutFlag)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(refTxFlag)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await fs.rm(probeDir, { recursive: true, force: true });
      }
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  );

  it('fails closed on unsafe driver config keys without modifying worktree files or chain', async () => {
    const { plan } = await seedTurnFixture();
    const tipBefore = await chainTip();
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-restore-failclosed-'));
    try {
      const pwnMarker = path.join(probeDir, 'failclosed.flag');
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
        '*.txt filter=evil=x\n',
        'utf8',
      );
      await gitExec(['config', 'filter.evil=x.process', pwnCmd], repoPath);

      await expect(
        executeCodexFileRestorePlan(plan, { createRollbackId: () => 'rb-failclosed' }),
      ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

      expect(await readFile('app.txt')).toBe('edited\n');
      expect(await readFile('nested/new.txt')).toBe('created\n');
      await expect(readFile('gone.txt')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile('keep.txt')).toBe('keep dirty\n');
      expect(await chainTip()).toBe(tipBefore);
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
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

  it('compensates and self-heals only mutated paths when an affected filtered asset was returned to baseline and restaged', async () => {
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-restore-comp-filter-'));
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

      await writeFile('.gitattributes', '*.dat filter=b64\n');
      await writeFile('secret.dat', 'baseline payload\n');
      await writeFile('doc.txt', 'doc baseline\n');
      await commitAll('seed filtered asset and doc');

      await writeFile('secret.dat', 'staged drift\n');
      await gitExec(['add', 'secret.dat'], repoPath);
      await writeFile('secret.dat', 'baseline payload\n');
      const baselineCommit = await shadowSavepoint('turn-start');
      expect(await gitStdout(['show', `${baselineCommit}:secret.dat`])).toBe('baseline payload\n');

      await writeFile('secret.dat', 'turn edit payload\n');
      await writeFile('doc.txt', 'doc pre-rewind edit\n');
      await writeFile('created.txt', 'created during turn\n');
      const afterEdit = await shadowSavepoint('after-edit', { baselineCommit });

      await writeFile('secret.dat', 'baseline payload\n');
      const past = new Date(Date.now() - 10_000);
      await fs.utimes(path.join(repoPath, 'secret.dat'), past, past);
      await gitExec(['add', 'secret.dat'], repoPath);
      const currentHead = await head();
      const plan = buildPlan([{ commit: afterEdit, baselineCommit }], currentHead);

      const onCompensationError = vi.fn();
      await expect(
        executeCodexFileRestorePlanWithThreadRollback(
          plan,
          SESSION,
          {
            commitThreadRollback: async (execution) => {
              expect(execution?.affectedPaths).toEqual(expect.arrayContaining(['secret.dat', 'doc.txt', 'created.txt']));
              expect(execution?.restoredFiles).toEqual(['doc.txt']);
              expect(execution?.deletedFiles).toEqual(['created.txt']);
              expect(await gitStdout(['show', `${execution!.preRollbackCommit}:secret.dat`])).toBe(
                `${Buffer.from('baseline payload\n').toString('base64')}\n`,
              );
              throw new Error('simulated thread rollback failure');
            },
            onCompensationError,
          },
          { createRollbackId: () => 'rb-comp-filtered-unchanged' },
        ),
      ).rejects.toThrow('simulated thread rollback failure');

      expect(onCompensationError).not.toHaveBeenCalled();
      expect(await readFile('doc.txt')).toBe('doc pre-rewind edit\n');
      expect(await readFile('created.txt')).toBe('created during turn\n');
      expect(await readFile('secret.dat')).toBe('baseline payload\n');

      let restoreAttempts = 0;
      await expect(
        executeCodexFileRestorePlan(plan, {
          createRollbackId: () => 'rb-selfheal-filtered-unchanged',
          gitExec: async (args, cwd, opts) => {
            if (args[0] === 'restore' && ++restoreAttempts === 1) {
              throw new Error('simulated mid-mutation restore failure');
            }
            return isolatedGitExec(args, cwd, opts);
          },
        }),
      ).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

      expect(restoreAttempts).toBe(2);
      expect(await readFile('doc.txt')).toBe('doc pre-rewind edit\n');
      expect(await readFile('created.txt')).toBe('created during turn\n');
      expect(await readFile('secret.dat')).toBe('baseline payload\n');
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);
});
