import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { WorktreeMeta } from '../worktree/types';

const setWorktreePathInDbMock = vi.fn();
const lockGate = vi.hoisted(() => ({ beforeAcquire: null as (() => Promise<void>) | null }));

vi.mock('../localDb/ipc/sessions', () => ({
  setWorktreePathInDb: (...args: unknown[]) => setWorktreePathInDbMock(...args),
}));

vi.mock('../device-link/crossProcessLock', () => ({
  withCrossProcessLock: (
    _lockPath: string,
    _opts: unknown,
    task: (status: unknown) => Promise<unknown>,
  ) => {
    const beforeAcquire = lockGate.beforeAcquire;
    lockGate.beforeAcquire = null;
    return beforeAcquire ? beforeAcquire().then(() => task({ held: true })) : task({ held: true });
  },
}));

describe('worktreeStore', () => {
  let profile = '';

  beforeEach(async () => {
    setWorktreePathInDbMock.mockReset();
    lockGate.beforeAcquire = null;
    vi.resetModules();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-worktree-store-'));
    const { configureUserDataDir } = await import('../userDataPath');
    configureUserDataDir(profile);
    const { configureWorktreeStoreDbSync } = await import('../worktree/worktreeStoreCore');
    configureWorktreeStoreDbSync((sessionId, worktreePath) => setWorktreePathInDbMock(sessionId, worktreePath));
  });

  afterEach(() => {
    fs.rmSync(profile, { recursive: true, force: true });
  });

  it('keeps store metadata when DB sync fails', async () => {
    setWorktreePathInDbMock.mockRejectedValueOnce(new Error('db unavailable'));
    const store = await import('../worktree/worktreeStore');
    const meta: WorktreeMeta = {
      sessionId: 'session-1',
      name: 'auto-test',
      path: 'D:\\repo\\.xdt-worktrees\\auto-test',
      baseRepo: 'D:\\repo',
      branch: 'xdt/auto-test',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ephemeral: false,
    };

    await expect(store.set(meta.sessionId, meta)).resolves.toBeUndefined();

    expect(store.get(meta.sessionId)).toEqual(meta);
    expect(setWorktreePathInDbMock).toHaveBeenCalledWith(meta.sessionId, meta.path);
  });

  it('can defer DB sync while publishing metadata for a pending session commit', async () => {
    const store = await import('../worktree/worktreeStore');
    const meta: WorktreeMeta = {
      sessionId: 'deferred-db-sync',
      name: 'auto-test',
      path: '/repo/.xdt-worktrees/auto-test',
      baseRepo: '/repo',
      branch: 'xdt/auto-test',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ephemeral: false,
    };

    await store.set(meta.sessionId, meta, undefined, { syncDb: false });

    expect(store.get(meta.sessionId)).toEqual(meta);
    expect(setWorktreePathInDbMock).not.toHaveBeenCalled();
  });

  it('adds and removes pending safe.directory cleanup paths (deduped)', async () => {
    const store = await import('../worktree/worktreeStore');

    expect(store.getPendingSafeDirectoryCleanups()).toEqual([]);

    await store.addPendingSafeDirectoryCleanups(['/a', '/a', '/b']);
    expect(store.getPendingSafeDirectoryCleanups()).toEqual(['/a', '/b']);

    await store.removePendingSafeDirectoryCleanups(['/a']);
    expect(store.getPendingSafeDirectoryCleanups()).toEqual(['/b']);

    await store.removePendingSafeDirectoryCleanups(['/b']);
    expect(store.getPendingSafeDirectoryCleanups()).toEqual([]);
  });

  it('queue writes live in a separate store file from worktrees', async () => {
    const store = await import('../worktree/worktreeStore');
    const meta: WorktreeMeta = {
      sessionId: 'session-1',
      name: 'auto-test',
      path: '/repo/.xdt-worktrees/auto-test',
      baseRepo: '/repo',
      branch: 'xdt/auto-test',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ephemeral: false,
    };

    await store.set(meta.sessionId, meta);
    await store.addPendingSafeDirectoryCleanups(['/deferred']);

    const registry = JSON.parse(fs.readFileSync(path.join(profile, 'worktrees.json'), 'utf8'));
    const cleanup = JSON.parse(fs.readFileSync(path.join(profile, 'worktree-safe-directory-cleanup.json'), 'utf8'));
    expect(Object.keys(registry)).toEqual(['worktrees']);
    expect(registry.worktrees).toEqual({ [meta.sessionId]: meta });
    expect(cleanup).toEqual({ pending: ['/deferred'] });
  });

  it('does not publish metadata when the locked mutation guard fails', async () => {
    const store = await import('../worktree/worktreeStore');
    const meta: WorktreeMeta = {
      sessionId: 'guarded', name: 'guarded', path: '/repo/.cindy-worktrees/guarded',
      baseRepo: '/repo', branch: 'cindy/guarded', sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z', ephemeral: false,
    };

    await expect(store.set(meta.sessionId, meta, async () => {
      throw new Error('profile held');
    })).rejects.toThrow('profile held');
    expect(store.get(meta.sessionId)).toBeNull();
    expect(setWorktreePathInDbMock).not.toHaveBeenCalled();
  });

  it.each(['set', 'del'] as const)('retains the registry when write admission is revoked while %s waits', async operation => {
    const store = await import('../worktree/worktreeStore');
    const meta: WorktreeMeta = {
      sessionId: 'lock-wait', name: 'old', path: '/repo/.cindy-worktrees/old',
      baseRepo: '/repo', branch: 'cindy/old', sourceBranch: 'main', createdAt: '2026-12-08T00:00:00Z',
    };
    await store.set(meta.sessionId, meta, undefined, { syncDb: false });
    const before = store.get(meta.sessionId);
    let writable = true;
    const guard = () => { if (!writable) throw new Error('profile held'); };
    lockGate.beforeAcquire = async () => { writable = false; };
    const write = operation === 'set'
      ? store.set(meta.sessionId, { ...meta, name: 'new' }, guard)
      : store.del(meta.sessionId, undefined, guard);
    await expect(write).rejects.toThrow('profile held');
    expect(store.get(meta.sessionId)).toEqual(before);
    expect(setWorktreePathInDbMock).not.toHaveBeenCalled();
  });

  describe('guarded publication order', () => {
    const inactiveAccount = 'Worktree request belongs to an inactive account';
    const generationChanged = 'Worktree registration changed before publication';
    const registered = (): WorktreeMeta => ({
      sessionId: 'guarded-order', name: 'old', path: '/repo/.cindy-worktrees/old',
      baseRepo: '/repo', branch: 'cindy/old', sourceBranch: 'main',
      createdAt: '2026-12-08T00:00:00Z', generation: 'g1',
    });

    it.each(['set', 'del'] as const)('writes in the same turn as a synchronous mutation guard (%s)', async (operation) => {
      const store = await import('../worktree/worktreeStore');
      const meta = registered();
      await store.set(meta.sessionId, meta, undefined, { syncDb: false });
      let activeOwner = 'owner-a';
      const assertWriteAllowed = () => { if (activeOwner !== 'owner-a') throw new Error(inactiveAccount); };
      const beforeMutation = () => { queueMicrotask(() => { activeOwner = 'owner-b'; }); };
      const next = { ...meta, name: 'new' };

      await (operation === 'set'
        ? store.set(meta.sessionId, next, beforeMutation, { syncDb: false, assertWriteAllowed, expectedGeneration: 'g1' })
        : store.del(meta.sessionId, meta, beforeMutation, assertWriteAllowed));

      expect(activeOwner).toBe('owner-b');
      expect(store.get(meta.sessionId)).toEqual(operation === 'set' ? next : null);
    });

    it.each([
      ['set', 'account'], ['set', 'generation'], ['del', 'account'], ['del', 'generation'],
    ] as const)('refuses %s when the %s changes while an async mutation guard waits', async (operation, change) => {
      const store = await import('../worktree/worktreeStore');
      const meta = registered();
      const replaced = { ...meta, generation: 'g2' };
      await store.set(meta.sessionId, meta, undefined, { syncDb: false });
      let activeOwner = 'owner-a';
      const assertWriteAllowed = () => { if (activeOwner !== 'owner-a') throw new Error(inactiveAccount); };
      const beforeMutation = async () => {
        await Promise.resolve();
        if (change === 'account') activeOwner = 'owner-b';
        else await store.set(meta.sessionId, replaced, undefined, { syncDb: false });
      };

      const write = operation === 'set'
        ? store.set(meta.sessionId, { ...meta, name: 'new' }, beforeMutation, {
          syncDb: false, assertWriteAllowed, expectedGeneration: 'g1',
        })
        : store.del(meta.sessionId, meta, beforeMutation, assertWriteAllowed);

      if (operation === 'del' && change === 'generation') await expect(write).resolves.toBeUndefined();
      else await expect(write).rejects.toThrow(change === 'account' ? inactiveAccount : generationChanged);
      expect(store.get(meta.sessionId)).toEqual(change === 'account' ? meta : replaced);
    });

    it.each(['account', 'generation'] as const)('checks the %s before running the mutation guard', async (change) => {
      const store = await import('../worktree/worktreeStore');
      const meta = registered();
      await store.set(meta.sessionId, meta, undefined, { syncDb: false });
      const beforeMutation = vi.fn();

      await expect(store.set(meta.sessionId, { ...meta, name: 'new' }, beforeMutation, {
        syncDb: false,
        assertWriteAllowed: () => { if (change === 'account') throw new Error(inactiveAccount); },
        expectedGeneration: change === 'generation' ? 'g0' : 'g1',
      })).rejects.toThrow(change === 'account' ? inactiveAccount : generationChanged);

      expect(beforeMutation).not.toHaveBeenCalled();
      expect(store.get(meta.sessionId)).toEqual(meta);
    });
  });

  it('replaces pooled generations atomically in the registry', async () => {
    const store = await import('../worktree/worktreeStore');
    const { commitVolatileAppSession } = await import('../appSessionState');
    commitVolatileAppSession('cloud', 'pool-owner', true);
    const previous: WorktreeMeta = {
      sessionId: 'previous', name: 'old', path: '/repo/.xdt-worktrees/old',
      baseRepo: '/repo', branch: 'xdt/old', sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z', ephemeral: true,
      ownerStamp: { dataOwnerId: 'pool-owner' },
    };
    const next: WorktreeMeta = {
      ...previous, sessionId: 'next', name: 'new', path: '/repo/.xdt-worktrees/new',
      branch: 'xdt/new', createdAt: '2026-05-26T00:01:00.000Z',
    };

    await store.set(previous.sessionId, previous);
    setWorktreePathInDbMock.mockClear();
    await store.replace(previous.sessionId, next.sessionId, next);

    expect(store.get(previous.sessionId)).toBeNull();
    expect(store.get(next.sessionId)).toEqual(next);
    expect(setWorktreePathInDbMock).toHaveBeenCalledWith(next.sessionId, next.path);
  });

  it.each(['switch', 'return'] as const)('does not publish when an account transition occurs under the write lock (%s)', async (transition) => {
    const store = await import('../worktree/worktreeStore');
    const { commitVolatileAppSession } = await import('../appSessionState');
    commitVolatileAppSession('cloud', 'owner-a', true);
    const meta: WorktreeMeta = {
      sessionId: 'stale-owner', name: 'stale-owner', path: path.join(profile, 'checkout'),
      baseRepo: profile, branch: 'cindy/stale-owner', sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
    };
    await expect(store.set(meta.sessionId, meta, async () => {
      commitVolatileAppSession('cloud', 'owner-b', true);
      if (transition === 'return') commitVolatileAppSession('cloud', 'owner-a', true);
    })).rejects.toThrow('Worktree ownership changed');
    expect(store.get(meta.sessionId)).toBeNull();
    expect(setWorktreePathInDbMock).not.toHaveBeenCalled();
  });

  it.each(['path', 'generation', 'unchanged'] as const)('rechecks %s after waiting for the deletion lock', async (change) => {
    const store = await import('../worktree/worktreeStore');
    const previous: WorktreeMeta = {
      sessionId: 'cleanup', name: 'cleanup', path: path.join(profile, 'old'),
      baseRepo: profile, branch: 'cindy/cleanup', sourceBranch: 'main',
      generation: 'old', createdAt: '2026-12-01T00:00:00.000Z',
    };
    await store.set(previous.sessionId, previous, undefined, { syncDb: false });
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    lockGate.beforeAcquire = async () => { entered(); await resume; };
    const deletion = store.del(previous.sessionId, previous);
    await waiting;
    const current = {
      ...previous,
      ...(change === 'path' ? { path: path.join(profile, 'new') } : {}),
      ...(change === 'generation' ? { generation: 'new' } : {}),
    };
    try {
      await store.set(current.sessionId, current, undefined, { syncDb: false });
    } finally {
      release();
      await deletion;
    }
    expect(store.get(previous.sessionId)).toEqual(change === 'unchanged' ? null : current);
  });

  it('relocates matching owner and legacy entries while preserving Windows separators and skipping other owners', async () => {
    const store = await import('../worktree/worktreeStore');
    const { commitVolatileAppSession } = await import('../appSessionState');
    commitVolatileAppSession('cloud', 'owner-a', true);

    const ownedPosix: WorktreeMeta = {
      sessionId: 'owned-posix',
      name: 'wt-1',
      baseRepo: '/owners/a/bots/bot-1/workspace',
      path: '/owners/a/bots/bot-1/workspace/.cindy-worktrees/wt-1',
      quarantinePath: '/owners/a/bots/bot-1/workspace/.cindy-worktrees/.quarantine/wt-1',
      branch: 'cindy/wt-1',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-a' },
    };
    const legacyWin: WorktreeMeta = {
      sessionId: 'legacy-win',
      name: 'wt-win',
      baseRepo: 'C:\\Owners\\A\\Bots\\Bot-1\\Workspace\\subrepo',
      path: 'C:\\Owners\\A\\Bots\\Bot-1\\Workspace\\subrepo\\.cindy-worktrees\\wt-win',
      branch: 'cindy/wt-win',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    };
    const foreignOwner: WorktreeMeta = {
      sessionId: 'foreign-owner',
      name: 'wt-b',
      baseRepo: '/owners/a/bots/bot-1/workspace',
      path: '/owners/a/bots/bot-1/workspace/.cindy-worktrees/wt-b',
      branch: 'cindy/wt-b',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-b' },
    };
    fs.writeFileSync(
      path.join(profile, 'worktrees.json'),
      JSON.stringify({
        worktrees: {
          [ownedPosix.sessionId]: ownedPosix,
          [legacyWin.sessionId]: legacyWin,
          [foreignOwner.sessionId]: foreignOwner,
        },
      }),
    );

    const posixResult = await store.relocatePaths(
      ['/owners/a/bots/bot-1/workspace'],
      '/Projects/Aria',
    );
    expect(posixResult).toEqual({
      updatedCount: 1,
      relocatedRepos: [
        { oldBaseRepo: '/owners/a/bots/bot-1/workspace', nextBaseRepo: '/Projects/Aria' },
      ],
      nestedReposUnderNextBase: [],
    });
    expect(store.get('owned-posix')).toMatchObject({
      baseRepo: '/Projects/Aria',
      path: '/Projects/Aria/.cindy-worktrees/wt-1',
      quarantinePath: '/Projects/Aria/.cindy-worktrees/.quarantine/wt-1',
    });
    expect(store.get('foreign-owner')).toEqual(foreignOwner);

    const repeatResult = await store.relocatePaths(
      ['/owners/a/bots/bot-1/workspace'],
      '/Projects/Aria',
    );
    expect(repeatResult).toEqual({
      updatedCount: 0,
      relocatedRepos: [],
      nestedReposUnderNextBase: [],
    });

    const winResult = await store.relocatePaths(
      ['c:/owners/a/bots/bot-1/workspace'],
      'C:\\Projects\\Aria',
    );
    expect(winResult).toEqual({
      updatedCount: 1,
      relocatedRepos: [
        {
          oldBaseRepo: 'C:\\Owners\\A\\Bots\\Bot-1\\Workspace\\subrepo',
          nextBaseRepo: 'C:\\Projects\\Aria\\subrepo',
        },
      ],
      nestedReposUnderNextBase: ['C:\\Projects\\Aria\\subrepo'],
    });
    expect(
      await store.relocatePaths(['c:/owners/a/bots/bot-1/workspace'], 'C:\\Projects\\Aria'),
    ).toEqual({
      updatedCount: 0,
      relocatedRepos: [],
      nestedReposUnderNextBase: ['C:\\Projects\\Aria\\subrepo'],
    });
    expect(store.get('legacy-win')).toMatchObject({
      baseRepo: 'C:\\Projects\\Aria\\subrepo',
      path: 'C:\\Projects\\Aria\\subrepo\\.cindy-worktrees\\wt-win',
    });
  });

  it('does not create worktrees.json or repair a backup when relocatePaths has no matching entries', async () => {
    const store = await import('../worktree/worktreeStore');
    const registryFile = path.join(profile, 'worktrees.json');
    const backupFile = `${registryFile}.bak`;
    fs.writeFileSync(backupFile, JSON.stringify({ worktrees: {} }));

    const result = await store.relocatePaths(['/owners/a/bots/bot-1/workspace'], '/Projects/Aria');
    expect(result).toEqual({
      updatedCount: 0,
      relocatedRepos: [],
      nestedReposUnderNextBase: [],
    });
    expect(fs.existsSync(registryFile)).toBe(false);
    expect(fs.existsSync(backupFile)).toBe(true);
  });

  it('aborts relocatePaths when write admission fails or account ownership changes under lock', async () => {
    const store = await import('../worktree/worktreeStore');
    const { commitVolatileAppSession } = await import('../appSessionState');
    commitVolatileAppSession('cloud', 'owner-a', true);
    await store.set(
      'owned-1',
      {
        sessionId: 'owned-1',
        name: 'wt-1',
        baseRepo: '/owners/a/bots/bot-1/workspace',
        path: '/owners/a/bots/bot-1/workspace/.cindy-worktrees/wt-1',
        branch: 'cindy/wt-1',
        sourceBranch: 'main',
        createdAt: '2026-12-13T00:00:00.000Z',
      },
      undefined,
      { syncDb: false },
    );

    await expect(
      store.relocatePaths(['/owners/a/bots/bot-1/workspace'], '/Projects/Aria', {
        assertWriteAllowed: () => {
          throw new Error('profile held');
        },
      }),
    ).rejects.toThrow('profile held');
    expect(store.get('owned-1')?.baseRepo).toBe('/owners/a/bots/bot-1/workspace');

    lockGate.beforeAcquire = async () => {
      commitVolatileAppSession('cloud', 'owner-b', true);
    };
    await expect(
      store.relocatePaths(['/owners/a/bots/bot-1/workspace'], '/Projects/Aria'),
    ).rejects.toThrow('Worktree ownership changed');
    expect(store.get('owned-1')?.baseRepo).toBe('/owners/a/bots/bot-1/workspace');
  });

  it('rejects relocation when another session already claims the destination worktree path', async () => {
    const store = await import('../worktree/worktreeStore');
    const { commitVolatileAppSession } = await import('../appSessionState');
    commitVolatileAppSession('cloud', 'owner-a', true);
    await store.set(
      'moving-session',
      {
        sessionId: 'moving-session',
        name: 'wt-clash',
        baseRepo: '/owners/a/bots/bot-1/workspace',
        path: '/owners/a/bots/bot-1/workspace/.cindy-worktrees/wt-clash',
        branch: 'cindy/wt-clash',
        sourceBranch: 'main',
        createdAt: '2026-12-13T00:00:00.000Z',
      },
      undefined,
      { syncDb: false },
    );
    await store.set(
      'existing-session',
      {
        sessionId: 'existing-session',
        name: 'wt-clash',
        baseRepo: '/Projects/Aria',
        path: '/Projects/Aria/.cindy-worktrees/wt-clash',
        branch: 'cindy/wt-clash',
        sourceBranch: 'main',
        createdAt: '2026-12-12T00:00:00.000Z',
      },
      undefined,
      { syncDb: false },
    );

    expect(() =>
      store.assertNoRelocationConflicts(['/owners/a/bots/bot-1/workspace'], '/Projects/Aria'),
    ).toThrow('RETAINED_WORKTREE_REGISTRY_CONFLICT');
    await expect(
      store.relocatePaths(['/owners/a/bots/bot-1/workspace'], '/Projects/Aria'),
    ).rejects.toThrow('RETAINED_WORKTREE_REGISTRY_CONFLICT');
  });
});
