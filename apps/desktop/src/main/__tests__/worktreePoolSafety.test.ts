const checkpointMock = vi.hoisted(() => vi.fn());
const recyclePoolMock = vi.hoisted(() => vi.fn());
const restoreRecordedWorktreeMock = vi.hoisted(() => vi.fn());
const readRecycleRecordMock = vi.hoisted(() => vi.fn());
vi.mock('../worktree/managedRecycle', () => ({
  checkpointWorktreeForReuse: checkpointMock,
  recycleManagedWorktree: recyclePoolMock,
}));
vi.mock('../worktree/legacyRuntimeGuard', () => ({
  withLegacyWorktreeRuntimeGuard: (task: (isHeld: () => boolean) => Promise<unknown>) => task(() => true),
}));
vi.mock('../worktree/runtimeLeases', () => ({
  readWorktreeRuntimePaths: async () => new Set(liveSessionRows.filter((row) => row.status === 'archived').flatMap((row) => [row.workingDir, row.worktreePath].filter(Boolean))),
}));
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import path from 'node:path';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import fc from 'fast-check';

import type { WorktreeMeta } from '../worktree/types';

const gitExecMock = vi.fn();
const isWorktreeDirtyMock = vi.fn();
const resolveAvailableWorktreeNameMock = vi.fn();
const createWorktreeMock = vi.fn();
const storeMap = new Map<string, WorktreeMeta>();
const liveSessionRows: Array<{
  id: string;
  status: string | null;
  workingDir: string | null;
  worktreePath: string | null;
}> = [];
let liveSessionLookupError: Error | null = null;
let liveSessionQueryCount = 0;
let currentOwner = 'owner-a';

vi.mock('../appSessionState', () => ({
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: currentOwner, ownerGeneration: 1 }),
}));

vi.mock('../worktree/gitExec', () => ({
  gitExec: (...args: unknown[]) => gitExecMock(...args),
}));

vi.mock('../worktree/dirty', () => ({
  isWorktreeDirty: (...args: unknown[]) => isWorktreeDirtyMock(...args),
}));

vi.mock('../worktree/worktreeStore', () => ({
  get: (sessionId: string) => storeMap.get(sessionId) ?? null,
  getAll: () => [...storeMap.values()],
  getAllPaths: () => [...storeMap.values()].map((m) => m.path),
  set: async (id: string, meta: WorktreeMeta) => { storeMap.set(id, meta); },
  replace: async (previousId: string, id: string, meta: WorktreeMeta) => {
    if (previousId !== id) storeMap.delete(previousId);
    storeMap.set(id, meta);
  },
  del: (sessionId: string) => storeMap.delete(sessionId),
}));
vi.mock('../worktree/restoreRecovery', () => ({
  restoreRecordedWorktree: restoreRecordedWorktreeMock,
}));
vi.mock('../worktree/recycleJournal', () => ({
  readRecycleRecord: (...args: unknown[]) => readRecycleRecordMock(...args),
}));

vi.mock('../worktree/WorktreeManager', () => ({
  copyClaudeSiviDirs: vi.fn(),
  createWorktree: (...args: unknown[]) => createWorktreeMock(...args),
  resolveAvailableWorktreeName: (...args: unknown[]) => resolveAvailableWorktreeNameMock(...args),
}));

vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({
    readLocalWorktreeReferences: async () => {
      liveSessionQueryCount += 1;
      if (liveSessionLookupError) throw liveSessionLookupError;
      return [
        ...liveSessionRows.map((row) => ({ ...row, source: 'desktop', currentDatabase: true })),
        ...[...storeMap.values()].filter((meta) => !liveSessionRows.some((row) => row.id === meta.sessionId))
          .map((meta) => ({ id: meta.sessionId, status: 'deleted', source: 'desktop', currentDatabase: true, workingDir: meta.path, worktreePath: meta.path })),
      ];
    },
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => {
            liveSessionQueryCount += 1;
            if (liveSessionLookupError) throw liveSessionLookupError;
            return liveSessionRows;
          },
        }),
      }),
    },
  }),
}));

