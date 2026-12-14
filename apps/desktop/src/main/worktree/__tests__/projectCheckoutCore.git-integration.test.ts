import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { CreateSessionOptions } from '@cindy/maker-core';
import { commitVolatileAppSession } from '../../appSessionState';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import type { DbClient } from '../../localDb/client/DbClient';
import { markSharedGuestSteer } from '../../maker-host/sharedGuestTurnRegistry';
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
import { createWorktree, removeWorktreeForSession, restoreReservation } from '../WorktreeManager';
import { configureWorktreeManagerPorts } from '../WorktreeManagerPorts';
import { del, getForRead } from '../worktreeStore';

vi.mock('../liveSessionRefs', async (load) => ({
  ...await load<typeof import('../liveSessionRefs')>(),
  loadLiveSessionPathKeys: async () => new Set<string>(),
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const failure = vi.hoisted(() => ({
  onAdd: null as ((args: readonly string[], cwd: string) => void) | null,
  onRemove: null as ((args: readonly string[], cwd: string) => void) | null,
  onWithdrawBranch: null as ((args: readonly string[], cwd: string) => void) | null,
}));
vi.mock('../gitExec', async (load) => {
  const actual = await load<typeof import('../gitExec')>();
  return { ...actual, gitExec: (...args: Parameters<typeof actual.gitExec>) => {
    if (args[0].includes('worktree') && args[0].includes('add')) failure.onAdd?.(args[0], args[1] ?? '');
    if (args[0].includes('worktree') && args[0].includes('remove')) failure.onRemove?.(args[0], args[1] ?? '');
    if (args[0][0] === 'update-ref' && args[0][1] === '-d' && args[0][2]?.startsWith('refs/heads/')) {
      failure.onWithdrawBranch?.(args[0], args[1] ?? '');
    }
    return actual.gitExec(...args);
  } };
});

let root: string;
const owner = 'project-checkout-test';
const guard = () => {};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-project-checkout-')));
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
  const request = {
    sessionId: id, baseRepo: repo, name: 'eager-archimedes', sourceBranch: 'main',
    onDemand: true, agentKind: 'codex' as const, recoveryKey: randomUUID(),
  };
  const options = { awaitFullCheckout: true, deferDbSync: true, assertWriteAllowed: guard };
  const response = await createWorktree(request, options);
  if (!response.ok) throw new Error(response.error.message);
  const { meta } = response;
  expect(meta.pendingCommit).toBe(head);
  expect(getForRead(id)).toEqual(meta);
  expect(await fs.readdir(meta.path)).toEqual(['.git']);
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  const opts = { workingDir: meta.path, agentKind: request.agentKind } as CreateSessionOptions;
  await prepareProjectCheckout(id, opts, guard);
  expect(opts.readOnlyTools).toBe(true);
  const snapshot = opts.imProjectQuery?.snapshot;
  if (!snapshot) throw new Error('Missing project snapshot');
  return { id, repo, meta, head, snapshot, request, options };
}

it('withdraws access to the owner permission mode during a guest turn', async () => {
  const { id, snapshot } = await reserve();
  expect(snapshot.isOwnerTurn?.()).toBe(true);
  const release = markSharedGuestSteer({ id, instanceId: 'guest-turn' });
  try {
    expect(snapshot.isOwnerTurn?.()).toBe(false);
  } finally { release(); }
  expect(snapshot.isOwnerTurn?.()).toBe(true);
}, 30_000);

it('reads the pinned project without a Git checkout until activation, even when the source moved', async () => {
  const { id, repo, meta, head, snapshot, request, options } = await reserve();
  expect(await createWorktree(request, options)).toMatchObject({ ok: true, meta: { generation: meta.generation } });
  await fs.writeFile(path.join(repo, 'project.txt'), 'new contents');
  git(repo, 'commit', '-qam', 'moved');
  const result = JSON.parse(await snapshot.read('snapshot_read', { path: 'project.txt' }));
  expect(result.items[0].text).toBe('original');
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
  await snapshot.activate(new AbortController().signal);
  expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(meta.path, 'branch', '--show-current')).toBe(meta.branch);
  expect(await fs.readFile(path.join(meta.path, 'project.txt'), 'utf8')).toBe('original');
  expect(await fs.readFile(path.join(repo, 'project.txt'), 'utf8')).toBe('new contents');
  expect(getForRead(id)).toMatchObject({ path: meta.path, sourceBranch: 'main', branch: meta.branch, ownerStamp: { dataOwnerId: owner } });
  expect(getForRead(id)?.pendingCommit).toBeUndefined();
  expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
}, 30_000);

it.each(['abort', 'failure'])('allows retry after %s while provisioning the checkout', async mode => {
  const { id, repo, meta, head, snapshot } = await reserve();
  const controller = new AbortController();
  failure.onAdd = () => {
    if (mode === 'abort') controller.abort();
    else throw new Error('checkout failed');
  };
  try {
    await expect(snapshot.activate(controller.signal)).rejects.toThrow();
  } finally {
    failure.onAdd = null;
  }
  expect(getForRead(id)?.generation).toBe(meta.generation);
  await checkReservation(meta);
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  await snapshot.activate(new AbortController().signal);
  expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(getForRead(id)?.pendingCommit).toBeUndefined();
}, 30_000);

it('discards a reserved project without creating or deleting a real branch', async () => {
  const { id, repo, meta, head } = await reserve();
  git(repo, 'branch', meta.branch, head);
  await removeWorktreeForSession(id, { canRemove: async () => true });
  expect(getForRead(id)).toBeNull();
  await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  expect(await readRecycleRecord(meta.path)).toBeNull();
}, 30_000);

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

it('refuses to resume or activate a modified reservation and leaves the replacement in place', async () => {
  const { id, repo, meta, snapshot, request, options } = await reserve();
  const marker = path.join(meta.path, '.git');
  await fs.writeFile(marker, 'replacement');
  await expect(snapshot.read('snapshot_read', { path: 'project.txt' })).rejects.toThrow();
  await expect(snapshot.activate(new AbortController().signal)).rejects.toThrow();
  expect((await createWorktree(request, options)).ok).toBe(false);
  expect(getForRead(id)?.generation).toBe(meta.generation);
  expect(await fs.readFile(marker, 'utf8')).toBe('replacement');
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
}, 30_000);

it.each(['branch-and-dir', 'branch-only'] as const)(
  'rolls back partial %s and restores reservation when git worktree add fails',
  async (kind) => {
    const { id, repo, meta, head, snapshot } = await reserve();
    failure.onAdd = (_args, repoDir) => {
      git(repoDir, 'branch', meta.branch, head);
      if (kind === 'branch-and-dir') {
        fsSync.mkdirSync(meta.path, { recursive: true });
      }
      throw new Error('simulated worktree add failure');
    };
    try {
      const direct = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(direct.ok).toBe(false);
    } finally {
      failure.onAdd = null;
    }
    expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
    expect(getForRead(id)?.generation).toBe(meta.generation);
    await checkReservation(meta);
    const promoted = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(promoted).toMatchObject({ ok: true, meta: { ownerStamp: { dataOwnerId: owner } } });
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(getForRead(id)?.pendingCommit).toBeUndefined();
    expect(getForRead(id)?.ownerStamp).toEqual({ dataOwnerId: owner });
  },
  30_000,
);

it.each(['restore', 'direct-retry'] as const)(
  'recovers reservation and retries activation via %s when branch cleanup throws once during rollback',
  async (mode) => {
    const { id, repo, meta, head } = await reserve();
    failure.onAdd = (_args, repoDir) => {
      git(repoDir, 'branch', meta.branch, head);
      throw new Error('simulated worktree add failure');
    };
    failure.onWithdrawBranch = () => {
      throw new Error('transient ref lock');
    };
    try {
      const direct = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(direct.ok).toBe(false);
      await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
      expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    } finally {
      failure.onAdd = null;
      failure.onWithdrawBranch = null;
    }
    if (mode === 'restore') {
      await restoreReservation(meta, guard);
      await checkReservation(meta);
      expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
      expect(getForRead(id)?.activatingBranch).toBeUndefined();
    }
    const promoted = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(promoted).toMatchObject({ ok: true, meta: { ownerStamp: { dataOwnerId: owner } } });
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(getForRead(id)?.pendingCommit).toBeUndefined();
    expect(getForRead(id)?.activatingBranch).toBeUndefined();
  },
  30_000,
);

it('does not recreate reservation placeholder when created branch moved away from sourceCommit during rollback', async () => {
  const { id, repo, meta, head } = await reserve();
  await fs.writeFile(path.join(repo, 'project.txt'), 'moved head');
  git(repo, 'commit', '-qam', 'second');
  const second = git(repo, 'rev-parse', 'HEAD');
  failure.onAdd = (_args, repoDir) => {
    git(repoDir, 'branch', meta.branch, second);
    throw new Error('simulated worktree add failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
  } finally {
    failure.onAdd = null;
  }
  await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  await expect(restoreReservation(meta, guard)).rejects.toThrow('The reserved branch is in use');
  await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  await removeWorktreeForSession(id, { canRemove: async () => true });
  expect(getForRead(id)).toBeNull();
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
}, 30_000);

it('rolls back partial registered checkout directory and restores reservation when git worktree add fails mid-checkout', async () => {
  const { id, repo, meta, head, snapshot } = await reserve();
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'worktree', 'add', '--no-checkout', '-b', meta.branch, meta.path, head);
    fsSync.writeFileSync(path.join(meta.path, 'project.txt'), 'original');
    throw new Error('simulated mid-checkout failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
  } finally {
    failure.onAdd = null;
  }
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
  await checkReservation(meta);
  expect(getForRead(id)?.activatingBranch).toBeUndefined();
  await snapshot.activate(new AbortController().signal);
  expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(getForRead(id)?.pendingCommit).toBeUndefined();
}, 30_000);

it.each(['restore-and-retry', 'direct-retry', 'remove'] as const)(
  'handles a partial registered worktree left with activatingBranch during %s',
  async (mode) => {
    const { id, repo, meta, head } = await reserve();
    let seeded = false;
    failure.onAdd = (_args, repoDir) => {
      if (seeded) return;
      seeded = true;
      git(repoDir, 'worktree', 'add', '--no-checkout', '-b', meta.branch, meta.path, head);
      fsSync.writeFileSync(path.join(meta.path, 'project.txt'), 'original');
      throw new Error('simulated mid-checkout failure');
    };
    failure.onRemove = () => {
      throw new Error('simulated transient worktree remove failure');
    };
    try {
      const direct = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(direct.ok).toBe(false);
      expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
      expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
      expect(await fs.stat(meta.path)).toBeTruthy();
    } finally {
      failure.onAdd = null;
      failure.onRemove = null;
    }
    if (mode === 'restore-and-retry' || mode === 'direct-retry') {
      if (mode === 'restore-and-retry') {
        await restoreReservation(meta, guard);
        await checkReservation(meta);
        expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
        expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
        expect(getForRead(id)?.activatingBranch).toBeUndefined();
      }
      const promoted = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(promoted).toMatchObject({ ok: true, meta: { ownerStamp: { dataOwnerId: owner } } });
      expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    } else {
      await removeWorktreeForSession(id, { canRemove: async () => true });
      expect(getForRead(id)).toBeNull();
      await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
      expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
      expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
    }
  },
  30_000,
);

it('preserves activation branch and unregistered non-empty directory when incomplete cleanup fails', async () => {
  const { id, repo, meta, head } = await reserve();
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'branch', meta.branch, head);
    fsSync.mkdirSync(meta.path, { recursive: true });
    fsSync.writeFileSync(path.join(meta.path, 'leftover.txt'), 'preserve-me');
    throw new Error('simulated mid-checkout failure');
  };
  failure.onWithdrawBranch = () => {
    throw new Error('transient ref lock');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
    expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
    expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');
  } finally {
    failure.onAdd = null;
    failure.onWithdrawBranch = null;
  }

  await expect(restoreReservation(meta, guard)).rejects.toThrow('Failed to clean up incomplete checkout reservation');
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');
  expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });

  const retried = await createWorktree({
    sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
    recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
  }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
  expect(retried.ok).toBe(false);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');

  await expect(removeWorktreeForSession(id, { canRemove: async () => true })).rejects.toThrow(
    'Failed to clean up incomplete checkout reservation',
  );
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');
  expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
}, 30_000);

