import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { createHandoffProvisioningService } from '../handoffProvisioning';
import { isWorktreeCreationQueueBusy, resetWorktreeConcurrencyForTest } from '../worktreeConcurrency';
import { configureWorktreeManagerPorts } from '../WorktreeManagerPorts';
import * as worktreeManager from '../WorktreeManager';
import { acquireWorktreeRuntimeLease, releaseWorktreeRuntimeLease } from '../runtimeLeases';
import * as worktreeStore from '../worktreeStore';
import { getUserDataDir } from '../../userDataPath';
import { prepareHandoffWorktree } from '../../maker-ipc/handoffWorktree';

let root = '';
let repoDir = '';
let aliasDir = '';
let userDataDir = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

beforeAll(async () => {
  configureWorktreeManagerPorts({
    withPrecreatedSessionOperationLock: (_sessionId, task) => task(),
    assertPrecreatedSessionNotCancelled: () => {},
    sealPrecreatedSessionCancellation: () => {},
    recycleManagedWorktree: async (_meta, opts) => {
      await opts.onRemoved?.();
      return { removed: true };
    },
  });
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-prov-git-'));
  repoDir = path.join(root, 'repo');
  aliasDir = path.join(root, 'repo-symlink');
  userDataDir = path.join(root, 'user-data');
  await fs.mkdir(repoDir, { recursive: true });
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.writeFile(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');

  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'Cindy Test');
  git(repoDir, 'config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n');
  git(repoDir, 'add', '.');
  git(repoDir, '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');
  await fs.symlink(repoDir, aliasDir, 'dir');
});

