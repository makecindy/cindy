import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { CreateSessionOptions } from '@cindy/maker-core';
import { commitVolatileAppSession } from '../../appSessionState';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import type { DbClient } from '../../localDb/client/DbClient';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { checkReservation, forgetReservationRef, releaseCheckout } from '../checkoutReservationCore';
import { requestWorktreeRecycle } from '../managedRecycle';
import { createPrecreatedCancellation } from '../precreatedCancellationCore';
import { checkoutRecoveredProject, prepareProjectCheckout } from '../projectCheckoutCore';
import { recoveredProjectGeneration, reserveRecoveredProject } from '../recoveredProjectCore';
import { getManagedWorktreeReadinessForSession } from '../restore';
import { controlWorktreeRecycle, listWorktreeRecycleStatus } from '../recycleControlsCore';
import { notifyWorktreeRecycleOpportunity } from '../recycleEvents';
import { newRecycleRecord, readRecycleRecord, writeRecycleRecord, type WorktreeRecycleRecord } from '../recycleJournal';
import { WorktreeRecycleMaintenance } from '../recycleMaintenance';
import { physicalWorktreeKey } from '../resourceLock';
import { recycleWorktreeForRemovedSession } from '../sessionRemovalRecycle';
import { createWorktree, removeWorktreeForSession, resolveAvailableWorktreeName } from '../WorktreeManager';
import { configureWorktreeManagerPorts } from '../WorktreeManagerPorts';
import { del, getForRead } from '../worktreeStore';

