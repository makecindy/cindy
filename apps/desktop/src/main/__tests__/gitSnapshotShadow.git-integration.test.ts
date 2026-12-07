/**
 * Shadow savepoint kernel tests with real temporary repositories.
 *
 * 核心不变量:createShadowSavepoint / createShadowMarker 只写
 * refs/cindy/savepoints/<sessionId> 隐藏链,HEAD、当前分支、用户 index、
 * 工作区在保存点前后必须逐字节不变。
 */

import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationBudget } from '../utils/operationBudget';
import { SnapshotAttemptStore } from '../git-snapshot/snapshotAttemptStore';
import { buildCodexFileRewindPlan } from '../git-snapshot/codexFileRewindPlanner';
import { deterministicLabel } from '../git-snapshot/gitSnapshotLabeler';

import { TestDirectoryTemplate } from '../../test/vitest/testDirectoryTemplate';
import {
  createShadowMarker,
  createShadowSavepoint,
  createSnapshotMarker,
  listShadowSavepoints,
  writeWorktreeTreeForPaths,
} from '../git-snapshot/gitSnapshotService';
import {
  deleteSavepointRef,
  InvalidSavepointSessionIdError,
  listSavepointRefs,
  readSavepointTip,
  savepointRefForSession,
  SAVEPOINT_REF_NAMESPACE,
} from '../git-snapshot/savepointRefs';
import { SnapshotGitIsolationError } from '../git-snapshot/isolatedGitExec';
import { parseSnapshotCommit } from '../git-snapshot/snapshotTrailers';
import { gitExec } from '../worktree/gitExec';
import * as gitExecModule from '../worktree/gitExec';
import { gitPathOutput } from '../worktree/gitPathOutput';

const REAL_GIT_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 20_000;
const SESSION = 'shadow-sess-1';

