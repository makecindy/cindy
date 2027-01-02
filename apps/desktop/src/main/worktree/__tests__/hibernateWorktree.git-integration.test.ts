import * as gitOps from '../gitExec';
import * as lfsRecovery from '../restoreRecoveryLfsCore';
import { estimateHibernationSavings } from '../hibernateWorktreeCore';
import { lfsRecoveryDirectory } from '../restoreRecoveryLfsCore';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (value: string) => value,
}));

vi.mock('../legacyRuntimeGuard', () => ({
  withLegacyWorktreeRuntimeGuard: <T>(task: (guardHeld: () => boolean) => Promise<T>) => task(() => true),
}));

const liveRefsMock = vi.hoisted(() => ({
  paths: new Set<string>() as ReadonlySet<string> | null,
}));

vi.mock('../liveSessionRefs', async () => {
  const actual = await vi.importActual<typeof import('../liveSessionRefs')>('../liveSessionRefs');
  return {
    ...actual,
    loadLiveSessionPathKeys: vi.fn(async () => liveRefsMock.paths),
  };
});

import { commitVolatileAppSession } from '../../appSessionState';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { captureWorktreeContent, listSnapshotRefs, SNAPSHOT_REF_PREFIX } from '../contentSnapshot';
import {
  assertNoUncapturedGitDirState,
  findAlreadyHibernatedWorktree,
  hibernateManagedWorktreeWith,
  preflightHibernateManagedWorktree,
  residualFilesCovered,
  verifyDiskInventoryUnchanged,
  type DiskEntry,
  type HibernateFsOps,
} from '../hibernateWorktreeCore';
import { loadLiveSessionPathKeys } from '../liveSessionRefs';
import { newRecycleRecord, readRecycleRecord, writeRecycleRecord } from '../recycleJournal';
import { createScopedDesktopRecycler, recycleManagedWorktree } from '../managedRecycle';
import { restoreRecordedWorktreeWith } from '../restoreRecoveryCore';
import { restoreWorktreeFromPlan } from '../restoreMutation';
import { applyWorktreeSparseProfile, configureWorktreeSparseProfile, requireWorktreeSparseProfile } from '../sparseProfiles';
import type { WorktreeMeta } from '../types';
import * as store from '../worktreeStore';

const OWNER_ID = 'hibernate-git-owner';
let root = '';
let userDataDir = '';
let appDataDir = '';
let sequence = 0;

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

async function createWorktreeFixture(namePrefix = 'wt'): Promise<{
  sessionId: string;
  repoDir: string;
  worktreePath: string;
  branch: string;
  meta: WorktreeMeta;
}> {
  const suffix = `${namePrefix}-${++sequence}`;
  const repoDir = path.join(root, `repo-${suffix}`);
  await fs.mkdir(repoDir, { recursive: true });
  git(repoDir, 'init', '-b', 'main');
  await fs.writeFile(path.join(repoDir, 'README.md'), 'base\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'init');

  const worktreeName = `task-${suffix}`;
  const branch = `cindy/${worktreeName}`;
  const worktreePath = path.join(repoDir, '.cindy-worktrees', worktreeName);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  git(repoDir, 'worktree', 'add', '-b', branch, worktreePath, 'main');

  const sessionId = `session-${suffix}`;
  const meta: WorktreeMeta = {
    sessionId,
    name: worktreeName,
    path: worktreePath,
    baseRepo: repoDir,
    branch,
    sourceBranch: 'main',
    createdAt: new Date().toISOString(),
    generation: randomUUID(),
    ownerStamp: { dataOwnerId: OWNER_ID },
  };
  await store.set(sessionId, meta, undefined, { syncDb: false });
  return { sessionId, repoDir, worktreePath, branch, meta };
}

async function runHibernate(meta: WorktreeMeta, options?: { requireClean?: boolean; automatic?: boolean; assertIdleBeforeRemove?: () => void }, fsOps: HibernateFsOps = fs) {
  return hibernateManagedWorktreeWith(
    meta,
    {
      fsOps,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    },
    options,
  );
}

async function runRestore(sessionId: string, worktreePath: string) {
  return restoreRecordedWorktreeWith(sessionId, worktreePath, {
    extractRecoveryArchive: async () => {
      throw new Error('unexpected archive extract');
    },
    inventoryWorktree: async () => ({}),
    verifyRecoveryArchive: async () => {},
    withRuntimeGuard: (task) => task(() => true),
  });
}

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hibernate-git-')));
  userDataDir = path.join(root, 'user-data');
  appDataDir = path.join(root, 'app-data');
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.writeFile(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  configureUserDataDir(userDataDir);
  configureAppDataDir(appDataDir);
  commitVolatileAppSession('cloud', OWNER_ID);
});

beforeEach(() => {
  liveRefsMock.paths = new Set();
});