vi.mock('../liveSessionRefs', async (load) => ({
  ...await load<typeof import('../liveSessionRefs')>(),
  loadLiveSessionPathKeys: async () => new Set<string>(),
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

let root: string;
const owner = 'reservation-recycle-test';
const guard = () => {};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-reservation-recycle-')));
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  configureUserDataDir(root);
  configureAppDataDir(root);
  commitVolatileAppSession('cloud', owner);
  configureWorktreeManagerPorts({
    ...createPrecreatedCancellation({ app: { getPath: () => root }, readOwnerId: () => owner }),
    recycleManagedWorktree: async () => { throw new Error('Unexpected recycle'); },
  });
});

afterAll(async () => {
  commitVolatileAppSession('signed-out');
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function createCheckout(onDemand = true) {
  const id = randomUUID();
  const repo = path.join(root, 'repo-' + id);
  await fs.mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(repo, 'project.txt'), 'original');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'original');
  const head = git(repo, 'rev-parse', 'HEAD');
  const response = await createWorktree({
    sessionId: id, baseRepo: repo, name: 'eager-archimedes', sourceBranch: 'main',
    onDemand, agentKind: 'codex', recoveryKey: randomUUID(),
  }, { awaitFullCheckout: true, deferDbSync: true, assertWriteAllowed: guard });
  if (!response.ok) throw new Error(response.error.message);
  const { meta } = response;
  expect(meta.pendingCommit).toBe(onDemand ? head : undefined);
  expect(getForRead(id)).toEqual(meta);
  await prepareProjectCheckout(id, { workingDir: meta.path, agentKind: 'codex' } as CreateSessionOptions, guard);
  return { id, repo, meta, head };
}

async function startRecycle({ onDemand = true } = {}) {
  const { id, repo, meta, head } = await createCheckout(onDemand);
  const row = {
    id, status: 'archived', source: 'desktop', currentDatabase: true, workingDir: meta.path, worktreePath: meta.path,
  };
  const db = {
    readLocalWorktreeReferences: async () => [row],
    drizzle: { select: () => ({ from: () => ({ where: async () => [row] }) }) },
  } as unknown as DbClient;
  const recycle = vi.fn((sessionId: string) => recycleWorktreeForRemovedSession(sessionId, { scanOwners: false }));
  const completed = vi.fn(async () => {});
  const maintenance = new WorktreeRecycleMaintenance({ isReady: () => true, recycleCurrentSession: recycle, onAttemptComplete: completed });
  await requestWorktreeRecycle(id);
  const key = await physicalWorktreeKey(meta.path);
  const wake = () => {
    notifyWorktreeRecycleOpportunity(key);
    return maintenance.run();
  };
  const stop = () => {
    maintenance.stop();
    clearCurrentDbClient(db);
  };
  setCurrentDbClient(db, owner);
  return { id, repo, meta, head, row, recycle, completed, maintenance, wake, stop };
}

it('restores the surviving managed branch before considering a read-only fallback', async () => {
  const { id, repo, meta, row, stop } = await startRecycle({ onDemand: false });
  try {
    row.status = 'active';
    git(meta.path, 'commit', '--allow-empty', '-qm', 'task only');
    const tip = git(meta.path, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'remove', meta.path);
    expect(await getManagedWorktreeReadinessForSession(id, meta.path)).toBe('ready');
    expect(git(meta.path, 'branch', '--show-current')).toBe(meta.branch);
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(tip);
    expect(recoveredProjectGeneration(id)).toBeUndefined();
  } finally {
    stop();
  }
}, 30_000);

it.each(['manual', 'automatic'] as const)('keeps the bound path on a branch collision before %s checkout', async mode => {
  const { id, repo, meta, head, row, stop } = await startRecycle({ onDemand: false });
  try {
    row.status = 'active';
    git(meta.path, 'commit', '--allow-empty', '-qm', 'task only');
    const oldTip = git(meta.path, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'remove', meta.path);
    git(repo, 'branch', '-m', meta.branch, 'saved-task');
    git(repo, 'branch', meta.branch + '-2', oldTip);
    git(repo, 'update-ref', 'refs/remotes/origin/' + meta.branch + '-3', oldTip);
    if (mode === 'automatic') git(repo, 'branch', meta.branch + '/child', oldTip);
    expect(await getManagedWorktreeReadinessForSession(id, meta.path)).toBe('gone');
    if (mode === 'manual') git(repo, 'branch', meta.branch, oldTip);
    const occupied = mode === 'manual' ? meta.branch : meta.branch + '/child';
    await fs.writeFile(path.join(repo, 'project.txt'), 'main edits');
    const binding = async () => row;
    expect(await reserveRecoveredProject(id, meta.path, 'pi', binding, guard)).toBe(true);
    const generation = recoveredProjectGeneration(id);
    const branch = meta.branch + '-4';
    expect(getForRead(id)).toMatchObject({ path: meta.path, branch, pendingCommit: head });
    expect(await fs.readdir(meta.path)).toEqual(['.git']);
    expect(git(repo, 'branch', '--list', branch)).toBe('');
    const opts = { workingDir: meta.path, agentKind: 'pi' } as CreateSessionOptions;
    await prepareProjectCheckout(id, opts, guard);
    expect(opts.readOnlyTools).toBe(true);
    expect(opts.imProjectQuery?.snapshot?.recoveredProject).toEqual({ root: repo, generation });
    if (mode === 'manual') {
      expect(await checkoutRecoveredProject(id, generation, binding, guard)).toEqual({ ok: true });
    } else {
      await opts.imProjectQuery!.snapshot!.activate(new AbortController().signal);
    }
    expect(git(meta.path, 'branch', '--show-current')).toBe(branch);
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    if (mode === 'manual') {
      git(repo, 'worktree', 'remove', meta.path);
      git(repo, 'branch', '-d', branch);
      expect(await getManagedWorktreeReadinessForSession(id, meta.path)).toBe('gone');
      expect(await reserveRecoveredProject(id, meta.path, 'pi', binding, guard)).toBe(true);
      expect(getForRead(id)).toMatchObject({ path: meta.path, branch, pendingCommit: head });
      await removeWorktreeForSession(id, { canRemove: async () => true });
      expect(getForRead(id)).toBeNull();
      await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      git(repo, 'worktree', 'remove', meta.path);
      expect(await getManagedWorktreeReadinessForSession(id, meta.path)).toBe('ready');
      expect(git(meta.path, 'branch', '--show-current')).toBe(branch);
    }
    expect(git(repo, 'rev-parse', occupied)).toBe(oldTip);
    expect(git(repo, 'rev-parse', meta.branch + '-2')).toBe(oldTip);
    expect(git(repo, 'rev-parse', 'refs/remotes/origin/' + meta.branch + '-3')).toBe(oldTip);
    expect(await fs.readFile(path.join(repo, 'project.txt'), 'utf8')).toBe('main edits');
    expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
  } finally {
    stop();
  }
}, 30_000);

it.each(['pending', 'removing'] as const)('recovers a missing reservation despite its stale %s record', async phase => {
  const { id, repo, meta, head, row, stop } = await startRecycle();
  try {
    const pending = await readRecycleRecord(meta.path);
    if (!pending) throw new Error('Missing recycle request');
    const record = { ...pending, phase };
    await writeRecycleRecord(record);
    await del(id, meta);
    await releaseCheckout(meta, guard);
    await forgetReservationRef(meta, guard);
    row.status = 'active';

    expect(await getManagedWorktreeReadinessForSession(id, meta.path)).toBe('gone');
    expect(await resolveAvailableWorktreeName(repo, meta.name)).not.toBe(meta.name);
    expect(await reserveRecoveredProject(id, meta.path, 'codex', async () => row, guard)).toBe(true);
    const generation = recoveredProjectGeneration(id);
    expect(generation).toBeTruthy();
    expect(generation).not.toBe(meta.generation);
    const opts = { workingDir: meta.path, agentKind: 'codex' } as CreateSessionOptions;
    await prepareProjectCheckout(id, opts, guard);
    expect(opts.readOnlyTools).toBe(true);
    expect(opts.imProjectQuery?.snapshot?.recoveredProject).toEqual({ root: repo, generation });
    expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
    expect(await checkoutRecoveredProject(id, generation, async () => row, guard)).toEqual({ ok: true });
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(await readRecycleRecord(meta.path)).toEqual(record);
  } finally {
    stop();
  }
}, 30_000);

it.each(['session', 'owner', 'path', 'snapshot', 'restoring'] as const)(
  'keeps a missing reservation name protected for conflicting %s data', async conflict => {
    const { id, repo, meta, head } = await createCheckout();
    await del(id, meta);
    await releaseCheckout(meta, guard);
    await forgetReservationRef(meta, guard);
    const recorded = { ...meta };
    if (conflict === 'session') recorded.sessionId = randomUUID();
    if (conflict === 'owner') recorded.ownerStamp = { dataOwnerId: 'another-owner' };
    if (conflict === 'path') recorded.path = path.join(repo, '.xdt-worktrees', meta.name);
    const record = await newRecycleRecord(recorded);
    record.phase = conflict === 'restoring' ? 'restoring' : 'removing';
    if (conflict === 'snapshot') {
      const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
      record.snapshot = { head, tree, indexTree: tree, commit: head, ref: 'refs/heads/main', indexHash: tree, untracked: true };
    }
    await writeRecycleRecord(record);
    const row = { status: 'active', workingDir: meta.path, worktreePath: meta.path };
    expect(await reserveRecoveredProject(id, meta.path, 'codex', async () => row, guard)).toBe(false);
    expect(getForRead(id)).toBeNull();
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readRecycleRecord(record.meta.path)).toEqual(record);
  }, 30_000,
);