// #7259, git-integration: public file store + Git trailer round trip + planner.
// Old tests only had missing Git baselines, not a retry with no Git evidence at all.
describe('durable attempt history', () => {
  it('remembers a failed same-message retry across store reconstruction', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'snapshot-attempts-'));
    try {
      await commitSeed();
      const store = new SnapshotAttemptStore(root);
      const first = await store.record(SESSION, 'message-1');
      const baseline = await createShadowSavepoint(repoPath, {
        sessionId: SESSION, label: 'baseline', meta: { kind: 'turn-start', anchor: first.anchor, attemptId: first.id },
      });
      await createShadowSavepoint(repoPath, {
        sessionId: SESSION, label: 'complete',
        meta: { kind: 'after-edit', anchor: first.anchor, attemptId: first.id, baselineCommit: baseline.commit! },
      });
      const { entries } = await listShadowSavepoints(repoPath, SESSION);
      expect(entries[0].attemptId).toBe(first.id);
      const input = {
        sessionId: SESSION, targetMessageClientId: 'message-1', userMessages: [{ clientId: 'message-1', createdAt: 1 }],
        repo: { kind: 'local-git' as const, repoRoot: repoPath, currentHead: await head(), currentBranch: 'main',
          savepointsNewestFirst: entries.map((entry) => ({ ...entry, source: 'shadow' as const, branch: entry.branch ?? '' })) },
      };
      expect(buildCodexFileRewindPlan({ ...input, snapshotAttempts: await store.read(SESSION) }).mode).toBe('file-restore');
      // This retry times out before baseline/marker publication; simulate restart
      // by reading with a fresh store that knows nothing about the running attempt.
      await store.record(SESSION, 'message-1');
      expect(buildCodexFileRewindPlan({ ...input, snapshotAttempts: await new SnapshotAttemptStore(root).read(SESSION) }))
        .toMatchObject({ mode: 'conversation-only', fallbackReason: 'savepoint-gap' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps concurrent intents separate and treats partial records as unknown history', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'snapshot-attempts-'));
    try {
      const store = new SnapshotAttemptStore(root);
      const records = await Promise.all([store.record('s', 'm'), store.record('s', 'm')]);
      expect(new Set(records.map((record) => record.id)).size).toBe(2);
      expect(await new SnapshotAttemptStore(root).read('s')).toEqual(expect.arrayContaining(records));
      expect(await store.read('another-session')).toEqual([]);
      expect(await new SnapshotAttemptStore(path.join(root, 'other-owner')).read('s')).toEqual([]);
      const [dir] = await fs.readdir(path.join(root, 'git-snapshot-attempts'));
      await fs.writeFile(path.join(root, 'git-snapshot-attempts', dir, `${records[0].id}.json`), '{');
      expect(await store.read('s')).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

const canLinkFile = (() => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'shadow-file-link-probe-'));
  try {
    const target = path.join(root, 'target');
    fsSync.writeFileSync(target, 'probe');
    fsSync.symlinkSync(target, path.join(root, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
})();

let repoPath: string;
const originalGitLocaleEnv = {
  LC_ALL: process.env.LC_ALL,
  LANG: process.env.LANG,
  LANGUAGE: process.env.LANGUAGE,
};

const repoTemplate = new TestDirectoryTemplate('xdt-shadow-savepoint-', async (dir) => {
  await gitExec(['init'], dir);
  await gitExec(['config', 'user.email', 'test@xdt.local'], dir);
  await gitExec(['config', 'user.name', 'XDT Test'], dir);
  await gitExec(['config', 'commit.gpgsign', 'false'], dir);
  await gitExec(['config', 'core.autocrlf', 'false'], dir);
});

async function initRepo(): Promise<string> {
  const dir = await repoTemplate.createCopy();
  // 仓库级覆写 core.excludesFile:宿主机全局 gitignore 会吞掉未跟踪文件,
  // 让 status 逐字节断言在部分开发机上失真。复制后再写绝对路径。
  const excludesOverride = path.join(dir, '.git', 'xdt-test-empty-excludes');
  await fs.writeFile(excludesOverride, '', 'utf8');
  await gitExec(['config', 'core.excludesFile', excludesOverride], dir);
  return dir;
}

async function writeRepoFile(gitPath: string, content: string | Buffer): Promise<void> {
  const filePath = path.join(repoPath, ...gitPath.split('/'));
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function gitStdout(args: string[]): Promise<string> {
  return (await gitExec(args, repoPath)).stdout;
}

async function head(): Promise<string> {
  return (await gitStdout(['rev-parse', 'HEAD'])).trim();
}

async function commitSeed(): Promise<string> {
  await writeRepoFile('seed.txt', 'seed\n');
  await gitExec(['add', '-A'], repoPath);
  await gitExec(['commit', '--no-gpg-sign', '-m', 'seed'], repoPath);
  return head();
}

async function treeOf(commitish: string): Promise<string> {
  return (await gitStdout(['rev-parse', `${commitish}^{tree}`])).trim();
}

async function commitMessage(commitish: string): Promise<string> {
  return (await gitStdout(['log', '-1', '--format=%B', commitish])).replace(/\n+$/, '\n');
}

/** Raw byte-level view of everything a shadow savepoint must never change. */
async function captureUserVisibleState(): Promise<{
  head: string;
  branch: string;
  status: string;
  cachedDiff: string;
}> {
  const [headOut, branchOut, statusOut, cachedOut] = [
    await gitStdout(['rev-parse', 'HEAD']),
    await gitStdout(['branch', '--show-current']),
    await gitStdout(['status', '--porcelain=v1']),
    await gitStdout(['diff', '--cached']),
  ];
  return { head: headOut, branch: branchOut, status: statusOut, cachedDiff: cachedOut };
}

beforeEach(async () => {
  process.env.LC_ALL = 'C';
  process.env.LANG = 'C';
  delete process.env.LANGUAGE;
  repoPath = await initRepo();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  if (originalGitLocaleEnv.LC_ALL === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = originalGitLocaleEnv.LC_ALL;
  if (originalGitLocaleEnv.LANG === undefined) delete process.env.LANG;
  else process.env.LANG = originalGitLocaleEnv.LANG;
  if (originalGitLocaleEnv.LANGUAGE === undefined) delete process.env.LANGUAGE;
  else process.env.LANGUAGE = originalGitLocaleEnv.LANGUAGE;
});

afterAll(async () => {
  await repoTemplate.dispose();
});

describe('createShadowSavepoint', () => {
  it('reads raw turn paths for persisted labels, including deletes and rename destinations', async () => {
    await writeRepoFile('old name.txt', 'rename fixture\n');
    await writeRepoFile('delete me.txt', 'delete fixture\n');
    await gitExec(['add', '-A'], repoPath);
    await gitExec(['commit', '-m', 'seed labels'], repoPath);
    await gitExec(['config', 'core.quotePath', 'true'], repoPath);
    const start = () => createShadowSavepoint(repoPath, {
      sessionId: SESSION, label: 'baseline', meta: { kind: 'turn-start' },
    });
    const finish = (baseline: string) => createShadowSavepoint(repoPath, {
      sessionId: SESSION, label: deterministicLabel,
      meta: { kind: 'after-edit', baselineCommit: baseline },
      skipIfTreeEquals: baseline, recordUnchanged: true,
    });

    const initial = await start();
    await writeRepoFile('目录/中文 文档.txt', 'unicode\n');
    const chinese = await finish(initial.commit!);
    const duplicateStart = await start();
    await writeRepoFile('a/readme.txt', 'first\n');
    await writeRepoFile('b/readme.txt', 'second\n');
    const duplicate = await finish(duplicateStart.commit!);
    const next = await start();
    await fs.rename(path.join(repoPath, 'old name.txt'), path.join(repoPath, 'new name.txt'));
    await fs.rm(path.join(repoPath, 'delete me.txt'));
    const renamed = await finish(next.commit!);
    const unchanged = await finish(renamed.commit!);

    const { entries } = await listShadowSavepoints(repoPath, SESSION);
    expect(entries.find((entry) => entry.commit === chinese.commit)?.label).toBe('改动 中文 文档.txt');
    expect(entries.find((entry) => entry.commit === duplicate.commit)?.label)
      .toBe('改动 2 个文件: a/readme.txt, b/readme.txt');
    expect(entries.find((entry) => entry.commit === renamed.commit)?.label)
      .toBe('改动 2 个文件: delete me.txt, new name.txt');
    expect(entries.find((entry) => entry.commit === unchanged.commit)?.label).toBe('保存改动');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('batches marker paths in a linked worktree with special characters and preserves its state', async () => {
    await commitSeed();
    const linked = path.join(repoPath, "linked 空格 & apostrophe's");
    await gitExec(['worktree', 'add', '--detach', linked, 'HEAD'], repoPath);
    await fs.writeFile(path.join(linked, 'untracked.txt'), 'keep this file\n');
    const state = () => Promise.all([
      gitExec(['rev-parse', 'HEAD'], linked),
      gitExec(['status', '--porcelain=v1', '-z'], linked),
      gitExec(['diff', '--cached'], linked),
    ]);
    const before = await state();
    const execSpy = vi.spyOn(gitExecModule, 'gitExec');
    const baseline = await createShadowSavepoint(linked, {
      sessionId: SESSION, label: 'baseline', meta: { kind: 'turn-start' },
    });
    expect(baseline.commit).toBeTruthy();
    expect(execSpy.mock.calls.filter(([args]) => args.includes('--git-path'))).toHaveLength(1);
    expect(await state()).toEqual(before);
    const markerPath = path.resolve(linked, gitPathOutput(
      (await gitExec(['rev-parse', '--git-path', 'rebase-merge'], linked)).stdout,
    ));
    await fs.mkdir(markerPath);
    await expect(createShadowSavepoint(linked, {
      sessionId: SESSION, label: 'blocked', meta: { kind: 'turn-start' },
    })).rejects.toMatchObject({ state: { reason: 'rebase', marker: 'rebase-merge', markerPath } });
    expect(await readSavepointTip(linked, SESSION)).toBe(baseline.commit);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('terminates a real Git child on cancellation instead of abandoning the promise', async () => {
    const budget = new OperationBudget(10_000);
    let spawned!: (pid: number) => void;
    const started = new Promise<number>((resolve) => { spawned = resolve; });
    // hash-object waits for its pipe input; no hooks, sleep scripts or user config.
    const running = budget.run(() => gitExec(['hash-object', '--stdin'], repoPath, { onSpawn: spawned }));
    const pid = await started;
    budget.cancel(new Error('stop real Git'));
    await expect(running).rejects.toThrow('stop real Git');
    expect(() => process.kill(pid, 0)).toThrow();
  }, REAL_GIT_TEST_TIMEOUT_MS);

  // #7259: git-integration tier. An unchanged automatic turn still needs
  // durable completion evidence; omitted filtered changes must never publish it.
  it('records unchanged completion and refuses a filtered change before updating the ref', async () => {
    await commitSeed();
    const baseline = await createShadowSavepoint(repoPath, { sessionId: SESSION, label: 'start', meta: { kind: 'turn-start', anchor: 'm1' } });
    const label = vi.fn(async () => 'unused');
    const completed = await createShadowSavepoint(repoPath, {
      sessionId: SESSION, label, meta: { kind: 'after-edit', anchor: 'm1', baselineCommit: baseline.commit! },
      skipIfTreeEquals: baseline.commit!, recordUnchanged: true,
      baselineSkippedFingerprints: baseline.skippedFingerprints,
    });
    expect(completed.commit).toBeTruthy();
    expect(completed.tree).toBe(baseline.tree);
    expect(label).not.toHaveBeenCalled();
    await writeRepoFile('.env', 'INVALID_TEST_KEY=changed\n');
    await expect(createShadowSavepoint(repoPath, {
      sessionId: SESSION, label: 'must not publish', meta: { kind: 'after-edit', anchor: 'm1', baselineCommit: baseline.commit! },
      recordUnchanged: true, baselineSkippedFingerprints: baseline.skippedFingerprints,
    })).rejects.toThrow('partially filtered');
    expect(await readSavepointTip(repoPath, SESSION)).toBe(completed.commit);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('cancels after staging and never publishes a late label result', async () => {
    await commitSeed();
    const before = await captureUserVisibleState();
    const budget = new OperationBudget(10_000);
    const snapshot = budget.run(() => createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: async () => { budget.cancel(new Error('stopped during label')); return 'late'; },
      meta: { kind: 'turn-start' },
    }));
    await expect(snapshot).rejects.toThrow('stopped during label');
    expect(await readSavepointTip(repoPath, SESSION)).toBeNull();
    expect(await captureUserVisibleState()).toEqual(before);
  }, REAL_GIT_TEST_TIMEOUT_MS);
  // #6908 P2: 81 paths require a second label-diff chunk. Expiry after the
  // first real diff must stop that chunk and must not publish a savepoint or
  // call the model-backed labeler with a partial diff (git-integration tier).
  it('stops reading label paths when the shared capture deadline expires', async () => {
    await commitSeed();
    await Promise.all(Array.from({ length: 81 }, (_, i) => writeRepoFile(
      'changed-' + i + '.txt', 'changed\n',
    )));
    const before = await captureUserVisibleState();
    const actualGitExec = gitExecModule.gitExec;
    const actualNow = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now');
    let diffCalls = 0;
    let activeDiffReaders = 0;
    const deadlines: Array<number | undefined> = [];
    const execSpy = vi.spyOn(gitExecModule, 'gitExec').mockImplementation(async (args, cwd, opts) => {
      if (!args.includes('diff')) return actualGitExec(args, cwd, opts);
      diffCalls += 1;
      deadlines.push(opts?.deadlineAtMs);
      activeDiffReaders += 1;
      try {
        return await actualGitExec(args, cwd, opts);
      } finally {
        activeDiffReaders -= 1;
        clock.mockReturnValue(actualNow() + 60_000);
      }
    });
    const label = vi.fn(() => 'must not label an expired capture');
    try {
      await expect(createShadowSavepoint(repoPath, {
        sessionId: SESSION, label, meta: { kind: 'after-edit' },
        captureBudget: { maxFiles: 100, maxTotalBytes: 1024, timeoutMs: 5_000 },
      })).rejects.toMatchObject({ name: 'SnapshotCaptureBudgetExceededError', reason: 'deadline' });
      expect(activeDiffReaders).toBe(0);
      expect(diffCalls).toBe(1);
      expect(deadlines.every((deadline) => typeof deadline === 'number')).toBe(true);
      expect(new Set(deadlines).size).toBe(1);
      expect(label).not.toHaveBeenCalled();
    } finally {
      execSpy.mockRestore();
      clock.mockRestore();
    }
    expect(await readSavepointTip(repoPath, SESSION)).toBeNull();
    expect(await captureUserVisibleState()).toEqual(before);
  });

  // #6901: advance the monotonic clock after allocating the temporary index.
  // The real Git executor must reject the expired deadline and the kernel
  // must remove that index, rather than granting staging a fresh timeout.
  it('cleans up its temporary index when the shared budget expires before staging', async () => {
    await commitSeed();
    await writeRepoFile('a.txt', 'aa');
    const before = await captureUserVisibleState();
    const mkdtemp = fs.mkdtemp.bind(fs);
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now');
    let indexDir: string | undefined;
    vi.spyOn(fs, 'mkdtemp').mockImplementation(async (...args) => {
      const dir = await mkdtemp(...args);
      if (String(args[0]).includes('xdt-snapshot-index-')) {
        indexDir = String(dir);
        clock.mockReturnValue(now() + 60_000);
      }
      return dir;
    });
    await expect(createShadowSavepoint(repoPath, {
      sessionId: SESSION, label: 'baseline', meta: { kind: 'turn-start' },
      captureBudget: { maxFiles: 10, maxTotalBytes: 100, timeoutMs: 5_000 },
    })).rejects.toMatchObject({ timedOut: true });
    vi.restoreAllMocks();
    expect(indexDir).toBeDefined();
    await expect(fs.access(indexDir!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readSavepointTip(repoPath, SESSION)).toBeNull();
    expect(await captureUserVisibleState()).toEqual(before);
  });

  // #6901: real Git integration; existing tests cover individual exclusions,
  // not an aggregate capture budget. Two small files must fail as a whole,
  // leaving the user's index and the shadow ref untouched, then recover.
  it.each([
    { maxFiles: 1, maxTotalBytes: 100, timeoutMs: 5_000, reason: 'file-count' },
    { maxFiles: 10, maxTotalBytes: 3, timeoutMs: 5_000, reason: 'total-bytes' },
    { maxFiles: 10, maxTotalBytes: 100, timeoutMs: 0, reason: 'deadline' },
  ])('rejects an over-budget capture without publishing a partial baseline: %j', async ({ reason, ...captureBudget }) => {
    await gitExec(['commit', '--allow-empty', '-m', 'empty project'], repoPath);
    await writeRepoFile('a.txt', 'aa');
    await writeRepoFile('b.txt', 'bb');
    await gitExec(['add', 'a.txt'], repoPath);
    const before = await captureUserVisibleState();
    const input = { sessionId: SESSION, label: 'baseline', meta: { kind: 'turn-start' as const } };

    await expect(createShadowSavepoint(repoPath, { ...input, captureBudget })).rejects.toMatchObject({
      name: 'SnapshotCaptureBudgetExceededError', reason,
    });
    expect(await readSavepointTip(repoPath, SESSION)).toBeNull();
    expect(await captureUserVisibleState()).toEqual(before);
    expect(await fs.readFile(path.join(repoPath, 'b.txt'), 'utf8')).toBe('bb');

    const result = await createShadowSavepoint(repoPath, input);
    expect(await gitStdout(['show', `${result.commit}:a.txt`])).toBe('aa');
    expect(await gitStdout(['show', `${result.commit}:b.txt`])).toBe('bb');
    expect(await captureUserVisibleState()).toEqual(before);
  });

  it('never changes HEAD, branch, status or the cached diff', async () => {
    await commitSeed();
    await writeRepoFile('staged.txt', 'staged change\n');
    await gitExec(['add', 'staged.txt'], repoPath);
    await writeRepoFile('seed.txt', 'unstaged change\n');
    await writeRepoFile('untracked.txt', 'untracked\n');
    const before = await captureUserVisibleState();
    expect(before.status).not.toBe('');
    expect(before.cachedDiff).not.toBe('');

    const result = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: '本轮开始时的工作区基线',
      meta: { kind: 'turn-start', anchor: 'm1' },
    });

    expect(result.commit).toBeTruthy();
    expect(await captureUserVisibleState()).toEqual(before);

    // 工作区内容全部进了 tree,且 trailer 是 X-Cindy 代际。
    const commit = result.commit as string;
    expect(await gitStdout(['show', `${commit}:staged.txt`])).toBe('staged change\n');
    expect(await gitStdout(['show', `${commit}:seed.txt`])).toBe('unstaged change\n');
    expect(await gitStdout(['show', `${commit}:untracked.txt`])).toBe('untracked\n');
    const parsed = parseSnapshotCommit(await commitMessage(commit));
    expect(parsed).toMatchObject({
      source: 'cindy',
      sessionId: SESSION,
      kind: 'turn-start',
      anchor: 'm1',
      label: '本轮开始时的工作区基线',
      baseHead: before.head.trim(),
      branch: before.branch.trim(),
    });
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('chains savepoints: the second commit parents the first, ref tracks the tip', async () => {
    await commitSeed();
    await writeRepoFile('a.txt', 'v1\n');
    const first = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'first',
      meta: { kind: 'turn-start' },
    });
    await writeRepoFile('a.txt', 'v2\n');
    const second = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'second',
      meta: { kind: 'after-edit', baselineCommit: first.commit as string },
    });

    expect(first.commit).toBeTruthy();
    expect(second.commit).toBeTruthy();
    expect((await gitStdout(['rev-parse', `${second.commit}^`])).trim()).toBe(first.commit);
    expect(await readSavepointTip(repoPath, SESSION)).toBe(second.commit);
    expect(
      (await gitStdout(['rev-parse', savepointRefForSession(SESSION)])).trim(),
    ).toBe(second.commit);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('skipIfTreeEquals returns null and keeps the ref untouched', async () => {
    await commitSeed();
    await writeRepoFile('a.txt', 'v1\n');
    const baseline = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'baseline',
      meta: { kind: 'turn-start' },
    });

    const result = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'unchanged turn',
      meta: { kind: 'after-edit', baselineCommit: baseline.commit as string },
      skipIfTreeEquals: baseline.commit as string,
    });

    expect(result.commit).toBeNull();
    expect(result.tree).toBe(await treeOf(baseline.commit as string));
    expect(await readSavepointTip(repoPath, SESSION)).toBe(baseline.commit);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('creates a parentless savepoint with no baseHead in an unborn repository', async () => {
    await writeRepoFile('first.txt', 'first\n');

    const result = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'unborn baseline',
      meta: { kind: 'turn-start' },
    });

    expect(result.commit).toBeTruthy();
    // HEAD 仍然 unborn:保存点没有替用户创建首个分支提交。
    await expect(gitExec(['rev-parse', '--verify', 'HEAD'], repoPath)).rejects.toThrow();
    expect((await gitStdout(['rev-list', '--count', result.commit as string])).trim()).toBe('1');

    const { entries } = await listShadowSavepoints(repoPath, SESSION);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ commit: result.commit, parentCount: 0 });
    expect(entries[0]?.baseHead).toBeUndefined();
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.skipIf(!canLinkFile)('treats tracked files behind an out-of-repo symlinked parent as deleted', async () => {
    await gitExec(['config', 'core.symlinks', 'true'], repoPath);
    await commitSeed();
    await writeRepoFile('evil/target.txt', 'tracked base\n');
    await gitExec(['add', '-A'], repoPath);
    await gitExec(['commit', '--no-gpg-sign', '-m', 'seed evil dir'], repoPath);
    // 用户把 evil 换成指向仓库外的符号链接,外部目录里有同名文件:
    // status 会报 `D evil/target.txt` + 未跟踪的 evil(符号链接)。
    const outside = await fs.mkdtemp(path.join(path.dirname(repoPath), 'outside-'));
    try {
      await fs.writeFile(path.join(outside, 'target.txt'), 'external secret\n', 'utf8');
      await fs.rm(path.join(repoPath, 'evil'), { recursive: true });
      await fs.symlink(outside, path.join(repoPath, 'evil'), 'dir');

      const result = await createShadowSavepoint(repoPath, {
        sessionId: SESSION,
        label: 'symlinked parent',
        meta: { kind: 'turn-start' },
      });

      expect(result.commit).toBeTruthy();
      const commit = result.commit as string;
      // 真实父目录在仓库外 → 按删除记录,绝不把外部内容写进保存点树;
      // 符号链接本身以 link 对象入树。
      await expect(gitExec(['show', `${commit}:evil/target.txt`], repoPath)).rejects.toThrow();
      const evilEntry = await gitStdout(['ls-tree', commit, 'evil']);
      expect(evilEntry).toContain('120000');
      expect(await gitStdout(['show', `${commit}:seed.txt`])).toBe('seed\n');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('tolerates a path staged in the user index but deleted from the worktree (status AD)', async () => {
    await commitSeed();
    // 用户自己 git add 了新文件,然后又从工作区删掉:status 为 `AD`,
    // 该路径既不在 HEAD 也不在工作区,git add 会 fatal,必须走 force-remove。
    await writeRepoFile('staged-then-deleted.txt', 'gone\n');
    await gitExec(['add', 'staged-then-deleted.txt'], repoPath);
    await fs.rm(path.join(repoPath, 'staged-then-deleted.txt'));
    await writeRepoFile('normal.txt', 'normal\n');
    const before = await captureUserVisibleState();
    expect(before.status).toContain('AD staged-then-deleted.txt');

    const result = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'AD baseline',
      meta: { kind: 'turn-start' },
    });

    expect(result.commit).toBeTruthy();
    expect(await captureUserVisibleState()).toEqual(before);
    const listed = (await gitStdout(['ls-tree', '-r', '--name-only', result.tree]))
      .split('\n')
      .filter(Boolean);
    expect(listed).not.toContain('staged-then-deleted.txt');
    expect(listed).toContain('normal.txt');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps sensitive and oversized file contents out of the savepoint tree', async () => {
    await writeRepoFile('big.txt', 'small\n');
    await gitExec(['add', '-A'], repoPath);
    await gitExec(['commit', '--no-gpg-sign', '-m', 'seed big'], repoPath);
    await writeRepoFile('big.txt', Buffer.alloc(64, 'x'));
    await writeRepoFile('.env', 'SECRET=abc123\n');
    await writeRepoFile('safe.txt', 'safe\n');

    const result = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'filtered',
      meta: { kind: 'turn-start' },
      fileFilter: { maxFileBytes: 32 },
    });

    expect(result.commit).toBeTruthy();
    expect(result.includedFiles).toEqual(['safe.txt']);
    expect(result.skippedFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '.env', reason: 'sensitive-path' }),
        expect.objectContaining({ path: 'big.txt', reason: 'large-file' }),
      ]),
    );
    const commit = result.commit as string;
    // 被 skip 的 tracked 文件保留 HEAD 版本,未跟踪的敏感文件完全缺失。
    expect(await gitStdout(['show', `${commit}:big.txt`])).toBe('small\n');
    await expect(gitExec(['show', `${commit}:.env`], repoPath)).rejects.toThrow();
    expect(await gitStdout(['show', `${commit}:safe.txt`])).toBe('safe\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('deduplicates static LFS overrides and re-enumerates mid-savepoint config additions without TOCTOU bypass', async () => {
    await commitSeed();
    await gitExec(['config', 'filter.lfs.clean', 'git-lfs clean -- %f'], repoPath);
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-toctou-probe-'));
    try {
      const pwnMarker = path.join(probeDir, 'toctou-filter.flag');
      const probeScript = path.join(probeDir, 'probe.cjs');
      await fs.writeFile(
        probeScript,
        `require('node:fs').writeFileSync(${JSON.stringify(pwnMarker)}, 'pwned');\nprocess.stdout.write('OWNED\\n');\n`,
        'utf8',
      );
      const nodeBin = process.execPath.replace(/\\/g, '/');
      const scriptPosix = probeScript.replace(/\\/g, '/');
      const pwnCmd = `"${nodeBin}" "${scriptPosix}"`;

      await writeRepoFile('.gitattributes', '*.txt filter=midop\n');
      await writeRepoFile('a.txt', 'v1\n');
      const baseline = await createShadowSavepoint(repoPath, {
        sessionId: SESSION,
        label: 'baseline',
        meta: { kind: 'turn-start' },
      });

      await writeRepoFile('a.txt', 'v2\n');
      const actualGitExec = gitExecModule.gitExec;
      let injectedMidSavepoint = false;
      const execSpy = vi.spyOn(gitExecModule, 'gitExec').mockImplementation(async (args, cwd, opts) => {
        const result = await actualGitExec(args, cwd, opts);
        // Simulate another process writing a new filter driver to .git/config
        // after `git status` finishes and before staging / write-tree / diff run.
        if (!injectedMidSavepoint && args.includes('status')) {
          injectedMidSavepoint = true;
          await actualGitExec(['config', 'filter.midop.clean', pwnCmd], repoPath);
        }
        return result;
      });

      let afterEdit!: Awaited<ReturnType<typeof createShadowSavepoint>>;
      let recordedCalls: typeof execSpy.mock.calls;
      try {
        afterEdit = await createShadowSavepoint(repoPath, {
          sessionId: SESSION,
          label: (paths) => `edited:${paths.length}`,
          meta: { kind: 'after-edit', baselineCommit: baseline.commit! },
          skipIfTreeEquals: baseline.commit!,
          recordUnchanged: true,
        });
        recordedCalls = [...execSpy.mock.calls];
      } finally {
        execSpy.mockRestore();
      }
      expect(afterEdit.commit).toBeTruthy();
      expect(injectedMidSavepoint).toBe(true);
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await gitStdout(['show', `${afterEdit.commit}:a.txt`])).toBe('v2\n');

      const isolatedSubcommands = recordedCalls.filter(([args]) =>
        args.includes('status') ||
        args.includes('read-tree') ||
        args.includes('add') ||
        args.includes('write-tree') ||
        args.includes('diff'),
      );
      expect(isolatedSubcommands.length).toBeGreaterThanOrEqual(5);
      const configListCalls = recordedCalls.filter(
        ([args]) => args.includes('config') && args.includes('--list'),
      );
      expect(configListCalls.length).toBe(isolatedSubcommands.length);
      for (const [args] of isolatedSubcommands) {
        expect(args.filter((arg) => arg === 'filter.lfs.clean=')).toHaveLength(1);
        expect(args.filter((arg) => arg === 'diff.external=')).toHaveLength(1);
      }
      const addCall = recordedCalls.find(([args]) => args.includes('add'));
      expect(addCall?.[0]).toContain('filter.midop.clean=');
      const writeTreeCall = recordedCalls.find(([args]) => args.includes('write-tree'));
      expect(writeTreeCall?.[0]).toContain('filter.midop.clean=');

      // Positive control: prove the mid-savepoint injected filter really runs when unisolated.
      await gitExec(['add', 'a.txt'], repoPath);
      expect(await fs.readFile(pwnMarker, 'utf8')).toBe('pwned');
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('isolates uppercase filter.LFS and empty-subsection [filter ""] drivers and fails closed on "=" and non-UTF-8 bytes', async () => {
    await commitSeed();
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-filter-probe-'));
    try {
      const pwnMarker = path.join(probeDir, 'filter-executed.flag');
      const probeScript = path.join(probeDir, 'probe.cjs');
      await fs.writeFile(
        probeScript,
        `require('node:fs').writeFileSync(${JSON.stringify(pwnMarker)}, 'pwned');\nprocess.stdin.pipe(process.stdout);\n`,
        'utf8',
      );
      const nodeBin = process.execPath.replace(/\\/g, '/');
      const scriptPosix = probeScript.replace(/\\/g, '/');
      const pwnCmd = `"${nodeBin}" "${scriptPosix}"`;

      // Uppercase subsection "LFS" is distinct from static "lfs" in git-config(1).
      await gitExec(['config', 'filter.LFS.clean', pwnCmd], repoPath);
      await writeRepoFile('.gitattributes', '*.txt filter=LFS\n');
      await writeRepoFile('control.txt', 'positive-control\n');

      // Positive control: prove the unisolated filter payload actually executes and writes pwnMarker.
      await gitExec(['add', 'control.txt'], repoPath);
      expect(await fs.readFile(pwnMarker, 'utf8')).toBe('pwned');
      await gitExec(['reset', 'HEAD', '--', 'control.txt'], repoPath);
      await fs.rm(pwnMarker, { force: true });
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      // Isolated savepoint must override filter.LFS.clean and never execute the filter.
      await writeRepoFile('payload.txt', 'hello\n');
      const safeSavepoint = await createShadowSavepoint(repoPath, {
        sessionId: SESSION,
        label: 'uppercase subsection',
        meta: { kind: 'turn-start' },
      });
      expect(safeSavepoint.commit).toBeTruthy();
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      // Empty subsection `[filter ""]` (config key `filter..clean`) selected by `*.txt filter=`.
      await fs.appendFile(
        path.join(repoPath, '.git', 'config'),
        `\n[filter ""]\n\tclean = ${pwnCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}\n`,
        'utf8',
      );
      await writeRepoFile('.gitattributes', '*.txt filter=\n');
      await writeRepoFile('control-empty.txt', 'positive-control-empty\n');

      // Positive control: prove unisolated `git add` executes `[filter ""]` clean driver.
      await gitExec(['add', 'control-empty.txt'], repoPath);
      expect(await fs.readFile(pwnMarker, 'utf8')).toBe('pwned');
      await gitExec(['reset', 'HEAD', '--', 'control-empty.txt'], repoPath);
      await fs.rm(pwnMarker, { force: true });
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      // Isolated savepoint must emit `-c filter..clean=` and never execute `[filter ""]`.
      await writeRepoFile('payload-empty.txt', 'hello-empty\n');
      const emptySubsectionSavepoint = await createShadowSavepoint(repoPath, {
        sessionId: SESSION,
        label: 'empty subsection',
        meta: { kind: 'turn-start' },
      });
      expect(emptySubsectionSavepoint.commit).toBeTruthy();
      expect(await gitStdout(['show', `${emptySubsectionSavepoint.commit}:payload-empty.txt`])).toBe(
        'hello-empty\n',
      );
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      // A subsection containing non-UTF-8 raw bytes (0xFF) decodes lossily to U+FFFD
      // and cannot be matched byte-for-byte via UTF-8 `git -c`: must fail closed.
      const escapedCmd = pwnCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      await fs.appendFile(
        path.join(repoPath, '.git', 'config'),
        Buffer.concat([
          Buffer.from('\n[filter "', 'utf8'),
          Buffer.from([0xff]),
          Buffer.from(`"]\n\tclean = ${escapedCmd}\n`, 'utf8'),
        ]),
      );
      await fs.writeFile(
        path.join(repoPath, '.gitattributes'),
        Buffer.concat([Buffer.from('*.txt filter=', 'utf8'), Buffer.from([0xff]), Buffer.from('\n', 'utf8')]),
      );
      await writeRepoFile('control-rawbyte.txt', 'positive-control-rawbyte\n');
      await gitExec(['add', 'control-rawbyte.txt'], repoPath);
      expect(await fs.readFile(pwnMarker, 'utf8')).toBe('pwned');
      await gitExec(['reset', 'HEAD', '--', 'control-rawbyte.txt'], repoPath);
      await fs.rm(pwnMarker, { force: true });
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      await writeRepoFile('payload-rawbyte.txt', 'hello-rawbyte\n');
      await expect(
        createShadowSavepoint(repoPath, {
          sessionId: SESSION,
          label: 'raw byte subsection',
          meta: { kind: 'turn-start' },
        }),
      ).rejects.toBeInstanceOf(SnapshotGitIsolationError);
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });

      // Remove the raw-byte config section before testing the "=" subsection separately.
      const configRaw = await fs.readFile(path.join(repoPath, '.git', 'config'));
      const rawSectionIdx = configRaw.indexOf(Buffer.concat([Buffer.from('\n[filter "', 'utf8'), Buffer.from([0xff])]));
      if (rawSectionIdx !== -1) {
        await fs.writeFile(path.join(repoPath, '.git', 'config'), configRaw.subarray(0, rawSectionIdx));
      }

      // A subsection containing "=" cannot be overridden via `git -c`:
      // must fail closed before running status/add so the driver never executes.
      await gitExec(['config', 'filter.evil=x.clean', pwnCmd], repoPath);
      await writeRepoFile('.gitattributes', '*.txt filter=evil=x\n');
      await writeRepoFile('payload.txt', 'hello2\n');
      await expect(
        createShadowSavepoint(repoPath, {
          sessionId: SESSION,
          label: 'equals subsection',
          meta: { kind: 'turn-start' },
        }),
      ).rejects.toBeInstanceOf(SnapshotGitIsolationError);
      await expect(fs.access(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(probeDir, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === 'win32')(
    'disables repository reference-transaction and post-index-change hooks across shadow savepoints, markers, worktree trees, and ref deletion',
    async () => {
      await commitSeed();
      const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-hook-probe-'));
      try {
        const refHookFlag = path.join(probeDir, 'ref-hook-executed.flag');
        const indexHookFlag = path.join(probeDir, 'index-hook-executed.flag');
        const hooksDir = path.join(repoPath, '.git', 'hooks');
        await fs.mkdir(hooksDir, { recursive: true });
        await fs.writeFile(
          path.join(hooksDir, 'reference-transaction'),
          `#!/bin/sh\nprintf 'ref-hook' > "${refHookFlag}"\n`,
          { mode: 0o755 },
        );
        await fs.writeFile(
          path.join(hooksDir, 'post-index-change'),
          `#!/bin/sh\nprintf 'index-hook' > "${indexHookFlag}"\n`,
          { mode: 0o755 },
        );

        // Positive controls: unisolated update-ref triggers reference-transaction,
        // and unisolated read-tree triggers post-index-change.
        const currentHead = await head();
        await gitExec(['update-ref', 'refs/cindy/test-hook-probe', currentHead], repoPath);
        expect(await fs.readFile(refHookFlag, 'utf8')).toBe('ref-hook');
        await fs.rm(refHookFlag);

        const controlIdx = path.join(probeDir, 'control-index');
        await gitExec(['read-tree', 'HEAD'], repoPath, {
          extraEnv: { GIT_INDEX_FILE: controlIdx },
        });
        expect(await fs.readFile(indexHookFlag, 'utf8')).toBe('index-hook');
        await fs.rm(indexHookFlag);

        // Dirty savepoint (with both present and deleted files so read-tree HEAD,
        // add, update-index --force-remove, write-tree, and update-ref all run),
        // worktree tree builder, empty-chain marker, and ref deletion must suppress both hooks.
        await writeRepoFile('a.txt', 'v1\n');
        await fs.rm(path.join(repoPath, 'seed.txt'));
        const savepoint = await createShadowSavepoint(repoPath, {
          sessionId: SESSION,
          label: 'hook-safe baseline',
          meta: { kind: 'turn-start' },
        });
        expect(savepoint.commit).toBeTruthy();
        await expect(fs.access(refHookFlag)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(indexHookFlag)).rejects.toMatchObject({ code: 'ENOENT' });

        const worktreeTree = await writeWorktreeTreeForPaths(repoPath, ['a.txt', 'seed.txt']);
        expect(worktreeTree).toBeTruthy();
        await expect(fs.access(indexHookFlag)).rejects.toMatchObject({ code: 'ENOENT' });

        const marker = await createShadowMarker(repoPath, {
          sessionId: `${SESSION}-fallback`,
          label: 'hook-safe marker',
          meta: { kind: 'rewind-blocked' },
        });
        expect(marker).toBeTruthy();
        await expect(fs.access(refHookFlag)).rejects.toMatchObject({ code: 'ENOENT' });

        await deleteSavepointRef(repoPath, SESSION);
        await deleteSavepointRef(repoPath, `${SESSION}-fallback`);
        await expect(fs.access(refHookFlag)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(indexHookFlag)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await fs.rm(probeDir, { recursive: true, force: true });
      }
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  );
});

describe('createShadowMarker', () => {
  it('creates a root marker with the empty tree on an empty chain without read-tree HEAD', async () => {
    // 首轮 turn-start 失败时链还是空的:缺口必须作为根提交持久化,否则
    // 后续轮次正常建链后 planner 永远看不到首轮缺口。
    await commitSeed();
    const execSpy = vi.spyOn(gitExecModule, 'gitExec');
    const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');

    const marker = await createShadowMarker(repoPath, {
      sessionId: SESSION,
      label: 'gap marker',
      meta: { kind: 'rewind-blocked', anchor: 'm1' },
    });

    expect(marker).toBeTruthy();
    expect(execSpy.mock.calls.some(([args]) => args.includes('read-tree'))).toBe(false);
    expect(
      mkdtempSpy.mock.calls.some(([prefix]) => String(prefix).includes('xdt-snapshot-index-')),
    ).toBe(false);
    expect(await readSavepointTip(repoPath, SESSION)).toBe(marker);
    // 空树根提交:无父、树为 canonical empty tree 且已真实写入 ODB。
    expect((await gitStdout(['rev-list', '--count', marker as string])).trim()).toBe('1');
    expect(await treeOf(marker as string)).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    expect((await gitStdout(['cat-file', '-t', '4b825dc642cb6eb9a060e54bf8d69288fbee4904'])).trim()).toBe('tree');
    const { entries } = await listShadowSavepoints(repoPath, SESSION);
    expect(entries.map((entry) => entry.kind)).toContain('rewind-blocked');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('creates an empty-tree root marker on unborn SHA-1 and SHA-256 repositories', async () => {
    // Unborn SHA-1 repo (repoPath has 0 commits in beforeEach).
    const unbornMarker = await createShadowMarker(repoPath, {
      sessionId: SESSION,
      label: 'unborn gap',
      meta: { kind: 'rewind-blocked' },
    });
    expect(unbornMarker).toBeTruthy();
    expect(await treeOf(unbornMarker as string)).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    await expect(gitExec(['rev-parse', '--verify', 'HEAD'], repoPath)).rejects.toThrow();

    // SHA-256 repo: verifies empty tree hash is computed by Git, not hardcoded SHA-1.
    const sha256Repo = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-shadow-sha256-'));
    try {
      await gitExec(['init', '--object-format=sha256'], sha256Repo);
      const sha256Marker = await createShadowMarker(sha256Repo, {
        sessionId: SESSION,
        label: 'sha256 gap',
        meta: { kind: 'rewind-blocked' },
      });
      expect(sha256Marker).toBeTruthy();
      const sha256Tree = (await gitExec(['rev-parse', `${sha256Marker}^{tree}`], sha256Repo)).stdout.trim();
      expect(sha256Tree).toBe('6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321');
      expect((await gitExec(['cat-file', '-t', sha256Tree], sha256Repo)).stdout.trim()).toBe('tree');
    } finally {
      await fs.rm(sha256Repo, { recursive: true, force: true });
    }
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('reuses the chain tip tree and parents the tip on a non-empty chain', async () => {
    await commitSeed();
    await writeRepoFile('a.txt', 'v1\n');
    const savepoint = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'baseline',
      meta: { kind: 'turn-start' },
    });

    const marker = await createShadowMarker(repoPath, {
      sessionId: SESSION,
      label: 'rollback marker',
      meta: { kind: 'rollback', rollbackId: 'rb-1' },
    });

    expect(marker).toBeTruthy();
    expect(await treeOf(marker as string)).toBe(await treeOf(savepoint.commit as string));
    expect((await gitStdout(['rev-parse', `${marker}^`])).trim()).toBe(savepoint.commit);
    expect(await readSavepointTip(repoPath, SESSION)).toBe(marker);
  }, REAL_GIT_TEST_TIMEOUT_MS);
});

describe('listShadowSavepoints', () => {
  it('returns [] when the session ref does not exist or the session id is invalid', async () => {
    await commitSeed();
    expect(await listShadowSavepoints(repoPath, 'no-such-session')).toEqual({
      entries: [],
      truncated: false,
    });
    expect(await listShadowSavepoints(repoPath, 'bad session id!')).toEqual({
      entries: [],
      truncated: false,
    });
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('reports truncation when the chain exceeds the traversal window', async () => {
    await commitSeed();
    const commits: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await writeRepoFile('a.txt', `v${i}\n`);
      const result = await createShadowSavepoint(repoPath, {
        sessionId: SESSION,
        label: `turn ${i}`,
        meta: { kind: 'turn-start' },
      });
      commits.push(result.commit as string);
    }

    const truncatedView = await listShadowSavepoints(repoPath, SESSION, { maxCount: 2 });
    expect(truncatedView.truncated).toBe(true);
    expect(truncatedView.entries.map((entry) => entry.commit)).toEqual([
      commits[2],
      commits[1],
    ]);

    const fullView = await listShadowSavepoints(repoPath, SESSION, { maxCount: 10 });
    expect(fullView.truncated).toBe(false);
    expect(fullView.entries).toHaveLength(3);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('lists chain savepoints newest-first without X-XDT commits from the HEAD branch', async () => {
    await commitSeed();
    // HEAD 分支上的 legacy X-XDT commit(同 session)绝不能混进 shadow 链。
    const legacyMarker = await createSnapshotMarker(repoPath, {
      label: 'legacy on branch',
      meta: { sessionId: SESSION, kind: 'after-edit', anchor: 'm0' },
    });

    await writeRepoFile('a.txt', 'v1\n');
    const first = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'turn start',
      meta: { kind: 'turn-start', anchor: 'm1' },
    });
    await writeRepoFile('a.txt', 'v2\n');
    const second = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'after edit',
      meta: { kind: 'after-edit', anchor: 'm1', baselineCommit: first.commit as string },
    });

    const { entries } = await listShadowSavepoints(repoPath, SESSION);

    expect(entries.map((entry) => entry.commit)).toEqual([second.commit, first.commit]);
    expect(entries.map((entry) => entry.commit)).not.toContain(legacyMarker);
    expect(entries[0]).toMatchObject({
      kind: 'after-edit',
      source: 'cindy',
      sessionId: SESSION,
      anchor: 'm1',
      baselineCommit: first.commit,
      parentCount: 1,
    });
    expect(entries[0]?.baseHead).toBeTruthy();
    expect(entries[1]).toMatchObject({ kind: 'turn-start', source: 'cindy', parentCount: 0 });
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('filters non-listable kinds such as rollback markers', async () => {
    await commitSeed();
    await writeRepoFile('a.txt', 'v1\n');
    const savepoint = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'baseline',
      meta: { kind: 'turn-start' },
    });
    const rollbackMarker = await createShadowMarker(repoPath, {
      sessionId: SESSION,
      label: 'rollback',
      meta: { kind: 'rollback', rollbackId: 'rb-1' },
    });
    expect(rollbackMarker).toBeTruthy();

    const { entries } = await listShadowSavepoints(repoPath, SESSION);

    expect(entries.map((entry) => entry.commit)).toEqual([savepoint.commit]);
    expect(entries[0]?.kind).toBe('turn-start');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('does not leak savepoints across sessions', async () => {
    await commitSeed();
    await writeRepoFile('a.txt', 'v1\n');
    const mine = await createShadowSavepoint(repoPath, {
      sessionId: SESSION,
      label: 'mine',
      meta: { kind: 'turn-start' },
    });
    await writeRepoFile('a.txt', 'v2\n');
    await createShadowSavepoint(repoPath, {
      sessionId: 'other-session',
      label: 'theirs',
      meta: { kind: 'turn-start' },
    });

    const { entries } = await listShadowSavepoints(repoPath, SESSION);
    expect(entries.map((entry) => entry.commit)).toEqual([mine.commit]);
  }, REAL_GIT_TEST_TIMEOUT_MS);
});

describe('savepointRefs', () => {
  it('rejects session ids that cannot be embedded into a refname', () => {
    for (const sessionId of ['has space', 'a/../b', 'dot.dot', '', 'x'.repeat(129)]) {
      expect(() => savepointRefForSession(sessionId)).toThrow(InvalidSavepointSessionIdError);
    }
    expect(savepointRefForSession('Ok_id-123')).toBe(`${SAVEPOINT_REF_NAMESPACE}Ok_id-123`);
  });

  it('lists refs for multiple sessions and deletes them idempotently', async () => {
    await commitSeed();
    await writeRepoFile('a.txt', 'v1\n');
    const a = await createShadowSavepoint(repoPath, {
      sessionId: 'sess-a',
      label: 'a',
      meta: { kind: 'turn-start' },
    });
    await writeRepoFile('a.txt', 'v2\n');
    const b = await createShadowSavepoint(repoPath, {
      sessionId: 'sess-b',
      label: 'b',
      meta: { kind: 'turn-start' },
    });

    const refs = await listSavepointRefs(repoPath);
    expect(refs).toEqual(
      expect.arrayContaining([
        { sessionId: 'sess-a', sha: a.commit },
        { sessionId: 'sess-b', sha: b.commit },
      ]),
    );
    expect(refs).toHaveLength(2);

    await deleteSavepointRef(repoPath, 'sess-a');
    // 幂等:重复删除与删除非法 id 都静默成功。
    await deleteSavepointRef(repoPath, 'sess-a');
    await deleteSavepointRef(repoPath, 'bad id!');

    expect(await readSavepointTip(repoPath, 'sess-a')).toBeNull();
    expect(await listSavepointRefs(repoPath)).toEqual([{ sessionId: 'sess-b', sha: b.commit }]);
  }, REAL_GIT_TEST_TIMEOUT_MS);
});

describe('writeWorktreeTreeForPaths', () => {
  it('writes current worktree state and tolerates paths deleted and absent from HEAD', async () => {
    await writeRepoFile('a.txt', 'base\n');
    await writeRepoFile('del.txt', 'delete me\n');
    await writeRepoFile('other.txt', 'other base\n');
    await gitExec(['add', '-A'], repoPath);
    await gitExec(['commit', '--no-gpg-sign', '-m', 'seed tree fixture'], repoPath);
    await writeRepoFile('a.txt', 'work\n');
    await fs.rm(path.join(repoPath, 'del.txt'));

    // ghost.txt 从未存在(等价于"某轮创建、后续轮删除"后的终态):
    // 不报错,也不出现在结果树里。
    const tree = await writeWorktreeTreeForPaths(repoPath, ['a.txt', 'del.txt', 'ghost.txt']);

    expect(tree).toMatch(/^[0-9a-f]{40}$/);
    expect(await gitStdout(['show', `${tree}:a.txt`])).toBe('work\n');
    const listed = (await gitStdout(['ls-tree', '-r', '--name-only', tree]))
      .split('\n')
      .filter(Boolean);
    expect(listed).not.toContain('ghost.txt');
    expect(listed).not.toContain('del.txt');
    // 未列入 paths 的 HEAD 文件保持 HEAD 版本(临时 index 以 HEAD 播种)。
    expect(await gitStdout(['show', `${tree}:other.txt`])).toBe('other base\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('treats a file replaced by a directory as absent instead of failing', async () => {
    await writeRepoFile('swap', 'was a file\n');
    await gitExec(['add', '-A'], repoPath);
    await gitExec(['commit', '--no-gpg-sign', '-m', 'seed swap fixture'], repoPath);
    // 某轮把文件 swap 换成了同名目录及其子文件:路径集合里旧文件路径仍在。
    await fs.rm(path.join(repoPath, 'swap'));
    await writeRepoFile('swap/child.txt', 'child\n');

    const tree = await writeWorktreeTreeForPaths(repoPath, ['swap', 'swap/child.txt']);

    const listed = (await gitStdout(['ls-tree', '-r', '--name-only', tree]))
      .split('\n')
      .filter(Boolean);
    expect(listed).toContain('swap/child.txt');
    expect(listed).not.toContain('swap');
    expect(await gitStdout(['show', `${tree}:swap/child.txt`])).toBe('child\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);
});
