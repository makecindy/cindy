import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { WorktreeRecycleRecord } from '../recycleJournal';
import type { WorktreeMeta } from '../types';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const rows = new Map<string, string>();
const owner = vi.hoisted(() => ({
  userId: 'owner-a', clientEpoch: 1,
  client: { query: vi.fn() },
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => owner }));

import { resetBranchMergeStateForTests } from '../branchMergeState';
import { createSessionUnmergedCache, readSessionUnmergedStatus, type SessionUnmergedDeps } from '../sessionUnmergedCore';
import { withWorktreeProbeEntry, worktreeProbeMetrics } from '../worktreeProbeDemand';

let root: string;
let seed: string;
let remote: string;
let sequence = 0;
let registry: WorktreeMeta[] = [];
let records = new Map<string, WorktreeRecycleRecord>();
let cache = createSessionUnmergedCache(() => false);

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Cindy Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function commit(cwd: string, file: string, content: string) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-m', `write ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-unmerged-')));
  fs.writeFileSync(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  registry = [];
  records = new Map();
  rows.clear();
  cache = createSessionUnmergedCache(() => false);
  resetBranchMergeStateForTests();
  worktreeProbeMetrics.reset();
  owner.client.query.mockImplementation(async (_sql: string, ids: string[]) =>
    ids.filter(id => rows.has(id)).map(id => ({ id, worktreePath: rows.get(id) })));
  const suffix = ++sequence;
  seed = path.join(root, `seed-${suffix}`);
  remote = path.join(root, `remote-${suffix}.git`);
  fs.mkdirSync(seed);
  git(seed, 'init', '-b', 'main');
  commit(seed, 'shared.txt', 'one\ntwo\nthree\n');
  git(root, 'clone', '--bare', seed, remote);
  git(seed, 'remote', 'add', 'origin', remote);
  git(root, 'clone', remote, path.join(root, `repo-${suffix}`));
});

function task(source = 'refs/remotes/origin/main', name = `task-${sequence}-${registry.length}`): WorktreeMeta {
  const baseRepo = path.join(root, `repo-${sequence}`);
  const worktreePath = path.join(baseRepo, '.cindy-worktrees', name);
  fs.appendFileSync(path.join(baseRepo, '.git', 'info', 'exclude'), '.cindy-worktrees/\n');
  git(baseRepo, 'worktree', 'add', '--no-track', '-b', `cindy/${name}`, worktreePath, source);
  const meta: WorktreeMeta = {
    sessionId: name, name, path: worktreePath, baseRepo, branch: `cindy/${name}`, sourceBranch: source,
    createdAt: '2026-01-01T00:00:00.000Z', ownerStamp: { dataOwnerId: 'owner-a' },
  };
  registry.push(meta);
  rows.set(name, worktreePath);
  return meta;
}

function land(change: () => void) {
  change();
  git(seed, 'push', 'origin', 'main');
  git(path.join(root, `repo-${sequence}`), 'fetch', 'origin');
  resetBranchMergeStateForTests();
}

async function stateOf(sessionId: string, options: { refresh?: boolean; deps?: Partial<SessionUnmergedDeps> } = {}) {
  const response = await withWorktreeProbeEntry('unmerged-status', () => readSessionUnmergedStatus(
    owner as never, { sessionIds: [sessionId], ...(options.refresh ? { refresh: true } : {}) },
    AbortSignal.timeout(20_000),
    {
      readRegistry: () => registry, isCurrent: () => true, cache,
      readRecord: async worktreePath => records.get(worktreePath) ?? null,
      ...options.deps,
    },
  ));
  return response.items[0]?.state;
}

function spawned() {
  return worktreeProbeMetrics.snapshot().reduce((total, entry) => total + entry.count, 0);
}

