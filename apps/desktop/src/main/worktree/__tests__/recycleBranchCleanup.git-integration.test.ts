import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (value: string) => value,
}));
vi.mock('../legacyRuntimeGuard', () => ({
  withLegacyWorktreeRuntimeGuard: <T>(task: (guardHeld: () => boolean) => Promise<T>) => task(() => true),
}));
vi.mock('../liveSessionRefs', async () => {
  const actual = await vi.importActual<typeof import('../liveSessionRefs')>('../liveSessionRefs');
  return { ...actual, loadLiveSessionPathKeys: vi.fn(async () => new Set<string>()) };
});

import { commitVolatileAppSession } from '../../appSessionState';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { withLegacyWorktreeRuntimeGuard } from '../legacyRuntimeGuard';
import { cleanupIdleWorktrees } from '../idleWorktreeCleanup';
import { captureWorktreeContent } from '../contentSnapshot';
import { recycleManagedWorktree } from '../managedRecycle';
import { restoreRecordedWorktree } from '../restoreRecovery';
import { readRecycleRecord, newRecycleRecord, writeRecycleRecord } from '../recycleJournal';
import type { WorktreeMeta } from '../types';
import * as store from '../worktreeStore';

const OWNER_ID = 'recycle-branch-cleanup-owner';
let root = '';

function git(cwd: string, ...args: string[]): string {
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

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recycle-branch-cleanup-')));
  const userDataDir = path.join(root, 'user-data');
  const appDataDir = path.join(root, 'app-data');
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.writeFile(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  configureUserDataDir(userDataDir);
  configureAppDataDir(appDataDir);
  commitVolatileAppSession('cloud', OWNER_ID);
});

