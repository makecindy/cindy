import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { WorktreeRecycleRecord } from '../worktree/recycleJournal';
import * as reservation from '../worktree/checkoutReservationCore';
import { formatDirectoryIdentity, isSameDirectoryIdentity } from '../worktree/resourceSafety';
import type { LocalWorktreeReference } from '../localDb/worker/worktreeReferences';
import { createLinkedWorktreeMetadata } from './fixtures/linkedWorktree';

vi.mock('node:path', async (load) => {
  const mod = await load<{ default: typeof path }>();
  return { ...mod, default: { ...mod.default } };
});
vi.mock('node:fs/promises', async (load) => {
  const mod = await load<{ default: typeof fs }>();
  return { ...mod, default: { ...mod.default } };
});

const state = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; status: string; source: string; currentDatabase: boolean }>,
  records: [] as WorktreeRecycleRecord[],
  registered: null as WorktreeRecycleRecord['meta'] | null,
  changed: () => {},
  watchError: vi.fn<(error: unknown) => void>(),
}));
const remove = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
const watch = vi.hoisted(() => vi.fn());
const closeWatch = vi.hoisted(() => vi.fn());
const client = vi.hoisted(() => ({ readLocalWorktreeReferences: vi.fn() }));
const git = vi.hoisted(() => vi.fn());
vi.mock('../worktree/gitExec', () => ({ gitExec: git }));
vi.mock('../worktree/runtimeLeases', () => ({ retryPendingWorktreeRuntimeLeaseReleases: vi.fn(async () => 0) }));
vi.mock('../localDb/client/current', () => ({ getDbClient: () => client }));
vi.mock('../worktree/managedRecycle', () => ({ recycleManagedWorktree: remove }));
vi.mock('../worktree/worktreeStore', () => ({ get: (id: string) => state.registered?.sessionId === id ? state.registered : null, getAll: () => [] }));
vi.mock('../worktree/liveSessionRefs', () => ({ loadLiveSessionPathKeys: async () => new Set(), hasLiveSessionReference: () => false, pathKey: (value: string) => value }));
const presentArchives = vi.hoisted(() => new Set<string>());
const fullJournal = vi.hoisted(() => vi.fn(async () => [...state.records]));
const removeArchive = vi.hoisted(() => vi.fn<(fileName: string) => Promise<boolean>>());
const readById = vi.hoisted(() => vi.fn<(id: string) => Promise<WorktreeRecycleRecord | null>>());
const lockHook = vi.hoisted(() => vi.fn<(resourcePath: string) => Promise<void> | void>());
const write = vi.hoisted(() => vi.fn());
vi.mock('../worktree/recycleJournal', () => ({
  listPresentRecoveryArchives: vi.fn(async () => new Set(presentArchives)),
  listRecycleRecords: list,
  listRecycleRecordsWithHistory: fullJournal,
  readRecycleRecord: read,
  readRecycleRecordById: readById,
  removeObsoleteRecoveryArchive: removeArchive,
  writeRecycleRecord: write,
  pruneUnreferencedRecoveryArchives: vi.fn(async () => 0),
  worktreeGeneration: () => 'one',
  watchRecycleJournal: watch,
}));
vi.mock('../worktree/resourceLock', async (original) => ({
  ...await original<typeof import('../worktree/resourceLock')>(),
  physicalWorktreeKey: async (value: string) => path.resolve(value),
  withWorktreeResourceLock: async <T>(value: string, task: () => Promise<T>) => {
    await lockHook(value);
    return task();
  },
  withWorktreeResourceLocks: async <T>(values: readonly string[], task: (isHeld: (key: string) => boolean) => Promise<T>) => {
    const keys = new Set(values.map((item) => path.resolve(item)).sort());
    for (const value of keys) await lockHook(value);
    return task((key) => keys.has(key));
  },
}));
import {
  releaseObsoleteRecoverySnapshots, startWorktreeRecycleMaintenance,
  stopWorktreeRecycleMaintenance, WORKTREE_RECYCLE_STARTUP_DELAY_MS, WorktreeRecycleMaintenance,
} from '../worktree/recycleMaintenance';
import { WorktreeRecycleMaintenance as MaintenanceCore } from '../worktree/recycleMaintenanceCore';
import { isLowPriorityGitScope } from '../worktree/gitPriority';
import { notifyWorktreeRecycleOpportunity, notifyWorktreeRecycleRecordChanged } from '../worktree/recycleEvents';
import { worktreeResourceId } from '../worktree/resourceLock';

function record(sessionId = 'owner', nextAttemptAt = 0, baseRepo = path.resolve('test-repo')): WorktreeRecycleRecord {
  const worktreePath = path.join(baseRepo, '.cindy-worktrees', sessionId);
  return {
    version: 1, id: worktreeResourceId(worktreePath), generation: 'one', phase: 'pending',
    meta: { sessionId, path: worktreePath, baseRepo, name: sessionId, branch: 'cindy/' + sessionId, sourceBranch: 'main', createdAt: '2026-09-08T00:00:00Z' },
    requestedAt: '2026-09-08T00:00:00Z', nextAttemptAt, attempts: 0,
  };
}