function makeMeta(
  baseRepo: string,
  sessionId: string,
  createdAt: string,
  name = sessionId,
): WorktreeMeta {
  return {
    sessionId,
    name,
    path: path.join(baseRepo, '.xdt-worktrees', name),
    baseRepo,
    branch: `xdt/${name}`,
    sourceBranch: 'main',
    createdAt,
    ephemeral: true,
    ownerStamp: { dataOwnerId: currentOwner },
  };
}

describe('WorktreePool safety', () => {
  let tmpRoot: string;
  let baseRepo: string;
  let rmSpy: MockInstance<typeof fs.rm>;
  let pool: typeof import('../worktree/WorktreePool');

  beforeEach(async () => {
    tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-pool-safety-'));
    baseRepo = path.join(tmpRoot, 'repo');
    fsSync.mkdirSync(path.join(baseRepo, '.xdt-worktrees'), { recursive: true });

    storeMap.clear();
    currentOwner = 'owner-a';
    liveSessionRows.length = 0;
    liveSessionRows.push({
      id: '__unrelated_active_session__',
      status: 'active',
      workingDir: path.join(baseRepo, 'unrelated'),
      worktreePath: null,
    });
    liveSessionLookupError = null;
    liveSessionQueryCount = 0;
    gitExecMock.mockReset();
    isWorktreeDirtyMock.mockReset().mockResolvedValue(false);
    resolveAvailableWorktreeNameMock
      .mockReset()
      .mockImplementation(async (_baseRepo: string, requestedName: string) => requestedName);
    createWorktreeMock.mockReset();
    checkpointMock.mockReset().mockResolvedValue(undefined);
    recyclePoolMock.mockReset().mockImplementation(async (meta: WorktreeMeta, options: { canRemove: () => Promise<boolean> }) => {
      if (!(await options.canRemove())) return false;
      if (path.dirname(meta.path) !== path.join(meta.baseRepo, '.xdt-worktrees')) return false;
      await gitExecMock(['worktree', 'remove', '--force', meta.path], meta.baseRepo);
      storeMap.delete(meta.sessionId);
      return true;
    });
    restoreRecordedWorktreeMock.mockReset().mockResolvedValue(true);
    readRecycleRecordMock.mockReset().mockResolvedValue(null);
    rmSpy = vi.spyOn(fs, 'rm');

    pool = await import('../worktree/WorktreePool');
    pool.parkAll();
  });

  afterEach(() => {
    pool?.parkAll();
    rmSpy.mockRestore();
    fsSync.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('creates a new checkout instead of taking another owner’s pooled registration', async () => {
    const existing = { ...makeMeta(baseRepo, 'old-session', '2026-05-26T00:00:00.000Z'),
      ownerStamp: { dataOwnerId: 'owner-a' } };
    fsSync.mkdirSync(existing.path, { recursive: true });
    storeMap.set(existing.sessionId, existing);
    expect(await pool.releaseWorktree(existing.sessionId)).toBe('pooled');
    currentOwner = 'owner-b';
    const request = { baseRepo, sessionId: 'new-session', name: 'new', sourceBranch: 'main' };
    const created = { ok: true, meta: makeMeta(baseRepo, 'new-session', '2026-05-26T00:01:00.000Z') };
    createWorktreeMock.mockResolvedValue(created);
    expect(await pool.acquireWorktree(request)).toEqual(created);
    expect(createWorktreeMock).toHaveBeenCalledOnce();
    expect(checkpointMock).not.toHaveBeenCalled();
    expect(storeMap.get(existing.sessionId)).toEqual(existing);
  });

  it('keeps each account’s pool and quota separate while preserving unattributed entries', async () => {
    const pooled = makeMeta(baseRepo, 'account-a', '2026-05-26T00:00:00.000Z');
    for (const meta of [pooled, ...Array.from({ length: 5 }, (_, index) =>
      makeMeta(baseRepo, 'old-a-' + index, '2026-05-26T00:01:00.000Z'))]) {
      fsSync.mkdirSync(meta.path, { recursive: true });
      storeMap.set(meta.sessionId, meta);
      if (meta === pooled) expect(await pool.releaseWorktree(meta.sessionId)).toBe('pooled');
    }
    currentOwner = 'owner-b';
    const legacy = { ...makeMeta(baseRepo, 'legacy', '2026-05-26T00:02:00.000Z'), ownerStamp: undefined };
    const owned = makeMeta(baseRepo, 'older-b', '2026-05-26T00:03:00.000Z');
    const newest = makeMeta(baseRepo, 'active-b', '2026-05-26T00:04:00.000Z');
    for (const meta of [legacy, owned, newest]) {
      fsSync.mkdirSync(meta.path, { recursive: true });
      storeMap.set(meta.sessionId, meta);
    }
    expect(await pool.releaseWorktree(legacy.sessionId)).toBe('preserved');
    expect(await pool.releaseWorktree(newest.sessionId)).toBe('pooled');
    expect(recyclePoolMock).not.toHaveBeenCalled();
    currentOwner = 'owner-a';
    await pool.drainOne(baseRepo);
    expect(storeMap.get(pooled.sessionId)).toBeUndefined();
    expect(storeMap.get(legacy.sessionId)).toEqual(legacy);
    expect(storeMap.get(owned.sessionId)).toEqual(owned);
    expect(storeMap.get(newest.sessionId)).toEqual(newest);
  });

  it('does not evict a worktree still referenced by an active session', async () => {
    const protectedMeta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    const evictableMeta = makeMeta(baseRepo, 'session-2', '2026-05-26T00:01:00.000Z');
    const releaseMeta = makeMeta(baseRepo, 'session-6', '2026-05-26T00:05:00.000Z');

    const metas = [
      protectedMeta,
      evictableMeta,
      makeMeta(baseRepo, 'session-3', '2026-05-26T00:02:00.000Z'),
      makeMeta(baseRepo, 'session-4', '2026-05-26T00:03:00.000Z'),
      makeMeta(baseRepo, 'session-5', '2026-05-26T00:04:00.000Z'),
      releaseMeta,
    ];
    for (const meta of metas) {
      fsSync.mkdirSync(meta.path, { recursive: true });
      storeMap.set(meta.sessionId, meta);
    }
    liveSessionRows.push({
      id: protectedMeta.sessionId,
      status: 'active',
      workingDir: protectedMeta.path,
      worktreePath: null,
    });

    await expect(pool.releaseWorktree(releaseMeta.sessionId)).resolves.toBe('pooled');

    expect(storeMap.has(protectedMeta.sessionId)).toBe(true);
    expect(storeMap.has(evictableMeta.sessionId)).toBe(false);
    expect(gitExecMock).toHaveBeenCalledWith(
      ['worktree', 'remove', '--force', evictableMeta.path],
      baseRepo,
    );
    expect(liveSessionQueryCount).toBeGreaterThanOrEqual(2);
  });

  it('does not return a live session worktree to the reusable pool', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    liveSessionRows.push({
      id: meta.sessionId,
      status: 'active',
      workingDir: meta.path,
      worktreePath: meta.path,
    });

    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('preserved');

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.has(meta.sessionId)).toBe(true);
  });

  it('does not return an archived session worktree to the pool without runtime truth', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    liveSessionRows.push({
      id: meta.sessionId,
      status: 'archived',
      workingDir: meta.path,
      worktreePath: meta.path,
    });

    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('preserved');

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.has(meta.sessionId)).toBe(true);
  });

  it('does not recover a live session worktree into the reusable pool', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    liveSessionRows.push({
      id: meta.sessionId,
      status: 'active',
      workingDir: null,
      worktreePath: meta.path,
    });

    await pool.recoverPool();
    await pool.drainOne(baseRepo);

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.has(meta.sessionId)).toBe(true);
  });

  it('does not recover an archived session worktree without runtime truth', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    liveSessionRows.push({
      id: meta.sessionId,
      status: 'archived',
      workingDir: null,
      worktreePath: meta.path,
    });

    await pool.recoverPool();
    await pool.drainOne(baseRepo);

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.has(meta.sessionId)).toBe(true);
  });

  it('preserves worktrees when live session lookup fails', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    liveSessionLookupError = new Error('db unavailable');

    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('preserved');

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.has(meta.sessionId)).toBe(true);
  });

  it('does not fs.rm a pooled path outside baseRepo/.xdt-worktrees', async () => {
    const outsidePath = path.join(tmpRoot, 'outside-worktree');
    fsSync.mkdirSync(outsidePath, { recursive: true });
    const meta: WorktreeMeta = {
      ...makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z'),
      path: outsidePath,
    };
    storeMap.set(meta.sessionId, meta);
    gitExecMock.mockRejectedValueOnce(new Error('git remove failed'));

    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    await expect(pool.drainOne(baseRepo)).rejects.toThrow('pooled worktree was preserved');

    expect(rmSpy).not.toHaveBeenCalled();
    expect(storeMap.has(meta.sessionId)).toBe(true);
  });

  it('bounds the pool-reuse fetch for origin/* sources (real timeout + no terminal prompt)', async () => {
    const meta = {
      ...makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z'),
      sourceBranch: 'origin/main',
    };
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    gitExecMock.mockClear();

    const res = await pool.acquireWorktree({
      sessionId: 'session-2',
      name: 'reuse-1',
      baseRepo,
      sourceBranch: 'origin/main',
      ephemeral: true,
    });
    expect(res.ok).toBe(true);
    const fetchCall = gitExecMock.mock.calls.find((c) => (c[0] as string[])[0] === 'fetch');
    expect(fetchCall).toBeTruthy();
    const opts = fetchCall?.[2] as
      { timeoutMs?: number; extraEnv?: Record<string, string> } | undefined;
    expect(opts?.timeoutMs).toBeGreaterThan(0);
    expect(opts?.extraEnv?.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('skips the pool-reuse fetch when caller already attempted the source fetch (even a failed one)', async () => {
    const meta = {
      ...makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z'),
      sourceBranch: 'origin/main',
    };
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    gitExecMock.mockClear();

    const res = await pool.acquireWorktree(
      {
        sessionId: 'session-2',
        name: 'reuse-1',
        baseRepo,
        sourceBranch: 'origin/main',
        ephemeral: true,
      },
      { sourceFetchAlreadyAttempted: true },
    );
    expect(res.ok).toBe(true);
    expect(gitExecMock.mock.calls.some((c) => (c[0] as string[])[0] === 'fetch')).toBe(false);
  });

  it('reuses a legacy pooled worktree on a new cindy/* branch', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    gitExecMock.mockClear();

    const res = await pool.acquireWorktree({
      sessionId: 'session-2',
      name: 'reuse-1',
      baseRepo,
      sourceBranch: 'main',
      ephemeral: true,
    });

    expect(res).toMatchObject({
      ok: true,
      meta: { name: 'reuse-1', branch: 'cindy/reuse-1' },
    });
    expect(gitExecMock).toHaveBeenCalledWith(
      ['checkout', '--no-track', '-b', 'cindy/reuse-1', 'main'],
      meta.path,
    );
    expect(gitExecMock.mock.calls.some((call) => (call[0] as string[]).includes('-B'))).toBe(false);
  });

  it('uses the Manager-reserved name when reusing a pooled worktree', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    gitExecMock.mockClear();
    resolveAvailableWorktreeNameMock.mockResolvedValue('reuse-1-2');

    const res = await pool.acquireWorktree({
      sessionId: 'session-2',
      name: 'reuse-1',
      baseRepo,
      sourceBranch: 'main',
      ephemeral: true,
    });

    expect(res).toMatchObject({
      ok: true,
      meta: { name: 'reuse-1-2', branch: 'cindy/reuse-1-2' },
    });
    expect(gitExecMock).toHaveBeenCalledWith(
      ['checkout', '--no-track', '-b', 'cindy/reuse-1-2', 'main'],
      meta.path,
    );
  });

  it('falls back without reset or clean when branch creation loses a collision race', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    gitExecMock.mockClear();
    const fallback = {
      ok: false as const,
      error: { kind: 'unknown' as const, message: 'fresh create failed' },
    };
    createWorktreeMock.mockResolvedValue(fallback);
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'checkout') throw new Error('branch already exists');
      return { stdout: '', stderr: '' };
    });

    const req = {
      sessionId: 'session-2',
      name: 'reuse-1',
      baseRepo,
      sourceBranch: 'main',
      ephemeral: true,
    };
    await expect(pool.acquireWorktree(req)).resolves.toBe(fallback);

    const commands = gitExecMock.mock.calls.map((call) => call[0] as string[]);
    expect(commands.some((args) => args[0] === 'reset')).toBe(false);
    expect(commands.some((args) => args[0] === 'clean')).toBe(false);
    expect(commands.some((args) => args.includes('-B'))).toBe(false);
    expect(createWorktreeMock).toHaveBeenCalledWith(req);
  });

  it('restores the old generation before falling back when reset fails after checkpoint', async () => {
    const meta = makeMeta(baseRepo, 'previous', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    createWorktreeMock.mockResolvedValue({ ok: false as const, error: { kind: 'unknown' as const, message: 'fresh create failed' } });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'checkout') throw new Error('checkout failed after checkpoint');
      return { stdout: '', stderr: '' };
    });

    await pool.acquireWorktree({ sessionId: 'next', name: 'next', baseRepo, sourceBranch: 'main', ephemeral: true });

    expect(restoreRecordedWorktreeMock).toHaveBeenCalledWith(meta.sessionId, meta.path);
    expect(storeMap.get(meta.sessionId)).toEqual(meta);
    expect(storeMap.has('next')).toBe(false);
  });

  it('checks out the checkpointed branch before restoring after a post-checkout reset failure', async () => {
    const meta = makeMeta(baseRepo, 'previous', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('pooled');
    readRecycleRecordMock.mockResolvedValue({
      sessionId: meta.sessionId,
      snapshot: { head: 'a'.repeat(40), headRef: 'refs/heads/xdt/previous' },
    });
    createWorktreeMock.mockResolvedValue({ ok: false as const, error: { kind: 'unknown' as const, message: 'fresh create failed' } });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'reset') throw new Error('reset failed after checkout');
      return { stdout: '', stderr: '' };
    });

    await pool.acquireWorktree({ sessionId: 'next', name: 'next', baseRepo, sourceBranch: 'main', ephemeral: true });

    expect(gitExecMock).toHaveBeenCalledWith(['checkout', 'xdt/previous'], meta.path);
    expect(gitExecMock).toHaveBeenCalledWith(['branch', '-D', 'cindy/next'], meta.path);
    expect(restoreRecordedWorktreeMock).toHaveBeenCalledWith(meta.sessionId, meta.path);
  });

  it('preserves dirty worktrees instead of auto-stashing them into the pool', async () => {
    const meta = makeMeta(baseRepo, 'session-1', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    isWorktreeDirtyMock.mockResolvedValue(true);

    await expect(pool.releaseWorktree(meta.sessionId)).resolves.toBe('preserved');

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.has(meta.sessionId)).toBe(true);
  });

  it('checkpoints before reset and replaces the old registration with one new generation', async () => {
    const meta = makeMeta(baseRepo, 'previous', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    expect(await pool.releaseWorktree(meta.sessionId)).toBe('pooled');
    const order: string[] = [];
    checkpointMock.mockImplementation(async () => { order.push('checkpoint'); });
    gitExecMock.mockImplementation(async (args: string[]) => { order.push(args[0]); return { stdout: '', stderr: '' }; });
    const result = await pool.acquireWorktree({ sessionId: 'next', name: 'next', baseRepo, sourceBranch: 'main', ephemeral: true });
    expect(result.ok).toBe(true);
    expect(order.slice(0, 4)).toEqual(['checkpoint', 'checkout', 'reset', 'clean']);
    expect(storeMap.has(meta.sessionId)).toBe(false);
    expect(storeMap.get('next')).toMatchObject({ path: meta.path, generation: expect.any(String) });
    expect(storeMap.size).toBe(1);
  });

  it('leaves a pooled directory intact when a task references it before reuse', async () => {
    const meta = makeMeta(baseRepo, 'previous', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    expect(await pool.releaseWorktree(meta.sessionId)).toBe('pooled');
    liveSessionRows.push({ id: 'late-borrower', status: 'active', workingDir: meta.path, worktreePath: null });
    const req = { sessionId: 'next', name: 'next', baseRepo, sourceBranch: 'main', ephemeral: true };
    await pool.acquireWorktree(req);
    expect(checkpointMock).not.toHaveBeenCalled();
    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.get(meta.sessionId)).toEqual(meta);
    expect(createWorktreeMock).toHaveBeenCalledWith(req);
  });

  // Invariant: releaseWorktree is idempotent. Session close fires again on /clear,
  // reconnect or a CLI crash, and recoverPool re-pools an archived run's worktree at
  // startup before its close side effects run, so releasing the worktree already in the
  // pool must leave it pooled, registered and on disk. Before the fix the second call took
  // its own pool entry for a foreign one, recycled the directory, dropped the store
  // registration and re-pooled the removed path (next acquire fell back to a full create).
  it('keeps the pooled worktree when the same session is released twice', async () => {
    const meta = makeMeta(baseRepo, 'previous', '2026-05-26T00:00:00.000Z');
    fsSync.mkdirSync(meta.path, { recursive: true });
    storeMap.set(meta.sessionId, meta);
    expect(await pool.releaseWorktree(meta.sessionId)).toBe('pooled');
    expect(await pool.releaseWorktree(meta.sessionId)).toBe('pooled');
    expect(recyclePoolMock).not.toHaveBeenCalled();
    expect(storeMap.get(meta.sessionId)).toEqual(meta);
    gitExecMock.mockResolvedValue({ stdout: '', stderr: '' });
    const result = await pool.acquireWorktree({ sessionId: 'next', name: 'next', baseRepo, sourceBranch: 'main', ephemeral: true });
    expect(createWorktreeMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, meta: { path: meta.path, sessionId: 'next' } });
  });

  /*
   * Model-based property (fast-check, bounded): drives the real pool with arbitrary
   * sequences of acquire / close-release / archive / dirty / restart-recover over two
   * repos. After every step it checks the pool's unstated contract:
   *  - a release that answers 'pooled' leaves that worktree on disk and registered;
   *  - acquire only reuses a registered, on-disk, clean worktree that no live task uses;
   *  - nothing dirty or live is ever recycled;
   *  - per repo at most one released-and-pooled worktree is idle (capacity 1; extras drain).
   * Shrinking the original failure gave exactly the double-release case above.
   * tier: unit (in-process fakes, tmp dirs only), ~0.5s for 60 runs.
   */
  it('keeps pool, store and disk consistent under arbitrary lifecycle sequences', async () => {
    type Op =
      | { kind: 'acquire'; repo: number }
      | { kind: 'archive'; session: number }
      | { kind: 'release'; session: number }
      | { kind: 'dirty'; session: number }
      | { kind: 'restart' };
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant('acquire' as const), repo: fc.nat(1) }),
      fc.record({ kind: fc.constant('archive' as const), session: fc.nat(7) }),
      fc.record({ kind: fc.constant('release' as const), session: fc.nat(7) }),
      fc.record({ kind: fc.constant('dirty' as const), session: fc.nat(7) }),
      fc.constant({ kind: 'restart' as const }),
    );
    let runIndex = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 24 }), async (ops) => {
        runIndex += 1;
        const repos = [0, 1].map((i) => path.join(tmpRoot, `run-${runIndex}`, `repo-${i}`));
        for (const repo of repos) fsSync.mkdirSync(path.join(repo, '.xdt-worktrees'), { recursive: true });
        storeMap.clear();
        liveSessionRows.length = 0;
        pool.parkAll();
        const dirty = new Set<string>();
        const sessions: string[] = [];
        // Worktrees whose last release answered 'pooled' and that were not reused since.
        const pooled = new Set<string>();
        let created = 0;
        createWorktreeMock.mockReset().mockImplementation(async (req: { sessionId: string; baseRepo: string; name: string }) => {
          const meta = makeMeta(req.baseRepo, req.sessionId, new Date(Date.UTC(2026, 0, 1, 0, created++)).toISOString(), req.name);
          fsSync.mkdirSync(meta.path, { recursive: true });
          storeMap.set(meta.sessionId, meta);
          return { ok: true, meta };
        });
        isWorktreeDirtyMock.mockReset().mockImplementation(async (p: string) => dirty.has(p));
        const isLive = (p: string) => liveSessionRows.some((row) => row.status === 'active' && (row.workingDir === p || row.worktreePath === p));
        recyclePoolMock.mockReset().mockImplementation(async (meta: WorktreeMeta, options: { canRemove: () => Promise<boolean> }) => {
          if (!(await options.canRemove())) return false;
          expect(dirty.has(meta.path), `recycled dirty ${meta.path}`).toBe(false);
          expect(isLive(meta.path), `recycled live ${meta.path}`).toBe(false);
          fsSync.rmSync(meta.path, { recursive: true, force: true });
          storeMap.delete(meta.sessionId);
          pooled.delete(meta.path);
          return true;
        });
        gitExecMock.mockReset().mockResolvedValue({ stdout: '', stderr: '' });

        for (const op of ops) {
          if (op.kind === 'acquire') {
            const sessionId = `s${sessions.length}`;
            sessions.push(sessionId);
            const before = new Map([...storeMap.values()].map((m) => [m.path, m]));
            const result = await pool.acquireWorktree({ sessionId, name: sessionId, baseRepo: repos[op.repo], sourceBranch: 'main', ephemeral: true });
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            if (createWorktreeMock.mock.calls.at(-1)?.[0]?.sessionId !== sessionId) {
              // Reused from the pool: the handed-out worktree must have been a valid idle one.
              const previous = before.get(result.meta.path);
              expect(previous, 'reused an unregistered worktree').toBeDefined();
              expect(fsSync.existsSync(result.meta.path), 'reused a removed worktree').toBe(true);
              expect(dirty.has(result.meta.path)).toBe(false);
              expect(pooled.has(result.meta.path), 'reused a worktree that was never pooled').toBe(true);
            }
            pooled.delete(result.meta.path);
            liveSessionRows.push({ id: sessionId, status: 'active', workingDir: result.meta.path, worktreePath: result.meta.path });
          } else if (op.kind === 'archive' || op.kind === 'release' || op.kind === 'dirty') {
            if (sessions.length === 0) continue;
            const sessionId = sessions[op.session % sessions.length];
            const meta = storeMap.get(sessionId);
            if (op.kind === 'archive') {
              for (const row of liveSessionRows) if (row.id === sessionId) row.status = 'deleted';
            } else if (op.kind === 'dirty') {
              if (meta && fsSync.existsSync(meta.path)) dirty.add(meta.path);
            } else {
              const outcome = await pool.releaseWorktree(sessionId);
              if (outcome === 'pooled' && meta) {
                expect(fsSync.existsSync(meta.path), 'pooled a removed worktree').toBe(true);
                expect(storeMap.get(sessionId)?.path).toBe(meta.path);
                pooled.add(meta.path);
              }
            }
          } else {
            pool.parkAll();
            pooled.clear();
            await pool.recoverPool();
            // Recovery may re-pool any surviving clean, unused registration (newest per repo).
            for (const meta of storeMap.values()) {
              if (fsSync.existsSync(meta.path) && !dirty.has(meta.path) && !isLive(meta.path)) pooled.add(meta.path);
            }
          }
          for (const repo of repos) {
            const idle = [...pooled].filter((p) => p.startsWith(repo + path.sep) && fsSync.existsSync(p));
            expect(idle.length, `idle pooled worktrees in ${repo}`).toBeLessThanOrEqual(1);
          }
        }
      }),
      { seed: Number(process.env.INVARIANT_SEED ?? 0x4c60), numRuns: Number(process.env.INVARIANT_RUNS ?? 60) },
    );
  });

  // Concurrent closes of different sessions of one repo (fast-check scheduler picks every
  // interleaving of the awaited dirty checks and recycles). Pool capacity is 1: once all
  // releases settle, exactly one of the released clean worktrees is left and it is the one
  // the next acquire reuses; the rest were recycled, none is silently dropped from the pool
  // while still on disk. Before the fix a release that resumed after draining the old entry
  // overwrote an entry pooled meanwhile, stranding it until the 5-worktree eviction.
  it('leaves exactly one idle worktree per repo after concurrent releases', async () => {
    let runIndex = 0;
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 4 }), async (s, count) => {
        storeMap.clear();
        liveSessionRows.length = 0;
        pool.parkAll();
        const repo = path.join(tmpRoot, `concurrent-${++runIndex}`);
        const metas = Array.from({ length: count }, (_, i) => makeMeta(repo, `c${i}`, `2026-05-26T00:0${i}:00.000Z`));
        for (const meta of metas) {
          fsSync.mkdirSync(meta.path, { recursive: true });
          storeMap.set(meta.sessionId, meta);
        }
        isWorktreeDirtyMock.mockReset().mockImplementation(s.scheduleFunction(async function isWorktreeDirty() { return false; }));
        // Scheduled leaves only: a scheduled task must not wait on another scheduled task.
        const removing = s.scheduleFunction(async function removing(_sessionId: string) {});
        recyclePoolMock.mockReset().mockImplementation(async (meta: WorktreeMeta, options: { canRemove: () => Promise<boolean> }) => {
          if (!(await options.canRemove())) return false;
          await removing(meta.sessionId);
          fsSync.rmSync(meta.path, { recursive: true, force: true });
          storeMap.delete(meta.sessionId);
          return true;
        });
        let settled = false;
        const all = Promise.all(metas.map((meta) => pool.releaseWorktree(meta.sessionId))).finally(() => { settled = true; });
        // Release scheduled steps one at a time; real fs work in between needs an I/O turn.
        while (!settled) {
          if (s.count() > 0) await s.waitOne();
          else await new Promise((resolve) => setImmediate(resolve));
        }
        const outcomes = await all;
        expect(outcomes.every((o) => o === 'pooled')).toBe(true);
        const left = metas.filter((meta) => fsSync.existsSync(meta.path));
        expect(left.map((m) => m.sessionId), String(s)).toHaveLength(1);
        isWorktreeDirtyMock.mockReset().mockResolvedValue(false);
        gitExecMock.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
        createWorktreeMock.mockReset();
        const result = await pool.acquireWorktree({ sessionId: 'next', name: 'next', baseRepo: repo, sourceBranch: 'main', ephemeral: true });
        expect(createWorktreeMock).not.toHaveBeenCalled();
        expect(result).toMatchObject({ ok: true, meta: { path: left[0].path } });
      }),
      { seed: Number(process.env.INVARIANT_SEED ?? 0x4c61), numRuns: Number(process.env.INVARIANT_RUNS ?? 60) },
    );
  });
});