function archive(meta: WorktreeMeta) {
  const head = git(meta.path, 'rev-parse', 'HEAD');
  git(meta.path, 'add', '--all');
  const tree = git(meta.path, 'write-tree');
  const saved = git(meta.path, 'commit-tree', tree, '-p', head, '-m', 'saved');
  git(meta.baseRepo, 'update-ref', `refs/cindy-test/${meta.name}`, saved);
  git(meta.baseRepo, 'worktree', 'remove', '--force', meta.path);
  registry = registry.filter(entry => entry !== meta);
  records.set(meta.path, {
    version: 1, id: 'a'.repeat(64), generation: meta.name, meta, requestedAt: meta.createdAt, phase: 'removed',
    attempts: 0, nextAttemptAt: 0,
    snapshot: { head, tree, indexTree: tree, commit: saved, ref: `refs/cindy-test/${meta.name}`, indexHash: '', untracked: true },
  });
}

it('stays quiet for a worktree that has no changes of its own', async () => {
  const meta = task();
  expect(await stateOf(meta.sessionId)).toBe('none');
  land(() => commit(seed, 'later.txt', 'later'));
  cache.invalidate();
  expect(await stateOf(meta.sessionId)).toBe('none');
});

it('reports untracked, modified and staged files as uncommitted', async () => {
  const untracked = task();
  fs.writeFileSync(path.join(untracked.path, 'new.txt'), 'new');
  const modified = task();
  fs.writeFileSync(path.join(modified.path, 'shared.txt'), 'changed\n');
  const staged = task();
  fs.writeFileSync(path.join(staged.path, 'staged.txt'), 'staged');
  git(staged.path, 'add', 'staged.txt');
  for (const meta of [untracked, modified, staged]) expect(await stateOf(meta.sessionId)).toBe('uncommitted');
});

it('reports a committed branch as unmerged even after it was pushed', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'feature');
  git(meta.path, 'push', '-u', 'origin', meta.branch);
  expect(await stateOf(meta.sessionId)).toBe('unmerged');
});

it('recognizes a squash merge followed by unrelated work', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'first');
  commit(meta.path, 'feature.txt', 'second');
  land(() => {
    commit(seed, 'feature.txt', 'second');
    commit(seed, 'later.txt', 'later');
  });
  expect(await stateOf(meta.sessionId)).toBe('none');
});

it('recognizes a squash merge whose lines were rewritten later', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'first\n');
  commit(meta.path, 'feature.txt', 'second\n');
  land(() => {
    commit(seed, 'feature.txt', 'second\n');
    commit(seed, 'feature.txt', 'rewritten afterwards\n');
  });
  expect(await stateOf(meta.sessionId)).toBe('none');
});

it('recognizes separately landed commits whose lines were rewritten later', async () => {
  const meta = task();
  commit(meta.path, 'first.txt', 'first\n');
  commit(meta.path, 'second.txt', 'second\n');
  land(() => {
    commit(seed, 'second.txt', 'second\n');
    commit(seed, 'first.txt', 'first\n');
    commit(seed, 'first.txt', 'rewritten\n');
    commit(seed, 'second.txt', 'rewritten\n');
  });
  expect(await stateOf(meta.sessionId)).toBe('none');
});

it('still reports work added after a squash merge', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'merged');
  land(() => commit(seed, 'feature.txt', 'merged'));
  expect(await stateOf(meta.sessionId)).toBe('none');
  commit(meta.path, 'extra.txt', 'forgotten');
  expect(await stateOf(meta.sessionId)).toBe('unmerged');
});

it('counts a merge into the local main branch', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'feature');
  git(meta.baseRepo, 'merge', '--no-ff', '-m', 'merge feature', meta.branch);
  expect(await stateOf(meta.sessionId)).toBe('none');
});

it('does not blame a task for commits already on the branch it started from', async () => {
  const baseRepo = path.join(root, `repo-${sequence}`);
  git(baseRepo, 'checkout', '-b', 'topic');
  commit(baseRepo, 'topic.txt', 'topic');
  const fromBranch = task('topic');
  const fromHead = task('HEAD');
  expect(await stateOf(fromBranch.sessionId)).toBe('none');
  expect(await stateOf(fromHead.sessionId)).toBe('none');
  commit(fromHead.path, 'own.txt', 'own');
  expect(await stateOf(fromHead.sessionId)).toBe('unmerged');
});

