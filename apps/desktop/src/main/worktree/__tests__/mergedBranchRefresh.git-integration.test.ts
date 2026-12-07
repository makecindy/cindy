/** Test value: send-time recovery may only move a rebuilt task branch to the latest default
 * branch when everything on it is already in that branch and nothing is uncommitted; otherwise
 * the restored branch must stay exactly as it was. Coverage gap: the restore suites mock Git,
 * so squash-merge detection, `reset --keep` and upstream cleanup are unverified there.
 * Minimal inputs: one bare remote, a task worktree whose commit was squash-merged upstream,
 * one with an unmerged commit, and one with an uncommitted file.
 * Tier: git-integration (real Git refs/index/worktrees, local file remote, no network).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { refreshMergedTaskBranch } from '../mergedBranchRefresh';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

let root: string;
let remote: string;
let seed: string;
let sequence = 0;

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Cindy Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).trim();
}

function commit(cwd: string, file: string, content: string) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-m', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-merged-refresh-'));
  fs.writeFileSync(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  seed = path.join(root, 'seed');
  remote = path.join(root, 'remote.git');
  fs.mkdirSync(seed);
  git(seed, 'init', '-b', 'main');
  commit(seed, 'base', 'base');
  git(root, 'clone', '--bare', seed, remote);
  git(seed, 'remote', 'add', 'origin', remote);
  git(seed, 'fetch', 'origin');
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A clone with a managed task worktree on `cindy/<name>` that committed `file` and pushed it. */
function taskWorktree(file: string) {
  const name = `wt-${++sequence}`;
  const repo = path.join(root, `repo-${name}`);
  git(root, 'clone', remote, repo);
  const branch = `cindy/${name}`;
  const worktreePath = path.join(repo, '.cindy-worktrees', name);
  git(repo, 'worktree', 'add', '--no-track', '-b', branch, worktreePath, 'origin/main');
  const taskCommit = commit(worktreePath, file, `task ${name}`);
  git(worktreePath, 'push', '-u', 'origin', branch);
  return { repo, branch, worktreePath, taskCommit };
}

/** Squash-merge the task's change into main on the remote, then add an unrelated commit. */
function squashMergeUpstream(file: string, content: string) {
  git(seed, 'pull', '--ff-only', 'origin', 'main');
  fs.writeFileSync(path.join(seed, file), content);
  git(seed, 'add', '--', file);
  git(seed, 'commit', '-m', `squash ${file}`);
  commit(seed, `later-${file}`, 'later work');
  git(seed, 'push', 'origin', 'main');
  return git(seed, 'rev-parse', 'HEAD');
}

function refresh(task: ReturnType<typeof taskWorktree>, directories = [task.worktreePath]) {
  return refreshMergedTaskBranch({
    baseRepo: task.repo, worktreePath: task.worktreePath, branch: task.branch,
    canMoveBranch: () => true,
    readWorkingDirectories: async () => directories,
  });
}

it('does not move the branch when a manual restore joins after the initial eligibility check', async () => {
  const task = taskWorktree('feature-manual-veto');
  squashMergeUpstream('feature-manual-veto', 'task ' + path.basename(task.worktreePath));
  let allowFreshStart = true;

  const result = await refreshMergedTaskBranch({
    baseRepo: task.repo, worktreePath: task.worktreePath, branch: task.branch,
    canMoveBranch: () => allowFreshStart,
    readWorkingDirectories: async () => {
      allowFreshStart = false;
      return [task.worktreePath];
    },
  });

  expect(result).toEqual({ refreshed: false, reason: 'manual-restore' });
  expect(git(task.worktreePath, 'rev-parse', 'HEAD')).toBe(task.taskCommit);
  expect(git(task.worktreePath, 'config', '--get', 'branch.' + task.branch + '.remote')).toBe('origin');
});

