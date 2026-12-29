import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  promises as fs,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const warnings = vi.hoisted(() => [] as unknown[][]);

vi.mock('../logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../logger')>()),
  createLogger: () => ({
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => { warnings.push(args); },
    error: () => {},
  }),
}));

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

describe('executeCodexFileRestorePlan duplicate candidates, hard links and diagnostics', () => {
  const PARTIAL_MESSAGE = /^文件回退未完成，已删除 (\d+) 个文件，部分路径可能已更改。请检查工作区，按需从回退前快照 [0-9a-f]{40} 恢复。$/;
  const FIXED_TIME = new Date(1_700_000_000_000);
  const at = (gitPath: string) => path.join(repoPath, ...gitPath.split('/'));

  beforeEach(() => {
    warnings.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function planTurn(seed: () => Promise<unknown>, edit: () => Promise<unknown>) {
    await seed();
    await commitAll('seed');
    const baselineCommit = await shadowSavepoint('turn-start');
    await edit();
    const commit = await shadowSavepoint('after-edit', { baselineCommit });
    return buildPlan([{ commit, baselineCommit }], await head());
  }

  const linkedPair = () => planTurn(
    () => writeFile('app', 'base'),
    async () => {
      await writeFile('a.txt', 'same');
      await fs.utimes(at('a.txt'), FIXED_TIME, FIXED_TIME);
      await fs.link(at('a.txt'), at('b.txt'));
    },
  );

  const linkedToTracked = () => planTurn(
    () => writeFile('app', 'base'),
    async () => {
      await writeFile('app', 'edited');
      for (const name of ['l1', 'l2', 'l3']) await fs.link(at('app'), at(name));
    },
  );

  const diagnostic = (stage: string, errorCode: string) => [
    '[file-restore] stopped after changing files',
    { stage, errorCode },
  ];

  function spyOnRemovals(after: (name: string) => void = () => {}) {
    const removed: string[] = [];
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      await rm(target, options);
      const relative = String(target).split(`${path.basename(repoPath)}${path.sep}`)[1];
      if (!relative || relative.startsWith('.git')) return;
      removed.push(relative.split(path.sep).join('/'));
      after(path.basename(String(target)));
    });
    return removed;
  }

  async function expectFileReplacedByMany(children: string[]) {
    const plan = await planTurn(
      () => writeFile('swap', 'original'),
      async () => {
        await fs.rm(at('swap'));
        for (const child of children) await writeFile(`swap/${child}`, child);
      },
    );
    const removed = spyOnRemovals();
    const result = await executeCodexFileRestorePlan(plan);
    const expected = children.map((child) => `swap/${child}`).sort();
    expect([...removed].sort()).toEqual(expected);
    expect([...(result?.deletedFiles ?? [])].sort()).toEqual(expected);
    expect(result?.restoredFiles).toEqual(['swap']);
    expect(await readFile('swap')).toBe('original');
    expect(warnings).toEqual([]);
  }

  const manyChildren = () => Array.from({ length: 100 }, (_, i) => `子 目录/文件 ${i}.txt`);

  it('deletes each of 100 files once when they replaced one file, then restores it', async () => {
    await expectFileReplacedByMany(manyChildren());
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps names that differ only in case apart', async (context) => {
    await writeFile('case-probe', '');
    const insensitive = existsSync(at('CASE-PROBE'));
    await fs.rm(at('case-probe'));
    if (insensitive) context.skip();
    await expectFileReplacedByMany([...manyChildren(), 'Note.txt', 'note.txt']);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('removes three created hard links and restores the tracked file they pointed at', async () => {
    const plan = await linkedToTracked();
    const removed = spyOnRemovals();
    const result = await executeCodexFileRestorePlan(plan);
    expect(removed.sort()).toEqual(['l1', 'l2', 'l3']);
    expect(result?.restoredFiles).toEqual(['app']);
    expect(await readFile('app')).toBe('base');
    expect(warnings).toEqual([]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  const mutations: Array<[string, (file: string) => void]> = [
    ['rewrites content and puts the old mtime back', (file) => {
      writeFileSync(file, 'SAME');
      utimesSync(file, FIXED_TIME, FIXED_TIME);
    }],
    ['replaces the file', (file) => {
      writeFileSync(`${file}.next`, 'same');
      utimesSync(`${file}.next`, FIXED_TIME, FIXED_TIME);
      renameSync(`${file}.next`, file);
    }],
    ['adds another link', (file) => linkSync(file, `${file}.extra`)],
    ['changes permissions', (file) => chmodSync(file, 0o444)],
  ];
  if (process.platform !== 'win32') {
    mutations.push(['swaps in a symbolic link', (file) => {
      renameSync(file, `${file}.moved`);
      symlinkSync(`${file}.moved`, file);
    }]);
  }

  describe.each(['right after the removal', 'before the next removal'])('hard link partner changed %s', (moment) => {
    it.each(mutations)('stops when someone %s', async (_name, mutate) => {
      const plan = await linkedPair();
      let changed = false;
      const change = () => {
        if (changed) return;
        changed = true;
        mutate(at('b.txt'));
      };
      const removed = spyOnRemovals(moment === 'right after the removal' ? change : undefined);
      const result = executeCodexFileRestorePlan(plan, {
        beforeWrite() {
          if (moment === 'before the next removal' && !existsSync(at('a.txt'))) change();
        },
      });
      await expect(result).rejects.toThrow(PARTIAL_MESSAGE);
      expect(changed).toBe(true);
      expect(removed).toEqual(['a.txt']);
      expect(existsSync(at('b.txt'))).toBe(true);
      expect(warnings).toEqual([diagnostic('delete', 'SAFETY_CHECK_FAILED')]);
    }, REAL_GIT_TEST_TIMEOUT_MS);
  });

  it('records the restore stage when the restore check is blocked after deletions', async () => {
    const plan = await linkedToTracked();
    spyOnRemovals((name) => {
      if (name === 'l3') writeFileSync(at('app'), 'external');
    });
    await expect(executeCodexFileRestorePlan(plan)).rejects.toThrow(PARTIAL_MESSAGE);
    expect(await readFile('app')).toBe('external');
    expect(warnings).toEqual([diagnostic('restore', 'SAFETY_CHECK_FAILED')]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each([
    ['a known system code', () => ({ code: 'EIO', message: '/private/secret' }), 'EIO'],
    ['an account-like code', () => ({ code: 'ACCT_SECRET_123' }), 'UNKNOWN'],
    ['a code getter that throws', () => ({ get code(): string { throw new Error('getter'); } }), 'UNKNOWN'],
  ])('records one path-free diagnostic for %s and leaves the other file alone', async (_name, failure, errorCode) => {
    const plan = await planTurn(
      () => writeFile('app', 'base'),
      async () => { await writeFile('a.txt', 'first'); await writeFile('b.txt', 'second'); },
    );
    const result = executeCodexFileRestorePlan(plan, {
      beforeWrite() {
        if (!existsSync(at('a.txt'))) throw failure();
      },
    });
    await expect(result).rejects.toThrow(PARTIAL_MESSAGE);
    expect(await readFile('b.txt')).toBe('second');
    expect(warnings).toEqual([diagnostic('delete', errorCode)]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('reports a failing git restore as a restore stage git failure', async () => {
    const plan = await planTurn(
      () => writeFile('app', 'base'),
      async () => { await writeFile('app', 'edited'); },
    );
    const result = executeCodexFileRestorePlan(plan, {
      gitExec: (args, cwd) => gitExec(
        args[0] === 'restore' ? ['restore', '--source=missing-revision', '--worktree', 'app'] : args,
        cwd,
      ),
    });
    await expect(result).rejects.toThrow(PARTIAL_MESSAGE);
    expect(await readFile('app')).toBe('edited');
    expect(warnings).toEqual([diagnostic('restore', 'GIT_FAILED')]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('counts the removal before re-checking the partner, so a failing re-check is still reported', async () => {
    const plan = await linkedPair();
    spyOnRemovals(() => {
      vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'EIO' }));
    });
    await expect(executeCodexFileRestorePlan(plan)).rejects.toThrow(PARTIAL_MESSAGE);
    expect(existsSync(at('b.txt'))).toBe(true);
    expect(warnings).toEqual([diagnostic('delete', 'EIO')]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  type FileHandle = Awaited<ReturnType<typeof fs.open>>;
  type ReadArgs = [buffer: Buffer, offset: number, length: number, position: number | null];
  type Read = (...args: ReadArgs) => Promise<{ bytesRead: number; buffer: Buffer }>;

  function spyOnReads(intercept: (file: string, args: ReadArgs, read: Read) => ReturnType<Read>) {
    const open = fs.open.bind(fs);
    const totals = { read: 0, readFile: 0 };
    vi.spyOn(fs, 'open').mockImplementation(async (...openArgs) => {
      const handle = await open(...openArgs);
      const file = path.basename(String(openArgs[0]));
      if (file !== 'a.txt' && file !== 'b.txt') return handle;
      const read = handle.read.bind(handle) as unknown as Read;
      const readFile = handle.readFile.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation((async (...args: ReadArgs) => {
        const result = await intercept(file, args, read);
        totals.read += result.bytesRead;
        return result;
      }) as unknown as typeof handle.read);
      vi.spyOn(handle, 'readFile').mockImplementation((async () => {
        const bytes = await readFile();
        totals.readFile += bytes.length;
        return bytes;
      }) as typeof handle.readFile);
      return handle;
    });
    return totals;
  }

  it('reads nothing from a large file swapped onto the partner after a removal', async () => {
    const plan = await linkedPair();
    const totals = spyOnReads((_file, args, read) => read(...args));
    let atRemoval = { read: -1, readFile: -1 };
    spyOnRemovals((name) => {
      if (name !== 'a.txt') return;
      atRemoval = { ...totals };
      writeFileSync(at('next'), Buffer.alloc(11 * 1024 * 1024));
      renameSync(at('next'), at('b.txt'));
    });
    await expect(executeCodexFileRestorePlan(plan)).rejects.toThrow(PARTIAL_MESSAGE);
    expect(totals).toEqual(atRemoval);
    expect(atRemoval.read + atRemoval.readFile).toBe(4);
    expect((await fs.stat(at('b.txt'))).size).toBe(11 * 1024 * 1024);
    expect(warnings).toEqual([diagnostic('delete', 'SAFETY_CHECK_FAILED')]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each([
    ['before the removal', 'a.txt', 5, ['a.txt', 'b.txt'], '本次未修改任何文件', [] as unknown[]],
    ['after the removal', 'b.txt', 9, ['b.txt'], '已删除 1 个文件', [diagnostic('delete', 'SAFETY_CHECK_FAILED')]],
  ])('stops reading at one byte past the expected size when a file grows %s', async (
    _name, grown, expectedBytes, survivors, message, expectedWarnings,
  ) => {
    const plan = await linkedPair();
    let appended = false;
    const totals = spyOnReads(async (file, args, read) => {
      const result = await read(...args);
      if (file === grown && !appended) {
        appended = true;
        appendFileSync(at(grown), Buffer.alloc(1024 * 1024));
      }
      return result;
    });
    await expect(executeCodexFileRestorePlan(plan)).rejects.toThrow(message);
    expect(totals).toEqual({ read: expectedBytes, readFile: 0 });
    for (const name of ['a.txt', 'b.txt']) expect(existsSync(at(name))).toBe(survivors.includes(name));
    expect((await fs.stat(at(grown))).size).toBe(4 + 1024 * 1024);
    expect(warnings).toEqual(expectedWarnings);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('deletes nothing when a linked file is rewritten at the same size while being read', async () => {
    const plan = await linkedPair();
    let rewritten = false;
    spyOnReads(async (_file, args, read) => {
      const result = await read(...args);
      if (!rewritten) {
        rewritten = true;
        writeFileSync(at('a.txt'), 'SAME');
      }
      return result;
    });
    await expect(executeCodexFileRestorePlan(plan)).rejects.toThrow('本次未修改任何文件');
    expect(await readFile('a.txt')).toBe('SAME');
    expect(existsSync(at('b.txt'))).toBe(true);
    expect(warnings).toEqual([]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('deletes nothing when the read ends before the expected size', async () => {
    const plan = await linkedPair();
    spyOnReads(async (_file, args) => ({ bytesRead: 0, buffer: args[0] }));
    await expect(executeCodexFileRestorePlan(plan)).rejects.toThrow('本次未修改任何文件');
    expect(existsSync(at('a.txt'))).toBe(true);
    expect(existsSync(at('b.txt'))).toBe(true);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps reading after short reads', async () => {
    const plan = await linkedPair();
    const totals = spyOnReads((_file, args, read) => read(args[0], args[1], 1, args[3]));
    await expect(executeCodexFileRestorePlan(plan)).resolves.toMatchObject({ restoredFiles: [] });
    expect(totals).toEqual({ read: 8, readFile: 0 });
    expect(existsSync(at('b.txt'))).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('removes linked empty files', async () => {
    const plan = await planTurn(
      () => writeFile('app', 'base'),
      async () => {
        await writeFile('a.txt', '');
        await fs.link(at('a.txt'), at('b.txt'));
      },
    );
    const lengths: unknown[] = [];
    spyOnReads((_file, args, read) => {
      lengths.push(args[2]);
      return read(...args);
    });
    await expect(executeCodexFileRestorePlan(plan)).resolves.toMatchObject({ restoredFiles: [] });
    expect(lengths).toEqual([1, 1]);
    expect(existsSync(at('b.txt'))).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === 'win32')('does not read through a symbolic link swapped in before the read', async () => {
    const plan = await linkedPair();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      renameSync(at('a.txt'), at('moved'));
      symlinkSync(at('moved'), at('a.txt'));
      return open(...args);
    });
    await expect(executeCodexFileRestorePlan(plan)).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });
    expect(await readFile('moved')).toBe('same');
    expect(existsSync(at('b.txt'))).toBe(true);
    expect(warnings).toEqual([]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps the outward message when the diagnostic itself throws', async () => {
    const plan = await linkedPair();
    vi.spyOn(warnings, 'push').mockImplementation(() => { throw new Error('logger failed'); });
    const result = executeCodexFileRestorePlan(plan, {
      beforeWrite() {
        if (!existsSync(at('a.txt'))) throw new Error('stop');
      },
    });
    await expect(result).rejects.toThrow(PARTIAL_MESSAGE);
  }, REAL_GIT_TEST_TIMEOUT_MS);
});
