import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fsSync from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

import type { InstalledGhost } from '../../shared/ghost';
import { GhostCardActionDispatcher } from '../cindy-brain/cardActionDispatch';
import { CardActionPendingTracker } from '../cindy-brain/cardActionPending';
import { GhostRuntime } from '../cindy-brain/runtime/GhostRuntime';
import { createGhostProductionCallbacks } from '../cindy-brain/__tests__/ghostProductionCallbacksFixture';
import { withWorktreeRestoreMutation } from '../worktree/restoreLock';
import { recycleJournalRoot } from '../worktree/recycleJournal';
import { physicalWorktreeKey, worktreeResourceId } from '../worktree/resourceLock';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index';

const gitExecMock = vi.fn();
const { MockGitExecError } = vi.hoisted(() => ({
  MockGitExecError: class extends Error {
    readonly stdout = '';
    constructor(public readonly stderr: string, public readonly exitCode: number | null = null) {
      super(stderr);
    }
  },
}));
const storeSetMock = vi.fn();
const storeGetMock = vi.fn();
const storeGetAllMock = vi.fn();
const storeDelMock = vi.fn();
const applyIncludeMock = vi.fn();
const copyClaudeSiviDirsMock = vi.fn();
let dbFailure = false;
let dbWorktreePath: string | null = null;
let dbWorkingDir: string | null = null;
let dbWorktreeUsers: Array<{ id: string; workingDir: string | null }> = [];
let dbBindingRows: Array<{
  workingDir: string | null;
  worktreePath: string | null;
}> = [];
let dbOwnerRows: Array<{
  id: string;
  worktreePath: string | null;
  status: 'active' | 'archived' | 'deleted';
}> = [];

vi.mock('../worktree/gitExec', () => ({
  gitExec: (...args: unknown[]) => gitExecMock(...args),
  GitExecError: MockGitExecError,
}));

vi.mock('../worktree/worktreeStore', () => ({
  set: (...args: unknown[]) => storeSetMock(...args),
  get: (...args: unknown[]) => storeGetMock(...args),
  del: (...args: unknown[]) => storeDelMock(...args),
  getAll: (...args: unknown[]) => storeGetAllMock(...args),
}));

const refreshMergedTaskBranchMock = vi.fn();
vi.mock('../worktree/mergedBranchRefresh', () => ({
  refreshMergedTaskBranch: (...args: unknown[]) => refreshMergedTaskBranchMock(...args),
}));

vi.mock('../worktree/includePatternsEngine', () => ({
  applyWorktreeIncludeFile: (...args: unknown[]) => applyIncludeMock(...args),
}));

vi.mock('../worktree/WorktreeManager', () => ({
  copyClaudeSiviDirs: (...args: unknown[]) => copyClaudeSiviDirsMock(...args),
}));

vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: {
      select: (selection: Record<string, unknown>) => ({
        from: () => ({
          where: () => {
            if (dbFailure) throw new Error('database temporarily unavailable');
            if ('id' in selection && 'workingDir' in selection) return dbWorktreeUsers;
            if ('id' in selection) return dbOwnerRows;
            if (dbBindingRows.length > 0) return [dbBindingRows.shift()!];
            return dbWorktreePath === undefined
              ? []
              : [
                  {
                    workingDir: dbWorkingDir,
                    worktreePath: dbWorktreePath,
                    status: 'active',
                    remoteHostId: null,
                  },
                ];
          },
        }),
      }),
    },
  }),
}));

const SHA = 'c'.repeat(40);
const AUTO_STASH = `${SHA}\tOn xdt/wt1: xdt-auto-stash: session s1 worktree=wt1`;

function argsOf(call: unknown[]): string[] {
  return call[0] as string[];
}