it('keeps a paused checkout visible and retryable across a temporary repository rename', async () => {
  const { id, repo, meta, row, recycle, completed, maintenance, wake, stop } = await startRecycle({ onDemand: false });
  try {
    row.status = 'deleted';
    await del(id, meta);
    const pending = await readRecycleRecord(meta.path);
    expect(pending).toMatchObject({ phase: 'pending', generation: meta.generation });
    const paused: WorktreeRecycleRecord = {
      ...pending!, attempts: 3, reason: 'recycle-failed',
      retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
      legacyArchiveRetry: true, largeListingRetry: true,
    };
    await writeRecycleRecord(paused);
    const status = async () => (await listWorktreeRecycleStatus(record => maintenance.isRetrySuspended(record)))
      .find(item => item.id === paused.id);
    const file = path.join(meta.path, 'project.txt');
    await fs.writeFile(file, 'local changes');
    await fs.rename(repo, repo + '-offline');

    await maintenance.start();

    expect(await readRecycleRecord(meta.path)).toEqual(paused);
    expect(await status()).toMatchObject({ state: 'paused', reason: 'failed', failures: 3 });
    expect(completed).not.toHaveBeenCalled();
    expect(recycle).not.toHaveBeenCalled();
    await fs.rename(repo + '-offline', repo);
    expect(await status()).toMatchObject({ state: 'paused', generation: paused.generation });
    await controlWorktreeRecycle({ id: paused.id, generation: paused.generation, action: 'retry' });
    await maintenance.run();
    expect(recycle).toHaveBeenCalledWith(id, 'deleted');
    expect(await status()).toMatchObject({ state: 'retrying' });
    expect(await fs.readFile(file, 'utf8')).toBe('local changes');

    await fs.rename(meta.path, meta.path + '-moved');
    await wake();
    expect(await readRecycleRecord(meta.path)).toMatchObject({ phase: 'removed', generation: paused.generation });
    expect(await status()).toBeUndefined();
    expect(await fs.readFile(path.join(meta.path + '-moved', 'project.txt'), 'utf8')).toBe('local changes');
  } finally {
    stop();
  }
}, 30_000);