it('uses the remote default branch when it is not main', async () => {
  const baseRepo = path.join(root, `repo-${sequence}`);
  git(seed, 'checkout', '-b', 'trunk');
  commit(seed, 'trunk.txt', 'trunk');
  git(seed, 'push', 'origin', 'trunk');
  git(baseRepo, 'fetch', 'origin');
  git(baseRepo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  const meta = task('refs/remotes/origin/trunk');
  commit(meta.path, 'feature.txt', 'feature');
  expect(await stateOf(meta.sessionId)).toBe('unmerged');
  git(seed, 'pull', remote, 'trunk');
  commit(seed, 'feature.txt', 'feature');
  git(seed, 'push', 'origin', 'trunk');
  git(baseRepo, 'fetch', 'origin');
  resetBranchMergeStateForTests();
  cache.invalidate();
  expect(await stateOf(meta.sessionId)).toBe('none');
});

it('keeps judging archived work after its directory was removed', async () => {
  const dirty = task();
  fs.writeFileSync(path.join(dirty.path, 'draft.txt'), 'draft');
  const unmerged = task();
  commit(unmerged.path, 'feature.txt', 'feature');
  const clean = task();
  for (const meta of [dirty, unmerged, clean]) archive(meta);
  expect(await stateOf(dirty.sessionId)).toBe('uncommitted');
  expect(await stateOf(unmerged.sessionId)).toBe('unmerged');
  expect(await stateOf(clean.sessionId)).toBe('none');
  land(() => commit(seed, 'feature.txt', 'feature'));
  cache.invalidate();
  expect(await stateOf(unmerged.sessionId)).toBe('none');
});

it('says unknown when git cannot give a trustworthy answer', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'feature');
  git(meta.baseRepo, 'config', 'merge.custom.driver', 'false');
  expect(await stateOf(meta.sessionId)).toBe('unknown');
  fs.rmSync(meta.path, { recursive: true, force: true });
  expect(await stateOf(meta.sessionId)).toBe('unknown');
});

it('skips worktrees that belong to someone else or are not ready', async () => {
  const meta = task();
  fs.writeFileSync(path.join(meta.path, 'draft.txt'), 'draft');
  for (const change of [
    { ownerStamp: { dataOwnerId: 'owner-b' } }, { pendingCommit: 'a'.repeat(40) }, { ephemeral: true },
    { quarantinePath: `${meta.path}-old` }, { backgroundCheckoutPending: true },
  ]) {
    registry = [{ ...meta, ...change }];
    expect(await stateOf(meta.sessionId)).toBe('none');
  }
  registry = [meta];
  rows.set('visitor', meta.path);
  expect(await stateOf('visitor')).toBe('none');
  expect(await stateOf('no-worktree')).toBe('none');
  expect(await stateOf(meta.sessionId, { deps: { isCurrent: () => false } })).toBe('unknown');
  expect(spawned()).toBe(0);
});

it('answers repeated reads from cache and rechecks an unchanged branch with one process', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'feature');
  expect(await stateOf(meta.sessionId)).toBe('unmerged');
  const first = spawned();
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThanOrEqual(12);
  for (let read = 0; read < 20; read += 1) await stateOf(meta.sessionId);
  await stateOf(meta.sessionId, { refresh: true });
  expect(spawned()).toBe(first);
  cache.invalidate();
  expect(await stateOf(meta.sessionId)).toBe('unmerged');
  expect(spawned()).toBe(first + 1);
});

it('leaves the repository object store and refs untouched', async () => {
  const meta = task();
  commit(meta.path, 'feature.txt', 'feature');
  land(() => commit(seed, 'other.txt', 'other'));
  const before = [git(meta.baseRepo, 'count-objects', '-v'), git(meta.baseRepo, 'for-each-ref')];
  expect(await stateOf(meta.sessionId)).toBe('unmerged');
  expect([git(meta.baseRepo, 'count-objects', '-v'), git(meta.baseRepo, 'for-each-ref')]).toEqual(before);
});