it('moves a squash-merged, clean task branch to the freshly fetched default branch', async () => {
  const t = taskWorktree('feature-a');
  const latestMain = squashMergeUpstream('feature-a', `task ${path.basename(t.worktreePath)}`);

  const result = await refresh(t);

  expect(result).toMatchObject({
    refreshed: true,
    baseRef: 'refs/remotes/origin/main',
    baseLabel: 'origin/main',
    head: latestMain,
    previousHead: t.taskCommit,
  });
  expect(git(t.worktreePath, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${t.branch}`);
  expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(latestMain);
  expect(fs.existsSync(path.join(t.worktreePath, 'later-feature-a'))).toBe(true);
  // The stale upstream (the merged remote branch) is dropped so status/push don't report divergence.
  expect(() => git(t.worktreePath, 'config', '--get', `branch.${t.branch}.remote`)).toThrow();
  expect(git(t.worktreePath, 'reflog', '--format=%H', t.branch).split('\n')).toContain(t.taskCommit);
});

it('keeps a branch whose work is not in the default branch', async () => {
  const t = taskWorktree('feature-b');
  squashMergeUpstream('unrelated-b', 'someone else');

  const result = await refresh(t);

  expect(result).toEqual({ refreshed: false, reason: 'not-merged' });
  expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(t.taskCommit);
  expect(git(t.worktreePath, 'config', '--get', `branch.${t.branch}.remote`)).toBe('origin');
});

it('keeps a merged branch that has uncommitted or untracked files', async () => {
  const t = taskWorktree('feature-c');
  squashMergeUpstream('feature-c', `task ${path.basename(t.worktreePath)}`);
  fs.writeFileSync(path.join(t.worktreePath, 'notes.txt'), 'not committed');

  const result = await refresh(t);

  expect(result).toEqual({ refreshed: false, reason: 'uncommitted-changes' });
  expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(t.taskCommit);
  expect(fs.readFileSync(path.join(t.worktreePath, 'notes.txt'), 'utf8')).toBe('not committed');
});

it('keeps the branch when the worktree is not on the expected task branch', async () => {
  const t = taskWorktree('feature-d');
  squashMergeUpstream('feature-d', `task ${path.basename(t.worktreePath)}`);
  git(t.worktreePath, 'checkout', '--detach');

  const result = await refresh(t);

  expect(result).toEqual({ refreshed: false, reason: 'head-not-on-branch' });
  expect(git(t.repo, 'rev-parse', t.branch)).toBe(t.taskCommit);
});

it('keeps the branch when merge-tree would depend on a repository-defined merge driver', async () => {
  const t = taskWorktree('feature-driver');
  squashMergeUpstream('feature-driver', `task ${path.basename(t.worktreePath)}`);
  git(t.repo, 'config', 'merge.custom.driver', 'true');

  const result = await refresh(t);

  expect(result).toEqual({ refreshed: false, reason: 'not-merged' });
  expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(t.taskCommit);
});

it('keeps a merged branch when the new base no longer has the sender working directory', async () => {
  fs.mkdirSync(path.join(seed, 'project'));
  commit(seed, 'project/readme', 'nested project');
  git(seed, 'push', 'origin', 'main');
  const t = taskWorktree('feature-directory');
  squashMergeUpstream('feature-directory', `task ${path.basename(t.worktreePath)}`);
  git(seed, 'rm', '-r', 'project');
  git(seed, 'commit', '-m', 'Remove nested project');
  git(seed, 'push', 'origin', 'main');
  const cwd = path.join(t.worktreePath, 'project');

  const result = await refresh(t, [t.worktreePath, cwd]);

  expect(result).toEqual({ refreshed: false, reason: 'working-directory-not-in-base' });
  expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(t.taskCommit);
  expect(fs.statSync(cwd).isDirectory()).toBe(true);
});

it.each([
  ['ignored-exact', 'ignored-exact', false],
  ['ignored-parent/config', 'ignored-parent', false],
  ['ignored-child', 'ignored-child/config', false],
  ['ignored-safe', 'upstream-safe', true],
])('preserves ignored %s when the refreshed base tracks %s', async (localFile, targetFile, canRefresh) => {
  const task = taskWorktree('feature-ignored-' + localFile.split('/')[0]);
  const taskName = path.basename(task.worktreePath);
  squashMergeUpstream('feature-ignored-' + localFile.split('/')[0], 'task ' + taskName);
  const localPath = path.join(task.worktreePath, localFile);
  const excludePath = git(task.repo, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
  fs.appendFileSync(excludePath, '\n/' + localFile.split('/')[0] + '\n');
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, 'local data');
  fs.mkdirSync(path.dirname(path.join(seed, targetFile)), { recursive: true });
  const latestMain = commit(seed, targetFile, 'upstream data');
  git(seed, 'push', 'origin', 'main');
  expect(git(task.worktreePath, 'status', '--porcelain')).toBe('');

  const result = await refresh(task);

  expect(result).toMatchObject(canRefresh ? { refreshed: true } : { refreshed: false, reason: 'ignored-file-collision' });
  expect(git(task.worktreePath, 'rev-parse', 'HEAD')).toBe(canRefresh ? latestMain : task.taskCommit);
  expect(fs.readFileSync(localPath, 'utf8')).toBe('local data');
});