afterAll(async () => {
  commitVolatileAppSession('signed-out');
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function createSnapshotRecord(
  repoDir: string,
  sessionId: string,
  name: string,
  branch: string,
  worktreePath: string,
  managedBranch?: string,
) {
  const meta: WorktreeMeta = {
    sessionId,
    name,
    path: worktreePath,
    baseRepo: repoDir,
    branch,
    ...(managedBranch ? { managedBranch } : {}),
    sourceBranch: 'main',
    createdAt: new Date().toISOString(),
    generation: randomUUID(),
    ownerStamp: { dataOwnerId: OWNER_ID },
  };
  await store.set(sessionId, meta, undefined, { syncDb: false });
  const snapshot = await captureWorktreeContent(
    worktreePath,
    `refs/cindy/worktree-recovery/test/${randomUUID()}`,
    { includeUntracked: true, captureConflictState: true },
  );
  const record = await newRecycleRecord(meta);
  record.phase = 'removing';
  record.snapshot = snapshot;
  await writeRecycleRecord(record);
  return { meta, snapshot };
}

async function initRepo(prefix: string) {
  const repoDir = path.join(root, prefix);
  await fs.mkdir(repoDir);
  git(repoDir, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(repoDir, 'README.md'), 'base\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-qm', 'init');
  const head = git(repoDir, 'rev-parse', 'HEAD');
  const name = `task-${prefix}`;
  const branch = `cindy/${name}`;
  const worktreePath = path.join(repoDir, '.cindy-worktrees', name);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  git(repoDir, 'worktree', 'add', '-q', '-b', branch, worktreePath, 'main');
  return { repoDir, head, name, branch, worktreePath };
}

it('keeps a redirected managed branch and its destination when finishing worktree recycle cleanup', async () => {
  const { repoDir, head, name, branch, worktreePath } = await initRepo('symref');
  const { meta, snapshot } = await createSnapshotRecord(repoDir, 'session-symref', name, branch, worktreePath);
  expect(snapshot).toMatchObject({ head, headRef: `refs/heads/${branch}`, untracked: true });
  git(repoDir, 'worktree', 'remove', worktreePath);
  git(repoDir, 'symbolic-ref', `refs/heads/${branch}`, 'refs/heads/main');

  expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
  expect(git(repoDir, 'rev-parse', '--verify', 'refs/heads/main')).toBe(head);
  expect(git(repoDir, 'symbolic-ref', `refs/heads/${branch}`)).toBe('refs/heads/main');
}, 30_000);

it('keeps a managed branch still checked out in another worktree when finishing recycle cleanup', async () => {
  const { repoDir, head, name, branch, worktreePath } = await initRepo('claimed');
  const { meta, snapshot } = await createSnapshotRecord(repoDir, 'session-claimed', name, branch, worktreePath);
  expect(snapshot).toMatchObject({ head, headRef: `refs/heads/${branch}`, untracked: true });
  const otherPath = path.join(repoDir, '.cindy-worktrees', 'other');
  git(repoDir, 'worktree', 'add', '-q', '--force', '--no-checkout', otherPath, branch);
  git(repoDir, 'worktree', 'remove', worktreePath);

  expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
  expect(git(repoDir, 'rev-parse', '--verify', `refs/heads/${branch}`)).toBe(head);
  expect(git(otherPath, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${branch}`);
}, 30_000);

it('revokes ownership before deleting a custom ref and rejects same-tip recreation', async () => {
  const { repoDir, head, name, worktreePath } = await initRepo('custom');
  const branch = 'feature/' + name;
  git(worktreePath, 'branch', '-m', branch);
  const { meta } = await createSnapshotRecord(repoDir, 'custom', name, branch, worktreePath, branch);
  git(repoDir, 'worktree', 'remove', worktreePath);
  expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
  expect(git(repoDir, 'branch', '--list', branch)).toBe('');
  expect((await readRecycleRecord(worktreePath))?.branchOwnership).toBe('revoked');
  git(repoDir, 'branch', branch, head);
  await expect(restoreRecordedWorktree('custom', worktreePath)).rejects.toThrow('手动');
  expect(git(repoDir, 'rev-parse', 'refs/heads/' + branch)).toBe(head);
  expect((await readRecycleRecord(worktreePath))?.snapshot?.head).toBe(head);
}, 30_000);

it('keeps the retained branch and snapshot when continuity cannot be proven', async () => {
  const { repoDir, name, worktreePath } = await initRepo('retained');
  const branch = 'users/q/' + name;
  git(worktreePath, 'branch', '-m', branch);
  git(worktreePath, 'commit', '--allow-empty', '-qm', 'unique');
  const head = git(worktreePath, 'rev-parse', 'HEAD');
  const { meta } = await createSnapshotRecord(repoDir, 'retained', name, branch, worktreePath, branch);
  git(repoDir, 'worktree', 'remove', worktreePath);
  expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
  expect((await readRecycleRecord(worktreePath))?.branchOwnership).toBe('retained');
  git(repoDir, 'branch', '-m', branch, 'manual-backup');
  git(repoDir, 'branch', branch, head);
  await expect(restoreRecordedWorktree('retained', worktreePath)).rejects.toThrow('手动');
  expect(git(repoDir, 'rev-parse', 'refs/heads/' + branch)).toBe(head);
  expect((await readRecycleRecord(worktreePath))?.snapshot?.head).toBe(head);
}, 30_000);

it('atomically recreates an absent custom branch in a new generation', async () => {
  const { repoDir, name, worktreePath, head } = await initRepo('restore');
  const branch = 'feature/' + name;
  git(worktreePath, 'branch', '-m', branch);
  const { meta } = await createSnapshotRecord(repoDir, 'restore', name, branch, worktreePath, branch);
  git(repoDir, 'worktree', 'remove', worktreePath);
  expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
  expect(git(repoDir, 'branch', '--list', branch)).toBe('');
  expect(await restoreRecordedWorktree('restore', worktreePath)).toBe(true);
  expect(store.get('restore')?.managedBranch).toBe(branch);
  expect(store.get('restore')?.generation).not.toBe(meta.generation);
  expect(git(worktreePath, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + branch);
  expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(head);
}, 30_000);

it.each(['registered', 'drifted', 'unregistered'])('checks real branch ownership before idle cleanup for %s', async mode => {
  const { repoDir, name, worktreePath, head } = await initRepo(mode);
  const branch = 'feature/' + name;
  git(worktreePath, 'branch', '-m', branch);
  if (mode !== 'unregistered') {
    await store.set(mode, {
      sessionId: mode, name, branch, managedBranch: branch, generation: randomUUID(), path: worktreePath,
      sourceBranch: 'main', baseRepo: repoDir, ownerStamp: { dataOwnerId: OWNER_ID }, createdAt: new Date().toISOString(),
    }, undefined, { syncDb: false });
  }
  if (mode === 'drifted') git(worktreePath, 'switch', '-c', 'feature/manual');
  const result = await cleanupIdleWorktrees({
    baseRepo: repoDir, paths: [worktreePath], allowUnpushed: false, deleteMergedBranches: true,
  }, {
    withLegacyGuard: withLegacyWorktreeRuntimeGuard,
    readActiveSessionPaths: async () => [], readDefaultRef: async () => 'refs/heads/main',
    listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
    estimateDiskBytes: async () => ({ bytes: 0, approximate: false }),
  });
  if (mode === 'registered') {
    expect(result.results[0], JSON.stringify(result.results)).toMatchObject({ ok: true, branchDeleted: true });
    expect(git(repoDir, 'branch', '--list', branch)).toBe('');
  } else {
    expect(result.results[0].branchDeleted).not.toBe(true);
    expect(git(repoDir, 'rev-parse', 'refs/heads/' + branch)).toBe(head);
    if (mode === 'drifted') expect(git(repoDir, 'rev-parse', 'refs/heads/feature/manual')).toBe(head);
  }
}, 30_000);
