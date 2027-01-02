import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listBranchBaseCandidates } from '../branchReader';
import { commitStagedChanges } from '../commitOps';
import { runGit } from '../gitRunner';
import { localMerge } from '../localMerge';
import { readStatus } from '../statusReader';
import type { ReviewScope } from '../types';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
let root: string, main: string, task: string, base: string, tip: string;
const git = async (cwd: string, ...args: string[]) => (await runGit(args, { cwd })).stdout.trim();
const edit = (cwd: string, value: string) => writeFile(join(cwd, 'file'), value);
const deps = {
  resolveScope: async () => ({
    repoRoot: task, worktreePath: task, workingDir: main, source: 'worktree', branch: 'task',
  } as ReviewScope),
  isSessionRunning: () => false,
};
const preview = async (target = 'main') => {
  const result = await localMerge(deps, 'session', target);
  if (result.kind !== 'ready') throw new Error(result.kind);
  return result;
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'review-merge-'));
  main = join(root, 'main');
  task = join(root, 'task');
  await git(root, 'init', '-b', 'main', main);
  await git(main, 'config', 'user.name', 'Test');
  await git(main, 'config', 'user.email', 'test@example.invalid');
  await git(main, 'config', 'commit.gpgsign', 'false');
  await git(main, 'config', 'core.hooksPath', join(main, '.git', 'hooks'));
  await edit(main, 'base');
  await git(main, 'add', 'file');
  await git(main, 'commit', '-m', 'seed');
  base = await git(main, 'rev-parse', 'HEAD');
  await git(main, 'worktree', 'add', '-b', 'task', task);
  await edit(task, 'tip');
  await git(task, 'commit', '-am', 'change');
  tip = await git(task, 'rev-parse', 'HEAD');
});
afterEach(async () => rm(root, { recursive: true, force: true }));

it('fast-forwards only committed work without a remote', async () => {
  await edit(task, 'draft');
  const p = await preview();
  expect(p).toMatchObject({ source: 'task', target: 'main', sourceOid: tip, targetOid: base,
    commits: 1, files: 1, dirty: true });
  expect(await localMerge(deps, 'session', 'main', p.lease)).toMatchObject({
    kind: 'merged', pushed: false, removedWorktree: false,
  });
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(tip);
  expect(await readFile(join(main, 'file'), 'utf8')).toBe('tip');
  expect(await readFile(join(task, 'file'), 'utf8')).toBe('draft');
});

it('keeps a tracked local branch eligible without offering a remote upstream', async () => {
  await git(main, 'config', 'init.defaultBranch', 'main');
  await git(main, 'branch', 'develop');
  await git(task, 'branch', '--set-upstream-to=develop');
  const candidates = () => deps.resolveScope().then(listBranchBaseCandidates);
  expect(await candidates()).toContainEqual(expect.objectContaining({
    refName: 'develop', kind: 'upstream', isLocalUpstream: true,
  }));
  expect(await preview('develop')).toMatchObject({ sourceOid: tip, targetOid: base });

  await git(main, 'remote', 'add', 'origin', main);
  await git(main, 'update-ref', 'refs/remotes/origin/develop', base);
  await git(task, 'branch', '--set-upstream-to=origin/develop');
  const remote = (await candidates()).find(c => c.refName === 'origin/develop');
  expect(remote?.kind).toBe('upstream');
  expect(remote?.isLocalUpstream).toBeUndefined();
});

it('updates an unchecked branch without changing main', async () => {
  await git(main, 'branch', 'other');
  const p = await preview('other');
  expect((await localMerge(deps, 'session', 'other', p.lease)).kind).toBe('merged');
  expect(await git(main, 'rev-parse', 'other')).toBe(tip);
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(base);
});