it('finishes the archived reservation recycle request when the session is deleted', async () => {
  const { id, repo, meta, head, row, recycle, maintenance, wake, stop } = await startRecycle();
  try {
    await maintenance.start();
    expect(recycle).not.toHaveBeenCalled();
    await checkReservation(meta);
    expect(git(repo, 'rev-parse', 'refs/cindy/pending/' + meta.generation)).toBe(head);
    const pending = await readRecycleRecord(meta.path);
    expect(pending).toMatchObject({ phase: 'pending', generation: meta.generation });

    row.status = 'deleted';
    await wake();
    expect(recycle).toHaveBeenCalledExactlyOnceWith(id, 'deleted');
    expect(getForRead(id)).toBeNull();
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
    expect(await readRecycleRecord(meta.path)).toMatchObject({ phase: 'removed', generation: meta.generation });
    const statuses = await listWorktreeRecycleStatus(record => maintenance.isRetrySuspended(record));
    expect(statuses.filter(status => status.path === meta.path)).toEqual([]);
    await wake();
    expect(recycle).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
}, 30_000);

it('reconciles an older deleted reservation only after both the placeholder and the ref are gone', async () => {
  const { id, repo, meta, head, row, recycle, completed, maintenance, wake, stop } = await startRecycle();
  try {
    row.status = 'deleted';
    await del(id, meta);
    await maintenance.start();
    await checkReservation(meta);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('pending');
    await releaseCheckout(meta, guard);
    await wake();
    expect(git(repo, 'rev-parse', 'refs/cindy/pending/' + meta.generation)).toBe(head);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('pending');
    await forgetReservationRef(meta, guard);
    await fs.mkdir(meta.path);
    await fs.writeFile(path.join(meta.path, 'replacement'), 'keep');
    await wake();
    expect((await readRecycleRecord(meta.path))?.phase).toBe('pending');
    expect(await fs.readFile(path.join(meta.path, 'replacement'), 'utf8')).toBe('keep');
    await fs.rename(meta.path, meta.path + '-replacement');
    await wake();
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
    expect(recycle).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
}, 30_000);

it('clears a paused pending reservation after the task is deleted and both the placeholder and ref are gone', async () => {
  const { id, meta, row, recycle, completed, maintenance, stop } = await startRecycle();
  try {
    const pending = await readRecycleRecord(meta.path);
    expect(pending).toMatchObject({ phase: 'pending', generation: meta.generation });
    await writeRecycleRecord({
      ...pending!,
      attempts: 3,
      reason: 'recycle-failed',
      retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
      legacyArchiveRetry: true,
      largeListingRetry: true,
    });
    row.status = 'deleted';
    await del(id, meta);
    await releaseCheckout(meta, guard);
    await forgetReservationRef(meta, guard);

    await maintenance.start();

    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
    const statuses = await listWorktreeRecycleStatus(record => maintenance.isRetrySuspended(record));
    expect(statuses.filter(status => status.path === meta.path)).toEqual([]);
    expect(recycle).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
}, 30_000);

it('keeps a paused pending reservation with a mismatched recorded generation while the Git ref remains', async () => {
  const { id, meta, repo, head, row, recycle, maintenance, stop } = await startRecycle();
  try {
    const pending = await readRecycleRecord(meta.path);
    expect(pending).toMatchObject({ phase: 'pending', generation: meta.generation });
    await writeRecycleRecord({
      ...pending!,
      generation: 'different',
      attempts: 3,
      reason: 'recycle-failed',
      retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
      legacyArchiveRetry: true,
      largeListingRetry: true,
    });
    row.status = 'deleted';
    await del(id, meta);
    await releaseCheckout(meta, guard);
    expect(git(repo, 'rev-parse', 'refs/cindy/pending/' + meta.generation)).toBe(head);

    await maintenance.start();

    expect((await readRecycleRecord(meta.path))?.phase).toBe('pending');
    const statuses = await listWorktreeRecycleStatus(record => maintenance.isRetrySuspended(record));
    expect(statuses.some(status => status.path === meta.path)).toBe(true);
    expect(recycle).not.toHaveBeenCalled();
  } finally {
    stop();
  }
}, 30_000);

it('keeps the pending record and registration if a missing reservation has a changed Git ref', async () => {
  const { id, meta, repo, head } = await createCheckout();
  await requestWorktreeRecycle(id);
  await releaseCheckout(meta, guard);
  const ref = 'refs/cindy/pending/' + meta.generation;
  git(repo, 'commit', '--allow-empty', '-qm', 'changed');
  const changed = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', ref, changed, head);
  const remove = () => removeWorktreeForSession(id, { canRemove: async () => true });
  await expect(remove()).rejects.toThrow('The reserved project commit changed');
  expect(git(repo, 'rev-parse', ref)).toBe(changed);
  expect(getForRead(id)).toEqual(meta);
  expect((await readRecycleRecord(meta.path))?.phase).toBe('pending');
  git(repo, 'update-ref', ref, head, changed);
  await remove();
  expect(getForRead(id)).toBeNull();
  expect(git(repo, 'for-each-ref', ref)).toBe('');
  expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
}, 30_000);

it('does not retire a recycle request from another generation at the same path', async () => {
  const { id, meta } = await createCheckout();
  const unrelated = await newRecycleRecord({ ...meta, generation: randomUUID() });
  await writeRecycleRecord(unrelated);
  await removeWorktreeForSession(id, { canRemove: async () => true });
  expect(getForRead(id)).toBeNull();
  expect(await readRecycleRecord(meta.path)).toEqual(unrelated);
}, 30_000);
