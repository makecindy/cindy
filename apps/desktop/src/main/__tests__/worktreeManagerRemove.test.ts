// Normal archive/deletion coverage moved to managedWorktreeRecycle.test.ts:
// non-mutating content snapshots replace the former stash/reapply contract.
const readWorktreeRuntimePathsMock = vi.hoisted(() => vi.fn(async () => new Set<string>()));
const reclaimOrphanedRuntimeLeasesMock = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('../worktree/runtimeLeases', () => ({
  readWorktreeRuntimePaths: readWorktreeRuntimePathsMock,
  acquireWorktreeRuntimeLease: async (ownerId: string, worktreePath: string) => ({
    ownerId,
    worktreePath,
    filePath: `${worktreePath}.lease`,
  }),
  recordWorktreeRuntimeLeaseChild: () => {},
  releaseWorktreeRuntimeLease: async () => {},
  reclaimOrphanedWorktreeRuntimeLeases: reclaimOrphanedRuntimeLeasesMock,
}));
/**
 * removeWorktreeForSession / discardPrecreatedWorktree 删除守卫回归:
 *   - live-ref 守卫:其它 live 会话仍引用路径 → 保留;终态引用需确认 runtime 已关闭
 *   - 排除自身:owning session 自己的路径不算引用
 *   - dirty → stash 失败保留 / 成功后继续删
 *   - clean 无引用 → git remove + store.del
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import path from 'node:path';
import fsSync from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';

import type { WorktreeMeta } from '../worktree/types';
const cancelledIds = vi.hoisted(() => new Set<string>());
vi.mock('../worktree/precreatedCancellation', () => ({
  withPrecreatedSessionOperationLock: (_id: string, task: () => Promise<unknown>) => task(),
  sealPrecreatedSessionCancellation: (id: string) => { cancelledIds.add(id); },
  assertPrecreatedSessionNotCancelled: (id: string) => {
    if (cancelledIds.has(id)) throw new Error('PRECONDITION_FAILED: cancelled');
  },
}));
import { withWorktreeRestoreMutation } from '../worktree/restoreLock';

const gitExecMock = vi.fn();
const crossProcessLockMock = vi.fn();
const isWorktreeDirtyMock = vi.fn();
const inspectWorktreeStatusMock = vi.fn();
const isIncompleteCheckoutDirtyMock = vi.fn();
const autoStashMock = vi.fn();
const restoreAutoStashMock = vi.fn();
const clearSnapshotRefMock = vi.fn();
const ignoredFilesMock = vi.fn();
const changedIncludeFilesMock = vi.fn();
const storeSetMock = vi.fn();
const storeMap = new Map<string, WorktreeMeta>();
const pendingSafeDirectoryCleanups: string[] = [];
const liveSessionRows: Array<{
  id: string;
  status: string | null;
  workingDir: string | null;
  worktreePath: string | null;
}> = [];
let liveSessionLookupError: Error | null = null;

vi.mock('../worktree/gitExec', () => ({
  gitExec: (args: string[], ...rest: unknown[]) => args.includes('core.sparseCheckout')
    ? Promise.resolve({ stdout: 'false\n', stderr: '' })
    : gitExecMock(args, ...rest),
  GitExecError: class GitExecError extends Error {},
  globalSafeDirectoryLockPath: () => '/tmp/cindy-git-safe-directory.lock',
  safeDirectorySpellings: (p: string) => {
    const normalized = process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
    return normalized === p ? [p] : [normalized, p];
  },
}));

vi.mock('../device-link/crossProcessLock', () => ({
  withCrossProcessLock: (...args: unknown[]) => crossProcessLockMock(...args),
}));

vi.mock('../worktree/dirty', () => ({
  inspectWorktreeStatus: (...args: unknown[]) => inspectWorktreeStatusMock(...args),
  isWorktreeDirty: (...args: unknown[]) => isWorktreeDirtyMock(...args),
  isIncompleteCheckoutWorktreeDirty: (...args: unknown[]) => isIncompleteCheckoutDirtyMock(...args),
  autoStashDirtyWorktree: (...args: unknown[]) => autoStashMock(...args),
  restoreAutoStashToPreservedWorktree: (...args: unknown[]) => restoreAutoStashMock(...args),
  clearSnapshotRef: (...args: unknown[]) => clearSnapshotRefMock(...args),
  listNonReproducibleIgnoredFiles: (...args: unknown[]) => ignoredFilesMock(...args),
}));

vi.mock('../worktree/includePatternsEngine', () => ({
  applyWorktreeIncludeFile: vi.fn(),
  listChangedWorktreeIncludeFiles: (...args: unknown[]) => changedIncludeFilesMock(...args),
}));

vi.mock('../worktree/worktreeStore', () => ({
  get: (sessionId: string) => storeMap.get(sessionId) ?? null,
  getAll: () => [...storeMap.values()],
  getAllPaths: () =>
    [...storeMap.values()].flatMap((m) =>
      m.quarantinePath ? [m.path, m.quarantinePath] : [m.path],
    ),
  set: (...args: unknown[]) => storeSetMock(...args),
  captureOwnerStamp: () => ({ dataOwnerId: 'test-owner', ownerGeneration: 1 }),
  del: vi.fn((sessionId: string) => storeMap.delete(sessionId)),
  getPendingSafeDirectoryCleanups: () => [...pendingSafeDirectoryCleanups],
  addPendingSafeDirectoryCleanups: (paths: readonly string[]) => {
    for (const p of paths) {
      if (p && !pendingSafeDirectoryCleanups.includes(p)) pendingSafeDirectoryCleanups.push(p);
    }
  },
  removePendingSafeDirectoryCleanups: (paths: readonly string[]) => {
    const toRemove = new Set(paths);
    for (let i = pendingSafeDirectoryCleanups.length - 1; i >= 0; i -= 1) {
      if (toRemove.has(pendingSafeDirectoryCleanups[i])) pendingSafeDirectoryCleanups.splice(i, 1);
    }
  },
}));

vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({
    readLocalWorktreeReferences: async () => {
      if (liveSessionLookupError) throw liveSessionLookupError;
      return liveSessionRows.map((row) => ({ ...row, source: 'desktop', currentDatabase: true }));
    },
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => {
            if (liveSessionLookupError) throw liveSessionLookupError;
            return liveSessionRows;
          },
        }),
      }),
    },
  }),
}));

const BASE_REPO = path.resolve('/repo');

function makeMeta(sessionId: string, name = sessionId): WorktreeMeta {
  return {
    sessionId,
    name,
    path: path.join(BASE_REPO, '.xdt-worktrees', name),
    baseRepo: BASE_REPO,
    branch: `xdt/${name}`,
    sourceBranch: 'main',
    createdAt: '2026-07-01T00:00:00.000Z',
  };
}

describe('removeWorktreeForSession', () => {
  let manager: typeof import('../worktree/WorktreeManager');

  beforeEach(async () => {
    vi.clearAllMocks();
    // These Git fixtures consume no simulated time; assert the shared budget exactly.
    vi.spyOn(performance, 'now').mockReturnValue(0);
    readWorktreeRuntimePathsMock.mockReset().mockResolvedValue(new Set());
    reclaimOrphanedRuntimeLeasesMock.mockReset().mockResolvedValue(0);
    isIncompleteCheckoutDirtyMock.mockReset().mockResolvedValue(true);
    storeMap.clear();
    cancelledIds.clear();
    pendingSafeDirectoryCleanups.length = 0;
    liveSessionRows.length = 0;
    liveSessionRows.push({
      id: '__unrelated_active_session__',
      status: 'active',
      workingDir: path.join(BASE_REPO, 'unrelated'),
      worktreePath: null,
    });
    liveSessionLookupError = null;
    gitExecMock.mockReset().mockImplementation(async (args: string[], cwd?: string) => {
      if (args[0] === 'symbolic-ref') {
        const meta = [...storeMap.values()].find(
          (candidate) => candidate.path === cwd || candidate.quarantinePath === cwd,
        );
        return { stdout: `refs/heads/${meta?.branch ?? 'xdt/unknown'}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    crossProcessLockMock
      .mockReset()
      .mockImplementation(
        (_lockPath: string, _opts: unknown, task: (status: unknown) => Promise<unknown>) =>
          task({ held: true }),
      );
    isWorktreeDirtyMock.mockReset().mockResolvedValue(false);
    autoStashMock.mockReset().mockResolvedValue(true);
    restoreAutoStashMock.mockReset().mockResolvedValue(true);
    clearSnapshotRefMock.mockReset().mockResolvedValue(undefined);
    ignoredFilesMock.mockReset().mockResolvedValue([]);
    changedIncludeFilesMock.mockReset().mockResolvedValue([]);
    storeSetMock.mockReset().mockImplementation(async (sessionId: string, meta: WorktreeMeta) => {
      storeMap.set(sessionId, meta);
    });
    await import('../worktree/WorktreeManagerPorts.desktop');
    manager = await import('../worktree/WorktreeManager');
  });

  afterEach(() => vi.restoreAllMocks());

  it('no store entry → no-op', async () => {
    await manager.removeWorktreeForSession('nope');
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('a no-options compensation call cannot remove a registered active task', async () => {
    const meta = makeMeta('active');
    storeMap.set(meta.sessionId, meta);
    liveSessionRows.push({ id: meta.sessionId, status: 'active', workingDir: meta.path, worktreePath: meta.path });
    await manager.removeWorktreeForSession(meta.sessionId);
    expect(gitExecMock.mock.calls.some(([args]) => args.includes('remove'))).toBe(false);
    expect(storeMap.get(meta.sessionId)).toEqual(meta);
  });

  it('suggestName reserves current and legacy names from local and origin branches', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      gitExecMock.mockImplementation(async (args: string[]) => ({
        stdout:
          args[0] === 'branch'
            ? 'refs/heads/cindy/pensive-lederberg\nrefs/remotes/origin/xdt/pensive-lederberg-2\n'
            : '',
        stderr: '',
      }));

      await expect(manager.suggestName(BASE_REPO)).resolves.toBe('pensive-lederberg-3');
      expect(gitExecMock).toHaveBeenCalledWith(
        ['branch', '--all', '--format=%(refname)'],
        BASE_REPO,
      );
    } finally {
      random.mockRestore();
    }
  });

  it('suggestName reserves the first name segment of a current-prefix descendant ref', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      gitExecMock.mockImplementation(async (args: string[]) => ({
        stdout: args[0] === 'branch' ? 'refs/heads/cindy/pensive-lederberg/child\n' : '',
        stderr: '',
      }));

      await expect(manager.suggestName(BASE_REPO)).resolves.toBe('pensive-lederberg-2');
    } finally {
      random.mockRestore();
    }
  });

  it('suggestName ignores remote descendant refs because they do not block local heads', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      gitExecMock.mockImplementation(async (args: string[]) => ({
        stdout: args[0] === 'branch' ? 'refs/remotes/origin/cindy/pensive-lederberg/child\n' : '',
        stderr: '',
      }));

      await expect(manager.suggestName(BASE_REPO)).resolves.toBe('pensive-lederberg');
    } finally {
      random.mockRestore();
    }
  });

  it('suggestName distinguishes local origin/* branches from origin tracking refs', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      gitExecMock.mockImplementation(async (args: string[]) => ({
        stdout:
          args[0] === 'branch'
            ? [
                'refs/heads/origin/cindy',
                'refs/remotes/origin/cindy',
                'refs/heads/origin/cindy/pensive-lederberg',
              ].join('\n')
            : '',
        stderr: '',
      }));

      await expect(manager.suggestName(BASE_REPO)).resolves.toBe('pensive-lederberg');
    } finally {
      random.mockRestore();
    }
  });

  it('suggestName reserves exact origin tracking worktree branches', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      gitExecMock.mockImplementation(async (args: string[]) => ({
        stdout: args[0] === 'branch' ? 'refs/remotes/origin/cindy/pensive-lederberg\n' : '',
        stderr: '',
      }));

      await expect(manager.suggestName(BASE_REPO)).resolves.toBe('pensive-lederberg-2');
    } finally {
      random.mockRestore();
    }
  });

  it('suggestName reports a current-prefix namespace root before Git ref creation fails', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'branch' ? 'refs/heads/cindy\n' : '',
      stderr: '',
    }));

    await expect(manager.suggestName(BASE_REPO)).rejects.toThrow(
      '分支 "cindy" 占用了 "cindy/*" 命名空间',
    );
  });

  it('discard pre-created: absent and path mismatch are non-destructive', async () => {
    await expect(
      manager.discardPrecreatedWorktree('missing', '/repo/.xdt-worktrees/missing'),
    ).resolves.toEqual({ status: 'absent' });

    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    await expect(
      manager.discardPrecreatedWorktree('s1', path.join(BASE_REPO, 'elsewhere')),
    ).resolves.toEqual({ status: 'path-mismatch' });

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.get('s1')).toBe(meta);
  });

  it('cancellation seals an absent creation against a late worktree request', async () => {
    await expect(manager.cancelPrecreatedWorktree('late', { recoveryKey: 'key' }, { canRemove: async () => true }))
      .resolves.toEqual({ status: 'absent' });
    await expect(manager.createWorktree({ sessionId: 'late', baseRepo: BASE_REPO, name: 'late', sourceBranch: 'main', recoveryKey: 'key' }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('cancellation refuses mismatched or claimed records without sealing them', async () => {
    const meta = { ...makeMeta('s1'), recoveryKey: 'right' };
    storeMap.set('s1', meta);
    await expect(manager.cancelPrecreatedWorktree('s1', { recoveryKey: 'wrong' }, { canRemove: async () => true }))
      .resolves.toEqual({ status: 'path-mismatch' });
    await expect(manager.cancelPrecreatedWorktree('s1', { recoveryKey: 'right' }, { canRemove: async () => false }))
      .resolves.toEqual({ status: 'preserved', reason: 'claimed' });
    expect(cancelledIds.size).toBe(0);
    expect(storeMap.get('s1')).toBe(meta);
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('cancellation preserves dirty content while fencing late recreation', async () => {
    const meta = { ...makeMeta('s1'), recoveryKey: 'right' };
    storeMap.set('s1', meta);
    isWorktreeDirtyMock.mockResolvedValue(true);
    await expect(manager.cancelPrecreatedWorktree('s1', { recoveryKey: 'right' }, { canRemove: async () => true }))
      .resolves.toEqual({ status: 'preserved', reason: 'dirty' });
    expect(cancelledIds.has('s1')).toBe(true);
    expect(storeMap.get('s1')).toBe(meta);
    expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
  });

  it('cancellation rechecks live references after reclaiming a dead-owner lease', async () => {
    const meta = { ...makeMeta('orphan'), recoveryKey: 'recovery-key-orphan-123456' };
    storeMap.set(meta.sessionId, meta);
    const runtimePaths = new Set<string>();
    readWorktreeRuntimePathsMock.mockImplementation(async () => new Set(runtimePaths));
    reclaimOrphanedRuntimeLeasesMock.mockImplementation(async () => {
      runtimePaths.add(meta.path);
      return 1;
    });

    await expect(manager.cancelPrecreatedWorktree(
      meta.sessionId,
      { recoveryKey: meta.recoveryKey },
      { canRemove: async () => true },
    )).resolves.toEqual({ status: 'preserved', reason: 'live-reference' });

    expect(reclaimOrphanedRuntimeLeasesMock).toHaveBeenCalledWith(meta.path);
    expect(storeMap.has(meta.sessionId)).toBe(true);
    expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
  });

  it.each(['discard', 'cancel'])('%s waits for an in-flight create before deciding the record is absent', async (operation) => {
    // The race starts inside repository discovery, which requires an existing cwd.
    const fixture = fsSync.mkdtempSync(path.join(os.tmpdir(), 'cindy-create-race-'));
    onTestFinished(() => fsSync.rmSync(fixture, { recursive: true, force: true }));
    const baseRepo = fsSync.realpathSync(fixture);
    let releaseGitProbe!: () => void;
    gitExecMock.mockImplementationOnce(
      () =>
        new Promise<{ stdout: string; stderr: string }>((resolve) => {
          releaseGitProbe = () =>
            resolve({
              stdout: 'git version 2.50.0\n',
              stderr: '',
            });
        }),
    );
    const recoveryKey = 'recovery-key-123456';
    const create = manager.createWorktree({
      sessionId: 's1',
      baseRepo,
      name: 'recovery-race',
      sourceBranch: 'main',
      recoveryKey,
    });
    await vi.waitFor(() => {
      expect(gitExecMock).toHaveBeenCalledWith(
        ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD', '--git-dir', '--git-common-dir'],
        baseRepo,
        expect.objectContaining({ timeoutMs: 10_000, deadlineAtMs: 10_000 }),
      );
    });

    let discardSettled = false;
    const discard = (operation === 'cancel'
      ? manager.cancelPrecreatedWorktree('s1', { recoveryKey }, { canRemove: async () => true })
      : manager.discardPrecreatedWorktreeByRecoveryKey('s1', recoveryKey))
      .finally(() => {
        discardSettled = true;
      });
    await Promise.resolve();
    expect(discardSettled).toBe(false);

    releaseGitProbe();
    await expect(create).resolves.toMatchObject({ ok: false });
    await expect(discard).resolves.toEqual({ status: 'absent' });
    expect(cancelledIds.has('s1')).toBe(operation === 'cancel');
  });

  it('discard pre-created: a matching recovery key resolves the registered path and reuses cleanup guards', async () => {
    const meta = {
      ...makeMeta('s1'),
      recoveryKey: 'recovery-key-123456',
    };
    storeMap.set('s1', meta);
    const canRemove = vi.fn(async () => false);

    await expect(
      manager.discardPrecreatedWorktreeByRecoveryKey('s1', meta.recoveryKey, { canRemove }),
    ).resolves.toEqual({ status: 'preserved', reason: 'claimed' });

    expect(canRemove).toHaveBeenCalledTimes(1);
    expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
    expect(storeMap.get('s1')).toBe(meta);
  });

  it('discard pre-created: a mismatched recovery key is non-destructive', async () => {
    const meta = {
      ...makeMeta('s1'),
      recoveryKey: 'recovery-key-123456',
    };
    storeMap.set('s1', meta);

    await expect(
      manager.discardPrecreatedWorktreeByRecoveryKey('s1', 'different-key-123456'),
    ).resolves.toEqual({ status: 'path-mismatch' });

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeMap.get('s1')).toBe(meta);
  });

  it('discard pre-created: dirty worktrees are preserved without auto-stashing', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    isWorktreeDirtyMock.mockResolvedValue(true);

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
      status: 'preserved',
      reason: 'dirty',
    });

    expect(autoStashMock).not.toHaveBeenCalled();
    expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
    expect(storeMap.get('s1')).toBe(meta);
  });

  it('discard pre-created: a claimed session guard preserves the worktree', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    const canRemove = vi.fn(async () => false);

    await expect(
      manager.discardPrecreatedWorktree('s1', meta.path, { canRemove }),
    ).resolves.toEqual({ status: 'preserved', reason: 'claimed' });

    expect(canRemove).toHaveBeenCalledTimes(1);
    expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
    expect(storeMap.get('s1')).toBe(meta);
  });

  it('discard pre-created: preserves files written after the dirty probe', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    isWorktreeDirtyMock.mockResolvedValue(false);
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: `refs/heads/${meta.branch}\n`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        throw new Error('worktree contains modified or untracked files');
      }
      return { stdout: '', stderr: '' };
    });

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
      status: 'preserved',
      reason: 'remove-failed',
    });

    expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
    expect(gitExecMock).not.toHaveBeenCalledWith(
      ['worktree', 'remove', '--force', meta.path],
      BASE_REPO,
    );
    expect(gitExecMock).not.toHaveBeenCalledWith(expect.arrayContaining(['rev-list']), BASE_REPO);
    expect(storeMap.get('s1')).toBe(meta);
  });

  it('discard pre-created: preserves non-reproducible ignored files before removal', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    isWorktreeDirtyMock.mockResolvedValue(false);
    ignoredFilesMock.mockResolvedValue(['.env']);

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
      status: 'preserved',
      reason: 'ignored-files',
    });

    expect(ignoredFilesMock).toHaveBeenCalledWith(BASE_REPO, meta.path);
    expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
    expect(storeMap.get('s1')).toBe(meta);
  });

  it('discard pre-created: ignored files mirrored exactly in base do not block removal', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    isWorktreeDirtyMock.mockResolvedValue(false);
    ignoredFilesMock.mockResolvedValue([]);

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toMatchObject({
      status: 'discarded',
    });

    expect(ignoredFilesMock).toHaveBeenCalledWith(BASE_REPO, meta.path);
    expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
  });

  it('quarantines the worktree before the final ignored-file scan', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-quarantine-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      const worktreePath = path.join(base, '.xdt-worktrees', 's1');
      fsSync.mkdirSync(worktreePath, { recursive: true });
      const meta: WorktreeMeta = {
        ...makeMeta('s1'),
        baseRepo: base,
        path: worktreePath,
      };
      storeMap.set('s1', meta);
      ignoredFilesMock.mockResolvedValueOnce([]).mockResolvedValueOnce(['.env']);

      await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
        status: 'preserved',
        reason: 'ignored-files',
      });

      const moves = gitExecMock.mock.calls.filter(
        ([args]) => Array.isArray(args) && args[0] === 'worktree' && args[1] === 'move',
      );
      expect(moves).toHaveLength(2);
      const quarantinePath = moves[0][0][3] as string;
      expect(moves[0][0]).toEqual(['worktree', 'move', meta.path, quarantinePath]);
      expect(moves[1][0]).toEqual(['worktree', 'move', quarantinePath, meta.path]);
      expect(ignoredFilesMock).toHaveBeenNthCalledWith(1, base, meta.path);
      expect(ignoredFilesMock).toHaveBeenNthCalledWith(2, base, quarantinePath);
      expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', quarantinePath], base);
      expect(storeMap.get('s1')).toEqual(meta);
      // Quarantining and restoring must leave the session's DB binding untouched.
      expect(storeSetMock).toHaveBeenCalledTimes(2);
      expect(storeSetMock).toHaveBeenNthCalledWith(
        1,
        's1',
        expect.objectContaining({ quarantinePath }),
        undefined,
        { syncDb: false },
      );
      expect(storeSetMock).toHaveBeenNthCalledWith(2, 's1', meta, undefined, { syncDb: false });
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resumes a persisted quarantine path after restart while accepting the original ledger path', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-quarantine-restart-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      const worktreePath = path.join(base, '.xdt-worktrees', 's1');
      const quarantinePath = `${worktreePath}.xdt-removing-crashed`;
      fsSync.mkdirSync(quarantinePath, { recursive: true });
      const originalGit = gitExecMock.getMockImplementation()!;
      gitExecMock.mockImplementation(async (args, cwd) => {
        if (args[0] === 'worktree' && args[1] === 'remove' && args[2] === quarantinePath) {
          fsSync.rmSync(quarantinePath, { recursive: true });
        }
        return originalGit(args, cwd);
      });
      const meta: WorktreeMeta = {
        ...makeMeta('s1'),
        baseRepo: base,
        path: worktreePath,
        quarantinePath,
      };
      storeMap.set('s1', meta);

      await expect(manager.discardPrecreatedWorktree('s1', worktreePath)).resolves.toEqual({
        status: 'discarded',
        branchDeleted: false,
      });

      expect(ignoredFilesMock).toHaveBeenCalledWith(base, quarantinePath);
      expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'remove', quarantinePath], base);
      expect(gitExecMock).not.toHaveBeenCalledWith(
        ['worktree', 'move', worktreePath, quarantinePath],
        base,
      );
      expect(storeMap.has('s1')).toBe(false);
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discard pre-created: cleans the generated quarantine path from global safe.directory', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-safedir-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      const worktreePath = path.join(base, '.xdt-worktrees', 's1');
      fsSync.mkdirSync(worktreePath, { recursive: true });
      const meta: WorktreeMeta = { ...makeMeta('s1'), baseRepo: base, path: worktreePath };
      storeMap.set('s1', meta);

      await expect(manager.discardPrecreatedWorktree('s1', worktreePath)).resolves.toEqual({
        status: 'discarded',
        branchDeleted: false,
      });

      // 本轮 preserveDirty 现场生成的 .xdt-removing-* 路径
      const moveCalls = gitExecMock.mock.calls.filter(
        ([args]) => Array.isArray(args) && args[0] === 'worktree' && args[1] === 'move',
      );
      expect(moveCalls).toHaveLength(1);
      const quarantinePath = moveCalls[0][0][3] as string;

      // 原路径与本轮生成路径都要从全局 safe.directory 精确清理(#2627)
      expect(gitExecMock).toHaveBeenCalledWith([
        'config',
        '--global',
        '--unset-all',
        '--fixed-value',
        'safe.directory',
        worktreePath,
      ]);
      expect(gitExecMock).toHaveBeenCalledWith([
        'config',
        '--global',
        '--unset-all',
        '--fixed-value',
        'safe.directory',
        quarantinePath,
      ]);
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('defers safe.directory cleanup to the store when the global lock is not acquired', async () => {
    crossProcessLockMock.mockImplementation(
      (_lockPath: string, opts: { label: string }, task: (status: unknown) => Promise<unknown>) =>
        task(opts.label === 'worktree-resource' ? { held: true } : { held: false, reason: 'busy' }),
    );
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);

    await manager.removeWorktreeForSession('s1', { preserveDirty: true });

    // 目录已删、store.del 已执行; 拿不到锁时不得做无锁 --unset-all, 而是落盘待下次启动补清
    expect(
      gitExecMock.mock.calls.some(([args]) => Array.isArray(args) && args.includes('--unset-all')),
    ).toBe(false);
    expect(pendingSafeDirectoryCleanups).toContain(meta.path);
  });

  it('reconcilePendingSafeDirectoryCleanups drains pending entries under the lock', async () => {
    const gonePath = path.join(BASE_REPO, '.xdt-worktrees', 'gone');
    pendingSafeDirectoryCleanups.push(gonePath);
    crossProcessLockMock.mockImplementation(
      (_lockPath: string, _opts: unknown, task: (status: unknown) => Promise<unknown>) =>
        task({ held: true }),
    );

    await manager.reconcilePendingSafeDirectoryCleanups();

    expect(gitExecMock).toHaveBeenCalledWith([
      'config',
      '--global',
      '--unset-all',
      '--fixed-value',
      'safe.directory',
      gonePath,
    ]);
    expect(pendingSafeDirectoryCleanups).toEqual([]);
  });

  it('reconcile skips and drops pending paths re-created by a live worktree', async () => {
    // 旧删除留下的待办 + 同名新 worktree 已在 store 里占用该路径
    const reusedPath = path.join(BASE_REPO, '.xdt-worktrees', 'reused');
    const orphanPath = path.join(BASE_REPO, '.xdt-worktrees', 'orphan');
    pendingSafeDirectoryCleanups.push(reusedPath, orphanPath);
    storeMap.set('s-new', { ...makeMeta('reused'), path: reusedPath });
    crossProcessLockMock.mockImplementation(
      (_lockPath: string, _opts: unknown, task: (status: unknown) => Promise<unknown>) =>
        task({ held: true }),
    );

    await manager.reconcilePendingSafeDirectoryCleanups();

    // 复用路径: 不 --unset-all(条目归新 worktree), 只从待办移除
    expect(
      gitExecMock.mock.calls.some(([args]) => Array.isArray(args) && args.includes(reusedPath)),
    ).toBe(false);
    // 孤儿路径: 正常清理并出队
    expect(gitExecMock).toHaveBeenCalledWith([
      'config',
      '--global',
      '--unset-all',
      '--fixed-value',
      'safe.directory',
      orphanPath,
    ]);
    expect(pendingSafeDirectoryCleanups).toEqual([]);
  });

  it('does not move a worktree when quarantine state cannot be persisted', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-quarantine-persist-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      const worktreePath = path.join(base, '.xdt-worktrees', 's1');
      fsSync.mkdirSync(worktreePath, { recursive: true });
      const meta: WorktreeMeta = {
        ...makeMeta('s1'),
        baseRepo: base,
        path: worktreePath,
      };
      storeMap.set('s1', meta);
      storeSetMock.mockRejectedValueOnce(new Error('disk full'));

      await expect(manager.discardPrecreatedWorktree('s1', worktreePath)).resolves.toEqual({
        status: 'preserved',
        reason: 'quarantine-failed',
      });

      expect(gitExecMock).not.toHaveBeenCalledWith(
        ['worktree', 'move', worktreePath, expect.any(String)],
        base,
      );
      expect(storeMap.get('s1')).toBe(meta);
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discard pre-created: removes a clean worktree and its commit-equivalent generated branch', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    const gitOperations: string[] = [];
    gitExecMock.mockImplementation(async (args: string[]) => {
      gitOperations.push(args[0] ?? '');
      return {
        stdout:
          args[0] === 'symbolic-ref'
            ? `refs/heads/${meta.branch}\n`
            : args[0] === 'rev-parse'
              ? 'abc123\n'
              : args[0] === 'rev-list'
                ? '0\n'
                : '',
        stderr: '',
      };
    });

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
      status: 'discarded',
      branchDeleted: true,
    });

    expect(gitExecMock).toHaveBeenCalledWith(
      ['rev-list', '--count', `${meta.sourceBranch}..${meta.branch}`],
      BASE_REPO,
    );
    expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
    expect(gitExecMock).toHaveBeenCalledWith(
      ['update-ref', '-d', `refs/heads/${meta.branch}`, 'abc123'],
      BASE_REPO,
    );
    // config 是 safe.directory 清理的副作用, 其次数随平台拼写数(POSIX 1 次 / Windows
    // 正反斜杠 2 次)变化, 不参与这里的顺序断言。
    expect(gitOperations.filter((op) => op !== 'config')).toEqual([
      'symbolic-ref',
      'worktree',
      'rev-parse',
      'rev-list',
      'update-ref',
    ]);
    expect(storeMap.has('s1')).toBe(false);
  });

  it('discard pre-created: preserves a generated branch with a unique commit', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    gitExecMock.mockImplementation(async (args: string[]) => ({
      stdout:
        args[0] === 'symbolic-ref'
          ? `refs/heads/${meta.branch}\n`
          : args[0] === 'rev-parse'
            ? 'abc123\n'
            : args[0] === 'rev-list'
              ? '1\n'
              : '',
      stderr: '',
    }));

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
      status: 'discarded',
      branchDeleted: false,
    });

    expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'remove', meta.path], BASE_REPO);
    expect(gitExecMock).not.toHaveBeenCalledWith(
      expect.arrayContaining(['update-ref', '-d']),
      BASE_REPO,
    );
    expect(storeMap.has('s1')).toBe(false);
  });

  it('discard pre-created: preserves a branch whose tip changes before deletion', async () => {
    const meta = makeMeta('s1');
    storeMap.set('s1', meta);
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: `refs/heads/${meta.branch}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'abc123\n', stderr: '' };
      if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
      if (args[0] === 'update-ref') throw new Error('cannot lock ref: expected abc123');
      return { stdout: '', stderr: '' };
    });

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
      status: 'discarded',
      branchDeleted: false,
    });

    expect(gitExecMock).toHaveBeenCalledWith(
      ['update-ref', '-d', `refs/heads/${meta.branch}`, 'abc123'],
      BASE_REPO,
    );
  });

  it('discard pre-created: preserves a worktree registered to a non-managed branch', async () => {
    const meta = {
      ...makeMeta('s1'),
      branch: 'main',
    };
    storeMap.set('s1', meta);

    await expect(manager.discardPrecreatedWorktree('s1', meta.path)).resolves.toEqual({
      status: 'preserved',
      reason: 'branch-mismatch',
    });

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(gitExecMock).not.toHaveBeenCalledWith(
      expect.arrayContaining(['update-ref', '-d']),
      BASE_REPO,
    );
    expect(gitExecMock).not.toHaveBeenCalledWith(expect.arrayContaining(['rev-list']), BASE_REPO);
  });

  /*
   * Test value (engineering-conventions §3.2)
   * - Production entry: WorktreeManager.discardPrecreatedWorktreeByRecoveryKey / discardPrecreatedWorktree / createWorktree.
   * - Bug/rule basis: remote precreated worktree recovery permanently deadlocked with PRECONDITION_FAILED or 60s timeout
   *   when orphaned runtime leases persisted, directories were already deleted on disk, Multibox repos triggered ignored-file
   *   scans, or a stuck createWorktree blocked the per-session operation queue.
   * - Existing coverage gap: prior discard tests did not cover default orphan-lease reclamation on recovery-key discard,
   *   stale-metadata pruning on ENOENT, Multibox ignored-file bypass, in-flight create abort, or bounded queue timeout.
   * - Minimal failing inputs: (1) dead-owner lease held during recovery-key discard; (2) ENOENT directory with stale store
   *   entry; (3) repo with .multibox.toml and ignored files; (4) stuck git worktree add + matching discard; (5) queue stall > 40s.
   */
  it('discard by recovery key reclaims orphaned runtime leases by default before checking live references', async () => {
    const meta = { ...makeMeta('orphan-discard'), recoveryKey: 'recovery-key-orphan-discard' };
    storeMap.set(meta.sessionId, meta);
    const runtimePaths = new Set<string>([meta.path]);
    readWorktreeRuntimePathsMock.mockImplementation(async () => new Set(runtimePaths));
    reclaimOrphanedRuntimeLeasesMock.mockImplementation(async () => {
      runtimePaths.clear();
      return 1;
    });

    await expect(
      manager.discardPrecreatedWorktreeByRecoveryKey(meta.sessionId, meta.recoveryKey, {
        canRemove: async () => true,
      }),
    ).resolves.toMatchObject({ status: 'discarded' });

    expect(reclaimOrphanedRuntimeLeasesMock).toHaveBeenCalledWith(meta.path);
    expect(storeMap.has(meta.sessionId)).toBe(false);
  });

  it('discard pre-created prunes stale metadata when the worktree directory is absent on disk, but preserves an existing unreadable worktree', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-missing-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      fsSync.mkdirSync(base, { recursive: true });
      const missingPath = path.join(base, '.xdt-worktrees', 'gone');
      const existingPath = path.join(base, '.xdt-worktrees', 'detached');
      fsSync.mkdirSync(existingPath, { recursive: true });

      const missingMeta: WorktreeMeta = { ...makeMeta('gone'), baseRepo: base, path: missingPath };
      const existingMeta: WorktreeMeta = { ...makeMeta('detached'), baseRepo: base, path: existingPath };
      storeMap.set(missingMeta.sessionId, missingMeta);
      storeMap.set(existingMeta.sessionId, existingMeta);

      gitExecMock.mockImplementation(async (args: string[]) => {
        if (args[0] === 'symbolic-ref') {
          throw new Error('fatal: not a git repository');
        }
        return { stdout: '', stderr: '' };
      });

      await expect(manager.discardPrecreatedWorktree(missingMeta.sessionId, missingMeta.path)).resolves.toMatchObject({
        status: 'discarded',
      });
      expect(storeMap.has(missingMeta.sessionId)).toBe(false);
      expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'prune'], base);

      await expect(manager.discardPrecreatedWorktree(existingMeta.sessionId, existingMeta.path)).resolves.toEqual({
        status: 'preserved',
        reason: 'branch-mismatch',
      });
      expect(storeMap.has(existingMeta.sessionId)).toBe(true);
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discard pre-created skips ignored-file scanning on Multibox repositories', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-multibox-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      const worktreePath = path.join(base, '.xdt-worktrees', 'mb');
      fsSync.mkdirSync(worktreePath, { recursive: true });
      fsSync.writeFileSync(path.join(base, '.multibox.toml'), 'version = 1\n');
      const meta: WorktreeMeta = { ...makeMeta('mb'), baseRepo: base, path: worktreePath };
      storeMap.set(meta.sessionId, meta);
      ignoredFilesMock.mockResolvedValue(['huge-cloned-cache']);
      gitExecMock.mockImplementation(async (args: string[]) => {
        if (args[0] === 'multibox' && args[1] === '--version') {
          return { stdout: 'git-multibox 1.0.0\n', stderr: '' };
        }
        if (args[0] === 'symbolic-ref') {
          return { stdout: `refs/heads/${meta.branch}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      });

      await expect(manager.discardPrecreatedWorktree(meta.sessionId, meta.path)).resolves.toMatchObject({
        status: 'discarded',
      });

      expect(ignoredFilesMock).not.toHaveBeenCalled();
      expect(storeMap.has(meta.sessionId)).toBe(false);
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discard by recovery key aborts a stuck in-flight createWorktree instead of waiting indefinitely', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-abort-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      fsSync.mkdirSync(base, { recursive: true });
      const recoveryKey = 'recovery-key-abort-123456';
      let worktreeAddSignal: AbortSignal | undefined;
      let sawWorktreeAdd = false;

      gitExecMock.mockImplementation(async (args: string[], _cwd?: string, opts?: { signal?: AbortSignal }) => {
        if (args[0] === '--version') {
          return { stdout: 'git version 2.50.0\n', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { stdout: `${base}\nmain\n.git\n.git\n`, stderr: '' };
        }
        if (args[0] === 'branch') {
          return { stdout: 'refs/heads/main\n', stderr: '' };
        }
        if (args[0] === 'for-each-ref') {
          return { stdout: 'main\n', stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return { stdout: '', stderr: '' };
        }
        if (args.includes('worktree') && args.includes('add')) {
          sawWorktreeAdd = true;
          worktreeAddSignal = opts?.signal;
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted by discard'));
            }, { once: true });
          });
        }
        return { stdout: '', stderr: '' };
      });

      const createPromise = manager.createWorktree({
        sessionId: 'stuck-create',
        baseRepo: base,
        name: 'stuck-branch',
        sourceBranch: 'main',
        recoveryKey,
      });

      await vi.waitFor(() => {
        expect(sawWorktreeAdd).toBe(true);
      });
      expect(worktreeAddSignal?.aborted).toBe(false);

      const discardResult = await manager.discardPrecreatedWorktreeByRecoveryKey(
        'stuck-create',
        recoveryKey,
        { canRemove: async () => true },
      );

      expect(worktreeAddSignal?.aborted).toBe(true);
      expect(discardResult).toEqual({ status: 'absent' });
      await expect(createPromise).resolves.toMatchObject({ ok: false });
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discard by recovery key returns preserved(in-progress) when the operation queue stalls past the bounded wait', async () => {
    const baseRepo = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-stalled-queue-'));
    onTestFinished(() => fsSync.rmSync(baseRepo, { recursive: true, force: true }));
    const recoveryKey = 'recovery-key-timeout-123456';
    let releaseCreate!: () => void;
    let revParseStarted = false;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        revParseStarted = true;
        return new Promise<{ stdout: string; stderr: string }>((resolve) => {
          releaseCreate = () => resolve({ stdout: `${baseRepo}\nmain\n.git\n.git\n`, stderr: '' });
        });
      }
      return { stdout: '', stderr: '' };
    });

    const createPromise = manager.createWorktree({
      sessionId: 'stalled-queue',
      baseRepo,
      name: 'stalled-branch',
      sourceBranch: 'main',
      recoveryKey,
    });
    await vi.waitFor(() => {
      expect(revParseStarted).toBe(true);
    });

    vi.useFakeTimers();
    try {
      const discardPromise = manager.discardPrecreatedWorktreeByRecoveryKey(
        'stalled-queue',
        recoveryKey,
        { canRemove: async () => true },
      );

      await vi.advanceTimersByTimeAsync(40_000);
      await expect(discardPromise).resolves.toEqual({
        status: 'preserved',
        reason: 'in-progress',
      });
    } finally {
      vi.useRealTimers();
    }

    releaseCreate();
    await expect(createPromise).resolves.toMatchObject({ ok: false });
  });

  /*
   * Test value (engineering-conventions §3.2)
   * - Production entry: WorktreeManager.cancelPrecreatedWorktree / createWorktree / rollbackPartialCreate.
   * - Bug/rule basis: (1) path-based cancel with a mismatched path must never abort or seal an in-flight create
   *   before path verification; (2) background full checkout must receive the create AbortSignal so cancelling
   *   before metadata publication lets rollback finish without keeping the repository create queue wedged.
   * - Existing coverage gap: prior abort tests only checked matching recoveryKey aborts during worktree add,
   *   not wrong-path cancel safety or background full checkout cancellation during rollback.
   * - Minimal failing inputs: (1) in-flight create + cancel with unrelated path; (2) stuck background full checkout
   *   aborted during post-stage setup followed by a second create on the same baseRepo.
   */
  it('cancel with a mismatched path never aborts or seals an in-flight createWorktree', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-wrong-path-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      fsSync.mkdirSync(base, { recursive: true });
      const recoveryKey = 'recovery-key-wrong-path-123456';
      let releaseWorktreeAdd!: () => void;
      let sawWorktreeAdd = false;
      let worktreeAddSignal: AbortSignal | undefined;

      gitExecMock.mockImplementation(async (args: string[], _cwd?: string, opts?: { signal?: AbortSignal }) => {
        if (args[0] === '--version') return { stdout: 'git version 2.50.0\n', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { stdout: `${base}\nmain\n.git\n.git\n`, stderr: '' };
        }
        if (args[0] === 'branch') return { stdout: 'refs/heads/main\n', stderr: '' };
        if (args[0] === 'for-each-ref') return { stdout: 'main\n', stderr: '' };
        if (args[0] === 'worktree' && args[1] === 'list') return { stdout: '', stderr: '' };
        if (args.includes('worktree') && args.includes('add')) {
          sawWorktreeAdd = true;
          worktreeAddSignal = opts?.signal;
          return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
            releaseWorktreeAdd = () => resolve({ stdout: '', stderr: '' });
            opts?.signal?.addEventListener('abort', () => reject(new Error('unexpected abort')), { once: true });
          });
        }
        return { stdout: '', stderr: '' };
      });

      const createPromise = manager.createWorktree({
        sessionId: 'wrong-path-session',
        baseRepo: base,
        name: 'valid-branch',
        sourceBranch: 'main',
        recoveryKey,
      });

      await vi.waitFor(() => expect(sawWorktreeAdd).toBe(true));

      const cancelPromise = manager.cancelPrecreatedWorktree(
        'wrong-path-session',
        { path: path.join(base, '.cindy-worktrees', 'completely-different') },
        { canRemove: async () => true },
      );

      await Promise.resolve();
      await Promise.resolve();
      expect(worktreeAddSignal?.aborted).toBe(false);
      expect(cancelledIds.has('wrong-path-session')).toBe(false);

      releaseWorktreeAdd();
      const created = await createPromise;
      expect(created).toMatchObject({ ok: true });
      await expect(cancelPromise).resolves.toEqual({ status: 'path-mismatch' });
      expect(cancelledIds.has('wrong-path-session')).toBe(false);
      expect(storeMap.has('wrong-path-session')).toBe(true);
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('cancelling while background full checkout is stuck aborts the checkout and unblocks the repo create queue', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-bg-abort-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      fsSync.mkdirSync(base, { recursive: true });
      const recoveryKey = 'recovery-key-bg-abort-123456';
      let bgCheckoutSignal: AbortSignal | undefined;
      let sawBgCheckout = false;
      let releaseProtectedLsFiles!: () => void;
      let sawProtectedLsFiles = false;

      gitExecMock.mockImplementation(async (args: string[], _cwd?: string, opts?: { signal?: AbortSignal }) => {
        if (args[0] === '--version') return { stdout: 'git version 2.50.0\n', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { stdout: `${base}\nmain\n.git\n.git\n`, stderr: '' };
        }
        if (args[0] === 'branch') return { stdout: 'refs/heads/main\n', stderr: '' };
        if (args[0] === 'for-each-ref') return { stdout: 'main\n', stderr: '' };
        if (args[0] === 'worktree' && args[1] === 'list') return { stdout: '', stderr: '' };
        if (args[0] === 'checkout' && args.includes(':(exclude).claude')) {
          sawBgCheckout = true;
          bgCheckoutSignal = opts?.signal;
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              reject(new Error('background checkout aborted'));
            }, { once: true });
          });
        }
        if (args[0] === 'ls-files') {
          sawProtectedLsFiles = true;
          return new Promise<{ stdout: string; stderr: string }>((resolve) => {
            releaseProtectedLsFiles = () => resolve({ stdout: '', stderr: '' });
          });
        }
        return { stdout: '', stderr: '' };
      });

      const firstCreate = manager.createWorktree({
        sessionId: 'bg-stuck-session',
        baseRepo: base,
        name: 'bg-stuck',
        sourceBranch: 'main',
        recoveryKey,
      });

      await vi.waitFor(() => {
        expect(sawBgCheckout).toBe(true);
        expect(sawProtectedLsFiles).toBe(true);
      });
      expect(bgCheckoutSignal?.aborted).toBe(false);

      const cancelPromise = manager.cancelPrecreatedWorktree(
        'bg-stuck-session',
        { recoveryKey },
        { canRemove: async () => true },
      );

      await vi.waitFor(() => expect(bgCheckoutSignal?.aborted).toBe(true));
      releaseProtectedLsFiles();

      await expect(firstCreate).resolves.toMatchObject({ ok: false });
      await expect(cancelPromise).resolves.toEqual({ status: 'absent' });

      // Subsequent create on the same baseRepo must proceed instead of hanging behind rollbackPartialCreate.
      gitExecMock.mockImplementation(async (args: string[]) => {
        if (args[0] === '--version') return { stdout: 'git version 2.50.0\n', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
          return { stdout: `${base}\nmain\n.git\n.git\n`, stderr: '' };
        }
        if (args[0] === 'branch') return { stdout: 'refs/heads/main\n', stderr: '' };
        if (args[0] === 'for-each-ref') return { stdout: 'main\n', stderr: '' };
        if (args[0] === 'worktree' && args[1] === 'list') return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      });

      const secondCreate = await manager.createWorktree({
        sessionId: 'next-session',
        baseRepo: base,
        name: 'next-branch',
        sourceBranch: 'main',
        recoveryKey: 'recovery-key-next-123456',
      });
      expect(secondCreate).toMatchObject({ ok: true });
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Incomplete staged checkouts (--no-checkout whose background checkout was aborted or failed)
  // look dirty to plain `git status`. After verifying before and after quarantine that only
  // missing-from-checkout tracked files exist, precreated discard may force-remove the quarantined
  // directory; if a user edit appears before quarantine move, it must restore and preserve.
  it('discard pre-created: removes a verified incomplete-checkout worktree after quarantine and preserves if edits appear before move', async () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-incomplete-'));
    try {
      const base = path.join(tmpRoot, 'repo');
      const worktreePath = path.join(base, '.cindy-worktrees', 's1');
      fsSync.mkdirSync(worktreePath, { recursive: true });
      const meta: WorktreeMeta = {
        ...makeMeta('s1'),
        baseRepo: base,
        path: worktreePath,
        backgroundCheckoutPending: true,
      };
      storeMap.set('s1', meta);
      isWorktreeDirtyMock.mockResolvedValue(true);

      // 1) User edit appears between initial check and quarantine move -> restore & preserve.
      isIncompleteCheckoutDirtyMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await expect(manager.discardPrecreatedWorktree('s1', worktreePath)).resolves.toEqual({
        status: 'preserved',
        reason: 'dirty',
      });
      expect(gitExecMock).not.toHaveBeenCalledWith(
        expect.arrayContaining(['worktree', 'remove']),
        base,
      );
      expect(storeMap.get('s1')).toEqual(meta);

      // 2) Clean incomplete checkout both before and after quarantine -> force-remove quarantined path.
      gitExecMock.mockClear();
      isIncompleteCheckoutDirtyMock.mockReset().mockResolvedValue(false);
      const baseGit = gitExecMock.getMockImplementation()!;
      gitExecMock.mockImplementation(async (args: string[], cwd?: string) => {
        if (args[0] === 'worktree' && args[1] === 'move') {
          fsSync.renameSync(args[2], args[3]);
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'remove' && args[2] === '--force') {
          fsSync.rmSync(args[3], { recursive: true, force: true });
          return { stdout: '', stderr: '' };
        }
        return baseGit(args, cwd);
      });

      await expect(manager.discardPrecreatedWorktree('s1', worktreePath)).resolves.toEqual({
        status: 'discarded',
        branchDeleted: false,
      });
      const removeCall = gitExecMock.mock.calls.find(
        ([args]) => Array.isArray(args) && args[0] === 'worktree' && args[1] === 'remove',
      );
      expect(removeCall?.[0]?.[2]).toBe('--force');
      expect(storeMap.has('s1')).toBe(false);
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

// Protects getRemovalPreview fast-path classification, concurrent-op recheck, and bounded timeout:
// orphan REBASE_HEAD must not false-warn dirty, real active ops short-circuit without spawning git,
// and budget exhaustion returns timed-out without canDiscardChanges.
describe('getRemovalPreview classification and budget', () => {
  let getRemovalPreview: typeof import('../worktree/WorktreeManager').getRemovalPreview;

  beforeAll(async () => {
    ({ getRemovalPreview } = await import('../worktree/WorktreeManager'));
  });

  const createTempLinkedWorktree = () => {
    const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'cindy-preview-unit-'));
    const gitDir = path.join(tmpRoot, 'gitdir');
    const wtPath = path.join(tmpRoot, 'wt');
    fsSync.mkdirSync(gitDir, { recursive: true });
    fsSync.mkdirSync(wtPath, { recursive: true });
    fsSync.writeFileSync(path.join(wtPath, '.git'), `gitdir: ${gitDir}\n`);
    storeMap.set('s-preview', {
      sessionId: 's-preview',
      baseRepo: tmpRoot,
      path: wtPath,
      branch: 'cindy/preview',
      name: 'preview',
      sourceBranch: 'main',
      createdAt: '2026-12-02T00:00:00.000Z',
    });
    return { tmpRoot, gitDir, wtPath };
  };

  afterEach(() => {
    storeMap.delete('s-preview');
    inspectWorktreeStatusMock.mockReset();
    gitExecMock.mockReset();
  });

  it('treats an orphan REBASE_HEAD on a clean tree as clean without touching the marker or spawning rev-parse', async () => {
    const { tmpRoot, gitDir } = createTempLinkedWorktree();
    const rebaseHead = path.join(gitDir, 'REBASE_HEAD');
    fsSync.writeFileSync(rebaseHead, '639c929bd09587dcc5b592fc08cc9d904c357ab2\n');
    inspectWorktreeStatusMock.mockResolvedValueOnce({ status: 'clean' });
    try {
      await expect(getRemovalPreview('s-preview')).resolves.toEqual({
        hasWorktree: true,
        dirty: false,
        state: 'clean',
        orphanRebaseHead: true,
      });
      expect(fsSync.readFileSync(rebaseHead, 'utf8').trim()).toBe('639c929bd09587dcc5b592fc08cc9d904c357ab2');
      expect(gitExecMock).not.toHaveBeenCalled();
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('short-circuits active rebase-merge without waiting for git status', async () => {
    const { tmpRoot, gitDir } = createTempLinkedWorktree();
    fsSync.mkdirSync(path.join(gitDir, 'rebase-merge'));
    try {
      await expect(getRemovalPreview('s-preview')).resolves.toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'git-operation',
        canDiscardChanges: true,
      });
      expect(inspectWorktreeStatusMock).not.toHaveBeenCalled();
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('catches a concurrent Git operation started while git status was running', async () => {
    const { tmpRoot, gitDir } = createTempLinkedWorktree();
    inspectWorktreeStatusMock.mockImplementationOnce(async () => {
      fsSync.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), `${'a'.repeat(40)}\n`);
      return { status: 'clean' };
    });
    try {
      await expect(getRemovalPreview('s-preview')).resolves.toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'git-operation',
        canDiscardChanges: true,
      });
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('distinguishes dirty changes, budget timeouts, and git errors without offering discard on unknown states', async () => {
    const { tmpRoot } = createTempLinkedWorktree();
    try {
      inspectWorktreeStatusMock.mockResolvedValueOnce({ status: 'dirty' });
      await expect(getRemovalPreview('s-preview')).resolves.toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'dirty',
        canDiscardChanges: true,
      });

      inspectWorktreeStatusMock.mockResolvedValueOnce({ status: 'error' });
      await expect(getRemovalPreview('s-preview')).resolves.toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'check-failed',
      });

      inspectWorktreeStatusMock.mockImplementationOnce(() => new Promise(() => {}));
      await expect(getRemovalPreview('s-preview', { budgetMs: 30 })).resolves.toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'timed-out',
      });
    } finally {
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Protects path-existence probe inside OperationBudget (disconnected SMB/NFS mount stall vs ENOENT vs EACCES).
  it('bounds the initial fs.access probe inside the removal budget and distinguishes ENOENT from access errors', async () => {
    const { tmpRoot } = createTempLinkedWorktree();
    const accessSpy = vi.spyOn(fsPromises, 'access');
    try {
      accessSpy.mockImplementationOnce(() => new Promise(() => {}));
      await expect(getRemovalPreview('s-preview', { budgetMs: 30 })).resolves.toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'timed-out',
      });
      expect(inspectWorktreeStatusMock).not.toHaveBeenCalled();

      accessSpy.mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
      await expect(getRemovalPreview('s-preview')).resolves.toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'check-failed',
      });
      expect(inspectWorktreeStatusMock).not.toHaveBeenCalled();

      accessSpy.mockRejectedValueOnce(Object.assign(new Error('missing dir'), { code: 'ENOENT' }));
      await expect(getRemovalPreview('s-preview')).resolves.toEqual({
        hasWorktree: false,
        dirty: false,
      });
    } finally {
      accessSpy.mockRestore();
      fsSync.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