afterAll(async () => {
  resetWorktreeConcurrencyForTest();
  vi.unstubAllEnvs();
  if (root) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe('handoffProvisioning real-git integration', () => {
  it('provisions two concurrent tasks via canonical repo and symlink alias onto distinct real worktrees', async () => {
    const ownerToken = {};
    const dbBindings = new Map<string, string>();
    const queuedWorkingDirs = new Map<string, string>();
    const locks = new Map<string, boolean>();

    const service = createHandoffProvisioningService({
      getUserDataDir: () => userDataDir,
      getOwnerScopeKey: () => 'owner-git-int',
      captureOwnerToken: () => ownerToken,
      isOwnerTokenCurrent: (token) => token === ownerToken,
      fastWaitMs: 3_000,
      readSessionLifecycle: async () => ({ state: 'active', boundWorktreePath: null }),
      getRegisteredWorktree: (sessionId) => worktreeManager.getForSession(sessionId),
      bindWorktreeToSession: async (sessionId, meta) => {
        expect(meta.backgroundCheckoutPending).not.toBe(true);
        expect(await fs.readFile(path.join(meta.path, 'README.md'), 'utf8')).toBe('hello\n');
        dbBindings.set(sessionId, meta.path);
      },
      updateQueuedWorkingDir: (sessionId, worktreePath) => {
        queuedWorkingDirs.set(sessionId, worktreePath);
      },
      setProvisioningLock: (sessionId, locked) => {
        locks.set(sessionId, locked);
      },
      isQueueBusy: (baseRepo) => isWorktreeCreationQueueBusy(baseRepo, false),
      createWorktree: ({ sessionId, workingDir, signal, onStageChange, onNameSelected }) =>
        prepareHandoffWorktree(
          {
            getForSession: worktreeManager.getForSession,
            listAll: worktreeManager.listAll,
            detectCwd: worktreeManager.detectCwd,
            suggestName: worktreeManager.suggestName,
            listBranches: worktreeManager.listBranches,
            resolveCommit: worktreeManager.revParseCommit,
            createWorktree: worktreeManager.createWorktreeForHandoff,
            createId: () => sessionId,
            resolveFreshSource: async (_base, fallback) => ({ sourceBranch: fallback, fetched: false }),
          },
          undefined,
          workingDir,
          { signal, onStageChange, onNameSelected },
        ),
      discardOrphanWorktree: async (sessionId) => {
        await worktreeManager.removeWorktreeForSession(sessionId);
      },
    });

    const [first, second] = await Promise.all([
      service.beginProvisioning({
        sessionId: 'git-prov-1',
        baseRepo: repoDir,
        workingDir: repoDir,
      }),
      service.beginProvisioning({
        sessionId: 'git-prov-2',
        baseRepo: aliasDir,
        workingDir: aliasDir,
      }),
    ]);

    expect(first, JSON.stringify(first)).not.toMatchObject({ state: 'failed' });
    expect(second, JSON.stringify(second)).not.toMatchObject({ state: 'failed' });
    await service.whenIdle();

    const path1 = dbBindings.get('git-prov-1');
    const path2 = dbBindings.get('git-prov-2');
    expect(path1).toBeTruthy();
    expect(path2).toBeTruthy();
    expect(path1).not.toBe(path2);
    expect(queuedWorkingDirs.get('git-prov-1')).toBe(path1);
    expect(queuedWorkingDirs.get('git-prov-2')).toBe(path2);
    expect(locks.get('git-prov-1')).toBe(false);
    expect(locks.get('git-prov-2')).toBe(false);
    expect(service.listSnapshots()).toEqual([]);

    expect(await fs.readFile(path.join(path1!, 'README.md'), 'utf8')).toBe('hello\n');
    expect(await fs.readFile(path.join(path2!, 'README.md'), 'utf8')).toBe('hello\n');
    const branch1 = git(path1!, 'rev-parse', '--abbrev-ref', 'HEAD');
    const branch2 = git(path2!, 'rev-parse', '--abbrev-ref', 'HEAD');
    expect(branch1).not.toBe('main');
    expect(branch2).not.toBe('main');
    expect(branch1).not.toBe(branch2);

    await worktreeManager.removeWorktreeForSession('git-prov-1');
    await worktreeManager.removeWorktreeForSession('git-prov-2');
  });

  it.each([
    'intact', 'edited', 'missing', 'not checked out', 'not checked out but edited', 'not checked out but in use',
  ].map((state, index) => [state, `retry-${index}`]))('creates another worktree on retry only when the registered one cannot be used (%s)', async (state, id) => {
    const created = await worktreeManager.createWorktreeForHandoff({ sessionId: id, baseRepo: repoDir, name: id, sourceBranch: 'main' });
    if (!created.ok) throw new Error(JSON.stringify(created));
    const old = created.meta.path;
    await fs.mkdir(path.join(getUserDataDir(), '.dev-instances'), { recursive: true });
    if (state === 'missing') await fs.rm(old, { recursive: true });
    if (state.startsWith('not checked out')) {
      await fs.rm(path.join(old, 'README.md'));
      await worktreeStore.set(id, { ...worktreeManager.getForSession(id)!, backgroundCheckoutPending: true });
    }
    if (state.endsWith('edited')) await fs.writeFile(path.join(old, 'mine.txt'), 'keep me');
    const lease = state === 'not checked out but in use' ? await acquireWorktreeRuntimeLease('someone', old) : null;
    const bound: string[] = [];
    const discard = vi.fn(async () => {});
    const token = {};
    const service = createHandoffProvisioningService({
      requiresAdmissionLease: false, getUserDataDir: () => userDataDir, getOwnerScopeKey: () => 'owner-git-int',
      captureOwnerToken: () => token, isOwnerTokenCurrent: value => value === token,
      readSessionLifecycle: async () => ({ state: 'active', boundWorktreePath: null, localProjectDir: repoDir }),
      getRegisteredWorktree: worktreeManager.getForSession,
      canReplaceRegisteredWorktree: worktreeManager.canReplaceRegisteredWorktree,
      bindWorktreeToSession: async (_id, meta) => { bound.push(meta.path); },
      setProvisioningLock: () => {}, isQueueBusy: async () => false, discardOrphanWorktree: discard,
      createWorktree: ({ sessionId, workingDir, sourceRef, signal, onStageChange, onNameSelected }) => prepareHandoffWorktree({
        getForSession: worktreeManager.getForSession, listAll: worktreeManager.listAll, detectCwd: worktreeManager.detectCwd,
        suggestName: worktreeManager.suggestName, listBranches: worktreeManager.listBranches,
        resolveCommit: worktreeManager.revParseCommit, createWorktree: worktreeManager.createWorktreeForHandoff,
        createId: () => sessionId, resolveFreshSource: async (_base, fallback) => ({ sourceBranch: fallback, fetched: false }),
      }, undefined, workingDir, { sourceRef, signal, onStageChange, onNameSelected }),
    });
    try {
      expect(await service.recordFailure({ sessionId: id, baseRepo: aliasDir, sourceBranch: 'HEAD', error: 'failed' })).toMatchObject({ ok: true });
      const result = await service.retryProvisioning(id);
      await service.whenIdle(id);
      expect(discard).not.toHaveBeenCalled();
      if (state === 'intact' || state === 'edited') {
        expect(result).toEqual({ ok: true });
        expect(bound).toEqual([old]);
      } else if (state === 'missing' || state === 'not checked out') {
        expect(service.getSnapshot(id)).toBeNull();
        expect(bound).toHaveLength(1);
        expect(bound[0]).not.toBe(old);
        expect(await fs.readFile(path.join(bound[0]!, 'README.md'), 'utf8')).toBe('hello\n');
      } else {
        expect(result).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
        expect(bound).toEqual([]);
        expect(worktreeManager.getForSession(id)?.path).toBe(old);
        expect(await service.dismissFailure(id)).toEqual({ ok: true });
      }
      if (state !== 'missing') expect((await fs.stat(old)).isDirectory()).toBe(true);
      if (state.endsWith('edited')) expect(await fs.readFile(path.join(old, 'mine.txt'), 'utf8')).toBe('keep me');
    } finally {
      service.cancelProvisioning(id);
      if (lease) await releaseWorktreeRuntimeLease(lease);
    }
  });
});
