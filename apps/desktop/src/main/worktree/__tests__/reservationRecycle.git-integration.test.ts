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
import { prepareProjectCheckout } from '../projectCheckoutCore';
import { listWorktreeRecycleStatus } from '../recycleControlsCore';
import { notifyWorktreeRecycleOpportunity } from '../recycleEvents';
import { newRecycleRecord, readRecycleRecord, writeRecycleRecord } from '../recycleJournal';
import { WorktreeRecycleMaintenance } from '../recycleMaintenance';
import { physicalWorktreeKey } from '../resourceLock';
import { recycleWorktreeForRemovedSession } from '../sessionRemovalRecycle';
import { createWorktree, removeWorktreeForSession } from '../WorktreeManager';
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

async function reserve() {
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
    onDemand: true, agentKind: 'codex', recoveryKey: randomUUID(),
  }, { awaitFullCheckout: true, deferDbSync: true, assertWriteAllowed: guard });
  if (!response.ok) throw new Error(response.error.message);
  const { meta } = response;
  expect(meta.pendingCommit).toBe(head);
  expect(getForRead(id)).toEqual(meta);
  await prepareProjectCheckout(id, { workingDir: meta.path, agentKind: 'codex' } as CreateSessionOptions, guard);
  return { id, repo, meta, head };
}

async function startReservationRecycle() {
  const { id, repo, meta, head } = await reserve();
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

it('finishes the archived reservation recycle request when the session is deleted', async () => {
  const { id, repo, meta, head, row, recycle, maintenance, wake, stop } = await startReservationRecycle();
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
  const { id, repo, meta, head, row, recycle, completed, maintenance, wake, stop } = await startReservationRecycle();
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
  const { id, meta, row, recycle, completed, maintenance, stop } = await startReservationRecycle();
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
  const { id, meta, repo, head, row, recycle, maintenance, stop } = await startReservationRecycle();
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
  const { id, meta, repo, head } = await reserve();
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
  const { id, meta } = await reserve();
  const unrelated = await newRecycleRecord({ ...meta, generation: randomUUID() });
  await writeRecycleRecord(unrelated);
  await removeWorktreeForSession(id, { canRemove: async () => true });
  expect(getForRead(id)).toBeNull();
  expect(await readRecycleRecord(meta.path)).toEqual(unrelated);
}, 30_000);