describe('worktree restore', () => {
  it('stops a legacy restore when write admission changes during the journal lookup', async () => {
    const { restoreWorktreeFromPlan } = await import('../worktree/restoreMutation');
    const worktreePath = path.join(os.tmpdir(), '.cindy-worktrees', 'legacy');
    let writable = true;
    const lookup = async () => { writable = false; return null; };
    await expect(restoreWorktreeFromPlan('s1', {
      status: { state: 'restorable', worktreePath, hasSnapshot: true },
      parsed: { baseRepo: os.tmpdir(), name: 'legacy' }, branch: 'cindy/legacy',
    }, lookup, 'fixture-owner', () => {
      if (!writable) throw new Error('Profile hold changed');
    })).rejects.toThrow('Profile hold changed');
    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  let tmpRoot: string;
  let baseRepo: string;
  let wtPath: string;
  let mod: typeof import('../worktree/restore');

  beforeEach(async () => {
    tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-restore-'));
    baseRepo = path.join(tmpRoot, 'repo');
    fsSync.mkdirSync(path.join(baseRepo, '.cindy-worktrees'), { recursive: true });
    wtPath = path.join(baseRepo, '.cindy-worktrees', 'wt1');
    dbWorktreePath = wtPath;
    dbWorkingDir = wtPath;
    dbBindingRows = [];
    dbFailure = false;
    dbOwnerRows = [];
    dbWorktreeUsers = [{ id: 's1', workingDir: wtPath }];
    gitExecMock.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    storeSetMock.mockReset().mockResolvedValue(undefined);
    storeGetMock.mockReset().mockReturnValue(null);
    storeGetAllMock.mockReset().mockReturnValue([]);
    storeDelMock.mockReset();
    applyIncludeMock.mockReset().mockResolvedValue([]);
    copyClaudeSiviDirsMock.mockReset().mockResolvedValue(undefined);
    refreshMergedTaskBranchMock.mockReset().mockResolvedValue({ refreshed: false, reason: 'not-merged' });
    mod = await import('../worktree/restore');
    mod.setWorktreeFreshStartListener(null);
  });

  afterEach(() => {
    fsSync.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('no worktree_path in DB → no-worktree', async () => {
    dbWorktreePath = null;
    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({ state: 'no-worktree' });
  });

  it('send-time owner restore uses the store path when its best-effort DB sync is missing', async () => {
    dbWorktreePath = null;
    fsSync.mkdirSync(wtPath, { recursive: true });
    const meta = { sessionId: 'owner', path: wtPath };
    storeGetMock.mockImplementation((sessionId: string) => (sessionId === 'owner' ? meta : null));
    storeGetAllMock.mockReturnValue([meta]);
    dbOwnerRows = [{ id: 'owner', worktreePath: null, status: 'active' }];
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/xdt/wt1\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/owner')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('borrower', wtPath)).resolves.toBe(
      true,
    );

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls).toContainEqual(['stash', 'apply', SHA]);
    expect(calls).toContainEqual(['update-ref', '-d', 'refs/xdt/snapshots/owner']);
  });

  it('non-managed path shape → no-worktree (never touches git)', async () => {
    dbWorktreePath = path.join(tmpRoot, 'elsewhere', 'dir');
    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({ state: 'no-worktree' });
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('directory still on disk → present', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'present',
      worktreePath: wtPath,
      hasSnapshot: false,
    });
  });

  it('present directory without Store metadata re-registers its actual HEAD branch', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/cindy/wt1\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });
    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ branch: 'cindy/wt1', sourceBranch: 'cindy/wt1' }),
      expect.any(Function),
    );
  });

  it.each(['feature/foo', 'cindy/other'])(
    'present directory without Store metadata does not register non-candidate branch %s',
    async (branch) => {
      fsSync.mkdirSync(wtPath, { recursive: true });
      gitExecMock.mockImplementation(async (args: string[]) => {
        if (args[0] === 'symbolic-ref') {
          return { stdout: `refs/heads/${branch}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      });

      await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
        ok: true,
        snapshotApplied: true,
      });
      expect(storeSetMock).not.toHaveBeenCalled();
    },
  );

  it('preserves a pending snapshot when the existing directory is on a custom branch', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/feature/manual-switch\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: false,
    });
    expect(gitExecMock.mock.calls.map(argsOf)).not.toContainEqual(['stash', 'apply', SHA]);
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  it('present directory prefers actual HEAD when Store metadata is stale', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    storeGetMock
      .mockReturnValueOnce({
        sessionId: 's1',
        name: 'wt1',
        path: wtPath,
        baseRepo,
        branch: 'xdt/wt1',
        sourceBranch: 'main',
        createdAt: '2026-08-04T00:00:00.000Z',
      })
      .mockReturnValueOnce(null);
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/cindy/wt1\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });
    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ branch: 'cindy/wt1', sourceBranch: 'cindy/wt1' }),
      expect.any(Function),
    );
  });

  it('legacy .xdt-worktrees directory still on disk → present', async () => {
    const legacyPath = path.join(baseRepo, '.xdt-worktrees', 'wt1');
    fsSync.mkdirSync(legacyPath, { recursive: true });
    dbWorktreePath = legacyPath;

    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'present',
      worktreePath: legacyPath,
      hasSnapshot: false,
    });
  });

  it('present directory with pending snapshot stays restorable and retries apply', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/xdt/wt1\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'present',
      worktreePath: wtPath,
      hasSnapshot: true,
    });

    const result = await mod.restoreWorktreeForSession('s1');
    expect(result).toEqual({ ok: true, snapshotApplied: true });

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.some((a) => a[0] === 'stash' && a[1] === 'apply' && a[2] === SHA)).toBe(true);
    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sessionId: 's1', path: wtPath, branch: 'xdt/wt1' }),
      expect.any(Function),
    );
  });

  it('present directory ignores a consumed snapshot ref left behind after apply', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (
        args[0] === 'rev-parse' &&
        (args.includes('refs/xdt/snapshots/s1') || args.includes('refs/xdt/snapshots-consumed/s1'))
      ) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'present',
      worktreePath: wtPath,
      hasSnapshot: false,
    });
    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.some((args) => args[0] === 'stash' && args[1] === 'apply')).toBe(false);
  });

  it('local and origin tracking branches missing → gone', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (
        args[0] === 'rev-parse' &&
        (args.includes('refs/heads/xdt/wt1') || args.includes('refs/remotes/origin/xdt/wt1'))
      ) {
        throw new Error('unknown revision');
      }
      return { stdout: '', stderr: '' };
    });
    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'gone',
      worktreePath: wtPath,
    });
  });

  it('local branch missing + origin tracking branch present → restorable', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        throw new Error('unknown revision');
      }
      if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'restorable',
      worktreePath: wtPath,
      hasSnapshot: false,
      autoRestoreFailed: false,
    });
  });

  it('new cindy branch missing locally + origin tracking branch present → restorable', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/cindy/wt1')) {
        throw new Error('unknown revision');
      }
      if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/cindy/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (
        args[0] === 'rev-parse' &&
        (args.includes('refs/heads/xdt/wt1') || args.includes('refs/remotes/origin/xdt/wt1'))
      ) {
        throw new Error('unknown revision');
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'restorable',
      worktreePath: wtPath,
      hasSnapshot: false,
      autoRestoreFailed: false,
    });
  });

  it('new and legacy branches both exist → fail closed without restoring either', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (
        args[0] === 'rev-parse' &&
        (args.includes('refs/heads/cindy/wt1') || args.includes('refs/heads/xdt/wt1'))
      ) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'gone',
      worktreePath: wtPath,
    });
    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: false,
      reason: 'gone',
    });
    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.some((args) => args[0] === 'branch')).toBe(false);
    expect(calls.some((args) => args[0] === '-c' && args[3] === 'add')).toBe(false);
  });

  it('branch present + snapshot present → restorable with hasSnapshot', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toEqual({
      state: 'restorable',
      worktreePath: wtPath,
      hasSnapshot: true,
      autoRestoreFailed: false,
    });
  });

  it('Store branch wins even when the pooled path basename differs from meta.name', async () => {
    const pooledMeta = {
      sessionId: 's1',
      name: 'scheduled-task',
      path: wtPath,
      baseRepo,
      branch: 'xdt/scheduled-task',
      sourceBranch: 'main',
      createdAt: '2026-08-04T00:00:00.000Z',
    };
    storeGetMock.mockReturnValue(pooledMeta);
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/scheduled-task')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });
    expect(gitExecMock.mock.calls.map(argsOf)).toContainEqual([
      '-c',
      'core.longpaths=true',
      'worktree',
      'add',
      wtPath,
      'xdt/scheduled-task',
    ]);
    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ name: 'scheduled-task', branch: 'xdt/scheduled-task' }),
      expect.any(Function),
    );
  });

  it('ignores a custom Store branch and restores only the matching managed candidate', async () => {
    storeGetMock.mockReturnValue({
      sessionId: 's1',
      name: 'wt1',
      path: wtPath,
      baseRepo,
      branch: 'feature/manual-switch',
      sourceBranch: 'main',
      createdAt: '2026-08-04T00:00:00.000Z',
    });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls).not.toContainEqual([
      'rev-parse',
      '--verify',
      '--quiet',
      'refs/heads/feature/manual-switch',
    ]);
    expect(calls).toContainEqual([
      '-c',
      'core.longpaths=true',
      'worktree',
      'add',
      wtPath,
      'xdt/wt1',
    ]);
  });

  it('restore: worktree add + snapshot apply + store re-register', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await mod.restoreWorktreeForSession('s1');
    expect(result).toEqual({ ok: true, snapshotApplied: true });

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls).toContainEqual([
      '-c',
      'core.longpaths=true',
      'worktree',
      'add',
      wtPath,
      'xdt/wt1',
    ]);
    expect(copyClaudeSiviDirsMock).toHaveBeenCalledWith(baseRepo, wtPath, {
      overwriteExisting: false,
    });
    expect(applyIncludeMock).toHaveBeenCalledWith(baseRepo, wtPath, {
      overwriteExisting: false,
    });
    expect(calls.some((a) => a[0] === 'stash' && a[1] === 'apply' && a[2] === SHA)).toBe(true);
    const snapshotApplyOrder =
      gitExecMock.mock.invocationCallOrder[
        calls.findIndex((a) => a[0] === 'stash' && a[1] === 'apply' && a[2] === SHA)
      ];
    expect(snapshotApplyOrder).toBeLessThan(copyClaudeSiviDirsMock.mock.invocationCallOrder[0]!);
    expect(snapshotApplyOrder).toBeLessThan(applyIncludeMock.mock.invocationCallOrder[0]!);
    expect(
      calls.some((a) => a[0] === 'update-ref' && a[1] === '-d' && a[2] === 'refs/xdt/snapshots/s1'),
    ).toBe(true);
    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sessionId: 's1', path: wtPath, branch: 'xdt/wt1' }),
      expect.any(Function),
    );
  });

  it.each([false, true])('restores a legacy Multibox config snapshot, preserving a later edit=%s', async (edited) => {
    fsSync.writeFileSync(path.join(baseRepo, '.multibox.toml'), '[carry]\n');
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      if (args.includes('multibox') && args.includes('add')) {
        fsSync.mkdirSync(wtPath, { recursive: true });
        fsSync.copyFileSync(path.join(baseRepo, '.multibox.toml'), path.join(wtPath, '.multibox.toml'));
        if (edited) fsSync.writeFileSync(path.join(wtPath, '.multibox.toml'), '# new user settings\n');
      }
      if (args[0] === 'ls-tree' && args.includes(`${SHA}^3`)) {
        return { stdout: '.multibox.toml\0', stderr: '' };
      }
      if (args[0] === 'stash' && args[1] === 'apply') {
        if (fsSync.existsSync(path.join(wtPath, '.multibox.toml'))) throw new Error('untracked config already exists');
        fsSync.writeFileSync(path.join(wtPath, '.multibox.toml'), '[carry]\n# saved user settings\n');
      }
      return { stdout: '', stderr: '' };
    });
    const result = await mod.restoreWorktreeForSession('s1');
    if (edited) {
      expect(result).toMatchObject({ ok: false, reason: 'git-error' });
      expect(fsSync.readFileSync(path.join(wtPath, '.multibox.toml'), 'utf8')).toContain('new user settings');
      expect(gitExecMock.mock.calls.map(argsOf)).not.toContainEqual(['update-ref', '-d', 'refs/xdt/snapshots/s1']);
    } else {
      expect(result).toEqual({ ok: true, snapshotApplied: true });
      expect(fsSync.readFileSync(path.join(wtPath, '.multibox.toml'), 'utf8')).toContain('saved user settings');
      expect(gitExecMock.mock.calls.map(argsOf)).toContainEqual(['update-ref', '-d', 'refs/xdt/snapshots/s1']);
    }
  });

  it('preserves multibox and multiboxEnv when retrying legacy restore after a failed snapshot apply', async () => {
    fsSync.writeFileSync(path.join(baseRepo, '.multibox.toml'), '[carry]\n');
    let snapshotFailOnce = true;
    let snapshotCleared = false;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        if (snapshotCleared) throw new Error('unknown revision');
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      if (args[0] === 'symbolic-ref' && args.includes('HEAD')) {
        return { stdout: 'refs/heads/xdt/wt1\n', stderr: '' };
      }
      if (args.includes('multibox') && args.includes('add')) {
        fsSync.mkdirSync(wtPath, { recursive: true });
        return {
          stdout: '{"method":"reflink","seconds":0.8,"environment":{"UNITY_PROJECT_PATH":"/wt/Client"},"warnings":[]}\n',
          stderr: '',
        };
      }
      if (args[0] === 'stash' && args[1] === 'apply') {
        if (snapshotFailOnce) {
          snapshotFailOnce = false;
          throw new Error('conflict while applying snapshot');
        }
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/xdt/snapshots/s1') {
        snapshotCleared = true;
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: false,
    });
    expect(storeDelMock).toHaveBeenCalledWith('s1', undefined, expect.any(Function));
    expect(storeSetMock).not.toHaveBeenCalled();

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });
    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        sessionId: 's1',
        path: wtPath,
        branch: 'xdt/wt1',
        multibox: true,
        multiboxEnv: { UNITY_PROJECT_PATH: '/wt/Client' },
      }),
      expect.any(Function),
    );
  });

  it('restore: recreates a deleted local branch from origin before worktree add', async () => {
    let localBranchCreated = false;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        if (!localBranchCreated) throw new Error('unknown revision');
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === 'xdt/wt1') {
        localBranchCreated = true;
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });

    const calls = gitExecMock.mock.calls.map(argsOf);
    const createBranchIndex = calls.findIndex((args) => args[0] === 'branch');
    const addWorktreeIndex = calls.findIndex((args) => args[0] === '-c' && args[3] === 'add');
    expect(calls[createBranchIndex]).toEqual(['branch', 'xdt/wt1', 'refs/remotes/origin/xdt/wt1']);
    expect(createBranchIndex).toBeLessThan(addWorktreeIndex);
  });

  it('does not classify a healthy directory as gone after a transient DB failure', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    dbWorktreePath = null;
    dbFailure = true;
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
    dbFailure = false;
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('ready');
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'restored, registered, directory present', raw: { version: 1, phase: 'restored' }, status: 'present', readiness: 'ready' },
    { name: 'removing, registered, directory present', raw: { version: 1, phase: 'removing' }, status: 'gone', readiness: 'retry' },
    { name: 'truncated JSON, registered, directory present', raw: '{"version":1,"pha', status: 'gone', readiness: 'retry' },
    { name: 'pending with legacy snapshot ref', raw: { version: 1, phase: 'pending' }, status: 'present', readiness: 'retry', legacySnapshot: 'ref' },
    { name: 'pending with legacy auto-stash', raw: { version: 1, phase: 'pending' }, status: 'present', readiness: 'retry', legacySnapshot: 'stash' },
    { name: 'pending with snapshot ref probe failure', raw: { version: 1, phase: 'pending' }, status: 'present', readiness: 'retry', legacySnapshot: 'ref', failedProbe: 'ref' },
    { name: 'pending with auto-stash probe failure', raw: { version: 1, phase: 'pending' }, status: 'present', readiness: 'retry', legacySnapshot: 'stash', failedProbe: 'stash' },
    { name: 'pending with consumed ref probe failure', raw: { version: 1, phase: 'pending' }, status: 'present', readiness: 'retry', legacySnapshot: 'ref', failedProbe: 'consumed' },
  ])('unreadable recycle record ($name) never throws or rewrites the journal', async ({ raw, status, readiness, legacySnapshot, failedProbe }) => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    storeGetMock.mockReturnValue({ sessionId: 's1', name: 'wt1', path: wtPath, baseRepo, branch: 'cindy/wt1', createdAt: '2026-12-01T00:00:00.000Z' });
    let gitUnavailable = Boolean(failedProbe);
    if (legacySnapshot) {
      gitExecMock.mockImplementation(async (args: string[]) => {
        if (args[0] === 'rev-parse') {
          const probe = args.includes('refs/xdt/snapshots/s1') ? 'ref' : 'consumed';
          if (gitUnavailable && failedProbe === probe) throw new MockGitExecError('Git unavailable');
          if (legacySnapshot === 'ref' && probe === 'ref') return { stdout: `${SHA}\n`, stderr: '' };
          throw new MockGitExecError('', 1);
        }
        if (legacySnapshot === 'stash' && args[0] === 'stash' && args[1] === 'list') {
          if (gitUnavailable && failedProbe === 'stash') throw new MockGitExecError('Git unavailable');
          return { stdout: `${AUTO_STASH}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      });
    }
    const journal = path.join(recycleJournalRoot(), `${worktreeResourceId(await physicalWorktreeKey(wtPath))}.json`);
    const content = typeof raw === 'string' ? raw : JSON.stringify(raw);
    fsSync.mkdirSync(path.dirname(journal), { recursive: true });
    fsSync.writeFileSync(journal, content);
    try {
      await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toMatchObject({ state: status });
      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe(readiness);
      if (failedProbe) {
        const unknownStatus = await mod.getWorktreeRestoreStatus('s1');
        expect(unknownStatus).not.toHaveProperty('hasSnapshot');
        gitUnavailable = false;
        await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
      }
      if (legacySnapshot) {
        await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toMatchObject({ hasSnapshot: true });
        expect(gitExecMock.mock.calls.map(argsOf)).not.toContainEqual(['stash', 'apply', SHA]);
        expect(storeDelMock).not.toHaveBeenCalled();
      }
      expect(fsSync.readFileSync(journal, 'utf8')).toBe(content);
      expect(storeSetMock).not.toHaveBeenCalled();
      expect(gitExecMock.mock.calls.map(argsOf).filter((args) => args[0] === 'worktree')).toEqual([]);
    } finally {
      fsSync.rmSync(journal, { force: true });
    }
  });

  it('refuses an old binding when another task has registered the same worktree', async () => {
    fsSync.mkdirSync(wtPath);
    const current = { sessionId: 'new', path: wtPath, branch: 'cindy/wt1' };
    storeGetAllMock.mockReturnValue([current]);
    dbOwnerRows = [{ id: 'new', worktreePath: wtPath, status: 'active' }];
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
    await expect(mod.restoreWorktreeForSession('s1')).resolves.toMatchObject({ ok: false, reason: 'in-use' });
    expect(storeSetMock).not.toHaveBeenCalled();
    expect(storeDelMock).not.toHaveBeenCalled();
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('only reports gone after a successful branch inventory confirms missing refs', async () => {
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('gone');
    gitExecMock.mockRejectedValue(new Error('git temporarily unavailable'));
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
  });

  it('does not select fallback when ref probes failed but branch inventory still has the branch', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'for-each-ref') return { stdout: 'refs/heads/cindy/wt1\n', stderr: '' };
      throw new Error('probe unavailable');
    });
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
  });

  it('send-time restore only accepts the DB-authoritative managed path', async () => {
    const stalePath = path.join(baseRepo, '.cindy-worktrees', 'stale');

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', stalePath)).resolves.toBe(false);

    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('send-time restore rejects a historical worktree after DB working_dir moved', async () => {
    dbWorkingDir = baseRepo;

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(false);

    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('send-time check allows a non-owner session to use an existing managed worktree', async () => {
    dbWorktreePath = null;
    fsSync.mkdirSync(wtPath, { recursive: true });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  it('send-time check applies the owning session snapshot before allowing a non-owner', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    const equivalentOwnerPath = path.join(
      path.dirname(wtPath),
      'nested',
      '..',
      path.basename(wtPath),
    );
    dbBindingRows = [
      { workingDir: wtPath, worktreePath: null },
      { workingDir: wtPath, worktreePath: equivalentOwnerPath },
    ];
    dbOwnerRows = [{ id: 'owner', worktreePath: equivalentOwnerPath, status: 'active' }];
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/xdt/wt1\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/owner')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls).toContainEqual(['stash', 'apply', SHA]);
    expect(calls).toContainEqual(['update-ref', '-d', 'refs/xdt/snapshots/owner']);
    expect(storeSetMock).toHaveBeenCalledWith(
      'owner',
      expect.objectContaining({ sessionId: 'owner', path: wtPath }),
      expect.any(Function),
    );
  });

  it('send-time check does not rebuild a missing managed worktree for a non-owner', async () => {
    dbWorktreePath = null;

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(false);

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'no bound worktree_path', boundWorktreePath: () => null },
    {
      name: 'historical worktree_path in another repo',
      boundWorktreePath: () => path.join(tmpRoot, 'other-repo', '.cindy-worktrees', 'witty-jepsen'),
    },
  ])('reports gone for a missing unowned managed worktree ($name) when baseRepo exists', async ({ boundWorktreePath }) => {
    dbWorktreePath = boundWorktreePath();

    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('gone');

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  it('keeps retry for an unowned managed path when baseRepo is absent, only a subdirectory is missing, or the path is a file', async () => {
    dbWorktreePath = null;

    fsSync.writeFileSync(wtPath, 'not-a-directory');
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
    fsSync.rmSync(wtPath, { force: true });

    fsSync.mkdirSync(wtPath, { recursive: true });
    const missingSubdir = path.join(wtPath, 'packages', 'missing');
    dbWorkingDir = missingSubdir;
    await expect(mod.getManagedWorktreeReadinessForSession('s1', missingSubdir)).resolves.toBe('retry');
    dbWorkingDir = wtPath;
    fsSync.rmSync(wtPath, { recursive: true, force: true });

    fsSync.rmSync(baseRepo, { recursive: true, force: true });
    await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
  });

  it('keeps retry for an unowned managed path while recycle is transitioning or unreadable, and reports gone once removed', async () => {
    dbWorktreePath = null;
    const id = worktreeResourceId(await physicalWorktreeKey(wtPath));
    const journal = path.join(recycleJournalRoot(), `${id}.json`);
    fsSync.mkdirSync(path.dirname(journal), { recursive: true });
    const makeRecord = (phase: 'removing' | 'restoring' | 'removed') => JSON.stringify({
      version: 1,
      id,
      generation: 'gen-1',
      meta: {
        sessionId: 'deleted-owner',
        name: 'wt1',
        path: wtPath,
        baseRepo,
        branch: 'cindy/wt1',
        createdAt: '2026-12-15T00:00:00.000Z',
      },
      requestedAt: '2026-12-15T00:00:00.000Z',
      phase,
      attempts: 0,
      nextAttemptAt: 0,
    });

    try {
      for (const content of [makeRecord('removing'), makeRecord('restoring'), '{"version":1,"phase":']) {
        fsSync.writeFileSync(journal, content);
        await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
      }

      fsSync.mkdirSync(wtPath, { recursive: true });
      fsSync.writeFileSync(journal, makeRecord('removing'));
      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
      fsSync.rmSync(wtPath, { recursive: true, force: true });

      fsSync.writeFileSync(journal, makeRecord('removed'));
      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('gone');
    } finally {
      fsSync.rmSync(journal, { force: true });
    }
  });

  it('send-time check ignores deleted historical owners for a reused managed path', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    dbWorktreePath = null;
    const deletedMeta = { sessionId: 'deleted-owner', path: wtPath };
    storeGetMock.mockImplementation((sessionId: string) =>
      sessionId === 'deleted-owner' ? deletedMeta : null,
    );
    storeGetAllMock.mockReturnValue([deletedMeta]);
    dbOwnerRows = [{ id: 'deleted-owner', worktreePath: wtPath, status: 'deleted' }];
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/deleted-owner')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  it('send-time check applies a pending snapshot even when the existing worktree is registered', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    storeGetMock.mockReturnValue({ sessionId: 's1', path: wtPath });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/xdt/wt1\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls).toContainEqual(['stash', 'apply', SHA]);
    expect(calls).toContainEqual(['update-ref', '-d', 'refs/xdt/snapshots/s1']);
  });

  it('send-time check waits for an external snapshot mutation before probing readiness', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    storeGetMock.mockReturnValue({ sessionId: 's1', path: wtPath });
    let releaseMutation!: () => void;
    const mutation = withWorktreeRestoreMutation(
      's1',
      () =>
        new Promise<void>((resolve) => {
          releaseMutation = resolve;
        }),
    );

    const readiness = mod.restoreMissingManagedWorktreeForSession('s1', wtPath);
    let settled = false;
    void readiness.finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(gitExecMock).not.toHaveBeenCalled();

    releaseMutation();
    await expect(Promise.all([mutation, readiness])).resolves.toEqual([undefined, true]);
  });

  it('send-time check re-probes snapshots after a later restore mutation', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    storeGetMock.mockReturnValue({ sessionId: 's1', path: wtPath });
    let fallbackStashPresent = false;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/xdt/wt1\n', stderr: '' };
      }
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: fallbackStashPresent ? `${AUTO_STASH}\n` : '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);

    await withWorktreeRestoreMutation('s1', async () => {
      fallbackStashPresent = true;
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);
    expect(gitExecMock.mock.calls.map(argsOf)).toContainEqual(['stash', 'apply', SHA]);
  });

  it('send-time check only probes snapshot state once for a registered ready worktree', async () => {
    fsSync.mkdirSync(wtPath, { recursive: true });
    storeGetMock.mockReturnValue({ sessionId: 's1', path: wtPath });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);
    const callsAfterFirstSend = gitExecMock.mock.calls.length;
    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);

    expect(gitExecMock.mock.calls).toHaveLength(callsAfterFirstSend);
  });

  it('send-time restore rebuilds the exact missing worktree from origin', async () => {
    let localBranchCreated = false;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        if (!localBranchCreated) throw new Error('unknown revision');
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'branch') localBranchCreated = true;
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        fsSync.mkdirSync(wtPath, { recursive: true });
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(true);

    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sessionId: 's1', path: wtPath, branch: 'xdt/wt1' }),
      expect.any(Function),
    );
  });

  it('send-time restore rebuilds the managed root for a subdirectory working_dir', async () => {
    const childPath = path.join(wtPath, 'packages', 'app');
    dbWorkingDir = childPath;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        fsSync.mkdirSync(childPath, { recursive: true });
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', childPath)).resolves.toBe(true);

    expect(gitExecMock.mock.calls.map(argsOf)).toContainEqual([
      '-c',
      'core.longpaths=true',
      'worktree',
      'add',
      wtPath,
      'xdt/wt1',
    ]);
  });

  it('send-time restore rejects a restored child cwd that is a file', async () => {
    const childPath = path.join(wtPath, 'packages', 'app');
    dbWorkingDir = childPath;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        fsSync.mkdirSync(path.dirname(childPath), { recursive: true });
        fsSync.writeFileSync(childPath, 'not a directory');
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', childPath)).resolves.toBe(false);
  });

  it('concurrent restore requests share one worktree mutation', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const first = mod.restoreWorktreeForSession('s1');
    const second = mod.restoreWorktreeForSession('s1');

    expect(second).toBe(first);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, snapshotApplied: true },
      { ok: true, snapshotApplied: true },
    ]);

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.filter((args) => args[0] === '-c' && args[3] === 'add')).toHaveLength(1);
    expect(storeSetMock).toHaveBeenCalledTimes(1);
  });

  function pauseCardSnapshot() {
    const preview = path.join(wtPath, 'preview.txt');
    let releaseApply!: () => void;
    let signalApplyStarted!: () => void;
    const applyStarted = new Promise<void>((resolve) => {
      signalApplyStarted = resolve;
    });
    const applyRelease = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/cindy/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        fsSync.mkdirSync(wtPath, { recursive: true });
      }
      if (args[0] === 'stash' && args[1] === 'apply') {
        signalApplyStarted();
        await applyRelease;
        fsSync.writeFileSync(preview, 'restored');
      }
      return { stdout: '', stderr: '' };
    });

    const readPreview = () => fsSync.existsSync(preview) ? fsSync.readFileSync(preview, 'utf8') : 'missing';
    return { preview, readPreview, applyStarted, releaseApply };
  }

  it('waits for the snapshot when another card sees the newly created worktree', async () => {
    const { readPreview, applyStarted, releaseApply } = pauseCardSnapshot();
    const first = await mod.prepareMissingWorkspaceRestore('s1');
    expect(first).not.toBeNull();
    const restoring = first!();
    await applyStarted;
    const second = await mod.prepareMissingWorkspaceRestore('s1');
    const delivered = Promise.resolve(second?.()).then(readPreview);
    releaseApply();
    await expect(restoring).resolves.toBe(true);
    await expect(delivered).resolves.toBe('restored');
    await expect(mod.prepareMissingWorkspaceRestore('s1')).resolves.toBeNull();
    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.filter(args => args[0] === 'stash' && args[1] === 'apply')).toHaveLength(1);
  });

  const loadCardActions = createGhostProductionCallbacks<{
    click(event: object, callId: string, actionId: string): Promise<{ ok: boolean }>;
  }>({
    functions: ['getGhostCardActionDispatcher'],
    callbacks: { click: ['ipcMain.handle', 'ghosts:card:action'] },
    initialize: 'let cardActionDispatcherSingleton = null;',
  });

  function previewCards(runtime: GhostRuntime, play: (callId: string) => void) {
    const plugin: InstalledGhost = {
      manifest: { schemaVersion: 3, id: 'preview', name: 'Preview', version: '1.0.0', kind: 'chip', entry: 'main.js', card: {} },
      dir: path.join(tmpRoot, 'preview'), enabled: true, approval: { state: 'approved', revision: 'original' },
    };
    const send = vi.fn((id: string, event: { name: string; callId: string; actionId: string }) => {
      if (id === 'preview' && event.name === 'card-action' && event.actionId === 'play') play(event.callId);
      return true;
    });
    const pending = new CardActionPendingTracker({
      now: () => Date.now(), newClickId: () => randomUUID().replaceAll('-', ''),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      onChange: () => {},
    });
    const restores: Promise<boolean>[] = [];
    const { click } = loadCardActions({
      GhostCardActionDispatcher, assertTrustedAppRendererEvent: vi.fn(),
      ghostOwnerScope: { capture: () => 'owner', isCurrent: () => true, isStable: () => true },
      getGhostCardService: () => ({ callInfoOf: () => null, reopenForAction: vi.fn() }),
      getGhostCard: async () => ({ ghostId: 'preview', sessionId: 's1',
        html: '<button data-ghost-action="play" data-ghost-restore-workspace="">Play</button>' }),
      findGhostForPhysicalStoragePart: () => plugin,
      getGhostRuntime: () => runtime, sendToGhostLogic: send,
      getCardActionPendingTracker: () => pending,
      prepareMissingWorkspaceRestore: async (id: string) => {
        const restore = await mod.prepareMissingWorkspaceRestore(id);
        return restore && (() => {
          const result = restore();
          restores.push(result);
          return result;
        });
      },
      t: () => 'Restoring…', getGhostAgentSlot: () => ({ issueUserActionToken: () => null }),
      getGhostSessionActivityTracker: () => ({ begin: vi.fn() }), recordAcceptedPluginUsage: vi.fn(),
      prepareMailAttachmentUpload: vi.fn(), isPluginModelRouteAvailableNow: vi.fn(),
    });
    return { plugin, pending, send, restores, clickPlay: (callId: string) => click({}, callId, 'play') };
  }

  it.each(['running', 'stopped'])('opens both restored previews once when the plugin is %s', async state => {
    const { preview, readPreview, applyStarted, releaseApply } = pauseCardSnapshot();
    const loaded = Promise.withResolvers<void>();
    const opened: string[] = [];
    let onPlay: ((callId: string) => void) | undefined;
    const runtime = new GhostRuntime({
      adapter: { create: () => ({
        async load() {
          await loaded.promise;
          onPlay = callId => opened.push(`${callId}:${readPreview()}`);
        },
        destroy() { onPlay = undefined; },
        onGone() {}, crashForTest() {},
      }) },
    });
    const { plugin, pending, send, restores, clickPlay } = previewCards(runtime, callId => onPlay?.(callId));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      if (state === 'running') {
        loaded.resolve();
        expect(await runtime.spawn(plugin)).toMatchObject({ ok: true, state: 'running' });
      }
      expect(await clickPlay('first')).toEqual({ ok: true });
      await applyStarted;
      fsSync.writeFileSync(preview, 'committed');
      expect(await clickPlay('second')).toEqual({ ok: true });
      expect(pending.view('first')?.label).toBe('Restoring…');
      expect(pending.view('second')?.label).toBe('Restoring…');
      expect(await clickPlay('first')).toEqual({ ok: false });
      expect(send).not.toHaveBeenCalled();

      releaseApply();
      expect(await Promise.all(restores)).not.toContain(false);
      if (state === 'stopped') {
        await vi.advanceTimersByTimeAsync(0);
        expect.soft(send).not.toHaveBeenCalled();
        loaded.resolve();
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(opened.sort()).toEqual(['first:restored', 'second:restored']);
    } finally {
      releaseApply();
      loaded.resolve();
      await Promise.allSettled(restores);
      pending.clear();
      runtime.destroyAll();
      vi.useRealTimers();
    }
  });

  it('delivers a restored card click after a sandbox load slower than the tool startup timeout', async () => {
    const { readPreview, applyStarted, releaseApply } = pauseCardSnapshot();
    const loaded = Promise.withResolvers<void>();
    const opened: string[] = [];
    let onPlay: ((callId: string) => void) | undefined;
    const runtime = new GhostRuntime({
      adapter: { create: () => ({
        async load() {
          await loaded.promise;
          onPlay = callId => opened.push(`${callId}:${readPreview()}`);
        },
        destroy() { onPlay = undefined; },
        onGone() {}, crashForTest() {},
      }) },
    });
    const { pending, send, restores, clickPlay } = previewCards(runtime, callId => onPlay?.(callId));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await clickPlay('first')).toEqual({ ok: true });
      await applyStarted;
      releaseApply();
      expect(await Promise.all(restores)).not.toContain(false);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(pending.view('first')).toMatchObject({ phase: 'pending', label: 'Restoring…' });
      expect(send).not.toHaveBeenCalled();
      loaded.resolve();
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(opened).toEqual(['first:restored']);
    } finally {
      releaseApply();
      loaded.resolve();
      await Promise.allSettled(restores);
      pending.clear();
      runtime.destroyAll();
      vi.useRealTimers();
    }
  });

  it('concurrent send-time restores wait for snapshot apply before allowing either send', async () => {
    let releaseApply!: () => void;
    let signalApplyStarted!: () => void;
    const applyStarted = new Promise<void>((resolve) => {
      signalApplyStarted = resolve;
    });
    const applyRelease = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        fsSync.mkdirSync(wtPath, { recursive: true });
      }
      if (args[0] === 'stash' && args[1] === 'apply') {
        signalApplyStarted();
        await applyRelease;
        throw new Error('conflict');
      }
      return { stdout: '', stderr: '' };
    });

    const first = mod.restoreMissingManagedWorktreeForSession('s1', wtPath);
    await applyStarted;
    const second = mod.restoreMissingManagedWorktreeForSession('s1', wtPath);
    let secondSettled = false;
    void second.finally(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    releaseApply();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.filter((args) => args[0] === '-c' && args[3] === 'add')).toHaveLength(1);
    expect(calls.filter((args) => args[0] === 'stash' && args[1] === 'apply')).toHaveLength(1);
  });

  it('send-time restore remains blocked and retries a pending snapshot after apply conflict', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/xdt/wt1\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        fsSync.mkdirSync(wtPath, { recursive: true });
      }
      if (args[0] === 'stash' && args[1] === 'apply') throw new Error('conflict');
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(false);
    await expect(mod.restoreMissingManagedWorktreeForSession('s1', wtPath)).resolves.toBe(false);

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.filter((args) => args[0] === '-c' && args[3] === 'add')).toHaveLength(1);
    expect(calls.filter((args) => args[0] === 'stash' && args[1] === 'apply')).toHaveLength(2);
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  it('restore: falls back to the session auto-stash when snapshot ref is missing', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        throw new Error('unknown revision');
      }
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${AUTO_STASH}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const status = await mod.getWorktreeRestoreStatus('s1');
    expect(status).toEqual({
      state: 'restorable',
      worktreePath: wtPath,
      hasSnapshot: true,
      autoRestoreFailed: false,
    });

    const result = await mod.restoreWorktreeForSession('s1');
    expect(result).toEqual({ ok: true, snapshotApplied: true });

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.some((a) => a[0] === 'stash' && a[1] === 'apply' && a[2] === SHA)).toBe(true);
    expect(calls.some((a) => a[0] === 'update-ref' && a[1] === '-d')).toBe(false);
    expect(storeSetMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sessionId: 's1', path: wtPath, branch: 'xdt/wt1' }),
      expect.any(Function),
    );
  });

  it('restore: include copy failure does not block worktree recovery', async () => {
    applyIncludeMock.mockRejectedValueOnce(new Error('env copy failed'));
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await mod.restoreWorktreeForSession('s1');

    expect(result).toEqual({ ok: true, snapshotApplied: true });
    expect(applyIncludeMock).toHaveBeenCalledWith(baseRepo, wtPath, {
      overwriteExisting: false,
    });
    expect(storeSetMock).toHaveBeenCalled();
  });

  it('restore: agent config copy failure does not block worktree recovery', async () => {
    copyClaudeSiviDirsMock.mockRejectedValueOnce(new Error('config copy failed'));
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await mod.restoreWorktreeForSession('s1');

    expect(result).toEqual({ ok: true, snapshotApplied: true });
    expect(copyClaudeSiviDirsMock).toHaveBeenCalledWith(baseRepo, wtPath, {
      overwriteExisting: false,
    });
    expect(storeSetMock).toHaveBeenCalled();
  });

  it('restore: snapshot apply failure stays unregistered so cleanup cannot overwrite it', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      if (args[0] === 'stash' && args[1] === 'apply') throw new Error('conflict');
      return { stdout: '', stderr: '' };
    });

    const result = await mod.restoreWorktreeForSession('s1');
    expect(result).toEqual({ ok: true, snapshotApplied: false });
    expect(storeDelMock).toHaveBeenCalledWith('s1', undefined, expect.any(Function));
    expect(storeSetMock).not.toHaveBeenCalled();
    expect(copyClaudeSiviDirsMock).not.toHaveBeenCalled();
    expect(applyIncludeMock).not.toHaveBeenCalled();
  });

  it('restore: retries worktree add after enabling Windows long paths', async () => {
    let addAttempts = 0;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        addAttempts += 1;
        if (addAttempts === 1) throw new MockGitExecError('Filename too long');
      }
      return { stdout: '', stderr: '' };
    });

    await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({
      ok: true,
      snapshotApplied: true,
    });

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls.filter((args) => args[0] === '-c' && args[3] === 'add')).toHaveLength(2);
    expect(calls).toContainEqual(['config', '--global', 'core.longpaths', 'true']);
  });

  it('restore: worktree add failure → ok=false, no store write', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('refs/xdt/snapshots/s1')) {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
        throw new Error('branch checked out elsewhere');
      }
      return { stdout: '', stderr: '' };
    });

    const result = await mod.restoreWorktreeForSession('s1');
    expect(result).toMatchObject({
      ok: false,
      reason: 'git-error',
      detail: expect.stringContaining('branch checked out elsewhere'),
    });
    expect(storeSetMock).not.toHaveBeenCalled();
  });

  it('restore: non-restorable state returns stable reason instead of user-facing text', async () => {
    dbWorktreePath = null;

    const result = await mod.restoreWorktreeForSession('s1');

    expect(result).toEqual({ ok: false, reason: 'no-worktree' });
  });

  describe('send-time fresh start and failure reporting', () => {
    const freshResult = { refreshed: true, baseRef: 'refs/remotes/origin/main', baseLabel: 'origin/main', head: 'a'.repeat(40), previousHead: 'b'.repeat(40) };

    function rebuildable(options: { addFails?: () => boolean; afterAdd?: () => Promise<void> } = {}) {
      let registered: { branch: string } | null = null;
      storeSetMock.mockImplementation(async (_id: string, meta: { branch: string }) => { registered = meta; });
      storeGetMock.mockImplementation((id: string) => (id === 's1' ? registered : null));
      gitExecMock.mockImplementation(async (args: string[]) => {
        if (args[0] === 'rev-parse' && args.includes('refs/heads/xdt/wt1')) return { stdout: 'deadbeef\n', stderr: '' };
        if (args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add') {
          if (options.addFails?.()) throw new Error('branch checked out elsewhere');
          fsSync.mkdirSync(wtPath, { recursive: true });
          await options.afterAdd?.();
        }
        return { stdout: '', stderr: '' };
      });
    }

    it('moves a merged branch to the latest base after a send-time rebuild and tells the next message once', async () => {
      rebuildable();
      refreshMergedTaskBranchMock.mockImplementation(async ({ readWorkingDirectories }) => {
        expect(await readWorkingDirectories()).toEqual([wtPath]);
        return freshResult;
      });
      const listener = vi.fn();
      mod.setWorktreeFreshStartListener(listener);

      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('ready');
      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('ready');

      expect(refreshMergedTaskBranchMock).toHaveBeenCalledOnce();
      expect(refreshMergedTaskBranchMock).toHaveBeenCalledWith({
        baseRepo, worktreePath: wtPath, branch: 'xdt/wt1', readWorkingDirectories: expect.any(Function),
        canMoveBranch: expect.any(Function),
      });
      expect(storeSetMock).toHaveBeenLastCalledWith(
        's1',
        expect.objectContaining({ branch: 'xdt/wt1', sourceBranch: 'refs/remotes/origin/main' }),
        undefined,
        { syncDb: false },
      );
      expect(listener).toHaveBeenCalledOnce();
      expect(listener).toHaveBeenCalledWith('s1', wtPath, {
        worktreePath: wtPath, branch: 'xdt/wt1', baseLabel: 'origin/main', head: freshResult.head, previousHead: freshResult.previousHead,
      });
    });

    it.each([true, false])('guards a borrower joining an owner restore and sends notes only if the branch moved (base preserves cwd: %s)', async (preserved) => {
      rebuildable();
      const borrowerCwd = path.join(wtPath, 'packages', 'app');
      dbOwnerRows = [{ id: 's1', worktreePath: wtPath, status: 'active' }];
      const refreshStarted = Promise.withResolvers<void>();
      const continueRefresh = Promise.withResolvers<void>();
      const ownerLookup = Promise.withResolvers<void>();
      storeGetAllMock.mockImplementation(() => {
        ownerLookup.resolve();
        return [];
      });
      refreshMergedTaskBranchMock.mockImplementation(async ({ readWorkingDirectories }) => {
        fsSync.mkdirSync(borrowerCwd, { recursive: true });
        refreshStarted.resolve();
        await continueRefresh.promise;
        expect(await readWorkingDirectories()).toEqual([wtPath, borrowerCwd]);
        return preserved ? freshResult : { refreshed: false, reason: 'working-directory-not-in-base' };
      });
      const listener = vi.fn();
      mod.setWorktreeFreshStartListener(listener);

      const owner = mod.getManagedWorktreeReadinessForSession('s1', wtPath);
      await refreshStarted.promise;
      dbWorktreeUsers.push({ id: 'borrower', workingDir: borrowerCwd });
      dbBindingRows = [{ workingDir: borrowerCwd, worktreePath: null }];
      const borrower = mod.getManagedWorktreeReadinessForSession('borrower', borrowerCwd);
      await ownerLookup.promise;
      continueRefresh.resolve();
      await expect(Promise.all([owner, borrower])).resolves.toEqual(['ready', 'ready']);

      expect(refreshMergedTaskBranchMock).toHaveBeenCalledOnce();
      expect(listener.mock.calls.map(([sessionId, workingDir]) => [sessionId, workingDir])).toEqual(preserved ? [
        ['s1', wtPath], ['borrower', borrowerCwd],
      ] : []);
    });

    it('never moves the branch for an explicit restore or an existing directory', async () => {
      rebuildable();
      refreshMergedTaskBranchMock.mockResolvedValue({ refreshed: true, baseRef: 'refs/remotes/origin/main', baseLabel: 'origin/main', head: 'a'.repeat(40), previousHead: 'b'.repeat(40) });

      await expect(mod.restoreWorktreeForSession('s1')).resolves.toEqual({ ok: true, snapshotApplied: true });
      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('ready');

      expect(refreshMergedTaskBranchMock).not.toHaveBeenCalled();
    });

    it('lets a manual restore veto a send-time refresh after its checks have started', async () => {
      rebuildable();
      const checksStarted = Promise.withResolvers<void>();
      const finishChecks = Promise.withResolvers<void>();
      const moveBranch = vi.fn(() => freshResult);
      refreshMergedTaskBranchMock.mockImplementation(async ({ readWorkingDirectories, canMoveBranch }) => {
        await readWorkingDirectories();
        checksStarted.resolve();
        await finishChecks.promise;
        return canMoveBranch?.() === false ? { refreshed: false, reason: 'manual-restore' } : moveBranch();
      });
      const listener = vi.fn();
      mod.setWorktreeFreshStartListener(listener);

      const sending = mod.getManagedWorktreeReadinessForSession('s1', wtPath);
      await checksStarted.promise;
      const manual = mod.restoreWorktreeForSession('s1');
      finishChecks.resolve();

      await expect(Promise.all([sending, manual])).resolves.toEqual(['ready', { ok: true, snapshotApplied: true }]);
      expect(moveBranch).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      expect(storeSetMock).toHaveBeenCalledOnce();
    });

    it('does not upgrade a manual restore when a send joins before the rebuild finishes', async () => {
      const added = Promise.withResolvers<void>();
      const finishAdd = Promise.withResolvers<void>();
      rebuildable({ afterAdd: async () => { added.resolve(); await finishAdd.promise; } });
      refreshMergedTaskBranchMock.mockResolvedValue(freshResult);

      const manual = mod.restoreWorktreeForSession('s1');
      await added.promise;
      const automatic = mod.restoreWorktreeForSession('s1', { startFreshWhenMerged: true });
      finishAdd.resolve();

      expect(automatic).toBe(manual);
      await expect(manual).resolves.toEqual({ ok: true, snapshotApplied: true });
      expect(refreshMergedTaskBranchMock).not.toHaveBeenCalled();
    });

    it('reports a failed send-time rebuild in the status until a restore succeeds', async () => {
      let failAdd = true;
      rebuildable({ addFails: () => failAdd });
      await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toMatchObject({ state: 'restorable', autoRestoreFailed: false });

      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('retry');
      await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toMatchObject({ state: 'restorable', autoRestoreFailed: true });

      failAdd = false;
      await expect(mod.restoreWorktreeForSession('s1')).resolves.toMatchObject({ ok: true });
      fsSync.rmSync(wtPath, { recursive: true, force: true });
      await expect(mod.getWorktreeRestoreStatus('s1')).resolves.toMatchObject({ state: 'restorable', autoRestoreFailed: false });
    });

    it('bounds attached-worktree journal lookup on a stalled mount and reuses the probe key across retries', async () => {
      dbWorkingDir = baseRepo;
      dbWorktreePath = wtPath;
      const stalled = Promise.withResolvers<string>();
      const fsPromises = await import('node:fs/promises');
      let realpathCalls = 0;
      const realpathSpy = vi.spyOn(fsPromises.default, 'realpath').mockImplementation((() => {
        realpathCalls += 1;
        return stalled.promise;
      }) as never);
      vi.useFakeTimers();
      try {
        const first = mod.ensureAttachedWorktreeReadyForSession('s1', baseRepo);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(first).resolves.toEqual({ status: 'retry', worktreePath: path.resolve(wtPath) });
        expect(realpathCalls).toBe(1);

        await expect(mod.ensureAttachedWorktreeReadyForSession('s1', baseRepo)).resolves.toEqual({
          status: 'retry',
          worktreePath: path.resolve(wtPath),
        });
        expect(realpathCalls).toBe(1);

        await expect(
          runBoundedWorkdirOperation(baseRepo, 'healthy-desktop-probe-after-retry', 5_000, async () => 'ok'),
        ).resolves.toBe('ok');
      } finally {
        stalled.resolve(path.resolve(wtPath));
        await Promise.resolve();
        vi.useRealTimers();
        realpathSpy.mockRestore();
      }
    });

    it('bounds delegated send-ready stat probe with stable keys on a stalled mount', async () => {
      rebuildable();
      await expect(mod.getManagedWorktreeReadinessForSession('s1', wtPath)).resolves.toBe('ready');

      const resourceId = worktreeResourceId(await physicalWorktreeKey(wtPath));
      const journal = path.join(recycleJournalRoot(), `${resourceId}.json`);
      fsSync.mkdirSync(path.dirname(journal), { recursive: true });
      fsSync.writeFileSync(
        journal,
        JSON.stringify({
          version: 1,
          id: resourceId,
          generation: 'gen-1',
          requestedAt: '2026-12-10T00:00:00.000Z',
          phase: 'removed',
          attempts: 1,
          nextAttemptAt: 0,
          losslessVerify: { preserveBranch: true },
          snapshot: {
            head: SHA,
            headRef: 'refs/heads/xdt/wt1',
            tree: SHA,
            indexTree: SHA,
            commit: SHA,
            ref: 'refs/cindy-snapshots/s1',
            indexHash: SHA,
            untracked: true,
          },
          meta: {
            sessionId: 's1',
            name: 'wt1',
            path: wtPath,
            branch: 'xdt/wt1',
            baseRepo,
            createdAt: '2026-12-10T00:00:00.000Z',
          },
        }),
      );

      dbWorkingDir = baseRepo;
      dbWorktreePath = wtPath;
      const fsPromises = await import('node:fs/promises');
      const realStat = fsPromises.default.stat.bind(fsPromises.default);
      const resolvedWt = path.resolve(wtPath);
      const stalledReadyStat = Promise.withResolvers<never>();
      const readyStatStarted = Promise.withResolvers<void>();
      let readyStatCalls = 0;
      const readyStatSpy = vi.spyOn(fsPromises.default, 'stat').mockImplementation(((target: fsSync.PathLike) => {
        if (path.resolve(String(target)) === resolvedWt) {
          readyStatCalls += 1;
          readyStatStarted.resolve();
          return stalledReadyStat.promise;
        }
        return realStat(target);
      }) as never);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const first = mod.ensureAttachedWorktreeReadyForSession('s1', baseRepo);
        await readyStatStarted.promise;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(first).resolves.toEqual({ status: 'retry', worktreePath: resolvedWt });
        expect(readyStatCalls).toBe(1);

        await expect(mod.ensureAttachedWorktreeReadyForSession('s1', baseRepo)).resolves.toEqual({
          status: 'retry',
          worktreePath: resolvedWt,
        });
        expect(readyStatCalls).toBe(1);

        await expect(
          runBoundedWorkdirOperation(baseRepo, 'healthy-desktop-probe-after-ready-stat', 5_000, async () => 'ok'),
        ).resolves.toBe('ok');
      } finally {
        stalledReadyStat.reject(Object.assign(new Error('stalled ready stat cleanup'), { code: 'ENOENT' }));
        await stalledReadyStat.promise.catch(() => {});
        await Promise.resolve();
        vi.useRealTimers();
        readyStatSpy.mockRestore();
        fsSync.rmSync(journal, { force: true });
      }
    });

    it('bounds delegated post-restore stat probe with stable keys on a stalled mount', async () => {
      dbWorkingDir = baseRepo;
      dbWorktreePath = wtPath;
      const added = Promise.withResolvers<void>();
      const finishAdd = Promise.withResolvers<void>();
      rebuildable({
        afterAdd: async () => {
          added.resolve();
          await finishAdd.promise;
        },
      });
      const inFlight = mod.restoreWorktreeForSession('s1');
      await added.promise;

      const fsPromises = await import('node:fs/promises');
      const realStat = fsPromises.default.stat.bind(fsPromises.default);
      const resolvedWt = path.resolve(wtPath);
      const stalledPostRestoreStat = Promise.withResolvers<never>();
      const postRestoreStatStarted = Promise.withResolvers<void>();
      let stallPostRestoreStat = false;
      let postRestoreStatCalls = 0;
      const postRestoreStatSpy = vi.spyOn(fsPromises.default, 'stat').mockImplementation(((target: fsSync.PathLike) => {
        if (stallPostRestoreStat && path.resolve(String(target)) === resolvedWt) {
          postRestoreStatCalls += 1;
          postRestoreStatStarted.resolve();
          return stalledPostRestoreStat.promise;
        }
        return realStat(target);
      }) as never);

      try {
        const armStall = inFlight.then((result) => {
          expect(result).toEqual({ ok: true, snapshotApplied: true });
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
          stallPostRestoreStat = true;
        });
        const pendingAttach = mod.ensureAttachedWorktreeReadyForSession('s1', baseRepo);
        await Promise.resolve();
        await Promise.resolve();
        finishAdd.resolve();
        await armStall;
        await postRestoreStatStarted.promise;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(pendingAttach).resolves.toEqual({ status: 'retry', worktreePath: resolvedWt });
        expect(postRestoreStatCalls).toBe(1);

        await expect(
          runBoundedWorkdirOperation(baseRepo, 'healthy-desktop-probe-after-post-restore-stat', 5_000, async () => 'ok'),
        ).resolves.toBe('ok');
      } finally {
        stalledPostRestoreStat.reject(Object.assign(new Error('stalled post-restore stat cleanup'), { code: 'ENOENT' }));
        await stalledPostRestoreStat.promise.catch(() => {});
        await Promise.resolve();
        vi.useRealTimers();
        postRestoreStatSpy.mockRestore();
      }
    });
  });
});