it('preserves a registered checkout with uncommitted local work while the branch is still at the pending commit', async () => {
  const { id, repo, meta, head } = await reserve();
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'worktree', 'add', '-b', meta.branch, meta.path, head);
    fsSync.writeFileSync(path.join(meta.path, 'notes.txt'), 'uncommitted-work');
    throw new Error('simulated mid-checkout failure');
  };
  failure.onRemove = () => {
    throw new Error('simulated transient worktree remove failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
  } finally {
    failure.onAdd = null;
    failure.onRemove = null;
  }
  const expectPreserved = async () => {
    expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
    expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
    expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');
  };
  await expectPreserved();

  await expect(restoreReservation(meta, guard)).rejects.toThrow('Failed to clean up incomplete checkout reservation');
  await expectPreserved();

  const retried = await createWorktree({
    sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
    recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
  }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
  expect(retried.ok).toBe(false);
  await expectPreserved();

  await expect(removeWorktreeForSession(id, { canRemove: async () => true })).rejects.toThrow(
    'Failed to clean up incomplete checkout reservation',
  );
  await expectPreserved();

  await fs.rm(path.join(meta.path, 'notes.txt'));
  await restoreReservation(meta, guard);
  await checkReservation(meta);
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
}, 30_000);

it('preserves a registered checkout and moved branch when recovery runs after the branch advanced', async () => {
  const { id, repo, meta, head } = await reserve();
  let second = '';
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'worktree', 'add', '-b', meta.branch, meta.path, head);
    fsSync.writeFileSync(path.join(meta.path, 'project.txt'), 'committed-work');
    git(meta.path, 'add', 'project.txt');
    git(meta.path, 'commit', '-m', 'advance activation branch');
    second = git(meta.path, 'rev-parse', 'HEAD');
    fsSync.writeFileSync(path.join(meta.path, 'notes.txt'), 'uncommitted-work');
    throw new Error('simulated mid-checkout failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
    expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
    expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
    expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');
  } finally {
    failure.onAdd = null;
  }

  await expect(restoreReservation(meta, guard)).rejects.toThrow('The reserved branch is in use');
  expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');

  const retried = await createWorktree({
    sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
    recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
  }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
  expect(retried.ok).toBe(false);
  expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');

  await expect(removeWorktreeForSession(id, { canRemove: async () => true })).rejects.toThrow(
    'The reserved branch is in use',
  );
  expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');
  expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
}, 30_000);