it('updates an unchecked branch while a ref hook background process keeps running', async () => {
  await git(main, 'branch', 'other');
  const p = await preview('other');
  const release = join(main, '.git', 'ref-release');
  const finished = join(main, '.git', 'ref-finished');
  await writeFile(join(main, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh
cat >/dev/null
[ "$1" = committed ] || exit 0
common=$(git rev-parse --git-common-dir)
(i=0; while [ ! -f "$common/ref-release" ] && [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
echo background; touch "$common/ref-finished") &
`, { mode: 0o755 });
  try {
    const result = await localMerge(deps, 'session', 'other', p.lease);
    expect(result).toMatchObject({ kind: 'merged', pushed: false, removedWorktree: false });
    await expect(access(finished)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await writeFile(release, '');
  }
  await vi.waitFor(() => access(finished), { timeout: 5_000 });
  expect(await git(main, 'rev-parse', 'other')).toBe(tip);
});

it('reports an unchecked branch update refused by a ref hook as blocked', async () => {
  await git(main, 'branch', 'other');
  const p = await preview('other');
  await writeFile(join(main, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh
cat >/dev/null
[ "$1" = prepared ] || exit 0
(sleep 2) &
exit 1
`, { mode: 0o755 });
  expect((await localMerge(deps, 'session', 'other', p.lease)).kind).toBe('blocked');
  expect(await git(main, 'rev-parse', 'other')).toBe(base);
});

it('reports an unchecked branch moved just before its update as blocked', async () => {
  await git(main, 'branch', 'other');
  const p = await preview('other');
  const theirs = await git(main, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'theirs');
  let checks = 0;
  const result = await localMerge({ ...deps, isSessionRunning: () => {
    if (++checks === 2) execFileSync('git', ['update-ref', 'refs/heads/other', theirs], { cwd: main });
    return false;
  } }, 'session', 'other', p.lease);
  expect(checks).toBe(2);
  expect(result.kind).toBe('blocked');
  expect(await git(main, 'rev-parse', 'other')).toBe(theirs);
});

it.each(['task', 'main', 'draft'])('rejects a changed %s', async change => {
  const p = await preview();
  if (change === 'draft') await edit(task, 'new');
  else await git(change === 'task' ? task : main, 'commit', '--allow-empty', '-m', 'moved');
  const before = await git(main, 'rev-parse', 'HEAD');
  expect((await localMerge(deps, 'session', 'main', p.lease)).kind).toBe('stale');
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(before);
  expect(await readFile(join(main, 'file'), 'utf8')).toBe('base');
});

it.each(['dirty', 'operation'])('protects a target with %s', async kind => {
  const p = await preview();
  if (kind === 'dirty') await edit(main, 'mine');
  else await writeFile(join(main, '.git', 'BISECT_START'), 'main');
  expect((await localMerge(deps, 'session', 'main')).kind).toBe(kind);
  expect((await localMerge(deps, 'session', 'main', p.lease)).kind).toBe(kind);
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(base);
  expect(await readFile(join(main, 'file'), 'utf8')).toBe(kind === 'dirty' ? 'mine' : 'base');
});

it.each([true, false])('classifies divergence with conflict=%s', async conflict => {
  if (conflict) await edit(main, 'mine');
  await git(main, 'commit', '-am', 'other', '--allow-empty');
  const before = await git(main, 'rev-parse', 'HEAD');
  expect(await localMerge(deps, 'session', 'main')).toMatchObject(
    conflict ? { kind: 'conflict', paths: ['file'] } : { kind: 'diverged' });
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(before);
  expect(await git(main, 'status', '--porcelain')).toBe('');
});

it('does not update a branch whose worktree is detached during rebase', async () => {
  await git(main, 'switch', '--detach');
  await mkdir(join(main, '.git', 'rebase-merge'));
  await writeFile(join(main, '.git', 'rebase-merge', 'head-name'), 'refs/heads/main\n');
  expect((await localMerge(deps, 'session', 'main')).kind).toBe('operation');
  expect(await git(main, 'rev-parse', 'main')).toBe(base);
});

it('does not let branch merge options turn a fast-forward into a squash', async () => {
  await git(main, 'config', 'branch.main.mergeoptions', '--squash');
  const p = await preview();
  expect((await localMerge(deps, 'session', 'main', p.lease)).kind).toBe('merged');
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(tip);
  expect(await git(main, 'status', '--porcelain')).toBe('');
});

it('returns once git exits while a post-merge background process keeps running', async () => {
  const release = join(main, '.git', 'post-merge-release');
  const finished = join(main, '.git', 'post-merge-finished');
  await writeFile(join(main, '.git', 'hooks', 'post-merge'), `#!/bin/sh
(i=0; while [ ! -f .git/post-merge-release ] && [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
echo background; touch .git/post-merge-finished) &
`, { mode: 0o755 });
  const p = await preview();
  try {
    const result = await localMerge(deps, 'session', 'main', p.lease);
    expect(result).toMatchObject({ kind: 'merged', pushed: false, removedWorktree: false });
    await expect(access(finished)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await writeFile(release, '');
  }
  await vi.waitFor(() => access(finished), { timeout: 5_000 });
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(tip);
});

it('allows review status writes and local merge after a completed conflicting rebase leaves orphan REBASE_HEAD', async () => {
  await edit(main, 'main-conflict');
  await git(main, 'commit', '-am', 'main conflict');

  await expect(git(task, 'rebase', 'main')).rejects.toThrow();

  const reviewScope: ReviewScope = {
    sessionId: 'session',
    workdir: task,
    worktreePath: task,
    workingDir: main,
    repoRoot: task,
    branch: 'task',
    headOid: null,
    isDetached: false,
    isUnborn: false,
    source: 'worktree',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };

  const duringRebase = await readStatus(reviewScope);
  expect(duringRebase.inProgress).toEqual([
    expect.objectContaining({ kind: 'rebase', marker: 'rebase-merge' }),
  ]);
  expect(duringRebase.writeDisabledReasons).toContain('in-progress');
  expect((await localMerge(deps, 'session', 'main')).kind).toBe('blocked');

  await edit(task, 'resolved-after-rebase');
  await git(task, 'add', 'file');
  await git(task, '-c', 'core.editor=true', 'rebase', '--continue');

  const taskGitDir = await git(task, 'rev-parse', '--path-format=absolute', '--git-dir');
  await expect(access(join(taskGitDir, 'rebase-merge'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(join(taskGitDir, 'REBASE_HEAD'))).resolves.toBeUndefined();

  await edit(task, 'follow-up-after-rebase');
  await git(task, 'add', 'file');
  const afterRebase = await readStatus(reviewScope);
  expect(afterRebase.inProgress).toEqual([]);
  expect(afterRebase.writeDisabledReasons).not.toContain('in-progress');

  const committed = await commitStagedChanges(reviewScope, afterRebase, 'follow up after rebase');
  expect(committed.commitOid).toBe(await git(task, 'rev-parse', 'HEAD'));

  await mkdir(join(main, '.git', 'rebase-apply'));
  expect((await localMerge(deps, 'session', 'main')).kind).toBe('operation');
  await rm(join(main, '.git', 'rebase-apply'), { recursive: true, force: true });
  await writeFile(join(main, '.git', 'REBASE_HEAD'), `${base}\n`);

  const p = await preview();
  expect((await localMerge(deps, 'session', 'main', p.lease)).kind).toBe('merged');
  expect(await git(main, 'rev-parse', 'HEAD')).toBe(committed.commitOid);
});