afterAll(async () => {
  commitVolatileAppSession('signed-out');
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

it('saves staged, unstaged and untracked changes through the guarded Desktop recycler before removing the tree', async () => {
  const { meta, worktreePath, sessionId } = await createWorktreeFixture('remote-worker');
  await fs.writeFile(path.join(worktreePath, 'README.md'), 'staged');
  git(worktreePath, 'add', 'README.md');
  await fs.writeFile(path.join(worktreePath, 'README.md'), 'unstaged');
  await fs.writeFile(path.join(worktreePath, 'local.txt'), 'untracked');
  const check = () => {};
  const recycler = createScopedDesktopRecycler(check);
  expect(await gitOps.withWorktreeGitAdmission(check, () =>
    recycler.recycleManagedWorktree(meta, { canRemove: async () => true }))).toBe(true);
  await expect(fs.lstat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
  await runRestore(sessionId, worktreePath);
  expect(git(worktreePath, 'show', ':README.md')).toBe('staged');
  expect(await fs.readFile(path.join(worktreePath, 'README.md'), 'utf8')).toBe('unstaged');
  expect(await fs.readFile(path.join(worktreePath, 'local.txt'), 'utf8')).toBe('untracked');
}, 30_000);

describe('hibernateWorktreeCore real-Git integration', () => {
  it('restores a recycled sparse worktree without expanding its scope or losing out-of-cone edits', async () => {
    const fixture = await createWorktreeFixture('sparse-recycle');
    const profileFile = path.join(fixture.repoDir, '.cindy', 'worktree-profiles.json');
    await fs.mkdir(path.dirname(profileFile));
    const profileConfig = JSON.stringify({ schema_version: 1, profiles: { docs: { sparse_paths: ['docs'] } } });
    await fs.writeFile(profileFile, profileConfig);
    for (const directory of ['docs', 'assets']) {
      await fs.mkdir(path.join(fixture.worktreePath, directory));
      await fs.writeFile(path.join(fixture.worktreePath, directory, 'file.txt'), 'original\n');
    }
    await fs.writeFile(path.join(fixture.worktreePath, 'assets', 'untouched.txt'), 'not checked out\n');
    git(fixture.worktreePath, 'add', 'docs', 'assets');
    git(fixture.worktreePath, 'commit', '-m', 'Add sparse fixture');
    await configureWorktreeSparseProfile(fixture.worktreePath, await requireWorktreeSparseProfile(fixture.repoDir, 'docs'));
    await fs.mkdir(path.join(fixture.worktreePath, 'assets'), { recursive: true });
    await fs.writeFile(path.join(fixture.worktreePath, 'assets', 'file.txt'), 'retained edit\n');
    await fs.writeFile(path.join(fixture.worktreePath, 'docs', 'file.txt'), 'staged edit\n');
    git(fixture.worktreePath, 'add', 'docs/file.txt');
    await fs.writeFile(path.join(fixture.worktreePath, 'docs', 'file.txt'), 'unstaged edit\n');
    const meta = { ...fixture.meta, sparseProfile: 'docs' };
    await store.set(fixture.sessionId, meta, undefined, { syncDb: false });
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);

    await fs.unlink(profileFile);
    await expect(runRestore(fixture.sessionId, fixture.worktreePath)).rejects.toThrow('docs');
    await expect(fs.lstat(fixture.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readRecycleRecord(fixture.worktreePath, fixture.sessionId))?.phase).toBe('removed');

    await fs.writeFile(profileFile, profileConfig);
    expect(await runRestore(fixture.sessionId, fixture.worktreePath)).toBe(true);
    expect(git(fixture.worktreePath, 'sparse-checkout', 'list')).toBe('docs');
    expect(git(fixture.worktreePath, 'show', ':docs/file.txt')).toBe('staged edit');
    expect(await fs.readFile(path.join(fixture.worktreePath, 'docs', 'file.txt'), 'utf8')).toBe('unstaged edit\n');
    expect(await fs.readFile(path.join(fixture.worktreePath, 'assets', 'file.txt'), 'utf8')).toBe('retained edit\n');
    await expect(fs.lstat(path.join(fixture.worktreePath, 'assets', 'untouched.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(fixture.worktreePath, 'status', '--porcelain').split('\n')).toEqual(['M assets/file.txt', 'MM docs/file.txt']);
    expect(store.get(fixture.sessionId)?.sparseProfile).toBe('docs');
  }, 20_000);

  it('does not fall back to a full checkout when a missing worktree has a stale profile', async () => {
    const fixture = await createWorktreeFixture('missing-sparse');
    await store.set(fixture.sessionId, { ...fixture.meta, sparseProfile: 'removed-profile' }, undefined, { syncDb: false });
    git(fixture.repoDir, 'worktree', 'remove', fixture.worktreePath);
    const plan = {
      status: { state: 'restorable' as const, worktreePath: fixture.worktreePath, hasSnapshot: false },
      parsed: { baseRepo: fixture.repoDir, name: fixture.meta.name },
      branch: fixture.branch,
      sparseProfile: 'removed-profile',
    };
    expect(await restoreWorktreeFromPlan(fixture.sessionId, plan, async () => null)).toMatchObject({
      ok: false, reason: 'git-error', detail: expect.stringContaining('removed-profile'),
    });
    await expect(fs.lstat(fixture.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(store.get(fixture.sessionId)?.sparseProfile).toBe('removed-profile');
  });

  it('hibernates a clean managed worktree preserving local branch, reports idempotency, and supports repeat restore cycles', async () => {
    const f = await createWorktreeFixture('clean');
    const head = git(f.worktreePath, 'rev-parse', 'HEAD');

    const res1 = await runHibernate(f.meta);
    expect(res1).toMatchObject({
      ok: true,
      worktreePath: f.worktreePath,
      baseRepo: f.repoDir,
      branch: f.branch,
      snapshotHead: head,
      dirtyArchived: false,
      alreadyHibernated: false,
      restorable: true,
    });

    await expect(fs.lstat(f.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(f.repoDir, 'rev-parse', '--verify', `refs/heads/${f.branch}`)).toBe(head);
    expect(store.get(f.sessionId)).toBeNull();

    const record = await readRecycleRecord(f.worktreePath, f.sessionId);
    expect(record?.phase).toBe('removed');
    expect(record?.losslessVerify).toEqual({ preserveBranch: true });

    const already = await findAlreadyHibernatedWorktree(f.sessionId, f.worktreePath, OWNER_ID, fs);
    expect(already).toMatchObject({ ok: true, alreadyHibernated: true, restorable: true, branch: f.branch });

    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(git(f.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(f.branch);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');

    await fs.writeFile(path.join(f.worktreePath, 'commit2.txt'), 'round-2\n');
    git(f.worktreePath, 'add', 'commit2.txt');
    git(f.worktreePath, 'commit', '-m', 'second commit');
    const head2 = git(f.worktreePath, 'rev-parse', 'HEAD');

    const restoredMeta = store.get(f.sessionId)!;
    expect(restoredMeta).not.toBeNull();
    const res2 = await runHibernate(restoredMeta);
    expect(res2).toMatchObject({ ok: true, snapshotHead: head2, dirtyArchived: false });
    await expect(fs.lstat(f.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(f.repoDir, 'rev-parse', '--verify', `refs/heads/${f.branch}`)).toBe(head2);

    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(head2);
    expect(await fs.readFile(path.join(f.worktreePath, 'commit2.txt'), 'utf8')).toBe('round-2\n');
  }, 20_000);

  it('keeps private Git undo history and its objects through clean hibernation, garbage collection, and restore', async () => {
    const f = await createWorktreeFixture('git-undo-history');
    git(f.worktreePath, 'commit', '--allow-empty', '-m', 'recoverable commit');
    const undoCommit = git(f.worktreePath, 'rev-parse', 'HEAD');
    git(f.worktreePath, 'reset', '--soft', 'HEAD~1');
    git(f.repoDir, 'reflog', 'expire', '--expire=all', 'refs/heads/' + f.branch);
    const fetchSource = await createWorktreeFixture('fetch-source');
    git(fetchSource.repoDir, 'commit', '--allow-empty', '-m', 'fetch-only commit');
    const fetchedCommit = git(fetchSource.repoDir, 'rev-parse', 'HEAD');
    git(f.worktreePath, 'fetch', '--no-tags', fetchSource.repoDir, 'refs/heads/main');
    expect(git(f.worktreePath, 'rev-parse', 'FETCH_HEAD')).toBe(fetchedCommit);
    expect(git(f.repoDir, 'for-each-ref', '--contains', fetchedCommit)).toBe('');
    const gitDir = git(f.worktreePath, 'rev-parse', '--absolute-git-dir');
    const headLog = await fs.readFile(path.join(gitDir, 'logs', 'HEAD'));
    const origHead = await fs.readFile(path.join(gitDir, 'ORIG_HEAD'));
    const fetchHead = await fs.readFile(path.join(gitDir, 'FETCH_HEAD'));
    expect(git(f.worktreePath, 'rev-parse', 'HEAD@{1}', 'ORIG_HEAD')).toBe([undoCommit, undoCommit].join('\n'));

    expect(await runHibernate(f.meta, { requireClean: true })).toMatchObject({ ok: true, dirtyArchived: false });
    await expect(fs.lstat(f.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    const interrupted = (await readRecycleRecord(f.worktreePath, f.sessionId))!;
    interrupted.phase = 'removing';
    await writeRecycleRecord(interrupted);
    expect(await recycleManagedWorktree(f.meta, { canRemove: async () => true })).toBe(false);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toEqual(interrupted);
    git(f.repoDir, '-c', 'gc.reflogExpire=never', '-c', 'gc.reflogExpireUnreachable=never', 'gc', '--prune=now');
    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);

    const restoredGitDir = git(f.worktreePath, 'rev-parse', '--absolute-git-dir');
    expect(await fs.readFile(path.join(restoredGitDir, 'logs', 'HEAD'))).toEqual(headLog);
    expect(await fs.readFile(path.join(restoredGitDir, 'ORIG_HEAD'))).toEqual(origHead);
    expect(await fs.readFile(path.join(restoredGitDir, 'FETCH_HEAD'))).toEqual(fetchHead);
    expect(git(f.worktreePath, 'rev-parse', 'HEAD@{1}', 'ORIG_HEAD')).toBe([undoCommit, undoCommit].join('\n'));
    expect(git(f.worktreePath, 'rev-parse', 'FETCH_HEAD')).toBe(fetchedCommit);
    expect(git(f.worktreePath, 'cat-file', '-t', fetchedCommit)).toBe('commit');
    expect(git(f.worktreePath, 'cat-file', '-t', undoCommit)).toBe('commit');
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
  }, 20_000);

  it('keeps the checkout when FETCH_HEAD contains an object the snapshot cannot pin', async () => {
    const f = await createWorktreeFixture('fetch-unsupported');
    const fetchSource = await createWorktreeFixture('fetch-tag-source');
    git(fetchSource.repoDir, 'tag', '-a', 'annotated', '-m', 'annotation');
    git(f.worktreePath, 'fetch', '--no-tags', fetchSource.repoDir, 'refs/tags/annotated');
    expect(git(f.worktreePath, 'cat-file', '-t', 'FETCH_HEAD')).toBe('tag');
    const gitDir = git(f.worktreePath, 'rev-parse', '--absolute-git-dir');
    const fetchedHeadPath = path.join(gitDir, 'FETCH_HEAD');
    const fetchedHead = await fs.readFile(fetchedHeadPath);
    expect(await runHibernate(f.meta)).toMatchObject({
      ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'uncaptured-git-state',
    });
    expect(await fs.readFile(fetchedHeadPath)).toEqual(fetchedHead);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
  }, 20_000);

  it('keeps the checkout when an orphan AUTO_MERGE tree is not in the snapshot', async () => {
    const f = await createWorktreeFixture('orphan-auto-merge');
    const tree = git(f.worktreePath, 'rev-parse', 'HEAD^{tree}');
    git(f.worktreePath, 'update-ref', 'AUTO_MERGE', tree);
    expect(await runHibernate(f.meta)).toMatchObject({
      ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'uncaptured-git-state',
    });
    expect(git(f.worktreePath, 'rev-parse', 'AUTO_MERGE')).toBe(tree);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
  }, 20_000);

  it('keeps the checkout when its Git volume cannot publish private history without overwriting', async () => {
    const f = await createWorktreeFixture('history-without-links');
    const gitDir = git(f.worktreePath, 'rev-parse', '--absolute-git-dir');
    const logPath = path.join(gitDir, 'logs', 'HEAD');
    const log = await fs.readFile(logPath);
    const link = vi.fn(async () => { throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' }); });
    expect(await runHibernate(f.meta, undefined, { ...fs, link })).toMatchObject({
      ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'git-history-publication-unsupported',
    });
    expect(link).toHaveBeenCalledOnce();
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    expect(await fs.readFile(logPath)).toEqual(log);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
  }, 20_000);

  it('archives and losslessly restores dirty tracked, staged, untracked, symlink, and executable files, while requireClean refuses cleanly', async () => {
    const f = await createWorktreeFixture('dirty');
    await fs.writeFile(path.join(f.worktreePath, 'README.md'), 'modified tracked\n');
    await fs.writeFile(path.join(f.worktreePath, 'staged.txt'), 'staged content\n');
    git(f.worktreePath, 'add', 'staged.txt');
    await fs.writeFile(path.join(f.worktreePath, 'untracked.txt'), 'untracked content\n');
    const scriptPath = path.join(f.worktreePath, 'run.sh');
    await fs.writeFile(scriptPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    await fs.chmod(scriptPath, 0o755);
    await fs.symlink('README.md', path.join(f.worktreePath, 'link-to-readme'));

    const refused = await runHibernate(f.meta, { requireClean: true });
    expect(refused).toMatchObject({ ok: false, code: 'WORKTREE_DIRTY', reason: 'dirty-worktree' });
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);

    const archived = await runHibernate(f.meta, { requireClean: false });
    expect(archived).toMatchObject({ ok: true, dirtyArchived: true, restorable: true });
    await expect(fs.lstat(f.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });

    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('modified tracked\n');
    expect(await fs.readFile(path.join(f.worktreePath, 'staged.txt'), 'utf8')).toBe('staged content\n');
    expect(await fs.readFile(path.join(f.worktreePath, 'untracked.txt'), 'utf8')).toBe('untracked content\n');
    expect(await fs.readlink(path.join(f.worktreePath, 'link-to-readme'))).toBe('README.md');
    if (process.platform !== 'win32') {
      const mode = (await fs.lstat(path.join(f.worktreePath, 'run.sh'))).mode;
      expect((mode & 0o111) !== 0).toBe(true);
    }
    expect(git(f.worktreePath, 'diff', '--cached', '--name-only')).toBe('staged.txt');
  }, 20_000);

  it('keeps a POSIX file whose private permissions Git checkout cannot reproduce', async () => {
    if (process.platform === 'win32') return;
    const fixture = await createWorktreeFixture('private-mode');
    const readme = path.join(fixture.worktreePath, 'README.md');
    await fs.chmod(readme, 0o600);
    expect(await runHibernate(fixture.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'file-permissions-mismatch',
    });
    expect((await fs.lstat(readme, { bigint: true })).mode & 0o777n).toBe(0o600n);
    expect(await fs.readFile(readme, 'utf8')).toBe('base\n');
    expect(await readRecycleRecord(fixture.worktreePath, fixture.sessionId)).toBeNull();
    expect((await listSnapshotRefs(fixture.repoDir)).size).toBe(0);
  });

  it.each([true, false])('keeps a private POSIX directory with an otherwise reproducible file (root: %s)', async (atRoot) => {
    if (process.platform === 'win32') return;
    const fixture = await createWorktreeFixture('private-dir');
    const directory = atRoot ? fixture.worktreePath : path.join(fixture.worktreePath, 'private');
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, 'note.txt');
    await fs.writeFile(file, 'private\n');
    await fs.chmod(file, 0o644);
    await fs.chmod(directory, 0o700);
    expect(await runHibernate(fixture.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'directory-permissions-mismatch',
    });
    expect((await fs.lstat(directory, { bigint: true })).mode & 0o777n).toBe(0o700n);
    expect(await fs.readFile(file, 'utf8')).toBe('private\n');
    expect(await readRecycleRecord(fixture.worktreePath, fixture.sessionId)).toBeNull();
  });

  it('keeps a standard worktree when its parent would add setgid at restore', async () => {
    if (process.platform === 'win32') return;
    const fixture = await createWorktreeFixture('setgid-parent');
    const parent = path.dirname(fixture.worktreePath);
    await fs.chmod(fixture.worktreePath, 0o755);
    const wrappedFs: HibernateFsOps = {
      ...fs,
      lstat: (async (...args: Parameters<typeof fs.lstat>) => {
        const stat = await (fs.lstat as (...params: Parameters<typeof fs.lstat>) => ReturnType<typeof fs.lstat>)(...args);
        if (String(args[0]) === parent && typeof stat?.mode === 'bigint') stat.mode |= 0o2000n;
        return stat;
      }) as HibernateFsOps['lstat'],
    };
    expect(await runHibernate(fixture.meta, undefined, wrappedFs)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'directory-permissions-mismatch',
    });
    expect(await fs.readFile(path.join(fixture.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
    expect(await readRecycleRecord(fixture.worktreePath, fixture.sessionId)).toBeNull();
  });

  it.each(['fresh', 'reserved', 'legacy'] as const)('restores POSIX permissions across retries and journal versions (%s)', async (scenario) => {
    if (process.platform === 'win32') return;
    const fixture = await createWorktreeFixture('checkout-mode');
    const readme = path.join(fixture.worktreePath, 'README.md');
    const directory = path.join(fixture.worktreePath, 'scripts');
    const executable = path.join(directory, 'run.sh');
    await fs.chmod(fixture.worktreePath, 0o755);
    await fs.chmod(readme, 0o644);
    await fs.mkdir(directory);
    await fs.chmod(directory, 0o755);
    await fs.writeFile(executable, 'exit 0\n');
    await fs.chmod(executable, 0o755);
    expect(await runHibernate(fixture.meta)).toMatchObject({ ok: true });
    const record = await readRecycleRecord(fixture.worktreePath, fixture.sessionId);
    expect(record).toMatchObject({ losslessVerify: { preserveBranch: true }, standardPosixCheckoutPermissions: true });
    if (!record) throw new Error('expected a hibernated worktree journal');
    if (scenario === 'legacy') {
      delete record.standardPosixCheckoutPermissions;
      await writeRecycleRecord(record);
    } else if (scenario === 'reserved') {
      record.phase = 'restoring';
      record.directoryIdentity = null;
      await writeRecycleRecord(record);
      await fs.mkdir(fixture.worktreePath);
      await fs.chmod(fixture.worktreePath, 0o755);
    }
    expect(await runRestore(fixture.sessionId, fixture.worktreePath)).toBe(true);
    const expectedMask = scenario === 'legacy' ? BigInt(process.umask()) : 0o022n;
    expect((await fs.lstat(readme, { bigint: true })).mode & 0o777n).toBe(0o666n & ~expectedMask);
    for (const target of [fixture.worktreePath, directory, executable]) {
      expect((await fs.lstat(target, { bigint: true })).mode & 0o777n).toBe(0o777n & ~expectedMask);
    }
  }, 20_000);

  it('rejects POSIX executable-bit mismatch even when core.filemode is false', async () => {
    if (process.platform === 'win32') return;
    const f = await createWorktreeFixture('filemode');
    git(f.repoDir, 'config', 'core.filemode', 'false');
    await fs.chmod(path.join(f.worktreePath, 'README.md'), 0o755);

    const res = await runHibernate(f.meta);
    expect(res).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'executable-mode-mismatch',
    });
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
  }, 20_000);

  it('rolls back before removing a worktree when the IM task becomes active during hibernation', async () => {
    const f = await createWorktreeFixture('idle-cancel');
    const assertIdleBeforeRemove = vi.fn(() => { throw new Error('IM task resumed'); });
    await expect(runHibernate(f.meta, { requireClean: true, assertIdleBeforeRemove })).rejects.toThrow('IM task resumed');
    expect(assertIdleBeforeRemove).toHaveBeenCalled();
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
  }, 20_000);

  it.each(['hydrated', 'sparse', 'pointer', 'tampered', 'mirror', 'isolated', 'packed', 'legacy', 'full', 'receipt', 'collision', 'interrupted'] as const)('validates LFS %s bytes and restores from a private object directory with no LFS cache', async (scenario) => {
    const f = await createWorktreeFixture('lfs');
    const data = Buffer.alloc(256 * 1024 + 7, 0x81);
    const sha = createHash('sha256').update(data).digest('hex');
    const pointer = Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:' + sha + '\nsize ' + data.length + '\n');
    const file = path.join(f.worktreePath, 'model space.bin');
    const expected = scenario === 'pointer' ? pointer : data;
    const clean = path.join(f.repoDir, 'lfs-clean.cjs');
    await fs.writeFile(clean, 'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(' + JSON.stringify(pointer.toString()) + '));');
    git(f.repoDir, 'config', 'filter.lfs.clean', 'node "' + clean.replaceAll('\\', '/') + '"');
    git(f.repoDir, 'config', 'filter.lfs.smudge', 'exit 1');
    git(f.repoDir, 'config', 'filter.lfs.required', 'true');
    await fs.writeFile(path.join(f.worktreePath, '.gitattributes'), '*.bin filter=lfs -text\n');
    await fs.writeFile(file, expected);
    git(f.worktreePath, 'add', '.gitattributes', 'model space.bin');
    if (scenario === 'sparse') {
      await fs.mkdir(path.join(f.worktreePath, 'omitted'));
      await fs.writeFile(path.join(f.worktreePath, 'omitted', 'asset.txt'), 'outside\n');
      git(f.worktreePath, 'add', 'omitted');
    }
    git(f.worktreePath, 'commit', '-m', 'add LFS pointer');
    if (scenario === 'sparse') {
      await fs.mkdir(path.join(f.repoDir, '.cindy'));
      await fs.writeFile(path.join(f.repoDir, '.cindy', 'worktree-profiles.json'), JSON.stringify({
        schema_version: 1, profiles: { docs: { sparse_paths: ['docs'] } },
      }));
      await configureWorktreeSparseProfile(f.worktreePath, await requireWorktreeSparseProfile(f.repoDir, 'docs'));
      f.meta.sparseProfile = 'docs';
      await store.set(f.sessionId, f.meta, undefined, { syncDb: false });
      await expect(fs.access(path.join(f.worktreePath, 'omitted', 'asset.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const head = git(f.worktreePath, 'rev-parse', 'HEAD');
    if (scenario === 'hydrated') {
      expect(await runHibernate(f.meta, { requireClean: true, automatic: true })).toMatchObject({
        ok: false, reason: 'low-reclaimable-space',
      });
      expect((await fs.readFile(file)).equals(expected)).toBe(true);
      expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    }
    if (scenario === 'full') {
      const stat = await fs.statfs(f.repoDir, { bigint: true });
      const space = vi.spyOn(fs, 'statfs').mockResolvedValue({ ...stat, bavail: 0n });
      try {
        expect(await runHibernate(f.meta, { requireClean: true })).toMatchObject({ ok: false, reason: 'lfs-backup-failed' });
        expect((await fs.readFile(file)).equals(expected)).toBe(true);
        expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
      } finally { space.mockRestore(); }
      return;
    }
    if (scenario === 'mirror') git(f.repoDir, 'config', 'remote.replica.mirror', 'true');
    if (scenario === 'tampered') {
      const tampered = Buffer.alloc(data.length, 0x82);
      await fs.writeFile(file, tampered);
      expect(await runHibernate(f.meta, { requireClean: true })).toMatchObject({ ok: false, reason: 'lfs-unsupported' });
      expect((await fs.readFile(file)).equals(tampered)).toBe(true);
      expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
      return;
    }
    if (scenario === 'packed' || scenario === 'pointer') {
      const readme = git(f.repoDir, 'rev-parse', 'HEAD:README.md');
      git(f.repoDir, 'gc', '--prune=now');
      await expect(fs.stat(path.join(f.repoDir, '.git', 'objects', readme.slice(0, 2), readme.slice(2))))
        .rejects.toMatchObject({ code: 'ENOENT' });
    }
    const unrelated = path.join(f.repoDir, '.git', 'refs', 'broken');
    if (scenario === 'isolated') await fs.writeFile(unrelated, 'invalid\n');
    const backup = vi.spyOn(lfsRecovery, 'pinLfsRecovery');
    try {
      const hibernated = await runHibernate(f.meta, { requireClean: true });
      const rejected = backup.mock.settledResults.find(result => result.type === 'rejected');
      if (rejected) throw rejected.value;
      expect(hibernated, JSON.stringify(hibernated)).toMatchObject({ ok: true, dirtyArchived: false });
    } finally {
      backup.mockRestore();
    }
    const record = await readRecycleRecord(f.worktreePath, f.sessionId);
    const objects = lfsRecoveryDirectory(record!.snapshot!);
    const raw = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
    expect(record?.losslessVerify?.lfsTree).toBeTruthy();
    expect(git(f.repoDir, 'rev-parse', record!.snapshot!.ref + '^{tree}')).toBe(record!.snapshot!.tree);
    expect(() => git(f.repoDir, 'cat-file', '-e', raw)).toThrow();
    expect((await fs.stat(objects)).isDirectory()).toBe(true);
    if (scenario !== 'isolated') git(f.repoDir, 'gc', '--prune=now');
    if (scenario === 'legacy') await fs.rm(path.join(objects, 'recovery.git'), { recursive: true });
    const env = await lfsRecovery.lfsRecoveryEnv(f.repoDir, record!.snapshot!, record!.losslessVerify!.lfsTree!);
    expect(env.GIT_DIR).toBe(path.join(objects, 'recovery.git'));
    await fs.rm(clean);
    if (scenario === 'collision') {
      const execute = gitOps.gitExec;
      const checkout = vi.spyOn(gitOps, 'gitExec').mockImplementation(async (args, cwd, options) => {
        if (args.includes('checkout-index') && options?.extraEnv?.GIT_DIR === env.GIT_DIR) {
          await fs.writeFile(file, expected, { flag: 'wx' });
        }
        return execute(args, cwd, options);
      });
      try {
        await expect(runRestore(f.sessionId, f.worktreePath)).rejects.toMatchObject({ exitCode: 1 });
      } finally { checkout.mockRestore(); }
      expect((await readRecycleRecord(f.worktreePath, f.sessionId))?.phase).toBe('restoring');
      expect(git(f.repoDir, 'rev-parse', record!.snapshot!.ref)).toBe(record!.snapshot!.commit);
      expect((await fs.readFile(file)).equals(expected)).toBe(true);
      await fs.writeFile(file, 'local change');
      expect(await runRestore(f.sessionId, f.worktreePath)).toBe(false);
      expect(await fs.readFile(file, 'utf8')).toBe('local change');
      expect((await fs.stat(objects)).isDirectory()).toBe(true);
      await fs.writeFile(file, expected);
    }
    if (scenario === 'interrupted') {
      const original = lfsRecovery.restoreLfsFiles;
      const partial = vi.spyOn(lfsRecovery, 'restoreLfsFiles').mockImplementationOnce(async (...args) => {
        await original(...args);
        await fs.unlink(file);
        throw new Error('interrupted during checkout');
      });
      try {
        expect(await runRestore(f.sessionId, f.worktreePath).catch(() => false)).toBe(false);
        expect(partial).toHaveBeenCalledOnce();
        expect(await fs.readFile(path.join(f.worktreePath, '.gitattributes'), 'utf8')).toContain('filter=lfs');
        expect((await fs.stat(objects)).isDirectory()).toBe(true);
      } finally {
        partial.mockRestore();
      }
    }
    if (scenario === 'receipt') {
      const receipt = path.join(objects, 'receipt');
      const saved = await fs.readFile(receipt);
      await fs.writeFile(receipt, 'wrong snapshot');
      expect(await runRestore(f.sessionId, f.worktreePath)).toBe(false);
      expect((await fs.stat(objects)).isDirectory()).toBe(true);
      expect(git(f.repoDir, 'rev-parse', record!.snapshot!.ref)).toBe(record!.snapshot!.commit);
      await fs.writeFile(receipt, saved);
    }
    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect((await fs.readFile(file)).equals(expected)).toBe(true);
    if (scenario === 'sparse') {
      await expect(fs.access(path.join(f.worktreePath, 'omitted', 'asset.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(f.worktreePath, 'ls-files', '-v', '--', 'omitted/asset.txt')).toBe('S omitted/asset.txt');
    }
    if (scenario === 'isolated') expect(await fs.readFile(unrelated, 'utf8')).toBe('invalid\n');
    expect(git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(f.worktreePath, 'branch', '--show-current')).toBe(f.branch);
    expect(git(f.worktreePath, 'show', ':model space.bin')).toBe(pointer.toString().trim());
    expect(git(f.worktreePath, 'config', 'filter.lfs.required')).toBe('true');
    expect(() => git(f.repoDir, 'cat-file', '-e', raw)).toThrow();
    await expect(fs.stat(objects)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
  }, 60_000);

  it('fails closed on Git LFS tracked worktrees without deleting checkout or writing recovery journal', async () => {
    const f = await createWorktreeFixture('lfs-reject');
    await fs.writeFile(path.join(f.worktreePath, '.gitattributes'), '*.bin filter=lfs\n');
    await fs.writeFile(path.join(f.worktreePath, 'model.bin'), Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]));
    git(f.worktreePath, 'add', '.gitattributes', 'model.bin');
    git(f.worktreePath, 'commit', '-m', 'add lfs attr');

    const res = await runHibernate(f.meta);
    expect(res).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'lfs-unsupported',
    });
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'model.bin'))).toEqual(Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]));
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
  }, 20_000);

  it('fails closed on empty dirs, ignored files, nested git repos, unmerged index, and active git operations', async () => {
    const fEmpty = await createWorktreeFixture('empty');
    await fs.mkdir(path.join(fEmpty.worktreePath, 'empty-dir'));
    expect(await runHibernate(fEmpty.meta)).toMatchObject({ ok: false, reason: 'empty-directory' });

    const fIgnored = await createWorktreeFixture('ignored');
    await fs.writeFile(path.join(fIgnored.worktreePath, '.gitignore'), 'local.log\n');
    git(fIgnored.worktreePath, 'add', '.gitignore');
    git(fIgnored.worktreePath, 'commit', '-m', 'ignore');
    await fs.writeFile(path.join(fIgnored.worktreePath, 'local.log'), 'secret build output\n');
    expect(await runHibernate(fIgnored.meta)).toMatchObject({ ok: false, reason: 'ignored-files' });

    const fNested = await createWorktreeFixture('nested');
    const nestedRepo = path.join(fNested.worktreePath, 'subrepo');
    await fs.mkdir(nestedRepo);
    git(nestedRepo, 'init', '-b', 'main');
    expect(await runHibernate(fNested.meta)).toMatchObject({ ok: false, reason: 'nested-repository' });

    const fConflict = await createWorktreeFixture('conflict');
    git(fConflict.repoDir, 'checkout', '-b', 'side');
    await fs.writeFile(path.join(fConflict.repoDir, 'README.md'), 'side change\n');
    git(fConflict.repoDir, 'commit', '-am', 'side');
    await fs.writeFile(path.join(fConflict.worktreePath, 'README.md'), 'worktree change\n');
    git(fConflict.worktreePath, 'commit', '-am', 'wt');
    expect(() => git(fConflict.worktreePath, 'merge', 'side')).toThrow();
    expect(await runHibernate(fConflict.meta)).toMatchObject({ ok: false, reason: 'active-git-operation' });
    const wtGitDir = git(fConflict.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    await fs.rm(path.join(wtGitDir, 'MERGE_HEAD'), { force: true });
    await fs.rm(path.join(wtGitDir, 'MERGE_MSG'), { force: true });
    await fs.rm(path.join(wtGitDir, 'MERGE_MODE'), { force: true });
    await fs.rm(path.join(wtGitDir, 'AUTO_MERGE'), { force: true });
    expect(await runHibernate(fConflict.meta)).toMatchObject({ ok: false, reason: 'unmerged-index' });
  }, 20_000);

  it('fails closed on keep sentinel, custom filters, EOL conversion, submodules, live refs, and unmanaged paths', async () => {
    const fKeep = await createWorktreeFixture('keep');
    await fs.writeFile(path.join(fKeep.worktreePath, '.worktree-keep'), '');
    expect(await runHibernate(fKeep.meta)).toMatchObject({ ok: false, code: 'WORKTREE_KEPT', reason: 'keep-sentinel' });

    const fFilter = await createWorktreeFixture('filter');
    await fs.writeFile(path.join(fFilter.worktreePath, '.gitattributes'), '*.txt filter=custom\n');
    await fs.writeFile(path.join(fFilter.worktreePath, 'a.txt'), 'hello\n');
    git(fFilter.worktreePath, 'add', '.gitattributes', 'a.txt');
    git(fFilter.worktreePath, 'commit', '-m', 'custom filter');
    expect(await runHibernate(fFilter.meta)).toMatchObject({ ok: false, reason: 'unsupported-transform' });

    const fEol = await createWorktreeFixture('eol');
    git(fEol.repoDir, 'config', 'core.autocrlf', 'true');
    expect(await runHibernate(fEol.meta)).toMatchObject({ ok: false, reason: 'unsupported-eol-transform' });

    const fSub = await createWorktreeFixture('sub');
    const subSource = path.join(root, 'sub-source');
    await fs.mkdir(subSource, { recursive: true });
    git(subSource, 'init', '-b', 'main');
    await fs.writeFile(path.join(subSource, 's.txt'), 'sub\n');
    git(subSource, 'add', '.');
    git(subSource, 'commit', '-m', 'sub init');
    git(fSub.worktreePath, '-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'vendor');
    git(fSub.worktreePath, 'commit', '-m', 'add submodule');
    expect(await runHibernate(fSub.meta)).toMatchObject({ ok: false, reason: 'submodule-unsupported' });

    const fRef = await createWorktreeFixture('ref');
    liveRefsMock.paths = new Set([fRef.worktreePath]);
    expect(await runHibernate(fRef.meta)).toMatchObject({ ok: false, code: 'WORKTREE_REFERENCED' });

    const fUnmanaged = await createWorktreeFixture('unmanaged');
    const fakeMeta: WorktreeMeta = { ...fUnmanaged.meta, path: fUnmanaged.repoDir };
    expect(await preflightHibernateManagedWorktree(fakeMeta, OWNER_ID, fs)).toMatchObject({
      ok: false,
      code: 'WORKTREE_NOT_MANAGED',
    });
  }, 20_000);

  it('aborts before destructive git removal when admission is revoked right before deletion', async () => {
    const f = await createWorktreeFixture('revoke');
    let revoked = false;
    let canHibernateCalls = 0;
    const res = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {
        if (revoked) throw new Error('admission revoked before remove');
      },
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => {
        canHibernateCalls += 1;
        if (canHibernateCalls >= 2) {
          setTimeout(() => {
            revoked = true;
          }, 0);
          revoked = true;
        }
        return { ok: true };
      },
    });
    expect(res).toMatchObject({ ok: false, code: 'OWNER_CHANGED', reason: 'admission-revoked' });
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
  }, 20_000);

  it('rejects Windows native EOL conversion for LF files with text=auto before deletion, while allowing explicit core.eol=lf', async () => {
    const f = await createWorktreeFixture('win-native-eol');
    await fs.writeFile(path.join(f.worktreePath, '.gitattributes'), '* text=auto\n');
    await fs.writeFile(path.join(f.worktreePath, 'lf.txt'), 'line1\nline2\n');
    git(f.worktreePath, 'add', '.gitattributes', 'lf.txt');
    git(f.worktreePath, 'commit', '-m', 'text auto lf');

    const winBlocked = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
      platform: 'win32',
    });
    expect(winBlocked).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'unsupported-eol-transform',
    });
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();

    git(f.repoDir, 'config', 'core.eol', 'lf');
    const winExplicitLf = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
      platform: 'win32',
    });
    expect(winExplicitLf).toMatchObject({ ok: true, restorable: true });
    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'lf.txt'), 'utf8')).toBe('line1\nline2\n');

    const fLegacy = await createWorktreeFixture('win-legacy-crlf');
    await fs.writeFile(path.join(fLegacy.worktreePath, '.gitattributes'), '*.txt crlf\n');
    await fs.writeFile(path.join(fLegacy.worktreePath, 'legacy.txt'), 'a\nb\n');
    git(fLegacy.worktreePath, 'add', '.gitattributes', 'legacy.txt');
    git(fLegacy.worktreePath, 'commit', '-m', 'legacy crlf attr');
    const legacyWinBlocked = await hibernateManagedWorktreeWith(fLegacy.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
      platform: 'win32',
    });
    expect(legacyWinBlocked).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'unsupported-eol-transform',
    });
    expect((await fs.lstat(fLegacy.worktreePath)).isDirectory()).toBe(true);
  }, 20_000);

  it('fails closed on uncaptured per-worktree gitdir state (bisect, config.worktree, orphan REBASE_HEAD, private refs)', async () => {
    const fBisect = await createWorktreeFixture('gitdir-bisect');
    await fs.writeFile(path.join(fBisect.worktreePath, 'README.md'), 'second\n');
    git(fBisect.worktreePath, 'commit', '-am', 'second');
    git(fBisect.worktreePath, 'bisect', 'start', 'HEAD', 'HEAD~1');
    const bisectGitDir = git(fBisect.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    expect(await runHibernate(fBisect.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect((await fs.lstat(path.join(bisectGitDir, 'BISECT_START'))).isFile()).toBe(true);
    expect((await fs.lstat(fBisect.worktreePath)).isDirectory()).toBe(true);
    git(fBisect.worktreePath, 'bisect', 'reset');

    const fConfig = await createWorktreeFixture('gitdir-config-worktree');
    git(fConfig.repoDir, 'config', 'extensions.worktreeConfig', 'true');
    git(fConfig.worktreePath, 'config', '--worktree', 'user.name', 'Worktree Local');
    const configGitDir = git(fConfig.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    expect(await runHibernate(fConfig.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect((await fs.lstat(path.join(configGitDir, 'config.worktree'))).isFile()).toBe(true);
    expect((await fs.lstat(fConfig.worktreePath)).isDirectory()).toBe(true);

    const fOrphanRebase = await createWorktreeFixture('gitdir-orphan-rebase');
    const orphanGitDir = git(fOrphanRebase.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    const headOid = git(fOrphanRebase.worktreePath, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(orphanGitDir, 'REBASE_HEAD'), `${headOid}\n`);
    expect(await runHibernate(fOrphanRebase.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect(await fs.readFile(path.join(orphanGitDir, 'REBASE_HEAD'), 'utf8')).toBe(`${headOid}\n`);
    expect((await fs.lstat(fOrphanRebase.worktreePath)).isDirectory()).toBe(true);

    const fPrivateRef = await createWorktreeFixture('gitdir-private-ref');
    const refGitDir = git(fPrivateRef.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    const privateRefFile = path.join(refGitDir, 'refs', 'worktree', 'pin');
    await fs.mkdir(path.dirname(privateRefFile), { recursive: true });
    await fs.writeFile(privateRefFile, `${git(fPrivateRef.worktreePath, 'rev-parse', 'HEAD')}\n`);
    expect(await runHibernate(fPrivateRef.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect((await fs.lstat(privateRefFile)).isFile()).toBe(true);

    const fSquash = await createWorktreeFixture('gitdir-squash-msg');
    git(fSquash.repoDir, 'checkout', '-b', 'feature-squash');
    await fs.writeFile(path.join(fSquash.repoDir, 'squash.txt'), 'from-squash\n');
    git(fSquash.repoDir, 'add', 'squash.txt');
    git(fSquash.repoDir, 'commit', '-m', 'squash commit');
    git(fSquash.repoDir, 'checkout', 'main');
    git(fSquash.worktreePath, 'merge', '--squash', 'feature-squash');
    const squashGitDir = git(fSquash.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    expect((await fs.lstat(path.join(squashGitDir, 'SQUASH_MSG'))).isFile()).toBe(true);
    expect(await runHibernate(fSquash.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect((await fs.lstat(path.join(squashGitDir, 'SQUASH_MSG'))).isFile()).toBe(true);

    const fOrphanMergeMsg = await createWorktreeFixture('gitdir-orphan-merge-msg');
    const mergeMsgGitDir = git(fOrphanMergeMsg.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    await fs.writeFile(path.join(mergeMsgGitDir, 'MERGE_MSG'), 'prepared merge message\n');
    expect(await runHibernate(fOrphanMergeMsg.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect(await fs.readFile(path.join(mergeMsgGitDir, 'MERGE_MSG'), 'utf8')).toBe('prepared merge message\n');

    const fLocked = await createWorktreeFixture('gitdir-locked');
    git(fLocked.repoDir, 'worktree', 'lock', fLocked.worktreePath);
    expect(await runHibernate(fLocked.meta)).toMatchObject({ ok: false });
    expect((await fs.lstat(fLocked.worktreePath)).isDirectory()).toBe(true);
    git(fLocked.repoDir, 'worktree', 'unlock', fLocked.worktreePath);

    const fSparseInfo = await createWorktreeFixture('gitdir-info-sparse');
    const sparseGitDir = git(fSparseInfo.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    await fs.mkdir(path.join(sparseGitDir, 'info'), { recursive: true });
    await fs.writeFile(path.join(sparseGitDir, 'info', 'sparse-checkout'), '/*\n');
    expect(await runHibernate(fSparseInfo.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });

    const fNonEmptyRr = await createWorktreeFixture('gitdir-merge-rr');
    const rrGitDir = git(fNonEmptyRr.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    await fs.writeFile(path.join(rrGitDir, 'MERGE_RR'), 'active-rerere-entry\n');
    expect(await runHibernate(fNonEmptyRr.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });

    const fCaseRefs = await createWorktreeFixture('gitdir-case-refs');
    const caseRefsGitDir = git(fCaseRefs.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    await fs.rm(path.join(caseRefsGitDir, 'refs'), { recursive: true, force: true });
    await fs.mkdir(path.join(caseRefsGitDir, 'Refs'), { recursive: true });
    expect(await assertNoUncapturedGitDirState(caseRefsGitDir, fs, { platform: 'linux' })).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    await fs.writeFile(path.join(caseRefsGitDir, 'Refs', 'pin'), `${git(fCaseRefs.worktreePath, 'rev-parse', 'HEAD')}\n`);
    expect(await assertNoUncapturedGitDirState(caseRefsGitDir, fs, { platform: 'win32' })).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect(await runHibernate(fCaseRefs.meta)).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect((await fs.lstat(path.join(caseRefsGitDir, 'Refs', 'pin'))).isFile()).toBe(true);
  }, 20_000);

  it('aborts and preserves files when a new unsnapshotted file appears during final coverage hashing', async () => {
    const f = await createWorktreeFixture('late-file-during-verify');
    const lateFilePath = path.join(f.worktreePath, 'late-user-edit.txt');
    let openCount = 0;
    const wrappedFs = {
      ...fs,
      open: async (...args: Parameters<typeof fs.open>) => {
        openCount += 1;
        if (openCount === 2) {
          await fs.writeFile(lateFilePath, 'created-mid-verify\n');
        }
        return fs.open(...args);
      },
    };
    const res = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: wrappedFs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    });
    expect(res).toMatchObject({
      ok: false,
      code: 'WORKTREE_BUSY',
      reason: 'worktree-changed-during-verify',
    });
    expect(await fs.readFile(lateFilePath, 'utf8')).toBe('created-mid-verify\n');
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();

    const fMidGitdir = await createWorktreeFixture('late-gitdir-during-verify');
    const midGitDir = git(fMidGitdir.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    const lateMergeMsgPath = path.join(midGitDir, 'MERGE_MSG');
    let gitdirOpenCount = 0;
    const wrappedGitdirFs = {
      ...fs,
      open: async (...args: Parameters<typeof fs.open>) => {
        gitdirOpenCount += 1;
        if (gitdirOpenCount === 2) {
          await fs.writeFile(lateMergeMsgPath, 'late-merge-msg\n');
        }
        return fs.open(...args);
      },
    };
    const gitdirRes = await hibernateManagedWorktreeWith(fMidGitdir.meta, {
      fsOps: wrappedGitdirFs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    });
    expect(gitdirRes).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'uncaptured-git-state',
    });
    expect(await fs.readFile(lateMergeMsgPath, 'utf8')).toBe('late-merge-msg\n');
    expect((await fs.lstat(fMidGitdir.worktreePath)).isDirectory()).toBe(true);
    expect(await readRecycleRecord(fMidGitdir.worktreePath, fMidGitdir.sessionId)).toBeNull();

    const fMidIndex = await createWorktreeFixture('late-index-during-verify');
    const patchPath = path.join(root, 'index-only.patch');
    await fs.writeFile(
      patchPath,
      [
        'diff --git a/README.md b/README.md',
        '--- a/README.md',
        '+++ b/README.md',
        '@@ -1 +1 @@',
        '-base',
        '+staged-only',
        '',
      ].join('\n'),
    );
    let indexOpenCount = 0;
    const wrappedIndexFs = {
      ...fs,
      open: async (...args: Parameters<typeof fs.open>) => {
        indexOpenCount += 1;
        if (indexOpenCount === 2) {
          git(fMidIndex.worktreePath, 'apply', '--cached', patchPath);
        }
        return fs.open(...args);
      },
    };
    const indexRes = await hibernateManagedWorktreeWith(fMidIndex.meta, {
      fsOps: wrappedIndexFs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    });
    expect(indexRes).toMatchObject({
      ok: false,
      code: 'WORKTREE_BUSY',
      reason: 'worktree-changed-before-removal',
    });
    expect((await fs.lstat(fMidIndex.worktreePath)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(fMidIndex.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
    expect(git(fMidIndex.worktreePath, 'diff', '--cached', '--name-only')).toBe('README.md');
    expect(await readRecycleRecord(fMidIndex.worktreePath, fMidIndex.sessionId)).toBeNull();

    const fLateWalkIndex = await createWorktreeFixture('late-walk-index');
    let walkLstatCount = 0;
    let appliedDuringFinalWalk = false;
    const wrappedWalkFs: HibernateFsOps = {
      ...fs,
      lstat: (async (...args: Parameters<typeof fs.lstat>) => {
        if (String(args[0]) === path.join(fLateWalkIndex.worktreePath, 'README.md')) {
          walkLstatCount += 1;
          if (walkLstatCount === 5 && !appliedDuringFinalWalk) {
            appliedDuringFinalWalk = true;
            git(fLateWalkIndex.worktreePath, 'apply', '--cached', patchPath);
          }
        }
        return (fs.lstat as (...a: Parameters<typeof fs.lstat>) => ReturnType<typeof fs.lstat>)(...args);
      }) as HibernateFsOps['lstat'],
    };
    const lateWalkRes = await hibernateManagedWorktreeWith(fLateWalkIndex.meta, {
      fsOps: wrappedWalkFs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    });
    expect(appliedDuringFinalWalk).toBe(true);
    expect(lateWalkRes).toMatchObject({
      ok: false,
      code: 'WORKTREE_BUSY',
      reason: 'worktree-changed-before-removal',
    });
    expect((await fs.lstat(fLateWalkIndex.worktreePath)).isDirectory()).toBe(true);
    expect(git(fLateWalkIndex.worktreePath, 'diff', '--cached', '--name-only')).toBe('README.md');
    expect(await readRecycleRecord(fLateWalkIndex.worktreePath, fLateWalkIndex.sessionId)).toBeNull();
  }, 20_000);

  it.each(['logs/HEAD', 'FETCH_HEAD'])('preserves late %s entries even when HEAD and checkout bytes did not change', async (historyPath) => {
    const f = await createWorktreeFixture('late-undo-history');
    const gitDir = git(f.worktreePath, 'rev-parse', '--absolute-git-dir');
    const historyFile = path.join(gitDir, historyPath);
    const original = historyPath === 'FETCH_HEAD' ? '' : await fs.readFile(historyFile, 'utf8');
    const head = git(f.worktreePath, 'rev-parse', 'HEAD');
    const addition = historyPath === 'FETCH_HEAD' ? head + '\t\tlate fetch\n'
      : head + ' ' + head + ' Cindy Test <test@example.invalid> 1800000000 +0000\tlate edit\n';
    let historyChanged = false;
    const wrappedFs: HibernateFsOps = {
      ...fs,
      readdir: (async (...args: Parameters<typeof fs.readdir>) => {
        if (!historyChanged && String(args[0]) === gitDir
          && (await readRecycleRecord(f.worktreePath, f.sessionId))?.phase === 'removing') {
          await fs.appendFile(historyFile, addition);
          historyChanged = true;
        }
        return (fs.readdir as (...a: Parameters<typeof fs.readdir>) => ReturnType<typeof fs.readdir>)(...args);
      }) as HibernateFsOps['readdir'],
    };
    expect(await hibernateManagedWorktreeWith(f.meta, {
      fsOps: wrappedFs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    })).toMatchObject({ ok: false, code: 'WORKTREE_BUSY', reason: 'worktree-changed-before-removal' });
    expect(historyChanged).toBe(true);
    expect(await fs.readFile(historyFile, 'utf8')).toBe(original + addition);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
  }, 20_000);

  it.each([false, true])('preserves edits and allows hibernation to retry after abort (previous record: %s)', async (hasPrevious) => {
    const f = await createWorktreeFixture('post-journal-gitdir-scan-edit');
    const previous = hasPrevious ? await newRecycleRecord(f.meta) : null;
    if (previous) {
      previous.phase = 'restored';
      await writeRecycleRecord(previous);
    }
    const gitDir = git(f.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    let editedDuringPostJournalScan = false;
    const wrappedFs: HibernateFsOps = {
      ...fs,
      readdir: (async (...args: Parameters<typeof fs.readdir>) => {
        if (!editedDuringPostJournalScan && String(args[0]) === gitDir) {
          const record = await readRecycleRecord(f.worktreePath, f.sessionId);
          if (record?.phase === 'removing') {
            editedDuringPostJournalScan = true;
            await fs.writeFile(path.join(f.worktreePath, 'README.md'), 'edited-during-post-journal-scan\n');
          }
        }
        return (fs.readdir as (...a: Parameters<typeof fs.readdir>) => ReturnType<typeof fs.readdir>)(...args);
      }) as HibernateFsOps['readdir'],
    };
    const res = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: wrappedFs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    });
    expect(editedDuringPostJournalScan).toBe(true);
    expect(res).toMatchObject({
      ok: false,
      code: 'WORKTREE_BUSY',
      reason: 'worktree-changed-before-removal',
    });
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('edited-during-post-journal-scan\n');
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toEqual(previous);
    expect(store.get(f.sessionId)).toMatchObject({ path: f.worktreePath, generation: f.meta.generation });
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    expect(await runHibernate(f.meta)).toMatchObject({ ok: true, dirtyArchived: true });
    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('edited-during-post-journal-scan\n');
  }, 20_000);

  it('rejects fallback residual removal when file bytes changed even with backdated mtime, while accepting unmodified subsets', async () => {
    const f = await createWorktreeFixture('residual-raw-oid');
    await fs.writeFile(path.join(f.worktreePath, 'keep.txt'), 'original-bytes\n');
    await fs.writeFile(path.join(f.worktreePath, 'gone.txt'), 'removed-by-git\n');
    git(f.worktreePath, 'add', 'keep.txt', 'gone.txt');
    git(f.worktreePath, 'commit', '-m', 'two files');

    const snapshot = await captureWorktreeContent(
      f.worktreePath,
      `${SNAPSHOT_REF_PREFIX}test-residual/${randomUUID()}`,
      { includeUntracked: true, captureConflictState: false },
    );

    await fs.unlink(path.join(f.worktreePath, 'gone.txt'));
    expect(await residualFilesCovered(f.meta, snapshot, fs)).toBe(true);

    const keepPath = path.join(f.worktreePath, 'keep.txt');
    await fs.writeFile(keepPath, 'new-user-edit!\n');
    const ancient = new Date(Date.now() - 60_000);
    await fs.utimes(keepPath, ancient, ancient);
    expect(await residualFilesCovered(f.meta, snapshot, fs)).toBe(false);
    expect(await fs.readFile(keepPath, 'utf8')).toBe('new-user-edit!\n');

    await fs.writeFile(keepPath, 'original-bytes\n');
    await fs.writeFile(path.join(f.worktreePath, 'extra.txt'), 'not-in-snapshot\n');
    expect(await residualFilesCovered(f.meta, snapshot, fs)).toBe(false);
    await fs.unlink(path.join(f.worktreePath, 'extra.txt'));

    await fs.mkdir(path.join(f.worktreePath, 'empty-subdir'));
    expect(await residualFilesCovered(f.meta, snapshot, fs)).toBe(false);
    await fs.rmdir(path.join(f.worktreePath, 'empty-subdir'));

    expect(await residualFilesCovered(f.meta, snapshot, fs)).toBe(true);

    const resolvedGitDir = git(f.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    await fs.unlink(path.join(f.worktreePath, '.git'));
    await fs.writeFile(path.join(resolvedGitDir, 'config.worktree'), '[user]\n\tname = Preserved\n');
    expect(await residualFilesCovered(f.meta, snapshot, fs, { gitDir: resolvedGitDir })).toBe(false);
    expect((await fs.lstat(path.join(resolvedGitDir, 'config.worktree'))).isFile()).toBe(true);
    await fs.unlink(path.join(resolvedGitDir, 'config.worktree'));
    expect(await residualFilesCovered(f.meta, snapshot, fs, { gitDir: resolvedGitDir })).toBe(true);

    const stagedOnlyPatch = path.join(root, 'residual-index.patch');
    await fs.writeFile(
      stagedOnlyPatch,
      [
        'diff --git a/keep.txt b/keep.txt',
        '--- a/keep.txt',
        '+++ b/keep.txt',
        '@@ -1 +1 @@',
        '-original-bytes',
        '+staged-after-git-pointer-unlinked',
        '',
      ].join('\n'),
    );
    git(f.repoDir, '--git-dir', resolvedGitDir, 'apply', '--cached', stagedOnlyPatch);
    expect(await residualFilesCovered(f.meta, snapshot, fs, { gitDir: resolvedGitDir })).toBe(false);
  }, 20_000);

  it('rejects a POSIX permission change during the fallback Git directory scan', async () => {
    if (process.platform === 'win32') return;
    const fixture = await createWorktreeFixture('residual-mode');
    const readme = path.join(fixture.worktreePath, 'README.md');
    const gitDir = git(fixture.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    const snapshot = await captureWorktreeContent(
      fixture.worktreePath,
      `${SNAPSHOT_REF_PREFIX}test-residual-mode/${randomUUID()}`,
      { includeUntracked: true, captureConflictState: false },
    );
    let modeChanged = false;
    const wrappedFs: HibernateFsOps = {
      ...fs,
      readdir: (async (...args: Parameters<typeof fs.readdir>) => {
        if (String(args[0]) === gitDir && !modeChanged) {
          modeChanged = true;
          await fs.chmod(readme, 0o600);
        }
        return (fs.readdir as (...params: Parameters<typeof fs.readdir>) => ReturnType<typeof fs.readdir>)(...args);
      }) as HibernateFsOps['readdir'],
    };
    expect(await residualFilesCovered(fixture.meta, snapshot, wrappedFs, { gitDir, checkPermissions: true })).toBe(false);
    expect(modeChanged).toBe(true);
    expect((await fs.lstat(readme, { bigint: true })).mode & 0o777n).toBe(0o600n);
  });

  it('distinguishes 64-bit NTFS inodes above Number.MAX_SAFE_INTEGER using BigIntStats', async () => {
    const baseIno = 1n << 60n;
    const bumpedIno = baseIno + 1n;
    expect(Number(baseIno)).toBe(Number(bumpedIno));

    const makeBigIntStat = (ino: bigint) => ({
      mode: 0o100644n,
      size: 5n,
      mtimeNs: 1000n,
      ctimeNs: 1000n,
      ino,
      dev: 7n,
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    }) as unknown as DiskEntry['stat'];

    const worktreeRoot = path.join(root, 'bigint-stat-virtual');
    const filePath = path.join(worktreeRoot, 'README.md');
    let activeIno = baseIno;
    const mockFs: HibernateFsOps = {
      lstat: (async (target: Parameters<typeof fs.lstat>[0], opts?: { bigint?: boolean }) => {
        if (!opts?.bigint) throw new Error('expected bigint lstat');
        if (String(target) === filePath) return makeBigIntStat(activeIno);
        throw new Error(`unexpected lstat target: ${String(target)}`);
      }) as HibernateFsOps['lstat'],
      readdir: (async () => ['README.md']) as unknown as HibernateFsOps['readdir'],
      readlink: fs.readlink,
      open: fs.open,
      link: fs.link,
      rm: fs.rm,
    };

    const baseline = new Map<string, DiskEntry>([
      ['README.md', { relPath: 'README.md', fullPath: filePath, stat: makeBigIntStat(baseIno) }],
    ]);
    expect(await verifyDiskInventoryUnchanged(worktreeRoot, baseline, mockFs)).toBe(true);

    activeIno = bumpedIno;
    expect(await verifyDiskInventoryUnchanged(worktreeRoot, baseline, mockFs)).toBe(false);
  });

  it('never spawns fsmonitor daemon or executes core.fsmonitor hook during hibernation preflight', async () => {
    const fixture = await createWorktreeFixture('fsmonitor-preflight');
    const markerPath = path.join(root, `hibernate-fsmonitor-${++sequence}.marker`);
    const hookScriptPath = path.join(root, `hibernate-fsmonitor-${sequence}.cjs`);
    const fsOps: HibernateFsOps = {
      lstat: fs.lstat,
      readdir: fs.readdir,
      readlink: fs.readlink,
      open: fs.open,
      link: fs.link,
      rm: fs.rm,
    };

    const isDaemonRunning = (cwd: string): boolean => {
      try {
        git(cwd, 'fsmonitor--daemon', 'status');
        return true;
      } catch {
        return false;
      }
    };
    const stopDaemonQuietly = (cwd: string): void => {
      try {
        git(cwd, 'fsmonitor--daemon', 'stop');
      } catch {
      }
    };

    try {
      git(fixture.repoDir, 'config', 'core.fsmonitor', 'true');
      const resultWithDaemonConfig = await preflightHibernateManagedWorktree(
        fixture.meta,
        OWNER_ID,
        fsOps,
        { requireClean: true },
      );
      expect(resultWithDaemonConfig).toEqual({ ok: true });
      expect(isDaemonRunning(fixture.worktreePath)).toBe(false);

      await fs.writeFile(
        hookScriptPath,
        `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');\n`,
      );
      git(
        fixture.repoDir,
        'config',
        'core.fsmonitor',
        `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScriptPath)}`,
      );

      const resultWithHook = await preflightHibernateManagedWorktree(
        fixture.meta,
        OWNER_ID,
        fsOps,
        { requireClean: true },
      );
      expect(resultWithHook).toEqual({ ok: true });
      const markerExists = await fs.access(markerPath).then(() => true, () => false);
      expect(markerExists).toBe(false);
      expect(isDaemonRunning(fixture.worktreePath)).toBe(false);
    } finally {
      stopDaemonQuietly(fixture.worktreePath);
      stopDaemonQuietly(fixture.repoDir);
    }
  });
  it('hibernates and losslessly restores a sparse-profile worktree preserving uncommitted edits, sparse scope, and sibling full worktree isolation', async () => {
    const repoDir = path.join(root, 'repo-sparse-hibernate');
    await fs.mkdir(path.join(repoDir, '.cindy'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'docs', 'sub'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'docs', 'other'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'scripts', 'nested'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'assets', 'heavy'), { recursive: true });
    const profileConfigPath = path.join(repoDir, '.cindy', 'worktree-profiles.json');
    const profileConfig = {
      schema_version: 1,
      default_profile: 'docs-only',
      profiles: {
        'docs-only': {
          summary: 'Docs and scripts',
          sparse_mode: 'cone',
          sparse_paths: ['docs', 'DOCS/sub', 'SCRIPTS/nested'],
          lfs_exclude: ['assets/**'],
        },
      },
    };
    await fs.writeFile(profileConfigPath, JSON.stringify(profileConfig, null, 2));
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo\n');
    await fs.writeFile(path.join(repoDir, 'docs', 'guide.md'), 'initial guide\n');
    await fs.writeFile(path.join(repoDir, 'docs', 'other', 'unchanged.md'), 'unchanged guide\n');
    await fs.writeFile(path.join(repoDir, 'docs', 'sub', 'details.md'), 'nested guide\n');
    await fs.writeFile(path.join(repoDir, 'scripts', 'check.txt'), 'ok\n');
    await fs.writeFile(path.join(repoDir, 'scripts', 'nested', 'included.txt'), 'included\n');
    await fs.mkdir(path.join(repoDir, 'scripts', 'other'));
    await fs.writeFile(path.join(repoDir, 'scripts', 'other', 'excluded.txt'), 'excluded\n');
    await fs.writeFile(path.join(repoDir, '.gitattributes'), 'assets/staged.txt text eol=crlf\n');
    await fs.writeFile(path.join(repoDir, 'assets', 'staged.txt'), 'original\n');
    await fs.writeFile(path.join(repoDir, 'assets', 'staged-source.txt'), 'staged edit\n');
    await fs.writeFile(path.join(repoDir, 'assets', 'heavy', 'texture.bin'), Buffer.alloc(4096, 0x5a));
    git(repoDir, 'init', '-b', 'main');
    git(repoDir, 'config', 'user.name', 'Test User');
    git(repoDir, 'config', 'user.email', 'test@example.com');
    git(repoDir, 'config', 'core.autocrlf', 'false');
    git(repoDir, 'config', 'core.ignoreCase', 'yes');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-m', 'init');
    git(repoDir, 'config', 'extensions.worktreeConfig', 'true');

    const sparsePath = path.join(repoDir, '.cindy-worktrees', 'sparse-task');
    const fullPath = path.join(repoDir, '.cindy-worktrees', 'full-task');
    await fs.mkdir(path.dirname(sparsePath), { recursive: true });
    git(repoDir, 'worktree', 'add', '--no-checkout', '-b', 'cindy/sparse-task', sparsePath, 'main');
    const profile = await requireWorktreeSparseProfile(repoDir, 'docs-only');
    await applyWorktreeSparseProfile(sparsePath, profile);
    git(repoDir, 'worktree', 'add', '-b', 'cindy/full-task', fullPath, 'main');

    const sparseSessionId = 'session-sparse-hibernate';
    const sparseMeta: WorktreeMeta = {
      sessionId: sparseSessionId,
      name: 'sparse-task',
      path: sparsePath,
      baseRepo: repoDir,
      branch: 'cindy/sparse-task',
      sourceBranch: 'main',
      createdAt: new Date().toISOString(),
      generation: randomUUID(),
      ownerStamp: { dataOwnerId: OWNER_ID },
      sparseProfile: 'docs-only',
    };
    await store.set(sparseSessionId, sparseMeta, undefined, { syncDb: false });
    const ancestorFile = path.join(sparsePath, 'scripts', 'check.txt');
    expect(await fs.readFile(ancestorFile, 'utf8')).toBe('ok\n');
    await fs.unlink(ancestorFile);
    git(sparsePath, 'update-index', '--skip-worktree', '--', 'scripts/check.txt');
    expect(await runHibernate(sparseMeta)).toMatchObject({ ok: false, reason: 'uncovered-files' });
    expect(await fs.readFile(path.join(sparsePath, 'README.md'), 'utf8')).toBe('# Repo\n');
    git(sparsePath, 'checkout-index', '--ignore-skip-worktree-bits', '--', 'scripts/check.txt');
    git(sparsePath, 'update-index', '--no-skip-worktree', '--', 'scripts/check.txt');
    await fs.writeFile(path.join(sparsePath, 'docs', 'guide.md'), 'initial guide\nuncommitted sparse edit\n');
    expect(await fs.access(path.join(sparsePath, 'assets', 'heavy', 'texture.bin')).then(() => true, () => false)).toBe(false);

    const preflight = await preflightHibernateManagedWorktree(sparseMeta, OWNER_ID, fs);
    expect(preflight).toEqual({ ok: true });

    const sparseSibling = path.join(sparsePath, 'scripts', 'other', 'excluded.txt');
    await expect(fs.access(sparseSibling)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.mkdir(path.dirname(sparseSibling), { recursive: true });
    git(sparsePath, 'checkout-index', '--ignore-skip-worktree-bits', '--', 'scripts/other/excluded.txt');
    expect(await runHibernate(sparseMeta)).toMatchObject({ ok: false, reason: 'uncovered-files' });
    await fs.unlink(sparseSibling);
    await fs.rmdir(path.dirname(sparseSibling));
    git(sparsePath, 'update-index', '--skip-worktree', '--', 'scripts/other/excluded.txt');

    const materializedPath = path.join(sparsePath, 'assets', 'heavy', 'texture.bin');
    await fs.mkdir(path.dirname(materializedPath), { recursive: true });
    git(sparsePath, 'checkout-index', '--ignore-skip-worktree-bits', '--', 'assets/heavy/texture.bin');
    expect(await runHibernate(sparseMeta)).toMatchObject({ ok: false, reason: 'uncovered-files' });
    expect(await fs.readFile(materializedPath)).toEqual(Buffer.alloc(4096, 0x5a));
    git(sparsePath, 'update-index', '--no-skip-worktree', '--', 'assets/heavy/texture.bin');
    await fs.unlink(materializedPath);
    await fs.rmdir(path.dirname(materializedPath));
    await fs.rmdir(path.join(sparsePath, 'assets'));
    expect(git(sparsePath, 'diff', '--name-status', '--', 'assets/heavy/texture.bin')).toBe('D\tassets/heavy/texture.bin');
    expect(await runHibernate(sparseMeta)).toMatchObject({
      ok: false,
      reason: 'uncovered-files',
      message: expect.stringContaining('Unstaged deletion'),
    });
    expect(git(sparsePath, 'diff', '--name-status', '--', 'assets/heavy/texture.bin')).toBe('D\tassets/heavy/texture.bin');
    git(sparsePath, 'update-index', '--skip-worktree', '--', 'assets/heavy/texture.bin');

    const originalOid = git(sparsePath, 'rev-parse', 'HEAD:assets/staged.txt');
    const stagedOid = git(sparsePath, 'rev-parse', 'HEAD:assets/staged-source.txt');
    git(sparsePath, 'update-index', '--cacheinfo', '100644,' + stagedOid + ',assets/staged.txt');
    git(sparsePath, 'update-index', '--skip-worktree', '--', 'assets/staged.txt');
    expect(await runHibernate(sparseMeta)).toMatchObject({ ok: false, reason: 'uncovered-files' });
    expect(git(sparsePath, 'rev-parse', ':assets/staged.txt')).toBe(stagedOid);
    git(sparsePath, 'update-index', '--cacheinfo', '100644,' + originalOid + ',assets/staged.txt');
    git(sparsePath, 'update-index', '--skip-worktree', '--', 'assets/staged.txt');
    git(sparsePath, 'rm', '--cached', '--sparse', '--', 'assets/staged-source.txt');
    expect(git(sparsePath, 'diff', '--cached', '--name-status', '--', 'assets/staged-source.txt')).toBe('D\tassets/staged-source.txt');
    expect(await runHibernate(sparseMeta)).toMatchObject({
      ok: false,
      reason: 'uncovered-files',
      message: expect.stringContaining('Staged deletion'),
    });
    expect(git(sparsePath, 'diff', '--cached', '--name-status', '--', 'assets/staged-source.txt')).toBe('D\tassets/staged-source.txt');
    git(sparsePath, 'update-index', '--add', '--cacheinfo', '100644,' + stagedOid + ',assets/staged-source.txt');
    git(sparsePath, 'update-index', '--skip-worktree', '--', 'assets/staged-source.txt');
    await fs.unlink(path.join(sparsePath, 'docs', 'sub', 'details.md'));
    await fs.rmdir(path.join(sparsePath, 'docs', 'sub'));

    const hibernated = await runHibernate(sparseMeta);
    expect(hibernated, JSON.stringify(hibernated)).toMatchObject({
      ok: true,
      worktreePath: sparsePath,
      branch: 'cindy/sparse-task',
      dirtyArchived: true,
      alreadyHibernated: false,
      restorable: true,
    });
    expect(await fs.access(sparsePath).then(() => true, () => false)).toBe(false);

    expect((await readRecycleRecord(sparsePath, sparseSessionId))?.losslessSparseProfile?.ignoreCase).toBe(true);
    git(repoDir, 'config', 'core.ignoreCase', 'false');
    profileConfig.profiles['docs-only'].sparse_paths = ['assets'];
    profileConfig.profiles['docs-only'].lfs_exclude = ['docs/**'];
    await fs.writeFile(profileConfigPath, JSON.stringify(profileConfig, null, 2));
    const restored = await runRestore(sparseSessionId, sparsePath);
    expect(restored).toBe(true);
    expect(git(sparsePath, 'branch', '--show-current')).toBe('cindy/sparse-task');
    await expect(fs.access(sparseSibling)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(sparsePath, 'docs', 'guide.md'), 'utf8')).toBe('initial guide\nuncommitted sparse edit\n');
    expect(await fs.readFile(path.join(sparsePath, 'docs', 'other', 'unchanged.md'), 'utf8')).toBe('unchanged guide\n');
    expect(git(sparsePath, 'diff', '--name-status', '--', 'docs/sub/details.md')).toBe('D\tdocs/sub/details.md');
    expect(git(sparsePath, 'config', '--worktree', '--type=bool', '--get', 'core.ignoreCase')).toBe('true');
    expect(git(fullPath, 'config', '--type=bool', '--get', 'core.ignoreCase')).toBe('false');
    expect(await fs.readFile(path.join(sparsePath, 'scripts', 'check.txt'), 'utf8')).toBe('ok\n');
    expect(git(sparsePath, 'config', '--worktree', '--get', 'lfs.fetchexclude')).toBe('assets/**');
    expect(await fs.access(path.join(sparsePath, 'assets', 'heavy', 'texture.bin')).then(() => true, () => false)).toBe(false);
    expect(await fs.access(path.join(fullPath, 'assets', 'heavy', 'texture.bin')).then(() => true, () => false)).toBe(true);
    expect(() => git(repoDir, 'config', '--local', '--get', 'core.sparseCheckout')).toThrow();
    expect(store.get(sparseSessionId)?.sparseProfile).toBe('docs-only');
  }, 40_000);

  it('rejects hibernating a sparse-profile worktree when config.worktree has uncaptured settings or sparse-checkout rules diverge', async () => {
    const repoDir = path.join(root, 'repo-sparse-tampered');
    await fs.mkdir(path.join(repoDir, '.cindy'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'docs', 'sub', 'deep'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'Tools', 'nested'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'assets', 'heavy'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.cindy', 'worktree-profiles.json'), JSON.stringify({
      schema_version: 1,
      profiles: {
        'docs-only': {
          summary: 'Docs only',
          sparse_mode: 'cone',
          sparse_paths: ['docs/sub/deep', 'Tools/nested'],
        },
      },
    }, null, 2));
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo\n');
    await fs.writeFile(path.join(repoDir, 'docs', 'guide.md'), 'guide\n');
    await fs.writeFile(path.join(repoDir, 'docs', 'sub', 'deep', 'doc.txt'), 'doc\n');
    await fs.writeFile(path.join(repoDir, 'Tools', 'nested', 'tool.txt'), 'tool\n');
    await fs.writeFile(path.join(repoDir, 'assets', 'heavy', 'texture.bin'), 'heavy\n');
    git(repoDir, 'init', '-b', 'main');
    git(repoDir, 'config', 'user.name', 'Test User');
    git(repoDir, 'config', 'user.email', 'test@example.com');
    git(repoDir, 'config', 'core.autocrlf', 'false');
    git(repoDir, 'config', 'core.ignoreCase', 'false');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-m', 'init');
    git(repoDir, 'config', 'extensions.worktreeConfig', 'true');

    const profile = await requireWorktreeSparseProfile(repoDir, 'docs-only');
    const mkSparse = async (name: string) => {
      const wtPath = path.join(repoDir, '.cindy-worktrees', name);
      await fs.mkdir(path.dirname(wtPath), { recursive: true });
      git(repoDir, 'worktree', 'add', '--no-checkout', '-b', 'cindy/' + name, wtPath, 'main');
      await applyWorktreeSparseProfile(wtPath, profile);
      const sessionId = 'session-' + name;
      const meta: WorktreeMeta = {
        sessionId,
        name,
        path: wtPath,
        baseRepo: repoDir,
        branch: 'cindy/' + name,
        sourceBranch: 'main',
        createdAt: new Date().toISOString(),
        generation: randomUUID(),
        ownerStamp: { dataOwnerId: OWNER_ID },
        sparseProfile: 'docs-only',
      };
      await store.set(sessionId, meta, undefined, { syncDb: false });
      return meta;
    };

    const customConfigMeta = await mkSparse('sparse-custom-config');
    git(customConfigMeta.path, 'config', '--worktree', 'user.name', 'Custom Local Author');
    const customConfigRes = await runHibernate(customConfigMeta);
    expect(customConfigRes).toMatchObject({ ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'uncaptured-git-state' });
    expect(await fs.access(customConfigMeta.path).then(() => true, () => false)).toBe(true);

    const customRulesMeta = await mkSparse('sparse-custom-rules');
    git(customRulesMeta.path, 'sparse-checkout', 'add', 'assets');
    const customRulesRes = await runHibernate(customRulesMeta);
    expect(customRulesRes).toMatchObject({ ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'uncaptured-git-state' });
    expect(await fs.access(customRulesMeta.path).then(() => true, () => false)).toBe(true);

    const duplicateRulesMeta = await mkSparse('sparse-duplicate-rules');
    const duplicateRulesPath = git(duplicateRulesMeta.path, 'rev-parse', '--path-format=absolute', '--git-path', 'info/sparse-checkout');
    await fs.appendFile(duplicateRulesPath, '/docs/\n');
    const duplicateRulesRes = await runHibernate(duplicateRulesMeta);
    expect(duplicateRulesRes).toMatchObject({ ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'uncaptured-git-state' });
    expect(await fs.access(duplicateRulesMeta.path).then(() => true, () => false)).toBe(true);

    const reorderedRulesMeta = await mkSparse('sparse-reordered-rules');
    const reorderedRulesPath = git(reorderedRulesMeta.path, 'rev-parse', '--path-format=absolute', '--git-path', 'info/sparse-checkout');
    expect(await preflightHibernateManagedWorktree(reorderedRulesMeta, OWNER_ID, fs)).toEqual({ ok: true });
    const canonicalRules = await fs.readFile(reorderedRulesPath, 'utf8');
    const reorderedRules = canonicalRules.replace(/\/docs\/\r?\n!\/docs\/\*\/\r?\n/, '!/docs/*/\n/docs/\n');
    expect(reorderedRules).not.toBe(canonicalRules);
    await fs.writeFile(reorderedRulesPath, reorderedRules);
    expect(await runHibernate(reorderedRulesMeta)).toMatchObject({ ok: false, reason: 'uncaptured-git-state' });
    expect(await fs.readFile(path.join(reorderedRulesMeta.path, 'docs', 'sub', 'deep', 'doc.txt'), 'utf8')).toBe('doc\n');

    for (const [name, metadata] of [['config', 'config.worktree'], ['rules', 'info/sparse-checkout']]) {
      const meta = await mkSparse('sparse-missing-' + name);
      const gitDir = git(meta.path, 'rev-parse', '--absolute-git-dir');
      await fs.unlink(path.join(gitDir, metadata));
      const failure = { ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'uncaptured-git-state', message: expect.stringContaining(metadata) };
      expect(await preflightHibernateManagedWorktree(meta, OWNER_ID, fs)).toMatchObject(failure);
      expect(await runHibernate(meta)).toMatchObject(failure);
      expect(await fs.readFile(path.join(meta.path, 'docs', 'sub', 'deep', 'doc.txt'), 'utf8')).toBe('doc\n');
    }

    const disabledConfigMeta = await mkSparse('sparse-disabled-worktree-config');
    expect(await preflightHibernateManagedWorktree(disabledConfigMeta, OWNER_ID, fs)).toEqual({ ok: true });
    git(repoDir, 'config', 'extensions.worktreeConfig', 'false');
    const inactiveConfigFailure = { ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'uncaptured-git-state' };
    expect(await preflightHibernateManagedWorktree(disabledConfigMeta, OWNER_ID, fs)).toMatchObject(inactiveConfigFailure);
    expect(await runHibernate(disabledConfigMeta)).toMatchObject(inactiveConfigFailure);
    expect(await fs.readFile(path.join(disabledConfigMeta.path, 'docs', 'sub', 'deep', 'doc.txt'), 'utf8')).toBe('doc\n');
    git(repoDir, 'config', 'extensions.worktreeConfig', 'true');
    expect(await preflightHibernateManagedWorktree(disabledConfigMeta, OWNER_ID, fs)).toEqual({ ok: true });
  }, 20_000);

  it('rechecks sparse omissions before removal and pinned Git metadata on restore retry', async () => {
    const fixture = await createWorktreeFixture('sparse-transition');
    const { repoDir, worktreePath, sessionId } = fixture;
    await fs.mkdir(path.join(repoDir, '.cindy'));
    await fs.writeFile(path.join(repoDir, '.cindy', 'worktree-profiles.json'), JSON.stringify({
      schema_version: 1, profiles: { docs: { sparse_paths: ['docs'] } },
    }));
    const omittedPath = 'assets/omitted.txt';
    const deletedPath = 'docs/sub/deleted.txt';
    for (const relative of [omittedPath, deletedPath]) {
      const full = path.join(worktreePath, relative);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, 'original\n');
    }
    git(worktreePath, 'add', 'docs', 'assets');
    git(worktreePath, 'commit', '-m', 'Add sparse transition fixture');
    const meta = { ...fixture.meta, sparseProfile: 'docs' };
    const profile = await requireWorktreeSparseProfile(repoDir, 'docs');
    await configureWorktreeSparseProfile(worktreePath, profile);
    git(worktreePath, 'sparse-checkout', 'reapply', '--no-sparse-index');
    await store.set(sessionId, meta, undefined, { syncDb: false });
    const gitDir = git(worktreePath, 'rev-parse', '--absolute-git-dir');
    let changedSkipFlag = false;
    const wrappedFs: HibernateFsOps = {
      ...fs,
      readdir: (async (...args: Parameters<typeof fs.readdir>) => {
        if (!changedSkipFlag && path.relative(gitDir, String(args[0])) === ''
          && (await readRecycleRecord(worktreePath, sessionId))?.phase === 'removing') {
          git(worktreePath, 'update-index', '--no-skip-worktree', '--', omittedPath);
          changedSkipFlag = true;
        }
        return (fs.readdir as (...input: Parameters<typeof fs.readdir>) => ReturnType<typeof fs.readdir>)(...args);
      }) as HibernateFsOps['readdir'],
    };
    expect(await runHibernate(meta, undefined, wrappedFs)).toMatchObject({
      ok: false, code: 'WORKTREE_BUSY', reason: 'worktree-changed-before-removal',
    });
    expect(changedSkipFlag).toBe(true);
    expect(git(worktreePath, 'diff', '--name-status', '--', omittedPath)).toBe('D\t' + omittedPath);
    expect(await readRecycleRecord(worktreePath, sessionId)).toBeNull();

    git(worktreePath, 'update-index', '--skip-worktree', '--', omittedPath);
    await fs.unlink(path.join(worktreePath, deletedPath));
    await fs.rmdir(path.join(worktreePath, 'docs', 'sub'));
    await fs.rmdir(path.join(worktreePath, 'docs'));
    const hibernated = await runHibernate(meta);
    expect(hibernated, JSON.stringify(hibernated)).toMatchObject({ ok: true });
    vi.mocked(loadLiveSessionPathKeys).mockResolvedValueOnce(new Set()).mockResolvedValueOnce(null);
    expect(await runRestore(sessionId, worktreePath)).toBe('references-unverified');
    expect((await readRecycleRecord(worktreePath, sessionId))?.phase).toBe('restoring');
    expect(git(worktreePath, 'sparse-checkout', 'list')).toBe('docs');

    git(worktreePath, 'sparse-checkout', 'set', '--cone', 'docs/keep');
    expect(await runRestore(sessionId, worktreePath)).toBe(false);
    expect((await readRecycleRecord(worktreePath, sessionId))?.phase).toBe('restoring');

    git(worktreePath, 'sparse-checkout', 'set', '--cone', 'docs');
    await fs.rm(path.join(worktreePath, deletedPath), { force: true });
    await fs.rmdir(path.join(worktreePath, 'docs', 'sub')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await fs.rmdir(path.join(worktreePath, 'docs')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    git(worktreePath, 'config', '--worktree', 'lfs.fetchexclude', 'unexpected/**');
    expect(await runRestore(sessionId, worktreePath)).toBe(false);
    git(worktreePath, 'config', '--worktree', 'lfs.fetchexclude', '');
    expect(await runRestore(sessionId, worktreePath)).toBe(true);
    expect(git(worktreePath, 'diff', '--name-status', '--', deletedPath)).toBe('D\t' + deletedPath);
  }, 20_000);

  it('restores a hibernated sparse worktree without inheriting primary config.worktree settings', async () => {
    const fixture = await createWorktreeFixture('sparse-primary-worktree-config');
    const { repoDir, worktreePath, sessionId } = fixture;
    await fs.mkdir(path.join(repoDir, '.cindy'));
    await fs.writeFile(path.join(repoDir, '.cindy', 'worktree-profiles.json'), JSON.stringify({
      schema_version: 1, profiles: { docs: { sparse_paths: ['docs'] } },
    }));
    await fs.mkdir(path.join(worktreePath, 'docs'), { recursive: true });
    await fs.mkdir(path.join(worktreePath, 'assets'), { recursive: true });
    await fs.writeFile(path.join(worktreePath, 'docs', 'guide.md'), 'guide\n');
    await fs.writeFile(path.join(worktreePath, 'assets', 'heavy.bin'), 'heavy\n');
    git(worktreePath, 'add', 'docs', 'assets');
    git(worktreePath, 'commit', '-m', 'Add sparse primary config fixture');

    const meta = { ...fixture.meta, sparseProfile: 'docs' };
    const profile = await requireWorktreeSparseProfile(repoDir, 'docs');
    await configureWorktreeSparseProfile(worktreePath, profile);
    git(worktreePath, 'sparse-checkout', 'reapply', '--no-sparse-index');
    await store.set(sessionId, meta, undefined, { syncDb: false });
    await fs.writeFile(path.join(worktreePath, 'docs', 'guide.md'), 'guide\nlocal edit\n');

    git(repoDir, 'config', '--worktree', 'user.name', 'PrimaryOnly');
    git(repoDir, 'config', '--worktree', 'core.sparseCheckout', 'true');
    git(repoDir, 'config', '--worktree', 'cindy.worktreeSparseProfile', 'docs');
    await fs.mkdir(path.join(repoDir, '.git', 'info'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.git', 'info', 'sparse-checkout'), '/*\n!/*/\n/assets/\n');

    const hibernated = await runHibernate(meta);
    expect(hibernated, JSON.stringify(hibernated)).toMatchObject({ ok: true });
    expect(await fs.access(worktreePath).then(() => true, () => false)).toBe(false);

    expect(await runRestore(sessionId, worktreePath)).toBe(true);
    expect(await fs.readFile(path.join(worktreePath, 'docs', 'guide.md'), 'utf8')).toBe('guide\nlocal edit\n');
    expect(await fs.access(path.join(worktreePath, 'assets', 'heavy.bin')).then(() => true, () => false)).toBe(false);
    expect(() => git(worktreePath, 'config', '--worktree', '--get', 'user.name')).toThrow();
    expect(git(repoDir, 'config', '--worktree', '--get', 'user.name')).toBe('PrimaryOnly');
    expect(await fs.readFile(path.join(repoDir, '.git', 'info', 'sparse-checkout'), 'utf8')).toBe('/*\n!/*/\n/assets/\n');
    expect(git(worktreePath, 'sparse-checkout', 'list')).toBe('docs');
  }, 20_000);
});

it('counts physical blocks once, excludes shared hard links and subtracts unique raw LFS backup costs', () => {
  const disk = (mib: number, nlink = 1n) => ({ nlink, blocks: BigInt(mib * 2048) });
  const backup = { oid: 'raw', mode: '100644', relPath: 'asset', size: 200 * 1024 ** 2 };
  const estimate = estimateHibernationSavings([disk(300), disk(700, 2n)], [backup, { ...backup, relPath: 'copy' }]);
  expect(estimate.checkoutBytes).toBe(300n * 1024n ** 2n);
  expect(estimate.worthwhile).toBe(true);
  expect(estimateHibernationSavings([disk(250)], [backup]).worthwhile).toBe(false);
  expect(estimateHibernationSavings([disk(1000)], [{ ...backup, size: 920 * 1024 ** 2 }]).worthwhile).toBe(false);
});