describe('startup recovery snapshot cleanup', () => {
  let refs: Map<string, string>;
  const saved = (id: string, phase: WorktreeRecycleRecord['phase'] = 'removed'): WorktreeRecycleRecord => ({
    ...record(id), phase,
    snapshot: { head: 'head', tree: 'tree', indexTree: 'index', indexHash: 'hash', commit: `commit-${id}`, ref: `refs/cindy/worktree-recovery/${id}` },
  });
  const deleted = (id: string): LocalWorktreeReference => ({
    id, status: 'deleted', source: 'desktop', currentDatabase: true, workingDir: null, worktreePath: null,
  });
  beforeEach(() => {
    state.records = [];
    presentArchives.clear();
    fullJournal.mockClear();
    lockHook.mockReset();
    removeArchive.mockReset().mockImplementation(async (name) => presentArchives.delete(name));
    readById.mockReset().mockImplementation(async (id: string) => {
      for (let i = state.records.length - 1; i >= 0; i -= 1) {
        if (state.records[i]?.id === id) return state.records[i];
      }
      return null;
    });
    refs = new Map();
    git.mockReset().mockImplementation(async (args: string[]) => {
      if (args[0] === 'for-each-ref') return { stdout: [...refs].map(([ref, commit]) => `${ref}\0${commit}`).join('\n') };
      if (args[0] === 'update-ref' && refs.get(args[2]) === args[3]) refs.delete(args[2]);
      return { stdout: '' };
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('yields to other callbacks while indexing thousands of owners and releases their refs', async () => {
    const count = 4_096;
    let idReads = 0;
    let readsAtYield = -1;
    const rows = Array.from({ length: count }, (_, i) => {
      const id = `owner-${i}`;
      const item = saved(id);
      state.records.push(item, { ...item });
      refs.set(item.snapshot!.ref, item.snapshot!.commit);
      return { ...deleted(id), get id() { idReads++; return id; } };
    });
    let callback: Promise<void> | undefined;
    const released = await releaseObsoleteRecoverySnapshots(async () => {
      callback = setImmediate().then(() => { readsAtYield = idReads; });
      return rows;
    }, () => true, async () => true);
    await callback;
    expect(readsAtYield).toBeGreaterThan(0);
    expect(readsAtYield).toBeLessThan(count);
    expect(idReads).toBeLessThanOrEqual(count * 3);
    expect(released).toBe(count);
    expect(refs.size).toBe(0);
  });

  it('keeps protected, unknown and concurrently changed refs when indexing duplicate owners', async () => {
    state.records = ['deleted', 'archived', 'bot', 'unknown', 'changed', 'pending', 'restored'].map((id) => saved(id));
    state.records.push({ ...state.records[5], phase: 'pending' });
    state.records.push({ ...state.records[6], phase: 'restored' });
    for (const item of state.records) refs.set(item.snapshot!.ref, item.snapshot!.commit);
    refs.set(state.records[4].snapshot!.ref, 'newer-commit');
    const rows = ['deleted', 'archived', 'bot', 'changed', 'pending'].map(deleted);
    rows.push({ ...deleted('archived'), status: 'archived' }, { ...deleted('bot'), source: 'bot' });
    expect(await releaseObsoleteRecoverySnapshots(async () => rows, () => true, async () => true)).toBe(2);
    expect([...refs.keys()]).toEqual(['archived', 'bot', 'unknown', 'changed', 'pending'].map((id) => `refs/cindy/worktree-recovery/${id}`));
  });

  it('stops launching Git work after the cleanup budget and leaves the remainder for the next start', async () => {
    state.records = [saved('first', 'restored'), saved('second', 'restored')];
    for (const item of state.records) refs.set(item.snapshot!.ref, item.snapshot!.commit);
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const simulateGit = git.getMockImplementation()!;
    git.mockImplementation(async (...args) => {
      const result = await simulateGit(...args);
      if (args[0][0] === 'update-ref') now += 60_000;
      return result;
    });
    const readRows = vi.fn(async () => []);
    expect(await releaseObsoleteRecoverySnapshots(readRows, () => true, async () => true)).toBe(1);
    expect(refs.has(state.records[1].snapshot!.ref)).toBe(true);
    expect(readRows).not.toHaveBeenCalled();
    expect(await releaseObsoleteRecoverySnapshots(readRows, () => true, async () => true)).toBe(1);
    expect(refs.size).toBe(0);
  });

  it('bounds a stalled Git call and continues with another repository without dropping the failed ref', async () => {
    state.records = [saved('slow', 'restored'), saved('fast', 'restored')];
    state.records[1].meta.baseRepo = path.resolve('other-repo');
    for (const item of state.records) refs.set(item.snapshot!.ref, item.snapshot!.commit);
    const simulateGit = git.getMockImplementation()!;
    git.mockImplementation(async (...args) => {
      if (args[0][0] === 'update-ref' && args[0][2] === state.records[0].snapshot!.ref) {
        throw new Error('Git operation deadline exceeded');
      }
      return simulateGit(...args);
    });
    expect(await releaseObsoleteRecoverySnapshots(async () => [], () => true, async () => true)).toBe(1);
    expect([...refs.keys()]).toEqual([state.records[0].snapshot!.ref]);
    for (const [, , options] of git.mock.calls) {
      expect(options?.timeoutMs).toBeGreaterThan(0);
      expect(options?.timeoutMs).toBeLessThanOrEqual(1_000);
      expect(options?.deadlineAtMs).toBeGreaterThan(0);
    }
  });

  it('stops the sweep if readiness is lost during the reference query', async () => {
    state.records = [saved('owner', 'restored')];
    refs.set(state.records[0].snapshot!.ref, state.records[0].snapshot!.commit);
    let ready = true;
    const simulateGit = git.getMockImplementation()!;
    git.mockImplementation(async (...args) => { ready = false; return simulateGit(...args); });
    expect(await releaseObsoleteRecoverySnapshots(async () => [], () => ready, async () => true)).toBe(0);
    expect(refs.size).toBe(1);
  });

  it('skips missing historical baseRepo directories without spawning git while still releasing live repos', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recycle-snap-dir-'));
    try {
      const liveRepo = path.join(tmpRoot, 'live-repo');
      const missingRepo = path.join(tmpRoot, 'deleted-repo');
      await fs.mkdir(liveRepo, { recursive: true });
      const missingRec = saved('gone', 'restored');
      missingRec.meta.baseRepo = missingRepo;
      const liveRec = saved('live', 'restored');
      liveRec.meta.baseRepo = liveRepo;
      state.records = [missingRec, liveRec];
      refs.set(missingRec.snapshot!.ref, missingRec.snapshot!.commit);
      refs.set(liveRec.snapshot!.ref, liveRec.snapshot!.commit);

      const released = await releaseObsoleteRecoverySnapshots(async () => []);
      expect(released).toBe(1);
      expect(git.mock.calls.some(([, cwd]) => cwd === missingRepo)).toBe(false);
      expect(git.mock.calls.some(([, cwd]) => cwd === liveRepo)).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('retires legacy encrypted archives only when every referencing group is proven obsolete and keeps mixed/discardedSnapshot/reused-path/raced archives', async () => {
    const withArchive = (
      id: string,
      phase: WorktreeRecycleRecord['phase'],
      archiveFile = `${id}.tar.gz.enc`,
      generation = 'one',
      worktreeOwner = id,
    ): WorktreeRecycleRecord => ({
      ...saved(worktreeOwner, phase),
      id: worktreeResourceId(path.join(path.resolve('test-repo'), '.cindy-worktrees', id)),
      generation,
      meta: {
        ...saved(worktreeOwner, phase).meta,
        sessionId: worktreeOwner,
        path: path.join(path.resolve('test-repo'), '.cindy-worktrees', id),
      },
      snapshot: undefined,
      archive: { file: archiveFile, encryptedKey: '', iv: '', tag: '', files: {} },
    });

    for (const file of [
      'deleted.tar.gz.enc',
      'also-deleted.tar.gz.enc',
      'restored.tar.gz.enc',
      'shared-mixed.tar.gz.enc',
      'discarded-snap.tar.gz.enc',
      'reused-path.tar.gz.enc',
      'history-kept.tar.gz.enc',
      'restoring.tar.gz.enc',
      'raced.tar.gz.enc',
      'late-path.tar.gz.enc',
    ]) {
      presentArchives.add(file);
    }

    const discardedSnapRecord: WorktreeRecycleRecord = {
      ...withArchive('discarded-snap', 'removed', 'discarded-snap.tar.gz.enc'),
      discardedSnapshot: { ref: 'refs/cindy/worktree-recovery/discarded-snap', commit: 'commit-1' },
    };

    const olderKeptHistoryRecord: WorktreeRecycleRecord = {
      ...withArchive('kept-slot', 'removed', 'history-kept.tar.gz.enc', 'gen-1', 'deleted-gen1-kept'),
      reason: 'user-kept',
      retryPolicy: { state: 'kept', failures: 0, failedWorkMs: 0 },
    };

    state.records = [
      withArchive('deleted', 'removed', 'deleted.tar.gz.enc'),
      withArchive('deleted', 'removed', 'deleted.tar.gz.enc'),
      withArchive('also-deleted', 'removed', 'also-deleted.tar.gz.enc'),
      withArchive('restored', 'removed', 'restored.tar.gz.enc'),
      withArchive('restored', 'restored', 'restored.tar.gz.enc'),
      withArchive('mix-a', 'restored', 'shared-mixed.tar.gz.enc', 'gen-a', 'owner-a'),
      withArchive('mix-b', 'removed', 'shared-mixed.tar.gz.enc', 'gen-b', 'owner-b'),
      discardedSnapRecord,
      withArchive('reused', 'removed', 'reused-path.tar.gz.enc', 'gen-1', 'archived-gen1-owner'),
      {
        ...withArchive('reused', 'restored', 'reused-path.tar.gz.enc', 'gen-2', 'other-gen2-owner'),
        archive: undefined,
      },
      olderKeptHistoryRecord,
      {
        ...withArchive('kept-slot', 'restored', 'history-kept.tar.gz.enc', 'gen-2', 'other-gen2-owner'),
        archive: undefined,
      },
      withArchive('restoring', 'removed', 'restoring.tar.gz.enc'),
      withArchive('restoring', 'restoring', 'restoring.tar.gz.enc'),
      withArchive('raced', 'removed', 'raced.tar.gz.enc'),
      withArchive('late-original', 'restored', 'late-path.tar.gz.enc'),
    ];

    lockHook.mockImplementation((lockedPath) => {
      if (lockedPath.endsWith(`${path.sep}raced`)) {
        state.records.push(withArchive('raced', 'restoring', 'raced.tar.gz.enc'));
        state.records.push(withArchive('late-new-path', 'restored', 'late-path.tar.gz.enc'));
      }
    });

    const rows: LocalWorktreeReference[] = [
      deleted('deleted'),
      deleted('also-deleted'),
      deleted('owner-a'),
      { ...deleted('owner-b'), status: 'archived' },
      { ...deleted('discarded-snap'), status: 'archived' },
      { ...deleted('archived-gen1-owner'), status: 'archived' },
      deleted('deleted-gen1-kept'),
      deleted('other-gen2-owner'),
      deleted('restoring'),
      deleted('raced'),
    ];

    const readRows = vi.fn(async () => rows);
    expect(await releaseObsoleteRecoverySnapshots(readRows)).toBe(3);
    expect(fullJournal).toHaveBeenCalledTimes(2);
    expect(readRows).toHaveBeenCalledTimes(2);
    expect([...presentArchives].sort()).toEqual([
      'discarded-snap.tar.gz.enc',
      'history-kept.tar.gz.enc',
      'late-path.tar.gz.enc',
      'raced.tar.gz.enc',
      'restoring.tar.gz.enc',
      'reused-path.tar.gz.enc',
      'shared-mixed.tar.gz.enc',
    ]);
  });
});

describe('durable worktree maintenance', () => {
  let ready: boolean;
  let maintenance: WorktreeRecycleMaintenance;
  const closeAndRecycle = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T00:00:00Z'));
    ready = true;
    state.registered = null;
    state.records = [record()];
    state.rows = [{ id: 'owner', status: 'archived', source: 'desktop', currentDatabase: true }];
    closeAndRecycle.mockReset().mockResolvedValue(undefined);
    remove.mockReset().mockResolvedValue(true);
    list.mockReset().mockImplementation(async () => [...state.records]);
    read.mockReset().mockImplementation(async (value: string) => state.records.find((item) => item.meta.path === value) ?? null);
    write.mockReset().mockImplementation(async (next: WorktreeRecycleRecord) => {
      state.records = state.records.map((item) => item.id === next.id ? next : item);
    });
    closeWatch.mockReset();
    watch.mockReset().mockImplementation(async (changed, error) => {
      state.changed = changed; state.watchError = error; return closeWatch;
    });
    client.readLocalWorktreeReferences.mockReset().mockImplementation(async () => state.rows);
    maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
  });
  afterEach(() => { maintenance.stop(); stopWorktreeRecycleMaintenance(); vi.useRealTimers(); });

  it('returns during the startup grace without scanning and coalesces repeated starts and events', async () => {
    const onReady = vi.fn(async () => {});
    maintenance.options.onReady = onReady;
    expect(WORKTREE_RECYCLE_STARTUP_DELAY_MS).toBe(60_000);
    expect(startWorktreeRecycleMaintenance(maintenance.options)).toBeUndefined();
    notifyWorktreeRecycleOpportunity(state.records[0].meta.path);
    startWorktreeRecycleMaintenance(maintenance.options);
    await vi.advanceTimersByTimeAsync(WORKTREE_RECYCLE_STARTUP_DELAY_MS - 1);
    expect(onReady).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(client.readLocalWorktreeReferences).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(onReady).toHaveBeenCalledOnce();
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
  });

  it('contains deferred startup failures and cancels remaining work on shutdown', async () => {
    const onReady = vi.fn(async () => { throw new Error('disk unavailable'); });
    maintenance.options.onReady = onReady;
    await expect(maintenance.start(30_000)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onReady).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
    maintenance.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onReady).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start delayed cleanup if the main window or database is no longer ready', async () => {
    await maintenance.start(30_000);
    ready = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(list).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    ready = true;
    await maintenance.start(30_000);
    expect(closeAndRecycle).toHaveBeenCalledOnce();
  });

  it('waits for both database and runtime services without polling readiness', async () => {
    ready = false; await maintenance.start();
    expect(vi.getTimerCount()).toBe(0); expect(watch).not.toHaveBeenCalled();
    expect(closeAndRecycle).not.toHaveBeenCalled();
    ready = true; await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledWith('owner', 'archived'); expect(watch).toHaveBeenCalledOnce();
  });
  it.each(['recycle-failed', 'EPERM'])('retries a request an older client paused over its archive (%s) exactly once', async (reason) => {
    state.records = [{ ...record(), reason, attempts: 3, retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 1_800_000 } }];
    closeAndRecycle.mockImplementation(async () => {
      const [current] = state.records;
      state.records = [{ ...current, reason, retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 0 } }];
    });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
    expect(state.records[0].legacyArchiveRetry).toBe(true);

    maintenance.stop();
    maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledOnce();
  });
  it('retries a pre-snapshot generic failure once more after an older client spent the archive retry', async () => {
    const paused = { state: 'paused' as const, failures: 3, failedWorkMs: 2_000 };
    state.records = [{ ...record(), reason: 'recycle-failed', attempts: 3, retryPolicy: paused, legacyArchiveRetry: true }];
    closeAndRecycle.mockImplementation(async () => {
      state.records = [{ ...state.records[0], reason: 'git-output-too-large', retryPolicy: paused }];
    });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
    expect(state.records[0].largeListingRetry).toBe(true);

    maintenance.stop();
    maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledOnce();
  });
  it('grants one physical-removal retry for removing records paused by ASAR ENOTEMPTY', async () => {
    state.records = [{
      ...record(),
      phase: 'removing',
      reason: 'ENOTEMPTY',
      attempts: 3,
      snapshot: { head: 'h', tree: 't', indexTree: 'i', commit: 'c', ref: 'refs/cindy/worktree-recovery/id/1', indexHash: 'x', untracked: true },
      retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 500 },
    }];
    closeAndRecycle.mockImplementation(async () => {
      const [current] = state.records;
      state.records = [{ ...current, reason: 'ENOTEMPTY', retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 0 } }];
    });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
    expect(state.records[0].asarRmRetry).toBe(true);

    maintenance.stop();
    maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledOnce();
  });
  it('checks worktrees paused by an older version for submodules once more', async () => {
    state.records = [{
      ...record(), reason: 'submodule-unsupported', attempts: 1,
      retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 0 },
    }];
    closeAndRecycle.mockImplementation(async () => {
      const [current] = state.records;
      state.records = [{ ...current, reason: 'submodule-unsupported', retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 0 } }];
    });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
    expect(state.records[0].submoduleReleaseRetry).toBe(true);

    maintenance.stop();
    maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledOnce();
  });
  it('keeps a pause the user chose or a newer client recorded', async () => {
    state.records = [
      { ...record('kept'), reason: 'user-kept', retryPolicy: { state: 'kept', failures: 0, failedWorkMs: 0 } },
      { ...record('identity'), reason: 'directory-replaced', retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 0 } },
      { ...record('conflict'), reason: 'unmerged-conflict', conflictSnapshotRetry: true, retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 0 } },
      { ...record('submodule'), reason: 'submodule-unsupported', submoduleReleaseRetry: true, retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 0 } },
      { ...record('pending-enotempty'), phase: 'pending', reason: 'ENOTEMPTY', snapshot: { head: 'h', tree: 't', indexTree: 'i', commit: 'c', ref: 'refs/cindy/worktree-recovery/id/2', indexHash: 'x', untracked: true }, retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 0 } },
    ];
    state.rows = ['kept', 'identity', 'conflict', 'submodule', 'pending-enotempty'].map((id) => ({ id, status: 'archived', source: 'desktop', currentDatabase: true }));
    await maintenance.start();
    expect(write).not.toHaveBeenCalled();
    expect(closeAndRecycle).not.toHaveBeenCalled();
  });
  it('clears a paused pending record without recovery data when only the registration and checkout are gone', async ({ onTestFinished }) => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-released-'));
    onTestFinished(() => fs.rm(repo, { recursive: true, force: true }));
    await fs.mkdir(path.join(repo, '.git'));
    state.records = [{
      ...record('owner', 0, repo), reason: 'recycle-failed', attempts: 3,
      retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
      legacyArchiveRetry: true, largeListingRetry: true,
    }];
    state.rows = [{ id: 'owner', status: 'deleted', source: 'desktop', currentDatabase: true }];
    const completed = vi.fn(async () => {});
    maintenance.options.onAttemptComplete = completed;
    await maintenance.start();
    expect(state.records[0].phase).toBe('removed');
    expect(completed).toHaveBeenCalledTimes(1);
    expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it('keeps a paused pending record until its repository is visible again', async ({ onTestFinished }) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recycle-base-repo-'));
    onTestFinished(() => fs.rm(tmp, { recursive: true, force: true }));
    const baseRepo = path.join(tmp, 'repo');
    state.records = [{
      ...record('owner', 0, baseRepo), reason: 'recycle-failed', attempts: 3,
      retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
      legacyArchiveRetry: true, largeListingRetry: true,
    }];
    state.rows = [{ id: 'owner', status: 'deleted', source: 'desktop', currentDatabase: true }];

    await maintenance.start();
    expect(state.records[0].phase).toBe('pending');
    expect(write).not.toHaveBeenCalled();

    await fs.mkdir(baseRepo);
    await maintenance.start();
    expect(state.records[0].phase).toBe('pending');
    expect(write).not.toHaveBeenCalled();

    await fs.mkdir(path.join(baseRepo, '.git'));
    await maintenance.start();
    expect(state.records[0].phase).toBe('removed');
    expect(write).toHaveBeenCalledOnce();
  });
  it('suspends retries without retiring an unregistered checkout when the repository cannot be verified', async ({ onTestFinished }) => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-offline-'));
    onTestFinished(() => fs.rm(empty, { recursive: true, force: true }));
    const request = record('owner', 0, empty);
    state.records = [request];
    state.rows[0].status = 'deleted';
    await maintenance.start();
    for (const delay of [10_000, 20_000]) {
      vi.setSystemTime(Date.now() + delay);
      await maintenance.run();
    }
    expect(maintenance.isRetrySuspended(request)).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('unpauses a historical unmerged-conflict pause once on startup and does not loop if it pauses again', async () => {
    state.records = [{
      ...record('legacy-conflict'),
      reason: 'unmerged-conflict',
      attempts: 1,
      retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 10 },
    }];
    state.rows = [{ id: 'legacy-conflict', status: 'archived', source: 'desktop', currentDatabase: true }];
    closeAndRecycle.mockImplementation(async () => {
      state.records = [{
        ...state.records[0],
        reason: 'unmerged-conflict',
        retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 10 },
      }];
    });

    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('legacy-conflict', 'archived');
    expect(state.records[0].conflictSnapshotRetry).toBe(true);

    maintenance.stop();
    maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledOnce();
  });
  it('unpauses a historical directory-replaced record once when only stat.dev drifted across reboot', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dev-drift-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const driftedPath = path.join(repoDir, '.cindy-worktrees', 'drifted');
      const replacedPath = path.join(repoDir, '.cindy-worktrees', 'replaced');
      await fs.mkdir(driftedPath, { recursive: true });
      await fs.mkdir(replacedPath, { recursive: true });
      const driftedStat = await fs.lstat(driftedPath, { bigint: true });
      const replacedStat = await fs.lstat(replacedPath, { bigint: true });
      const driftedRecord: WorktreeRecycleRecord = {
        ...record('drifted'),
        meta: { ...record('drifted').meta, baseRepo: repoDir, path: driftedPath },
        directoryIdentity: formatDirectoryIdentity({ ...driftedStat, dev: driftedStat.dev + 99n }),
        reason: 'directory-replaced',
        attempts: 1,
        retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 10 },
      };
      const replacedRecord: WorktreeRecycleRecord = {
        ...record('replaced'),
        meta: { ...record('replaced').meta, baseRepo: repoDir, path: replacedPath },
        directoryIdentity: formatDirectoryIdentity({ ...replacedStat, dev: replacedStat.dev + 99n, ino: replacedStat.ino + 1n }),
        reason: 'directory-replaced',
        attempts: 1,
        retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 10 },
      };
      state.records = [driftedRecord, replacedRecord];
      state.rows = ['drifted', 'replaced'].map((id) => ({ id, status: 'archived', source: 'desktop', currentDatabase: true }));
      closeAndRecycle.mockImplementation(async () => {
        state.records[0] = { ...state.records[0], reason: 'directory-replaced', retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 10 } };
      });

      await maintenance.start();
      expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('drifted', 'archived');
      expect(state.records[0].deviceIdDriftRetry).toBe(true);
      expect(state.records[0].directoryIdentity).toBe(formatDirectoryIdentity(driftedStat));
      expect(state.records[1].deviceIdDriftRetry).toBeUndefined();
      expect(state.records[1].retryPolicy?.state).toBe('paused');

      maintenance.stop();
      maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
      await maintenance.start();
      expect(closeAndRecycle).toHaveBeenCalledOnce();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('unpauses historical recycle-failed pauses once for sparse-checkout or submodule worktrees only', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sparse-sub-migrate-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const sparsePath = path.join(repoDir, '.cindy-worktrees', 'sparse-wt');
      const submodulePath = path.join(repoDir, '.cindy-worktrees', 'submodule-wt');
      const plainPath = path.join(repoDir, '.cindy-worktrees', 'plain-wt');
      for (const wt of [sparsePath, submodulePath, plainPath]) {
        await fs.mkdir(wt, { recursive: true });
        await fs.writeFile(path.join(wt, '.git'), 'gitdir: ../../.git/worktrees/x\n');
      }
      const makePaused = (id: string, wtPath: string): WorktreeRecycleRecord => ({
        ...record(id),
        meta: { ...record(id).meta, baseRepo: repoDir, path: wtPath },
        reason: 'recycle-failed',
        attempts: 3,
        retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
        legacyArchiveRetry: true,
        largeListingRetry: true,
        deviceIdDriftRetry: true,
      });
      state.records = [
        makePaused('sparse-wt', sparsePath),
        makePaused('submodule-wt', submodulePath),
        makePaused('plain-wt', plainPath),
      ];
      state.rows = ['sparse-wt', 'submodule-wt', 'plain-wt'].map((id) => ({
        id, status: 'archived', source: 'desktop', currentDatabase: true,
      }));
      git.mockImplementation(async (args: string[], cwd: string) => {
        if (args[0] === 'config' && args.includes('core.sparseCheckout')) {
          return { stdout: cwd === sparsePath ? 'true\n' : 'false\n' };
        }
        if (args[0] === 'ls-files' && args.includes('--stage')) {
          return { stdout: cwd === submodulePath ? `160000 ${'a'.repeat(40)} 0\tXDial\0` : '' };
        }
        return { stdout: '' };
      });
      closeAndRecycle.mockImplementation(async (sessionId: string) => {
        const idx = state.records.findIndex((item) => item.meta.sessionId === sessionId);
        if (idx >= 0) {
          state.records[idx] = {
            ...state.records[idx],
            reason: 'recycle-failed',
            retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 10 },
          };
        }
      });

      await maintenance.start();
      expect(closeAndRecycle).toHaveBeenCalledTimes(2);
      expect(closeAndRecycle).toHaveBeenCalledWith('sparse-wt', 'archived');
      expect(closeAndRecycle).toHaveBeenCalledWith('submodule-wt', 'archived');
      expect(state.records[0].sparseOrSubmoduleRetry).toBe(true);
      expect(state.records[1].sparseOrSubmoduleRetry).toBe(true);
      expect(state.records[2].sparseOrSubmoduleRetry).toBeUndefined();
      expect(state.records[2].retryPolicy?.state).toBe('paused');

      maintenance.stop();
      maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
      await maintenance.start();
      expect(closeAndRecycle).toHaveBeenCalledTimes(2);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('retries an emptied worktree once and relabels a missing-Git pause with a surviving file without retrying it', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-emptied-tree-migrate-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const emptiedPath = path.join(repoDir, '.cindy-worktrees', 'emptied-wt');
      const filledPath = path.join(repoDir, '.cindy-worktrees', 'filled-wt');
      await fs.mkdir(path.join(emptiedPath, 'src', 'nested'), { recursive: true });
      await fs.mkdir(filledPath, { recursive: true });
      await fs.writeFile(path.join(filledPath, 'draft.txt'), 'uncommitted');
      const makePaused = async (id: string, wtPath: string): Promise<WorktreeRecycleRecord> => ({
        ...record(id),
        meta: { ...record(id).meta, baseRepo: repoDir, path: wtPath },
        reason: 'ENOENT',
        attempts: 3,
        retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
        directoryIdentity: formatDirectoryIdentity(await fs.lstat(wtPath, { bigint: true })),
        legacyArchiveRetry: true,
        largeListingRetry: true,
      });
      state.records = [await makePaused('emptied-wt', emptiedPath), {
        ...await makePaused('filled-wt', filledPath), emptiedTreeRetry: true,
      }];
      state.rows = ['emptied-wt', 'filled-wt'].map((id) => ({ id, status: 'archived', source: 'desktop', currentDatabase: true }));
      closeAndRecycle.mockImplementation(async (sessionId: string) => {
        const index = state.records.findIndex((item) => item.meta.sessionId === sessionId);
        state.records[index] = { ...state.records[index], reason: 'git-metadata-missing', retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 10 } };
      });

      await maintenance.start();
      expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('emptied-wt', 'archived');
      expect(state.records[0].emptiedTreeRetry).toBe(true);
      expect(state.records[1]).toMatchObject({
        reason: 'git-metadata-missing', attempts: 3, emptiedTreeRetry: true,
        retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_000 },
      });
      expect(await fs.readFile(path.join(filledPath, 'draft.txt'), 'utf8')).toBe('uncommitted');

      maintenance.stop();
      maintenance = new WorktreeRecycleMaintenance({ isReady: () => ready, recycleCurrentSession: closeAndRecycle });
      await maintenance.start();
      expect(closeAndRecycle).toHaveBeenCalledOnce();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it.each([{ legacyFlagsUsed: true }, { legacyFlagsUsed: false }])('preserves Git-lock pauses before historical retries and ignores spoofed gitdirs (legacy flags used: $legacyFlagsUsed)', async ({ legacyFlagsUsed }) => {
    const onWorktreeChanged = vi.fn();
    maintenance.options.onWorktreeChanged = onWorktreeChanged;
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-git-lock-relabel-')));
    try {
      const repoDir = path.join(tmp, 'repo');
      const outsideDir = path.join(tmp, 'outside-repo');
      const lockedPath = path.join(repoDir, '.cindy-worktrees', 'locked-wt');
      const unlockedPath = path.join(repoDir, '.cindy-worktrees', 'unlocked-wt');
      const spoofedPath = path.join(repoDir, '.cindy-worktrees', 'spoofed-wt');
      const siblingSpoofPath = path.join(repoDir, '.cindy-worktrees', 'sibling-spoof-wt');
      const freshLockedPath = path.join(repoDir, '.cindy-worktrees', 'fresh-locked-wt');
      const outsideGitDir = path.join(outsideDir, '.git', 'worktrees', 'spoofed-wt');
      await Promise.all([
        fs.mkdir(lockedPath, { recursive: true }),
        fs.mkdir(unlockedPath, { recursive: true }),
        fs.mkdir(spoofedPath, { recursive: true }),
        fs.mkdir(siblingSpoofPath, { recursive: true }),
        fs.mkdir(freshLockedPath, { recursive: true }),
        fs.mkdir(outsideGitDir, { recursive: true }),
      ]);
      const lockedSentinel = await createLinkedWorktreeMetadata(lockedPath);
      const lockedGitDir = path.dirname(lockedSentinel);
      await fs.writeFile(path.join(lockedGitDir, 'index.lock'), '');
      await createLinkedWorktreeMetadata(unlockedPath);
      const freshSentinel = await createLinkedWorktreeMetadata(freshLockedPath);
      await fs.writeFile(path.join(path.dirname(freshSentinel), 'index.lock'), '');
      await fs.writeFile(path.join(spoofedPath, '.git'), `gitdir: ${outsideGitDir}\n`);
      await fs.writeFile(path.join(outsideGitDir, 'commondir'), '../..\n');
      await fs.writeFile(path.join(outsideGitDir, 'gitdir'), `${path.join(spoofedPath, '.git')}\n`);
      await fs.writeFile(path.join(outsideGitDir, 'index.lock'), '');
      await fs.writeFile(path.join(siblingSpoofPath, '.git'), `gitdir: ${lockedGitDir}\n`);

      const makePaused = async (
        id: string,
        wtPath: string,
        reason: string,
        withLegacyFlags: boolean,
      ): Promise<WorktreeRecycleRecord> => ({
        ...record(id),
        meta: { ...record(id).meta, baseRepo: repoDir, path: wtPath },
        reason,
        attempts: 3,
        retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_500 },
        directoryIdentity: formatDirectoryIdentity(await fs.lstat(wtPath, { bigint: true })),
        ...(withLegacyFlags ? { legacyArchiveRetry: true, largeListingRetry: true, emptiedTreeRetry: true } : {}),
      });

      state.records = [
        await makePaused('locked-wt', lockedPath, 'recycle-failed', legacyFlagsUsed),
        await makePaused('unlocked-wt', unlockedPath, 'recycle-failed', true),
        await makePaused('spoofed-wt', spoofedPath, 'recycle-failed', true),
        await makePaused('sibling-spoof-wt', siblingSpoofPath, 'recycle-failed', true),
        await makePaused('fresh-locked-wt', freshLockedPath, 'git-locked', false),
      ];
      state.rows = ['locked-wt', 'unlocked-wt', 'spoofed-wt', 'sibling-spoof-wt', 'fresh-locked-wt'].map((id) => ({
        id, status: 'archived', source: 'desktop', currentDatabase: true,
      }));

      await git.withImplementation(async (args: string[], cwd: string) => ({
        stdout: cwd === lockedPath && args[0] === 'config' && args.includes('core.sparseCheckout') ? 'true\n' : '',
      }), () => maintenance.start());
      expect(closeAndRecycle).not.toHaveBeenCalled();
      expect(onWorktreeChanged).toHaveBeenCalledExactlyOnceWith('locked-wt');
      expect(state.records[0]).toMatchObject({
        reason: 'git-locked',
        attempts: 3,
        retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_500 },
      });
      expect(state.records[0].sparseOrSubmoduleRetry).toBeUndefined();
      expect(state.records[0].legacyArchiveRetry).toBe(legacyFlagsUsed ? true : undefined);
      expect(state.records[0].largeListingRetry).toBe(legacyFlagsUsed ? true : undefined);
      expect(state.records[1]).toMatchObject({
        reason: 'recycle-failed',
        retryPolicy: { state: 'paused', failures: 3 },
      });
      expect(state.records[2]).toMatchObject({
        reason: 'recycle-failed',
        retryPolicy: { state: 'paused', failures: 3 },
      });
      expect(state.records[3]).toMatchObject({
        reason: 'recycle-failed',
        retryPolicy: { state: 'paused', failures: 3 },
      });
      expect(state.records[4]).toMatchObject({
        reason: 'git-locked',
        attempts: 3,
        retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2_500 },
      });
      expect(state.records[4].legacyArchiveRetry).toBeUndefined();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('leaves untrusted Windows gitdir records paused throughout startup and still recognizes a valid lock', async () => {
    const win = path.win32;
    const baseRepo = win.resolve('//server/share/repo');
    const external = win.resolve('//server/other/repo/.git/worktrees');
    const ids = ['snap', 'pending', 'locked'];
    const admin = win.join(baseRepo, '.git', 'worktrees', 'locked');
    const lock = win.join(admin, 'locked');
    const files = new Map([[lock, ''], [win.join(admin, 'commondir'), '../..\n']]);
    const identity = { dev: 1n, ino: 42n, birthtimeNs: 1_700_000_000_000_000_000n };
    state.records = ids.map((id) => {
      const item = record(id);
      const root = win.join(baseRepo, '.cindy-worktrees', id);
      const link = win.join(root, '.git');
      files.set(link, `gitdir: ${id === 'locked' ? admin : win.join(external, id)}\n`);
      if (id === 'locked') files.set(win.join(admin, 'gitdir'), link);
      return {
        ...item, id: worktreeResourceId(root), phase: id === 'snap' ? 'snapshotted' : 'pending',
        meta: { ...item.meta, baseRepo, path: root }, directoryIdentity: formatDirectoryIdentity(identity),
        reason: 'recycle-failed', attempts: 3, legacyArchiveRetry: true, largeListingRetry: true,
        retryPolicy: { state: 'paused', failures: 3, failedWorkMs: 2500 },
      };
    });
    state.rows = ids.map(id => ({ id, status: 'archived', source: 'desktop', currentDatabase: true }));
    const paused = structuredClone(state.records.slice(0, 2));
    const accessed: string[] = [];
    const inspect = (file: string) => {
      accessed.push(file);
      if (file.startsWith(external)) throw Object.assign(new Error('Missing'), { code: 'ENOENT' });
      const isFile = files.has(file);
      return { ...identity, size: 100n, isDirectory: () => !isFile, isFile: () => isFile, isSymbolicLink: () => false };
    };
    const readdir = vi.fn(() => [{ name: '.git', isSymbolicLink: () => false, isDirectory: () => false }]);
    const realPath = { ...path };
    const realFs = { ...fs };
    git.mockReset().mockResolvedValue({ stdout: '' });
    try {
      Object.assign(path, win);
      Object.assign(fs, {
        lstat: inspect, stat: inspect,
        readFile: (file: string) => { inspect(file); return files.get(file); },
        realpath: (file: string) => { inspect(file); return file; },
        readdir,
      });
      maintenance = new MaintenanceCore(maintenance.options, { recycleManagedWorktree: remove, physicalFs: fs });
      await maintenance.start();
    } finally {
      Object.assign(fs, realFs);
      Object.assign(path, realPath);
    }
    for (const item of paused) expect(readdir).toHaveBeenCalledWith(item.meta.path, { withFileTypes: true });
    expect(accessed.filter(file => file.startsWith(external))).toEqual([]);
    expect(git.mock.calls.filter(([, cwd]) => paused.some(item => item.meta.path === cwd))).toEqual([]);
    expect(state.records.slice(0, 2)).toEqual(paused);
    expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(accessed).toContain(lock);
    expect(state.records[2]).toMatchObject({ reason: 'git-locked', attempts: 3, retryPolicy: { state: 'paused', failures: 3 } });
  });

  it('rejects rounded legacy identities for recycling and keeps exact equality without birthtime', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-directory-identity-'));
    try {
      const ino = 2n ** 53n;
      const birthtimeNs = 1_700_000_000_000_000_000n;
      const legacy = `1:${Number(ino)}:1700000000000`;
      const exact = formatDirectoryIdentity({ dev: 1n, ino, birthtimeNs });
      const replacement = formatDirectoryIdentity({ dev: 1n, ino: ino + 1n, birthtimeNs });
      expect(Number(ino)).toBe(Number(ino + 1n));
      expect(await isSameDirectoryIdentity(legacy, legacy, repoDir)).toBe(false);
      expect(await isSameDirectoryIdentity(legacy, exact, repoDir)).toBe(false);
      expect(await isSameDirectoryIdentity(exact, replacement, repoDir)).toBe(false);
      expect(await isSameDirectoryIdentity(exact, exact, repoDir)).toBe(true);
      const safeLegacy = '1:42:1700000000000.125';
      const safeCurrent = formatDirectoryIdentity({ dev: 1n, ino: 42n, birthtimeNs: birthtimeNs + 125_000n });
      expect(await isSameDirectoryIdentity(safeLegacy, safeCurrent, repoDir)).toBe(true);
      expect(await isSameDirectoryIdentity('1:42:0', '1:42:0', repoDir)).toBe(true);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });
  it('sweeps a clean record discardedSnapshot ref even when record.snapshot remains present for restore', async () => {
    const cleanRef = 'refs/cindy/worktree-recovery/clean/1';
    const commit = 'a'.repeat(40);
    const head = 'b'.repeat(40);
    const cleanRecord = record('clean-owner');
    state.records = [{
      ...cleanRecord,
      phase: 'removed',
      snapshot: { head, headRef: 'refs/heads/cindy/clean', tree: head, indexTree: head, commit: head, ref: '', indexHash: 'c'.repeat(64), untracked: true },
      discardedSnapshot: { ref: cleanRef, commit },
    }];
    git.mockImplementation(async (args: string[]) => (
      args[0] === 'for-each-ref' ? { stdout: `${cleanRef}\0${commit}\n` } : { stdout: '' }
    ));
    expect(await releaseObsoleteRecoverySnapshots(async () => [], () => true, async () => true)).toBe(1);
    expect(git).toHaveBeenCalledWith(['update-ref', '-d', cleanRef, commit], cleanRecord.meta.baseRepo, expect.any(Object));
  });
  it('does not infer deletion from a row missing in the local view', async () => {
    state.rows = []; await maintenance.start();
    expect(remove).not.toHaveBeenCalled(); expect(closeAndRecycle).not.toHaveBeenCalled();
  });
  it('keeps missing owners recoverable beyond three checks without charging failures', async () => {
    state.rows = [];
    await maintenance.start();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(client.readLocalWorktreeReferences).toHaveBeenCalledTimes(4);
    expect(maintenance.isRetrySuspended(state.records[0])).toBe(false);
    expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    state.rows = [{ id: 'owner', status: 'archived', source: 'desktop', currentDatabase: true }];
    closeAndRecycle.mockImplementationOnce(async () => { state.records[0].phase = 'removed'; });
    await vi.advanceTimersByTimeAsync(80_000);
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['deleted', 'checked out'] as const)('keeps an archived checkout reservation out of the failure budget until %s', async (transition) => {
    const request = state.records[0];
    request.meta.pendingCommit = 'a'.repeat(40);
    state.registered = { ...request.meta };
    await maintenance.start();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(maintenance.isRetrySuspended(request)).toBe(false);
    expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    if (transition === 'deleted') state.rows[0].status = 'deleted';
    else delete state.registered.pendingCommit;
    notifyWorktreeRecycleOpportunity(request.meta.path);
    await vi.advanceTimersByTimeAsync(100);
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', state.rows[0].status);
  });
  it('notifies once when a deleted reservation stops retrying and again when it is released', async () => {
    const request = state.records[0];
    request.meta.pendingCommit = 'a'.repeat(40);
    request.meta.generation = request.generation;
    state.rows[0].status = 'deleted';
    const released = vi.spyOn(reservation, 'isReservationReleased').mockResolvedValue(false);
    const completed = vi.fn(async () => {});
    maintenance.options.onAttemptComplete = completed;
    try {
      await maintenance.start();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(maintenance.isRetrySuspended(request)).toBe(false);
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(maintenance.isRetrySuspended(request)).toBe(true);
      expect(completed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(released).toHaveBeenCalledTimes(3);
      expect(completed).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
      released.mockResolvedValue(true);
      notifyWorktreeRecycleOpportunity(request.meta.path);
      await vi.advanceTimersByTimeAsync(100);
      expect(state.records[0].phase).toBe('removed');
      expect(maintenance.isRetrySuspended(request)).toBe(false);
      expect(completed).toHaveBeenCalledTimes(2);
      expect(closeAndRecycle).not.toHaveBeenCalled();
    } finally {
      released.mockRestore();
    }
  });
  it('bounds genuine prerequisite failures without executing the removal core', async () => {
    read.mockRejectedValue(new Error('journal unavailable'));
    await maintenance.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(maintenance.isRetrySuspended(state.records[0])).toBe(true);
    expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('charges a rejected core attempt once rather than again in its catch', async () => {
    closeAndRecycle.mockRejectedValue(new Error('lock unavailable'));
    await maintenance.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(closeAndRecycle).toHaveBeenCalledTimes(3);
    expect(maintenance.isRetrySuspended(state.records[0])).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('leaves an empty queue idle without reading databases or scanning historical registrations', async () => {
    state.records = []; await maintenance.start();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(list).toHaveBeenCalledOnce(); expect(client.readLocalWorktreeReferences).not.toHaveBeenCalled();
    expect(closeAndRecycle).not.toHaveBeenCalled();
  });
  it('does not schedule completed recovery records', async () => {
    state.records[0].phase = 'removed';
    state.records.push({ ...record('restored'), phase: 'restored' });
    await maintenance.start();
    expect(vi.getTimerCount()).toBe(0); expect(client.readLocalWorktreeReferences).not.toHaveBeenCalled();
  });
  it('does not close a task through another selected database', async () => {
    state.rows[0].currentDatabase = false;
    await maintenance.start(); expect(closeAndRecycle).not.toHaveBeenCalled(); expect(remove).toHaveBeenCalledOnce();
    const guard = remove.mock.calls[0][1].canRemove;
    expect(await guard()).toBe(true);
    state.rows[0].status = 'active'; expect(await guard()).toBe(false);
  });
  it('uses one timer for the earliest request with no intermediate 30-second scans', async () => {
    state.records[0].nextAttemptAt = Date.now() + 90_000;
    state.records.push(record('second', Date.now() + 120_000)); state.rows.push({ ...state.rows[0], id: 'second' });
    closeAndRecycle.mockImplementation(async (id) => { state.records.find((r) => r.meta.sessionId === id)!.phase = 'removed'; });
    await maintenance.start(); expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(list).toHaveBeenCalledOnce(); expect(client.readLocalWorktreeReferences).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived'); expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(closeAndRecycle).toHaveBeenLastCalledWith('second', 'archived'); expect(vi.getTimerCount()).toBe(0);
  });
  it('coalesces overlapping ready events without concurrent cleanup', async () => {
    let finish!: () => void;
    closeAndRecycle.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const first = maintenance.start(); await vi.advanceTimersByTimeAsync(0);
    const second = maintenance.run(); expect(second).toBe(first);
    expect(closeAndRecycle).toHaveBeenCalledOnce(); finish(); await first;
    await vi.advanceTimersByTimeAsync(100); expect(closeAndRecycle).toHaveBeenCalledOnce();
  });
  it('wakes only the released resource instead of bypassing every request backoff', async () => {
    state.records[0].nextAttemptAt = Date.now() + 60_000;
    state.records.push(record('second', Date.now() + 60_000)); state.rows.push({ ...state.rows[0], id: 'second' });
    await maintenance.start(); notifyWorktreeRecycleOpportunity(state.records[0].meta.path);
    await vi.advanceTimersByTimeAsync(100);
    expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
  });
  it('stops automatic retries after the budget and permits an explicit resource wake', async () => {
    await maintenance.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(closeAndRecycle).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    notifyWorktreeRecycleOpportunity(state.records[0].meta.path);
    await vi.advanceTimersByTimeAsync(100);
    expect(closeAndRecycle).toHaveBeenCalledTimes(4);
  });
  it('never wakes durable pauses on incidental resource events', async () => {
    state.records[0].retryPolicy = { state: 'paused', failures: 3, failedWorkMs: 100 };
    await maintenance.start();
    notifyWorktreeRecycleOpportunity(state.records[0].meta.path);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('rechecks waiting references once at startup, then waits for a release event', async () => {
    state.records[0].retryPolicy = { state: 'waiting', failures: 0, failedWorkMs: 0 };
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    notifyWorktreeRecycleOpportunity(state.records[0].meta.path);
    await vi.advanceTimersByTimeAsync(100);
    expect(closeAndRecycle).toHaveBeenCalledTimes(2);
  });
  it('continues with other resources after one request fails', async () => {
    state.records.push(record('second')); state.rows.push({ ...state.rows[0], id: 'second' });
    closeAndRecycle.mockRejectedValueOnce(new Error('lock busy'));
    await maintenance.start(); expect(closeAndRecycle).toHaveBeenLastCalledWith('second', 'archived');
  });
  it('isolates a journal read failure to its own resource', async () => {
    state.records.push(record('second')); state.rows.push({ ...state.rows[0], id: 'second' });
    read.mockRejectedValueOnce(new Error('journal unavailable'));
    await maintenance.start(); expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('second', 'archived');
  });
  it('rechecks readiness after asynchronously reading a request', async () => {
    read.mockImplementationOnce(async () => { ready = false; return state.records[0]; });
    await maintenance.start(); expect(closeAndRecycle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not fan out a startup batch while the first cleanup is still running', async () => {
    state.records.push(record('second')); state.rows.push({ ...state.rows[0], id: 'second' });
    let finish!: () => void;
    closeAndRecycle.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const running = maintenance.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(closeAndRecycle).toHaveBeenCalledExactlyOnceWith('owner', 'archived');
    } finally { finish?.(); }
    await running; expect(closeAndRecycle).toHaveBeenLastCalledWith('second', 'archived');
  });
  it('coalesces cross-instance journal notifications and local writes without idle database reads', async () => {
    state.records = []; await maintenance.start();
    state.records.push(record('owner', Date.now() + 60_000));
    for (let i = 0; i < 20; i++) { state.changed(); notifyWorktreeRecycleRecordChanged(state.records[0].id); }
    await vi.advanceTimersByTimeAsync(100);
    expect(list).toHaveBeenCalledTimes(2); expect(client.readLocalWorktreeReferences).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    state.records[0].phase = 'removed'; state.changed();
    await vi.advanceTimersByTimeAsync(100); expect(vi.getTimerCount()).toBe(0);
  });
  it('resumes durable deadlines after a restart', async () => {
    state.records[0].nextAttemptAt = Date.now() + 60_000;
    await maintenance.start(); maintenance.stop();
    maintenance = new WorktreeRecycleMaintenance({ isReady: () => true, recycleCurrentSession: closeAndRecycle });
    await maintenance.start(); await vi.advanceTimersByTimeAsync(59_999); expect(closeAndRecycle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(closeAndRecycle).toHaveBeenCalledOnce();
  });
  it('backs off unavailable reference reads without a hot loop', async () => {
    client.readLocalWorktreeReferences.mockRejectedValue(new Error('database unavailable'));
    await maintenance.start(); await vi.advanceTimersByTimeAsync(9_999);
    expect(client.readLocalWorktreeReferences).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(client.readLocalWorktreeReferences).toHaveBeenCalledTimes(2);
    expect(closeAndRecycle).not.toHaveBeenCalled();
  });
  it('reconnects a failed watcher with backoff without querying an empty task queue', async () => {
    state.records = []; watch.mockRejectedValueOnce(new Error('watch unavailable'));
    await maintenance.start();
    await vi.advanceTimersByTimeAsync(9_999); expect(watch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(watch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0); expect(client.readLocalWorktreeReferences).not.toHaveBeenCalled();
    state.watchError(new Error('watch lost')); expect(closeWatch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000); expect(watch).toHaveBeenCalledTimes(3);
  });
  it('stops pending timers and ignores events after disposal', async () => {
    await maintenance.start(); maintenance.stop();
    state.changed(); notifyWorktreeRecycleOpportunity(state.records[0].meta.path);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(closeWatch).toHaveBeenCalledOnce(); expect(closeAndRecycle).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops a startup batch before the next resource when readiness is lost', async () => {
    state.records.push(record('second')); state.rows.push({ ...state.rows[0], id: 'second' });
    closeAndRecycle.mockImplementationOnce(async () => { ready = false; });
    await maintenance.start(); expect(closeAndRecycle).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });

  it('runs background recycle passes inside the low-priority Git scope', async () => {
    let observedLowPriority = false;
    closeAndRecycle.mockImplementation(async () => {
      observedLowPriority = isLowPriorityGitScope();
    });
    await maintenance.start();
    expect(closeAndRecycle).toHaveBeenCalledOnce();
    expect(observedLowPriority).toBe(true);
  });
});
