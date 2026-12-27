import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createHandoffProvisioningService,
  INTERRUPTED_PROVISIONING_MESSAGE,
  WORKTREE_PROVISIONING_LOCK_ID,
  type HandoffProvisioningPorts,
} from '../handoffProvisioning.js';
import { StartupQueuedInputResumeRunner } from '../../maker-ipc/startupQueuedInputResume.js';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.js';
import {
  dismissWorktreeProvisioning,
  recordWorktreeProvisioningFailure,
  retryWorktreeProvisioning,
} from '../worktreeMaintenanceInputCore.js';
import type { WorktreeMeta } from '../types.js';
import type { WorktreeProvisioningSnapshot } from '../../../shared/worktreeProvisioning.js';
import { prepareHandoffWorktree, type PrepareHandoffWorktreeResult } from '../../maker-ipc/handoffWorktree.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMeta(
  sessionId: string,
  worktreePath = `/repo/.cindy-worktrees/${sessionId}`,
  multiboxWarnings?: string[],
): WorktreeMeta {
  return {
    sessionId,
    name: `wt-${sessionId}`,
    path: worktreePath,
    baseRepo: '/repo',
    branch: `cindy/wt-${sessionId}`,
    sourceBranch: 'origin/main',
    createdAt: '2026-11-28T00:00:00.000Z',
    ...(multiboxWarnings ? { multiboxWarnings } : {}),
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createHarness(overrides: Partial<HandoffProvisioningPorts> = {}) {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-prov-'));
  tempDirs.push(userDataDir);

  let ownerScope = 'owner-a';
  let ownerToken: object | null = { id: ownerScope };
  const locks = new Map<string, boolean>();
  const boundWorktrees = new Map<string, WorktreeMeta>();
  const queuedWorkdirs = new Map<string, string>();
  const discarded: Array<{ sessionId: string; path: string }> = [];
  const changes: Array<{ sessionId: string; snapshot: WorktreeProvisioningSnapshot | null }> = [];
  const lifecycles = new Map<string, {
    state: 'active' | 'terminal' | 'missing';
    worktreePath?: string;
    workingDir?: string;
  }>();

  const ports: HandoffProvisioningPorts = {
    getUserDataDir: () => userDataDir,
    getOwnerScopeKey: () => ownerScope,
    captureOwnerToken: () => ownerToken,
    isOwnerTokenCurrent: (token) => token !== null && token === ownerToken,
    readSessionLifecycle: async (sessionId) => {
      const lifecycle = lifecycles.get(sessionId);
      if (!lifecycle) return { state: 'active' };
      return {
        state: lifecycle.state,
        boundWorktreePath: lifecycle.worktreePath && lifecycle.workingDir === lifecycle.worktreePath
          ? lifecycle.worktreePath : null,
      };
    },
    bindWorktreeToSession: async (sessionId, meta) => {
      boundWorktrees.set(sessionId, meta);
      lifecycles.set(sessionId, { state: 'active', worktreePath: meta.path, workingDir: meta.path });
    },
    updateQueuedWorkingDir: (sessionId, worktreePath) => {
      queuedWorkdirs.set(sessionId, worktreePath);
    },
    setProvisioningLock: (sessionId, locked) => {
      locks.set(sessionId, locked);
    },
    createWorktree: async ({ sessionId }) => ({ ok: true, sessionId, meta: makeMeta(sessionId) }),
    discardOrphanWorktree: async (sessionId, worktreePath) => {
      discarded.push({ sessionId, path: worktreePath });
    },
    isQueueBusy: async () => false,
    onChanged: (sessionId, snapshot) => {
      changes.push({ sessionId, snapshot });
    },
    fastWaitMs: 3_000,
    now: () => 1_700_000_000_000,
    ...overrides,
  };

  const service = createHandoffProvisioningService(ports);
  return {
    userDataDir,
    service,
    ports,
    locks,
    boundWorktrees,
    queuedWorkdirs,
    discarded,
    changes,
    lifecycles,
    switchOwner(nextScope: string) {
      ownerScope = nextScope;
      ownerToken = { id: nextScope };
      service.onOwnerChanged();
    },
  };
}

describe('handoffProvisioning', () => {
  it('completes fast-path success within threshold without emitting provisioning UI flicker', async () => {
    const h = await createHarness();
    const outcome = await h.service.beginProvisioning({
      sessionId: 's-fast',
      baseRepo: '/repo',
      workingDir: '/repo',
    });

    expect(outcome.state).toBe('ready');
    if (outcome.state !== 'ready') throw new Error('expected ready');
    expect(outcome.meta.path).toBe('/repo/.cindy-worktrees/s-fast');
    expect(h.boundWorktrees.get('s-fast')?.path).toBe('/repo/.cindy-worktrees/s-fast');
    expect(h.locks.get('s-fast')).toBe(false);
    expect(h.service.isBlocked('s-fast')).toBe(false);
    expect(h.changes).toEqual([]);
  });

  it('clears lock and state cleanly on fast-path failure so caller can roll back session row', async () => {
    const h = await createHarness({
      createWorktree: async () => ({ ok: false, message: 'branch conflict' }),
    });

    const outcome = await h.service.beginProvisioning({
      sessionId: 's-fast-fail',
      baseRepo: '/repo',
      workingDir: '/repo',
    });

    expect(outcome).toEqual({ state: 'failed', message: 'branch conflict' });
    expect(h.locks.get('s-fast-fail')).toBe(false);
    expect(h.service.isBlocked('s-fast-fail')).toBe(false);
    expect(h.service.listSnapshots()).toEqual([]);
  });

  it('hands off to background after fastWaitMs, keeps lock until bound, then updates DB/queue and unlocks', async () => {
    vi.useFakeTimers();
    const createGate = deferred<PrepareHandoffWorktreeResult>();
    const onWorktreeBound = vi.fn();

    const h = await createHarness({
      createWorktree: async ({ onNameSelected, onStageChange }) => {
        onNameSelected('eager-turing');
        onStageChange('creating');
        return createGate.promise;
      },
      onWorktreeBound,
    });

    const beginPromise = h.service.beginProvisioning({
      sessionId: 's-slow',
      baseRepo: '/repo',
      workingDir: '/repo',
    });
    await vi.advanceTimersByTimeAsync(3_000);
    const outcome = await beginPromise;

    expect(outcome.state).toBe('provisioning');
    expect(h.locks.get('s-slow')).toBe(true);
    expect(h.service.isBlocked('s-slow')).toBe(true);
    expect(h.service.getSnapshot('s-slow')).toMatchObject({
      sessionId: 's-slow',
      status: 'provisioning',
      name: 'eager-turing',
    });
    expect(h.service.listRunningAndProvisioningSessionIds(['another-task'])).toEqual(new Set(['another-task', 's-slow']));
    expect(h.service.listRunningAndProvisioningSessionIds(['s-slow', 'another-task'])).toEqual(new Set(['s-slow', 'another-task']));

    const meta = makeMeta('s-slow', '/repo/.cindy-worktrees/eager-turing', [
      'Unity Client/Library/ was skipped because the Unity versions differ',
    ]);
    createGate.resolve({ ok: true, sessionId: 's-slow', meta });
    await h.service.whenIdle('s-slow');

    expect(h.boundWorktrees.get('s-slow')).toEqual(meta);
    expect(h.queuedWorkdirs.get('s-slow')).toBe('/repo/.cindy-worktrees/eager-turing');
    expect(onWorktreeBound).toHaveBeenCalledWith('s-slow', meta);
    expect(h.locks.get('s-slow')).toBe(false);
    expect(h.service.isBlocked('s-slow')).toBe(false);
    expect(h.service.getSnapshot('s-slow')).toBeNull();
    expect(h.service.listRunningAndProvisioningSessionIds(['another-task'])).toEqual(new Set(['another-task']));
    expect(h.changes.at(-1)).toEqual({ sessionId: 's-slow', snapshot: null });
  });

  it('yields immediately into provisioning when queue is already busy', async () => {
    const createGate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => createGate.promise,
    });

    const outcome = await h.service.beginProvisioning({
      sessionId: 's-busy',
      baseRepo: '/repo',
      workingDir: '/repo',
    });

    expect(outcome.state).toBe('provisioning');
    if (outcome.state !== 'provisioning') throw new Error('expected provisioning');
    expect(outcome.snapshot.stage).toBe('queued');
    expect(h.locks.get('s-busy')).toBe(true);

    createGate.resolve({ ok: true, sessionId: 's-busy', meta: makeMeta('s-busy') });
    await h.service.whenIdle('s-busy');
    expect(h.locks.get('s-busy')).toBe(false);
  });

  it('keeps lock held on async failure, redacts secrets, and binds & unlocks on explicit retry', async () => {
    const firstGate = deferred<PrepareHandoffWorktreeResult>();
    const secondGate = deferred<PrepareHandoffWorktreeResult>();
    let callCount = 0;

    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => {
        callCount += 1;
        return callCount === 1 ? firstGate.promise : secondGate.promise;
      },
    });

    const outcome = await h.service.beginProvisioning({
      sessionId: 's-fail',
      baseRepo: '/repo',
      workingDir: '/repo',
    });
    expect(outcome.state).toBe('provisioning');

    firstGate.resolve({
      ok: false,
      message: 'git multibox add failed: fatal token: SYNTHETIC_TEST_MARKER in /Users/example/secret/repo',
    });
    await h.service.whenIdle('s-fail');

    expect(h.locks.get('s-fail')).toBe(true);
    expect(h.service.isBlocked('s-fail')).toBe(true);
    const failedSnap = h.service.getSnapshot('s-fail');
    expect(failedSnap?.status).toBe('failed');
    expect(failedSnap?.error).toContain('[REDACTED]');
    expect(failedSnap?.error).not.toContain('SYNTHETIC_TEST_MARKER');
    expect(failedSnap?.error).not.toContain('/Users/example');

    const retried = await h.service.retryProvisioning('s-fail');
    expect(retried.ok).toBe(true);
    expect(h.service.getSnapshot('s-fail')?.status).toBe('provisioning');
    expect(h.locks.get('s-fail')).toBe(true);

    secondGate.resolve({ ok: true, sessionId: 's-fail', meta: makeMeta('s-fail') });
    await h.service.whenIdle('s-fail');

    expect(h.locks.get('s-fail')).toBe(false);
    expect(h.service.isBlocked('s-fail')).toBe(false);
    expect(h.boundWorktrees.get('s-fail')?.path).toBe('/repo/.cindy-worktrees/s-fail');
  });

  it.each([false, true])('reports the settled admitted retry result (created: %s)', async (created) => {
    const firstCreation = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: vi.fn()
        .mockReturnValueOnce(firstCreation.promise)
        .mockResolvedValueOnce(created
          ? { ok: true, sessionId: 'admitted-retry', meta: makeMeta('admitted-retry') }
          : { ok: false, message: 'retry creation failed' }),
    });
    await h.service.beginProvisioning({ sessionId: 'admitted-retry', baseRepo: '/repo', workingDir: '/repo' });
    firstCreation.resolve({ ok: false, message: 'initial creation failed' });
    await h.service.whenIdle('admitted-retry');

    const result = await h.service.retryProvisioning('admitted-retry', () => {});
    expect(result).toEqual(created ? { ok: true } : { ok: false, errorCode: 'INTERNAL', message: 'retry creation failed' });
    expect(h.boundWorktrees.has('admitted-retry')).toBe(created);
    expect(h.service.getSnapshot('admitted-retry')?.status).toBe(created ? undefined : 'failed');
  });

  it('hands off admitted retry immediately when waitForCompletion is false while guarding pre-launch and background bind', async () => {
    const firstCreation = deferred<PrepareHandoffWorktreeResult>();
    const secondCreation = deferred<PrepareHandoffWorktreeResult>();
    const thirdCreation = deferred<PrepareHandoffWorktreeResult>();
    const assertCurrent = vi.fn();
    let bindAdmission: (() => void) | undefined;
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: vi.fn()
        .mockReturnValueOnce(firstCreation.promise)
        .mockReturnValueOnce(secondCreation.promise)
        .mockReturnValueOnce(thirdCreation.promise),
      bindWorktreeToSession: async (sessionId, meta, admission) => {
        bindAdmission = admission;
        admission?.();
        h.boundWorktrees.set(sessionId, meta);
      },
    });
    await h.service.beginProvisioning({ sessionId: 'admitted-async', baseRepo: '/repo', workingDir: '/repo' });
    firstCreation.resolve({ ok: false, message: 'initial creation failed' });
    await h.service.whenIdle('admitted-async');

    const result = await h.service.retryProvisioning('admitted-async', assertCurrent, {
      waitForCompletion: false,
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.snapshot?.status).toBe('provisioning');
    expect(assertCurrent).toHaveBeenCalled();
    expect(h.boundWorktrees.has('admitted-async')).toBe(false);

    secondCreation.resolve({ ok: true, sessionId: 'admitted-async', meta: makeMeta('admitted-async') });
    await h.service.whenIdle('admitted-async');
    expect(bindAdmission).toBe(assertCurrent);
    expect(h.boundWorktrees.get('admitted-async')?.path).toBe('/repo/.cindy-worktrees/admitted-async');
    expect(h.locks.get('admitted-async')).toBe(false);

    let allowed = true;
    const revocableAssert = vi.fn(() => {
      if (!allowed) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP');
    });
    const fourthCreation = deferred<PrepareHandoffWorktreeResult>();
    const h2 = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: vi.fn()
        .mockReturnValueOnce(thirdCreation.promise)
        .mockReturnValueOnce(fourthCreation.promise),
      bindWorktreeToSession: async (sessionId, meta, admission) => {
        admission?.();
        h2.boundWorktrees.set(sessionId, meta);
      },
    });
    await h2.service.beginProvisioning({ sessionId: 'admitted-held', baseRepo: '/repo', workingDir: '/repo' });
    thirdCreation.resolve({ ok: false, message: 'initial creation failed' });
    await h2.service.whenIdle('admitted-held');

    const heldRetry = await h2.service.retryProvisioning('admitted-held', revocableAssert, {
      waitForCompletion: false,
    });
    expect(heldRetry.ok).toBe(true);
    const heldJournal = path.join(h2.userDataDir, 'worktree-provisioning.json');
    const heldJournalBeforeRevoke = await fs.readFile(heldJournal, 'utf8');
    allowed = false;
    fourthCreation.resolve({ ok: true, sessionId: 'admitted-held', meta: makeMeta('admitted-held') });
    await h2.service.whenIdle('admitted-held');
    expect(h2.boundWorktrees.has('admitted-held')).toBe(false);
    expect(h2.service.getSnapshot('admitted-held')?.status).toBe('failed');
    expect(h2.locks.get('admitted-held')).toBe(true);
    expect(await fs.readFile(heldJournal, 'utf8')).toBe(heldJournalBeforeRevoke);

    let owner = 'owner-a';
    let ownerTokenA = { owner: 'owner-a' };
    let ownerTokenB = { owner: 'owner-b' };
    const creationA = deferred<PrepareHandoffWorktreeResult>();
    const creationB = deferred<PrepareHandoffWorktreeResult>();
    const h3 = await createHarness({
      getOwnerScopeKey: () => owner,
      captureOwnerToken: () => (owner === 'owner-a' ? ownerTokenA : ownerTokenB),
      isOwnerTokenCurrent: (token) => token === (owner === 'owner-a' ? ownerTokenA : ownerTokenB),
      isQueueBusy: async () => true,
      createWorktree: vi.fn()
        .mockReturnValueOnce(creationA.promise)
        .mockReturnValueOnce(creationB.promise),
    });
    const assertOwnerA = () => {
      if (owner !== 'owner-a') throw new Error('Account changed');
    };
    await h3.service.beginProvisioning({
      sessionId: 'sess-owner-a',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
      assertCurrent: assertOwnerA,
    });
    owner = 'owner-b';
    h3.service.onOwnerChanged();
    await h3.service.beginProvisioning({
      sessionId: 'sess-owner-b',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
    });
    creationA.resolve({ ok: true, sessionId: 'sess-owner-a', meta: makeMeta('sess-owner-a') });
    await Promise.resolve();
    await Promise.resolve();
    expect(h3.service.getSnapshot('sess-owner-b')?.status).toBe('provisioning');
    creationB.resolve({ ok: true, sessionId: 'sess-owner-b', meta: makeMeta('sess-owner-b') });
    await h3.service.whenIdle('sess-owner-b');
    expect(h3.boundWorktrees.get('sess-owner-b')?.path).toBe('/repo/.cindy-worktrees/sess-owner-b');
    expect(h3.boundWorktrees.has('sess-owner-a')).toBe(false);

    const createSpy = vi.fn(async () => ({ ok: true as const, sessionId: 'abort-before-lock', meta: makeMeta('abort-before-lock') }));
    const h4 = await createHarness({
      isQueueBusy: async () => false,
      createWorktree: createSpy,
    });
    const aborted = await h4.service.beginProvisioning({
      sessionId: 'abort-before-lock',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
      shouldAbortBeforeLock: () => true,
    });
    expect(aborted.state).toBe('failed');
    expect(createSpy).not.toHaveBeenCalled();
    expect(h4.locks.get('abort-before-lock')).toBeUndefined();
    expect(h4.service.getSnapshot('abort-before-lock')).toBeNull();

    const pendingFirst = deferred<PrepareHandoffWorktreeResult>();
    const pendingRetryCreate = vi.fn(async () => ({
      ok: true as const,
      sessionId: 'pending-receipt',
      meta: makeMeta('pending-receipt'),
    }));
    const h5 = await createHarness({
      isQueueBusy: async () => true,
      getRegisteredWorktree: () => ({
        ...makeMeta('pending-receipt'),
        backgroundCheckoutPending: true,
      }),
      createWorktree: vi.fn()
        .mockReturnValueOnce(pendingFirst.promise)
        .mockImplementationOnce(pendingRetryCreate),
    });
    await h5.service.beginProvisioning({ sessionId: 'pending-receipt', baseRepo: '/repo', workingDir: '/repo' });
    pendingFirst.resolve({ ok: false, message: 'initial checkout interrupted' });
    await h5.service.whenIdle('pending-receipt');
    const pendingRetry = await h5.service.retryProvisioning('pending-receipt', () => {}, {
      waitForCompletion: false,
    });
    expect(pendingRetry.ok).toBe(false);
    expect(!pendingRetry.ok && pendingRetry.errorCode).toBe('PRECONDITION_FAILED');
    expect(pendingRetryCreate).not.toHaveBeenCalled();
    expect(h5.boundWorktrees.has('pending-receipt')).toBe(false);
    expect(h5.service.getSnapshot('pending-receipt')?.status).toBe('failed');

    const reconcileCreate = vi.fn(async () => ({
      ok: true as const,
      sessionId: 'reconcile-existing',
      meta: makeMeta('reconcile-existing'),
    }));
    const existingMeta = makeMeta('reconcile-existing');
    let lockedDuringBind: boolean | undefined;
    const h6 = await createHarness({
      isQueueBusy: async () => false,
      getRegisteredWorktree: () => existingMeta,
      createWorktree: reconcileCreate,
      bindWorktreeToSession: async (sessionId, meta, admission) => {
        admission?.();
        lockedDuringBind = h6.locks.get(sessionId);
        h6.boundWorktrees.set(sessionId, meta);
      },
    });
    const reconciled = await h6.service.beginProvisioning({
      sessionId: 'reconcile-existing',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
      reconcileExistingRegistration: true,
    });
    expect(reconciled).toEqual({ state: 'ready', meta: existingMeta });
    expect(lockedDuringBind).toBe(true);
    expect(h6.locks.get('reconcile-existing')).toBe(false);
    expect(reconcileCreate).not.toHaveBeenCalled();
    expect(h6.boundWorktrees.get('reconcile-existing')).toEqual(existingMeta);
  });

  it.each(['unbound', 'already bound', 'archived'] as const)('settles a revoked retry through the next admitted retry for its owner only (%s)', async binding => {
    const id = 'interrupted';
    const ordinary = 'ordinary';
    const queue = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(), isTurnRunning: () => false,
      hasPendingInteraction: () => false, getAgentKind: () => null, getSdkSessionId: vi.fn(),
      createUserMessage: vi.fn(), touchUserSend: vi.fn(), emitProjection: vi.fn(),
    });
    const locked = () => queue.getProjection(id).queueInteractionLocks.includes(WORKTREE_PROVISIONING_LOCK_ID);
    let owner = 'A';
    const tokens = { A: {}, B: {} };
    const token = () => owner === 'A' ? tokens.A : tokens.B;
    const started = deferred<void>();
    const finish = deferred<PrepareHandoffWorktreeResult>();
    const create = vi.fn<HandoffProvisioningPorts['createWorktree']>()
      .mockResolvedValueOnce({ ok: false, message: 'initial failure' })
      .mockImplementationOnce(() => { started.resolve(); return finish.promise; })
      .mockResolvedValueOnce({ ok: true, sessionId: id, meta: makeMeta(id) });
    const h = await createHarness({
      getOwnerScopeKey: () => owner, captureOwnerToken: token, isOwnerTokenCurrent: value => value === token(),
      isQueueBusy: async () => true, createWorktree: create,
      setProvisioningLock: (sid, value) => { queue.setInteractionLock(sid, WORKTREE_PROVISIONING_LOCK_ID, value, { preserveOnStop: true }); },
    });
    const journal = path.join(h.userDataDir, 'worktree-provisioning.json');
    await fs.writeFile(journal, JSON.stringify({ version: 1, entries: [{
      sessionId: ordinary, baseRepo: '/repo', workingDir: '/repo', status: 'provisioning', stage: 'creating',
      startedAt: 1_700_000_000_000, ownerScopeKey: 'A',
    }] }));
    h.lifecycles.set(ordinary, { state: 'missing' });
    const acquire = () => acquireHostAdmission(h.userDataDir, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
    let occupancy = await acquire();
    const retry = (assertCurrent: () => void) => retryWorktreeProvisioning(id, () => h.service, assertCurrent);
    const disk = async () => {
      const { ino, mtimeNs } = await fs.stat(journal, { bigint: true });
      return { bytes: await fs.readFile(journal, 'utf8'), ino, mtimeNs };
    };
    const onDisk = async (sessionId: string) =>
      (JSON.parse(await fs.readFile(journal, 'utf8')).entries as Array<{ sessionId: string }>).find(entry => entry.sessionId === sessionId);
    try {
      await h.service.reconcileForCurrentOwner();
      await h.service.beginProvisioning({ sessionId: id, baseRepo: '/repo', workingDir: '/repo' });
      await h.service.whenIdle(id);
      const revoked = retry(occupancy.admission!.assertCurrent);
      await started.promise;
      const interrupted = await onDisk(id);
      expect(interrupted).toMatchObject({ status: 'provisioning' });
      occupancy.release();
      finish.resolve({ ok: true, sessionId: id, meta: makeMeta(id) });
      await expect(revoked).rejects.toMatchObject({ code: 'HANDOVER_UNVERIFIED' });
      h.lifecycles.delete(ordinary);
      await h.service.reconcileForCurrentOwner();
      expect(await onDisk(id)).toEqual(interrupted);
      expect(await onDisk(ordinary)).toMatchObject({ status: 'failed', interruptedOnRestart: true });
      expect(locked()).toBe(true);
      expect(h.boundWorktrees.size).toBe(0);
      h.service.cancelProvisioning(ordinary);
      const after = await disk();
      owner = 'B';
      occupancy = await acquire();
      const current = occupancy.admission!.assertCurrent;
      expect(await retry(current)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
      expect(h.service.getSnapshot(id)).toBeNull();
      expect(await disk()).toEqual(after);
      expect(locked()).toBe(true);
      owner = 'A';
      h.lifecycles.set(id, { state: 'missing' });
      expect(await retry(current)).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
      expect(await disk()).toEqual(after);
      expect(locked()).toBe(true);
      h.lifecycles.set(id, { state: 'active' });
      if (binding === 'already bound') {
        const target = makeMeta(id).path;
        h.lifecycles.set(id, { state: 'active', worktreePath: target, workingDir: target });
      }
      if (binding === 'archived') h.lifecycles.set(id, { state: 'terminal' });
      const results = await Promise.all([retry(current), retry(current)]);
      expect(results.filter(result => result.ok)).toHaveLength({ unbound: 1, 'already bound': 2, archived: 0 }[binding]);
      if (binding === 'archived') {
        expect(results).toEqual(Array(2).fill({ ok: false, errorCode: 'PRECONDITION_FAILED', message: '任务已归档或删除，无法重试创建 worktree。' }));
      }
      expect(h.service.getSnapshot(id)).toBeNull();
      expect(h.changes.filter(change => change.sessionId === id).at(-1)?.snapshot).toBeNull();
      if (binding === 'unbound') expect(h.boundWorktrees.get(id)).toEqual(makeMeta(id));
      expect(create).toHaveBeenCalledTimes(binding === 'unbound' ? 3 : 2);
      expect(locked()).toBe(false);
      await expect(fs.stat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { occupancy.release(); }
  });

  it('reports a changed owner when the account switches while an admitted retry settles a revoked record', async () => {
    const id = 'switched';
    let owner = 'A';
    const tokens = { A: {}, B: {} };
    const token = () => owner === 'A' ? tokens.A : tokens.B;
    let switchDuringLookup = false;
    const started = deferred<void>();
    const finish = deferred<PrepareHandoffWorktreeResult>();
    const create = vi.fn<HandoffProvisioningPorts['createWorktree']>()
      .mockResolvedValueOnce({ ok: false, message: 'initial failure' })
      .mockImplementationOnce(() => { started.resolve(); return finish.promise; });
    const h = await createHarness({
      getOwnerScopeKey: () => owner, captureOwnerToken: token, isOwnerTokenCurrent: value => value === token(),
      isQueueBusy: async () => true, createWorktree: create,
      readSessionLifecycle: async () => {
        if (switchDuringLookup) {
          switchDuringLookup = false;
          owner = 'B';
        }
        return { state: 'active', boundWorktreePath: null };
      },
    });
    const journal = path.join(h.userDataDir, 'worktree-provisioning.json');
    const acquire = () => acquireHostAdmission(h.userDataDir, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
    let occupancy = await acquire();
    try {
      await h.service.reconcileForCurrentOwner();
      await h.service.beginProvisioning({ sessionId: id, baseRepo: '/repo', workingDir: '/repo' });
      await h.service.whenIdle(id);
      const revoked = h.service.retryProvisioning(id, occupancy.admission!.assertCurrent);
      await started.promise;
      occupancy.release();
      finish.resolve({ ok: true, sessionId: id, meta: makeMeta(id) });
      await expect(revoked).rejects.toMatchObject({ code: 'HANDOVER_UNVERIFIED' });
      const before = await fs.readFile(journal, 'utf8');
      occupancy = await acquire();
      switchDuringLookup = true;
      expect(await h.service.retryProvisioning(id, occupancy.admission!.assertCurrent))
        .toEqual({ ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' });
      expect(await fs.readFile(journal, 'utf8')).toBe(before);
      expect(JSON.parse(before).entries[0]).toMatchObject({ sessionId: id, status: 'provisioning' });
      expect(h.locks.get(id)).toBe(true);
      expect(h.boundWorktrees.size).toBe(0);
      expect(create).toHaveBeenCalledTimes(2);
    } finally { occupancy.release(); }
  });

  it('allows only one retry while the first retry awaits the session lookup', async () => {
    const firstCreation = deferred<PrepareHandoffWorktreeResult>();
    const secondCreation = deferred<PrepareHandoffWorktreeResult>();
    const retryLookup = deferred<{ state: 'active'; boundWorktreePath: null }>();
    let creationCount = 0;
    let lookupCount = 0;
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => ++creationCount === 1 ? firstCreation.promise : secondCreation.promise,
      readSessionLifecycle: async () => {
        lookupCount += 1;
        return retryLookup.promise;
      },
    });
    await h.service.beginProvisioning({ sessionId: 's-retry-race', baseRepo: '/repo', workingDir: '/repo' });
    firstCreation.resolve({ ok: false, message: 'creation failed' });
    await h.service.whenIdle('s-retry-race');

    const firstRetry = h.service.retryProvisioning('s-retry-race');
    const secondRetry = await h.service.retryProvisioning('s-retry-race');
    expect(secondRetry).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(lookupCount).toBe(1);
    expect(creationCount).toBe(1);

    retryLookup.resolve({ state: 'active', boundWorktreePath: null });
    expect(await firstRetry).toMatchObject({ ok: true });
    expect(creationCount).toBe(2);
    secondCreation.resolve({ ok: true, sessionId: 's-retry-race', meta: makeMeta('s-retry-race') });
    await h.service.whenIdle('s-retry-race');
    expect(h.boundWorktrees.has('s-retry-race')).toBe(true);
    expect(h.locks.get('s-retry-race')).toBe(false);
  });

  it('aborts in-flight creation on cancel and discards orphan worktree if session became terminal', async () => {
    const signals: AbortSignal[] = [];
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: ({ signal }) => {
        signals.push(signal);
        return gate.promise;
      },
    });

    await h.service.beginProvisioning({
      sessionId: 's-cancel',
      baseRepo: '/repo',
      workingDir: '/repo',
    });
    expect(signals[0]?.aborted).toBe(false);

    h.service.cancelProvisioning('s-cancel');
    expect(signals[0]?.aborted).toBe(true);
    expect(h.locks.get('s-cancel')).toBe(false);
    expect(h.service.isBlocked('s-cancel')).toBe(false);

    gate.resolve({ ok: true, sessionId: 's-cancel', meta: makeMeta('s-cancel') });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.discarded).toEqual([
      { sessionId: 's-cancel', path: '/repo/.cindy-worktrees/s-cancel' },
    ]);
    expect(h.boundWorktrees.has('s-cancel')).toBe(false);

    const gate2 = deferred<PrepareHandoffWorktreeResult>();
    const h2 = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => gate2.promise,
    });
    await h2.service.beginProvisioning({
      sessionId: 's-archived',
      baseRepo: '/repo',
      workingDir: '/repo',
    });
    h2.lifecycles.set('s-archived', { state: 'terminal' });
    gate2.resolve({ ok: true, sessionId: 's-archived', meta: makeMeta('s-archived') });
    await h2.service.whenIdle('s-archived');

    expect(h2.discarded).toEqual([
      { sessionId: 's-archived', path: '/repo/.cindy-worktrees/s-archived' },
    ]);
    expect(h2.boundWorktrees.has('s-archived')).toBe(false);
    expect(h2.locks.get('s-archived')).toBe(false);
  });

  it('reconciles leftover provisioning entries after restart into failed+locked state and preserves foreign owners', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => gate.promise,
    });

    await h.service.beginProvisioning({
      sessionId: 's-interrupted',
      baseRepo: '/repo',
      workingDir: '/repo',
    });

    const restartedLocks = new Map<string, boolean>();
    const ownerBToken = { id: 'owner-b:new-generation' };
    const restartedOtherOwner = createHandoffProvisioningService({
      ...h.ports,
      getOwnerScopeKey: () => 'owner-b',
      captureOwnerToken: () => ownerBToken,
      isOwnerTokenCurrent: (t) => t === ownerBToken,
      setProvisioningLock: (sid, locked) => restartedLocks.set(sid, locked),
    });
    await restartedOtherOwner.reconcileForCurrentOwner();
    expect(restartedOtherOwner.listSnapshots()).toEqual([]);

    const signedOut = createHandoffProvisioningService({
      ...h.ports,
      getOwnerScopeKey: () => null,
    });
    expect(signedOut.listSnapshots()).toEqual([]);
    expect(await signedOut.beginProvisioning({
      sessionId: 's-signed-out', baseRepo: '/repo', workingDir: '/repo',
    })).toMatchObject({ state: 'failed' });

    const ownerAToken = { id: 'owner-a:new-generation' };
    const restartedSameOwner = createHandoffProvisioningService({
      ...h.ports,
      getOwnerScopeKey: () => 'owner-a',
      captureOwnerToken: () => ownerAToken,
      isOwnerTokenCurrent: (t) => t === ownerAToken,
      setProvisioningLock: (sid, locked) => restartedLocks.set(sid, locked),
    });
    await restartedSameOwner.reconcileForCurrentOwner();

    const snap = restartedSameOwner.getSnapshot('s-interrupted');
    expect(snap).toMatchObject({
      sessionId: 's-interrupted',
      status: 'failed',
      interruptedOnRestart: true,
      error: INTERRUPTED_PROVISIONING_MESSAGE,
    });
    expect(restartedLocks.get('s-interrupted')).toBe(true);
    expect(restartedSameOwner.isBlocked('s-interrupted')).toBe(true);

    h.service.cancelProvisioning('s-interrupted');
    gate.resolve({ ok: false, message: 'aborted' });
  });

  it('backfills a registered worktree when only worktreePath was saved before restart', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const meta = makeMeta('s-partial');
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => gate.promise,
      getRegisteredWorktree: () => meta,
    });
    await h.service.beginProvisioning({ sessionId: 's-partial', baseRepo: '/repo', workingDir: '/repo' });
    h.lifecycles.set('s-partial', { state: 'active', worktreePath: meta.path, workingDir: '/repo' });

    const restoredLocks = new Map<string, boolean>();
    const restored = createHandoffProvisioningService({
      ...h.ports,
      setProvisioningLock: (id, locked) => restoredLocks.set(id, locked),
    });
    await restored.reconcileForCurrentOwner();

    expect(h.boundWorktrees.get('s-partial')).toEqual(meta);
    expect(h.queuedWorkdirs.get('s-partial')).toBe(meta.path);
    expect(restoredLocks.get('s-partial')).toBe(false);
    expect(restored.isBlocked('s-partial')).toBe(false);
    h.service.cancelProvisioning('s-partial');
    gate.resolve({ ok: false, message: 'aborted' });
  });

  it('updates the restored input queue when DB binding completed just before restart', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const meta = makeMeta('s-bound');
    const h = await createHarness({ isQueueBusy: async () => true, createWorktree: () => gate.promise });
    await h.service.beginProvisioning({ sessionId: 's-bound', baseRepo: '/repo', workingDir: '/repo' });
    h.lifecycles.set('s-bound', { state: 'active', worktreePath: meta.path, workingDir: meta.path });

    const restoredLocks = new Map<string, boolean>();
    const restored = createHandoffProvisioningService({
      ...h.ports,
      setProvisioningLock: (id, locked) => restoredLocks.set(id, locked),
    });
    await restored.reconcileForCurrentOwner();

    expect(h.queuedWorkdirs.get('s-bound')).toBe(meta.path);
    expect(restoredLocks.get('s-bound')).toBe(false);
    expect(restored.isBlocked('s-bound')).toBe(false);
    h.service.cancelProvisioning('s-bound');
    gate.resolve({ ok: false, message: 'aborted' });
  });

  it('reconciles an interrupted attempt after the same owner releases a temporary hold', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    let creations = 0;
    let ownerCurrent = true;
    const h = await createHarness({
      isQueueBusy: async () => true,
      isOwnerTokenCurrent: () => ownerCurrent,
      createWorktree: () => ++creations === 1 ? gate.promise : Promise.resolve({ ok: false, message: 'retry failed' }),
    });
    await h.service.reconcileForCurrentOwner();
    await h.service.beginProvisioning({ sessionId: 's-held', baseRepo: '/repo', workingDir: '/repo' });

    h.service.onOwnerChanged();
    ownerCurrent = false;
    await h.service.reconcileForCurrentOwner();
    ownerCurrent = true;
    await h.service.reconcileForCurrentOwner();

    expect(h.service.getSnapshot('s-held')).toMatchObject({
      status: 'failed',
      interruptedOnRestart: true,
    });
    expect(h.locks.get('s-held')).toBe(true);
    expect(await h.service.retryProvisioning('s-held')).toMatchObject({ ok: true });
    await h.service.whenIdle('s-held');
    expect(creations).toBe(2);
    gate.resolve({ ok: false, message: 'aborted' });
  });

  it('does not bind a fast-path worktree after the owner yields its profile', async () => {
    const started = deferred<void>();
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      createWorktree: () => {
        started.resolve();
        return gate.promise;
      },
    });
    const beginning = h.service.beginProvisioning({ sessionId: 's-fast-held', baseRepo: '/repo', workingDir: '/repo' });
    await started.promise;
    h.service.onOwnerChanged();
    gate.resolve({ ok: true, sessionId: 's-fast-held', meta: makeMeta('s-fast-held') });

    expect((await beginning).state).toBe('provisioning');
    expect(h.boundWorktrees.has('s-fast-held')).toBe(false);
    expect(h.service.isBlocked('s-fast-held')).toBe(true);
    expect(h.locks.get('s-fast-held')).toBe(true);
  });

  it('preserves a late worktree result after the yielded owner has recovered its binding', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const meta = makeMeta('s-late');
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => gate.promise,
      getRegisteredWorktree: () => meta,
    });
    await h.service.beginProvisioning({ sessionId: 's-late', baseRepo: '/repo', workingDir: '/repo' });
    h.service.onOwnerChanged();
    await h.service.reconcileForCurrentOwner();
    expect(h.boundWorktrees.get('s-late')).toEqual(meta);

    gate.resolve({ ok: true, sessionId: 's-late', meta });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.discarded).toEqual([]);
  });

  it('does not strand a background attempt when its owner token becomes invalid', async () => {
    let ownerCurrent = true;
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      isQueueBusy: async () => true,
      isOwnerTokenCurrent: () => ownerCurrent,
      createWorktree: () => gate.promise,
    });
    await h.service.reconcileForCurrentOwner();
    await h.service.beginProvisioning({ sessionId: 's-invalid-owner', baseRepo: '/repo', workingDir: '/repo' });
    ownerCurrent = false;
    gate.resolve({ ok: false, message: 'profile held' });
    await h.service.whenIdle('s-invalid-owner');
    ownerCurrent = true;
    await h.service.reconcileForCurrentOwner();

    expect(h.service.getSnapshot('s-invalid-owner')?.status).toBe('failed');
    expect(h.locks.get('s-invalid-owner')).toBe(true);
  });

  it('keeps a retryable failed state when lifecycle lookup fails after creation', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => gate.promise,
      readSessionLifecycle: async () => { throw new Error('DB temporarily unavailable'); },
    });
    await h.service.beginProvisioning({ sessionId: 's-lookup-fail', baseRepo: '/repo', workingDir: '/repo' });
    gate.resolve({ ok: true, sessionId: 's-lookup-fail', meta: makeMeta('s-lookup-fail') });
    await h.service.whenIdle('s-lookup-fail');

    expect(h.service.getSnapshot('s-lookup-fail')).toMatchObject({
      status: 'failed',
      error: 'DB temporarily unavailable',
    });
    expect(h.locks.get('s-lookup-fail')).toBe(true);
  });

  it('binds a registered worktree on retry without creating another directory', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const meta = makeMeta('s-retry-existing');
    let creations = 0;
    let lookups = 0;
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => { creations += 1; return gate.promise; },
      getRegisteredWorktree: () => meta,
      readSessionLifecycle: async () => {
        if (++lookups === 1) throw new Error('DB temporarily unavailable');
        return { state: 'active' };
      },
    });
    await h.service.beginProvisioning({ sessionId: 's-retry-existing', baseRepo: '/repo', workingDir: '/repo' });
    gate.resolve({ ok: true, sessionId: 's-retry-existing', meta });
    await h.service.whenIdle('s-retry-existing');
    expect(h.service.getSnapshot('s-retry-existing')?.status).toBe('failed');

    expect(await h.service.retryProvisioning('s-retry-existing')).toMatchObject({ ok: true });
    expect(creations).toBe(1);
    expect(h.boundWorktrees.get('s-retry-existing')).toEqual(meta);
    expect(h.queuedWorkdirs.get('s-retry-existing')).toBe(meta.path);
    expect(h.service.isBlocked('s-retry-existing')).toBe(false);
  });

  it('allows retry after a transient lifecycle read failure during restart reconciliation', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({ isQueueBusy: async () => true, createWorktree: () => gate.promise });
    await h.service.beginProvisioning({ sessionId: 's-reconcile-read', baseRepo: '/repo', workingDir: '/repo' });

    let dbAvailable = false;
    const restoredLocks = new Map<string, boolean>();
    const restored = createHandoffProvisioningService({
      ...h.ports,
      readSessionLifecycle: async () => {
        if (!dbAvailable) throw new Error('DB temporarily unavailable');
        return { state: 'active' };
      },
      createWorktree: async () => ({ ok: false, message: 'retry failed' }),
      setProvisioningLock: (id, locked) => restoredLocks.set(id, locked),
    });
    await restored.reconcileForCurrentOwner();
    dbAvailable = true;

    expect(restoredLocks.get('s-reconcile-read')).toBe(true);
    expect(await restored.retryProvisioning('s-reconcile-read')).toMatchObject({ ok: true });
    await restored.whenIdle('s-reconcile-read');
    h.service.cancelProvisioning('s-reconcile-read');
    gate.resolve({ ok: false, message: 'aborted' });
  });

  it('reconciles and retries interrupted guarded provisioning without admission lease on desktop mode', async () => {
    let owner = 'owner-a';
    const tokens = { 'owner-a': {}, 'owner-b': {} };
    const token = () => (owner === 'owner-a' ? tokens['owner-a'] : tokens['owner-b']);
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const create = vi.fn<HandoffProvisioningPorts['createWorktree']>()
      .mockImplementationOnce(() => gate.promise)
      .mockResolvedValueOnce({ ok: true, sessionId: 's-desktop-yield', meta: makeMeta('s-desktop-yield') });
    const h = await createHarness({
      requiresAdmissionLease: false,
      getOwnerScopeKey: () => owner,
      captureOwnerToken: token,
      isOwnerTokenCurrent: (value) => value === token(),
      isQueueBusy: async () => true,
      createWorktree: create,
    });
    const assertOwnerA = () => {
      if (owner !== 'owner-a') throw new Error('OWNER_CHANGED');
    };
    const started = await h.service.beginProvisioning({
      sessionId: 's-desktop-yield',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
      assertCurrent: assertOwnerA,
    });
    expect(started.state).toBe('provisioning');

    owner = 'owner-b';
    h.service.onOwnerChanged();
    gate.resolve({ ok: false, message: 'aborted' });
    await h.service.whenIdle('s-desktop-yield');

    owner = 'owner-a';
    await h.service.reconcileForCurrentOwner();
    expect(h.service.getSnapshot('s-desktop-yield')).toMatchObject({
      status: 'failed',
      interruptedOnRestart: true,
    });
    expect(await h.service.retryProvisioning('s-desktop-yield')).toMatchObject({ ok: true });
    await h.service.whenIdle('s-desktop-yield');
    expect(h.boundWorktrees.get('s-desktop-yield')?.path).toBe(makeMeta('s-desktop-yield').path);
  });

  it('rejects mismatched baseRepo or ownerStamp and rethrows bind errors during existing registration reconcile', async () => {
    let registered: WorktreeMeta | null = {
      ...makeMeta('s-reconcile-guard'),
      baseRepo: '/other-repo',
    };
    let shouldThrowBind = false;
    const h = await createHarness({
      getOwnerScopeKey: () => 'owner-a',
      getRegisteredWorktree: () => registered,
      isQueueBusy: async () => false,
      bindWorktreeToSession: async (sessionId, meta, admission) => {
        admission?.();
        if (shouldThrowBind) throw new Error('SQLITE_BUSY');
        h.boundWorktrees.set(sessionId, meta);
      },
    });

    const wrongRepo = await h.service.beginProvisioning({
      sessionId: 's-reconcile-guard',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
      reconcileExistingRegistration: true,
    });
    expect(wrongRepo.state).toBe('failed');
    if (wrongRepo.state === 'failed') {
      expect(wrongRepo.message).toContain('不匹配');
    }

    registered = {
      ...makeMeta('s-reconcile-guard'),
      ownerStamp: { dataOwnerId: 'owner-other' },
    };
    const wrongOwner = await h.service.beginProvisioning({
      sessionId: 's-reconcile-guard',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
      reconcileExistingRegistration: true,
    });
    expect(wrongOwner.state).toBe('failed');
    if (wrongOwner.state === 'failed') {
      expect(wrongOwner.message).toContain('不属于当前账号');
    }

    registered = {
      ...makeMeta('s-reconcile-guard'),
      ownerStamp: { dataOwnerId: 'owner-a' },
    };
    shouldThrowBind = true;
    await expect(
      h.service.beginProvisioning({
        sessionId: 's-reconcile-guard',
        baseRepo: '/repo',
        workingDir: '/repo',
        fastWaitMs: 0,
        reconcileExistingRegistration: true,
      }),
    ).rejects.toThrow('SQLITE_BUSY');
    expect(h.locks.get('s-reconcile-guard')).toBe(true);
    expect(h.service.getSnapshot('s-reconcile-guard')).toMatchObject({ status: 'failed' });

    shouldThrowBind = false;
    await expect(h.service.retryProvisioning('s-reconcile-guard')).resolves.toMatchObject({ ok: true });
    expect(h.locks.get('s-reconcile-guard')).toBe(false);
    expect(h.boundWorktrees.get('s-reconcile-guard')?.path).toBe(registered.path);
  });

  it('preserves host admission fence when background guard rejects after owner token expires', async () => {
    let owner = 'owner-a';
    const tokens = { 'owner-a': {}, 'owner-b': {} };
    const token = () => (owner === 'owner-a' ? tokens['owner-a'] : tokens['owner-b']);
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const registeredMeta = makeMeta('s-host-race');
    const h = await createHarness({
      getOwnerScopeKey: () => owner,
      captureOwnerToken: token,
      isOwnerTokenCurrent: (value) => value === token(),
      getRegisteredWorktree: () => registeredMeta,
      isQueueBusy: async () => true,
      createWorktree: () => gate.promise,
    });
    const assertCurrent = () => {
      if (owner !== 'owner-a') throw new Error('HANDOVER_UNVERIFIED');
    };
    await h.service.beginProvisioning({
      sessionId: 's-host-race',
      baseRepo: '/repo',
      workingDir: '/repo',
      fastWaitMs: 0,
      assertCurrent,
    });
    owner = 'owner-b';
    gate.resolve({ ok: true, sessionId: 's-host-race', meta: registeredMeta });
    await h.service.whenIdle('s-host-race');

    owner = 'owner-a';
    await h.service.reconcileForCurrentOwner();
    expect(h.boundWorktrees.has('s-host-race')).toBe(false);

    await h.service.reconcileForCurrentOwner(assertCurrent);
    expect(h.boundWorktrees.get('s-host-race')?.path).toBe(registeredMeta.path);
  });

  it('aborts in-flight fast-wait provisioning on callerSignal abort and discards late orphan worktree', async () => {
    vi.useFakeTimers();
    const gate = deferred<PrepareHandoffWorktreeResult>();
    let worktreeSignal: AbortSignal | undefined;
    const h = await createHarness({
      createWorktree: async ({ signal }) => {
        worktreeSignal = signal;
        return gate.promise;
      },
    });

    const caller = new AbortController();
    const pending = h.service.beginProvisioning({
      sessionId: 's-abort-fast',
      baseRepo: '/repo',
      workingDir: '/repo',
      callerSignal: caller.signal,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    caller.abort();
    const outcome = await pending;
    expect(outcome).toMatchObject({ state: 'failed', cancelled: true });
    expect(worktreeSignal?.aborted).toBe(true);
    expect(h.locks.get('s-abort-fast')).toBe(false);
    expect(h.service.isBlocked('s-abort-fast')).toBe(false);

    gate.resolve({ ok: true, sessionId: 's-abort-fast', meta: makeMeta('s-abort-fast') });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.discarded).toEqual([
      { sessionId: 's-abort-fast', path: '/repo/.cindy-worktrees/s-abort-fast' },
    ]);
    expect(h.boundWorktrees.has('s-abort-fast')).toBe(false);
  });

  it('does not cancel background provisioning when callerSignal aborts after provisioning handoff', async () => {
    vi.useFakeTimers();
    const gate = deferred<PrepareHandoffWorktreeResult>();
    let worktreeSignal: AbortSignal | undefined;
    const h = await createHarness({
      createWorktree: async ({ signal }) => {
        worktreeSignal = signal;
        return gate.promise;
      },
    });

    const caller = new AbortController();
    const pending = h.service.beginProvisioning({
      sessionId: 's-bg-keep',
      baseRepo: '/repo',
      workingDir: '/repo',
      sourceRef: 'origin/main',
      callerSignal: caller.signal,
    });

    await vi.advanceTimersByTimeAsync(3_000);
    const outcome = await pending;
    expect(outcome.state).toBe('provisioning');
    expect(worktreeSignal?.aborted).toBe(false);

    caller.abort();
    expect(worktreeSignal?.aborted).toBe(false);
    expect(h.service.isBlocked('s-bg-keep')).toBe(true);

    const createdMeta = makeMeta('s-bg-keep');
    gate.resolve({ ok: true, sessionId: 's-bg-keep', meta: createdMeta });
    await h.service.whenIdle('s-bg-keep');
    expect(h.boundWorktrees.get('s-bg-keep')?.path).toBe(createdMeta.path);
    expect(h.discarded).toEqual([]);
  });

  it('supports explicit base_ref in async provisioning and rejects invalid base_ref without default fallback', async () => {
    vi.useFakeTimers();
    const resolveFreshSource = vi.fn(async () => ({ sourceBranch: 'refs/remotes/origin/main', fetched: true }));
    const resolveExplicitSource = vi.fn(async (_repo: string, ref: string) =>
      ref === 'origin/release/2.x'
        ? { sourceBranch: 'refs/remotes/origin/release/2.x', fetched: true }
        : { sourceBranch: `refs/remotes/${ref}`, fetched: false, reason: 'not-on-remote' },
    );
    const slowCreate = deferred<{ ok: true; meta: WorktreeMeta }>();

    const h = await createHarness({
      createWorktree: ({ sessionId, workingDir, dispatcherSessionId, sourceRef, signal, onStageChange, onProgress, onNameSelected }) =>
        prepareHandoffWorktree(
          {
            getForSession: () => null,
            listAll: () => [],
            detectCwd: async () => ({
              gitInstalled: true,
              isGitRepo: true,
              isInsideWorktree: false,
              repoRoot: '/repo',
              currentBranch: 'main',
            }),
            suggestName: async () => `wt-${sessionId}`,
            listBranches: async () => ({ branches: ['main'], current: 'main' }),
            resolveCommit: async (_repo, ref) => (ref === 'refs/remotes/origin/release/2.x' ? 'abc123' : null),
            createId: () => sessionId,
            resolveFreshSource,
            resolveExplicitSource,
            createWorktree: async (req) => {
              if (req.sourceBranch === 'refs/remotes/origin/release/2.x') {
                return slowCreate.promise;
              }
              return {
                ok: false,
                error: { kind: 'unknown', message: `invalid ref: ${req.sourceBranch}` },
              };
            },
          },
          dispatcherSessionId,
          workingDir,
          { sourceRef, signal, onStageChange, onProgress, onNameSelected },
        ),
    });

    const invalid = await h.service.beginProvisioning({
      sessionId: 's-bad-ref',
      baseRepo: '/repo',
      workingDir: '/repo',
      sourceRef: 'origin/does-not-exist',
    });
    expect(invalid.state).toBe('failed');
    if (invalid.state !== 'failed') throw new Error('expected failed');
    expect(invalid.message).toContain('The remote has no such branch');
    expect(resolveFreshSource).not.toHaveBeenCalled();

    const slowPending = h.service.beginProvisioning({
      sessionId: 's-slow-ref',
      baseRepo: '/repo',
      workingDir: '/repo',
      sourceRef: 'origin/release/2.x',
    });
    await vi.advanceTimersByTimeAsync(3_000);
    const slowOutcome = await slowPending;
    expect(slowOutcome.state).toBe('provisioning');
    expect(resolveFreshSource).not.toHaveBeenCalled();

    slowCreate.resolve({
      ok: true,
      meta: { ...makeMeta('s-slow-ref'), sourceBranch: 'refs/remotes/origin/release/2.x' },
    });
    await h.service.whenIdle('s-slow-ref');
    expect(h.boundWorktrees.get('s-slow-ref')?.sourceBranch).toBe('refs/remotes/origin/release/2.x');
  });
});

describe('new task whose worktree could not be created', () => {
  const failure = {
    sessionId: 'task', baseRepo: '/repo', sourceBranch: 'release', name: 'cindy/pick',
    onDemand: true, agentKind: 'codex', sparseProfile: 'client', error: 'No space left on device',
  };
  const createTask = async (overrides: Partial<HandoffProvisioningPorts> = {}) => {
    const project = { state: 'active' as const, boundWorktreePath: null, localProjectDir: '/repo/app' };
    const create = vi.fn<HandoffProvisioningPorts['createWorktree']>(async ({ sessionId }) =>
      ({ ok: true, sessionId, meta: makeMeta(sessionId) }));
    const h = await createHarness({ readSessionLifecycle: async () => project, createWorktree: create, ...overrides });
    return {
      ...h, create, journal: path.join(h.userDataDir, 'worktree-provisioning.json'),
      record: (input: Partial<typeof failure> = {}) =>
        recordWorktreeProvisioningFailure({ ...failure, ...input }, () => h.service),
      dismiss: () => dismissWorktreeProvisioning('task', () => h.service),
      retry: () => retryWorktreeProvisioning('task', () => h.service),
    };
  };

  it('keeps blocking sends in every window and after a restart', async () => {
    const h = await createTask();
    const snapshot = { sessionId: 'task', status: 'failed', name: 'cindy/pick', error: 'No space left on device' };
    expect(await h.record()).toMatchObject({ ok: true, snapshot });
    expect(h.changes).toEqual([{ sessionId: 'task', snapshot: expect.objectContaining(snapshot) }]);
    expect(h.service.isBlocked('task')).toBe(true);
    expect(h.locks.get('task')).toBe(true);

    const locks = new Map<string, boolean>();
    const restarted = createHandoffProvisioningService({ ...h.ports, setProvisioningLock: (id, locked) => { locks.set(id, locked); } });
    await restarted.reconcileForCurrentOwner();
    expect(restarted.isBlocked('task')).toBe(true);
    expect(locks.get('task')).toBe(true);
    expect(restarted.listSnapshots()).toMatchObject([snapshot]);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('retries with the choices made for the task and then lets the user send', async () => {
    const h = await createTask();
    await h.record();
    expect(await h.retry()).toMatchObject({ ok: true });
    await h.service.whenIdle('task');
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.create.mock.calls[0]![0]).toMatchObject({
      sessionId: 'task', workingDir: '/repo/app', sourceRef: 'release', onDemand: true, agentKind: 'codex', sparseProfile: 'client',
    });
    expect(h.boundWorktrees.get('task')).toEqual(makeMeta('task'));
    expect(h.service.isBlocked('task')).toBe(false);
    expect(h.locks.get('task')).toBe(false);
    expect(h.changes.at(-1)).toEqual({ sessionId: 'task', snapshot: null });
  });

  it('continues with the worktree that was already created when only the last step failed', async () => {
    const meta = { ...makeMeta('task'), baseRepo: '/real/repo' };
    const h = await createTask({ getRegisteredWorktree: () => meta, canReplaceRegisteredWorktree: async () => false });
    await h.record();
    expect(await h.retry()).toEqual({ ok: true });
    expect(h.boundWorktrees.get('task')).toEqual(meta);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.discarded).toEqual([]);
  });

  it('runs in the original project without creating, sending or deleting anything', async () => {
    const h = await createTask({ getRegisteredWorktree: () => makeMeta('task') });
    await h.record();
    expect(await Promise.all([h.dismiss(), h.dismiss()])).toEqual([{ ok: true }, { ok: true }]);
    expect(h.service.isBlocked('task')).toBe(false);
    expect(h.locks.get('task')).toBe(false);
    expect(h.changes.filter(change => change.snapshot === null)).toHaveLength(1);
    await expect(fs.stat(h.journal)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await h.retry()).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.boundWorktrees.size).toBe(0);
    expect(h.discarded).toEqual([]);
  });

  it('refuses to leave while a retry is running and keeps the worktree it creates', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const create = vi.fn(() => gate.promise);
    const h = await createTask({ createWorktree: create });
    await h.record();
    await h.retry();
    expect(await h.dismiss()).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(h.service.isBlocked('task')).toBe(true);
    expect(create.mock.calls).toHaveLength(1);
    gate.resolve({ ok: true, sessionId: 'task', meta: makeMeta('task') });
    await h.service.whenIdle('task');
    expect(h.boundWorktrees.get('task')).toEqual(makeMeta('task'));
    expect(h.discarded).toEqual([]);
  });

  it.each(['retry', 'dismiss'] as const)('settles on one outcome when two windows choose differently (%s first)', async first => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const create = vi.fn(() => gate.promise);
    const h = await createTask({ createWorktree: create });
    await h.record();
    const results = first === 'retry'
      ? await Promise.all([h.retry(), h.dismiss()])
      : (await Promise.all([h.dismiss(), h.retry()])).reverse();
    gate.resolve({ ok: true, sessionId: 'task', meta: makeMeta('task') });
    await h.service.whenIdle('task');
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(results[0]!.ok ? 1 : 0);
    expect(h.boundWorktrees.size).toBe(results[0]!.ok ? 1 : 0);
    expect(h.service.isBlocked('task')).toBe(false);
    expect(h.discarded).toEqual([]);
  });

  it('always leaves a way out when every retry fails', async () => {
    const h = await createTask({ createWorktree: async () => ({ ok: false, message: 'not a git repository' }) });
    await h.record();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await h.retry();
      await h.service.whenIdle('task');
      expect(h.service.getSnapshot('task')).toMatchObject({ status: 'failed', error: 'not a git repository' });
      expect(h.locks.get('task')).toBe(true);
    }
    expect(await h.dismiss()).toEqual({ ok: true });
    expect(h.locks.get('task')).toBe(false);
  });

  it.each([
    ['already runs in its worktree', { state: 'active', boundWorktreePath: '/wt', localProjectDir: '/wt' }],
    ['runs on another machine', { state: 'active', boundWorktreePath: null, localProjectDir: null }],
    ['is archived', { state: 'terminal' }],
    ['belongs to another account', { state: 'missing' }],
  ] as const)('does not block a task that %s', async (_label, lifecycle) => {
    const h = await createTask({ readSessionLifecycle: async () => lifecycle });
    expect(await h.record()).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(h.service.isBlocked('task')).toBe(false);
    expect(h.locks.size).toBe(0);
    await expect(fs.stat(h.journal)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not record for the next account when the user switches meanwhile', async () => {
    const lookup = deferred<{ state: 'active'; boundWorktreePath: null; localProjectDir: string }>();
    const read = vi.fn(() => lookup.promise);
    const h = await createTask({ readSessionLifecycle: read });
    const pending = h.record();
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    h.switchOwner('owner-b');
    lookup.resolve({ state: 'active', boundWorktreePath: null, localProjectDir: '/repo' });
    expect(await pending).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(h.locks.size).toBe(0);
  });

  it.each([
    { sessionId: ' ' }, { baseRepo: 'relative' }, { sourceBranch: '--force' }, { sparseProfile: '../x' },
  ])('rejects invalid input %j', async input => {
    const h = await createTask();
    await expect(h.record(input)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.locks.size).toBe(0);
  });
});

describe('retrying a task dispatched in the background', () => {
  const settle = async () => {
    for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  };

  it.each([
    ['its registered worktree when that is intact', false, false],
    ['a new worktree when the registered one is missing or incomplete', true, false],
    ['the original project when the user chooses that', true, true],
  ] as const)('runs the queued message once in %s', async (_label, replace, leave) => {
    const id = 'dispatched';
    const registered = makeMeta(id);
    const fresh = makeMeta(id, '/repo/.cindy-worktrees/fresh');
    const sendToAgent = vi.fn(async (_id: string, _message: unknown, _createOpts: unknown, options: { onVendorTurnReserved?: (turn: number) => void }) => {
      options.onVendorTurnReserved?.(1);
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    });
    const queue = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent, steerToAgent: vi.fn(), abortSession: vi.fn(), isTurnRunning: () => false,
      hasPendingInteraction: () => false, getAgentKind: () => null, getSdkSessionId: vi.fn(async () => null),
      createUserMessage: vi.fn(async () => {}), touchUserSend: vi.fn(async () => {}), emitProjection: vi.fn(),
    } as never);
    const create = vi.fn<HandoffProvisioningPorts['createWorktree']>()
      .mockResolvedValueOnce({ ok: false, message: 'first attempt failed' })
      .mockResolvedValue({ ok: true, sessionId: id, meta: fresh });
    const h = await createHarness({
      isQueueBusy: async () => true, createWorktree: create, getRegisteredWorktree: () => registered,
      canReplaceRegisteredWorktree: async () => replace,
      setProvisioningLock: (sid, locked) => queue.setInteractionLock(sid, WORKTREE_PROVISIONING_LOCK_ID, locked, { preserveOnStop: true }),
      updateQueuedWorkingDir: (sid, dir) => queue.updateQueuedWorkingDir(sid, dir),
    });
    await h.service.beginProvisioning({ sessionId: id, baseRepo: '/repo', workingDir: '/repo' });
    await h.service.whenIdle(id);
    queue.enqueue(id, {
      clientId: 'first', text: 'go', persistedContent: 'go', model: 'model', effort: 'medium', permissionMode: 'default', workingDir: '/repo',
      chatMessage: { clientId: 'first', role: 'user', content: 'go', isStreaming: false, createdAt: '2026-06-07T00:00:00.000Z' },
      createOpts: { agentKind: 'claude-code', workingDir: '/repo', model: 'model', effort: 'medium', permissionMode: 'default' },
    } as never);
    await settle();
    expect(sendToAgent).not.toHaveBeenCalled();

    expect(await (leave ? h.service.dismissFailure(id) : h.service.retryProvisioning(id))).toMatchObject({ ok: true });
    await h.service.whenIdle(id);
    const target = replace ? fresh : registered;
    await vi.waitFor(() => expect(sendToAgent).toHaveBeenCalled());
    await settle();
    expect(sendToAgent).toHaveBeenCalledOnce();
    if (leave) expect(JSON.stringify(sendToAgent.mock.calls[0])).not.toContain('.cindy-worktrees');
    else expect(JSON.stringify(sendToAgent.mock.calls[0])).toContain(target.path);
    expect(create).toHaveBeenCalledTimes(replace && !leave ? 2 : 1);
    expect(h.boundWorktrees.get(id)).toEqual(leave ? undefined : target);
    expect(h.discarded).toEqual([]);
  });

  const corruptMessage = '该任务的 worktree 创建记录已损坏，无法重试，请选择在原项目里运行。';
  const queuedItem = (workingDir = '/repo') => ({
    clientId: 'first', text: 'go', persistedContent: 'go', model: 'model', effort: 'medium', permissionMode: 'default', workingDir,
    chatMessage: { clientId: 'first', role: 'user' as const, content: 'go', isStreaming: false, createdAt: '2026-06-07T00:00:00.000Z' },
    createOpts: { agentKind: 'claude-code', workingDir, model: 'model', effort: 'medium', permissionMode: 'default' },
    hostAcceptedAtMs: Date.now(),
  });
  const makeSender = () => vi.fn(async (_id: string, _message: unknown, _createOpts: unknown, options: { onVendorTurnReserved?: (turn: number) => void }) => {
    options.onVendorTurnReserved?.(1);
    return { kind: 'session-dispatch', source: 'test', dispatched: true };
  });
  const makeQueue = (
    sendToAgent: ReturnType<typeof makeSender>,
    restarted: ReturnType<typeof createHandoffProvisioningService>,
    extra: Record<string, unknown> = {},
  ) => new AgentInputCoordinator({
    mayStartQueuedDispatch: (sid: string) => !restarted.isBlocked(sid),
    closeSessionForRebuild: async () => {},
    sendToAgent, steerToAgent: vi.fn(), abortSession: vi.fn(async () => {}), isTurnRunning: () => false,
    hasPendingInteraction: () => false, getAgentKind: () => null, getSdkSessionId: vi.fn(async () => null),
    createUserMessage: vi.fn(async () => {}), touchUserSend: vi.fn(async () => {}), emitProjection: vi.fn(),
    loadQueueSnapshot: async () => [queuedItem()],
    holdRestorePausedQueue: restarted.holdsRestoredQueue,
    ...extra,
  } as never);
  const runStartup = async (queue: AgentInputCoordinator, id: string) => new StartupQueuedInputResumeRunner({
    isCurrent: () => true, isEligible: async () => true, listCandidateSessionIds: async () => [id],
    ensureQueueRestored: sid => queue.ensureQueueRestored(sid),
    resumeSessionQueue: sid => queue.resumeRestoredQueueForStartup(sid),
    setTimer: () => null, clearTimer: () => {}, log: () => {},
  }).run();

  it.each([
    ['queue', 'dismiss'], ['queue', 'retry'], ['record', 'dismiss'], ['record', 'retry'], ['record', 'registered'], ['record', 'early retry'],
  ] as const)('waits for a click after a restart that restores the %s first, then runs once (%s)', async (first, choice) => {
    const id = 'dispatched';
    const fresh = makeMeta(id, '/repo/.cindy-worktrees/fresh');
    const live = { queue: null as AgentInputCoordinator | null };
    const create = vi.fn<HandoffProvisioningPorts['createWorktree']>()
      .mockResolvedValueOnce({ ok: false, message: 'first attempt failed' })
      .mockResolvedValue({ ok: true, sessionId: id, meta: fresh });
    const h = await createHarness({
      isQueueBusy: async () => true, createWorktree: create,
      setProvisioningLock: (sid, locked) => { live.queue?.setInteractionLock(sid, WORKTREE_PROVISIONING_LOCK_ID, locked, { preserveOnStop: true }); },
      updateQueuedWorkingDir: (sid, dir) => live.queue?.updateQueuedWorkingDir(sid, dir),
    });
    await h.service.beginProvisioning({ sessionId: id, baseRepo: '/repo', workingDir: '/repo' });
    await h.service.whenIdle(id);

    const restarted = createHandoffProvisioningService({
      ...h.ports,
      ...(choice === 'registered' ? { getRegisteredWorktree: () => fresh } : {}),
    });
    const sendToAgent = makeSender();
    const queue = live.queue = makeQueue(sendToAgent, restarted);
    if (first === 'record') await restarted.reconcileForCurrentOwner();
    if (choice === 'registered') {
      expect(restarted.isBlocked(id)).toBe(true);
      expect(h.boundWorktrees.has(id)).toBe(false);
      expect(queue.getProjection(id).queueInteractionLocks).toContain(WORKTREE_PROVISIONING_LOCK_ID);
    }
    if (choice === 'early retry') {
      expect(await restarted.retryProvisioning(id)).toMatchObject({ ok: true });
      await restarted.whenIdle(id);
      await queue.ensureQueueRestored(id);
      const queued = queue.getProjection(id).pendingQueue[0]!;
      expect(queued.workingDir).toBe(fresh.path);
      expect(queued.createOpts.workingDir).toBe(fresh.path);
    }
    await runStartup(queue, id);
    await settle();
    if (choice === 'early retry') {
      await vi.waitFor(() => expect(sendToAgent).toHaveBeenCalledOnce());
      expect(sendToAgent.mock.calls[0]![2]).toMatchObject({ workingDir: fresh.path });
      return;
    }
    expect(sendToAgent).not.toHaveBeenCalled();
    expect(await (choice === 'dismiss' ? restarted.dismissFailure(id) : restarted.retryProvisioning(id))).toMatchObject({ ok: true });
    await restarted.whenIdle(id);
    await vi.waitFor(() => expect(sendToAgent).toHaveBeenCalled());
    await settle();
    expect(sendToAgent).toHaveBeenCalledOnce();
    expect(JSON.stringify(sendToAgent.mock.calls[0]).includes(fresh.path)).toBe(choice !== 'dismiss');
  });

  it('treats a corrupt entry with a recognizable task as failed for that task only', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    const file = path.join(h.userDataDir, 'worktree-provisioning.json');
    await fs.writeFile(file, JSON.stringify({ version: 1, entries: [{ sessionId: id }] }));
    const restarted = createHandoffProvisioningService(h.ports);
    expect(restarted.holdsRestoredQueue()).toBe(false);
    expect(restarted.isBlocked(id)).toBe(true);
    expect(restarted.isBlocked('other')).toBe(false);
    await restarted.reconcileForCurrentOwner();
    expect(h.locks.get(id)).toBe(true);
    expect(restarted.getSnapshot(id)).toMatchObject({ status: 'failed', error: corruptMessage });
    expect(await restarted.retryProvisioning(id)).toEqual({ ok: false, errorCode: 'PRECONDITION_FAILED', message: corruptMessage });
    expect(h.locks.get(id)).toBe(true);
    const sendToAgent = makeSender();
    const queue = makeQueue(sendToAgent, restarted);
    await runStartup(queue, 'other');
    await vi.waitFor(() => expect(sendToAgent).toHaveBeenCalledOnce());
    expect(sendToAgent.mock.calls[0]![0]).toBe('other');
    expect(sendToAgent.mock.calls[0]![2]).toMatchObject({ workingDir: '/repo' });
    expect(await restarted.beginProvisioning({ sessionId: 'other-wt', baseRepo: '/repo', workingDir: '/repo' })).toMatchObject({ state: 'ready' });
    expect(restarted.isBlocked('other-wt')).toBe(false);
    expect(h.boundWorktrees.get('other-wt')).toBeDefined();
    expect(await restarted.dismissFailure(id)).toEqual({ ok: true });
    expect(restarted.isBlocked(id)).toBe(false);
    expect(h.locks.get(id)).toBe(false);
  });

  it.each(['truncated', 'directory'] as const)('holds the restored queue after a %s record file until continue, then runs once in the original project', async kind => {
    const id = 'dispatched';
    const h = await createHarness();
    const file = path.join(h.userDataDir, 'worktree-provisioning.json');
    const original = '{"entries":[';
    if (kind === 'truncated') await fs.writeFile(file, original);
    else await fs.mkdir(file);
    const restarted = createHandoffProvisioningService(h.ports);
    expect(restarted.holdsRestoredQueue()).toBe(true);
    expect(restarted.isBlocked(id)).toBe(false);
    expect(restarted.isBlocked('other')).toBe(false);
    const sendToAgent = makeSender();
    const queue = makeQueue(sendToAgent, restarted);
    await runStartup(queue, id);
    await settle();
    expect(sendToAgent).not.toHaveBeenCalled();
    expect(queue.getProjection(id).pendingQueue).toHaveLength(1);
    queue.resume(id);
    await vi.waitFor(() => expect(sendToAgent).toHaveBeenCalledOnce());
    await settle();
    expect(sendToAgent).toHaveBeenCalledOnce();
    expect(sendToAgent.mock.calls[0]![0]).toBe(id);
    expect(sendToAgent.mock.calls[0]![2]).toMatchObject({ workingDir: '/repo' });
    expect(await queue.resumeRestoredQueueForStartup(id)).toBe(false);
    await settle();
    expect(sendToAgent).toHaveBeenCalledOnce();
    const otherSend = makeSender();
    const newQueue = makeQueue(otherSend, restarted, {
      loadQueueSnapshot: async () => [],
    });
    await newQueue.ensureQueueRestored('unrelated');
    newQueue.enqueue('unrelated', queuedItem() as never);
    await vi.waitFor(() => expect(otherSend).toHaveBeenCalledOnce());
    expect(await restarted.beginProvisioning({ sessionId: 'other', baseRepo: '/repo', workingDir: '/repo' })).toMatchObject({ state: 'ready' });
    const files = await fs.readdir(h.userDataDir);
    const backup = files.find(name => name.startsWith('worktree-provisioning.json.'));
    if (kind === 'truncated') {
      expect(backup).toBeDefined();
      expect(await fs.readFile(path.join(h.userDataDir, backup!), 'utf8')).toBe(original);
    } else {
      expect(backup).toBeUndefined();
      expect((await fs.stat(file)).isDirectory()).toBe(true);
    }
  });

  it('archives a corrupt record file before writing new state', async () => {
    const gate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({ isQueueBusy: async () => true, createWorktree: () => gate.promise });
    const file = path.join(h.userDataDir, 'worktree-provisioning.json');
    const original = '{"entries":[';
    await fs.writeFile(file, original);
    const restarted = createHandoffProvisioningService(h.ports);
    expect(restarted.holdsRestoredQueue()).toBe(true);
    expect(await restarted.beginProvisioning({ sessionId: 'new-task', baseRepo: '/repo', workingDir: '/repo', fastWaitMs: 0 }))
      .toMatchObject({ state: 'provisioning' });
    const backups = (await fs.readdir(h.userDataDir)).filter(name => name.startsWith('worktree-provisioning.json.'));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(h.userDataDir, backups[0]!), 'utf8')).toBe(original);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
      version: 1, entries: [{ sessionId: 'new-task', status: 'provisioning' }],
    });
    restarted.cancelProvisioning('new-task');
    gate.resolve({ ok: false, message: 'cancelled' });
    await restarted.whenIdle('new-task');
  });

  it('uses the bound worktree for queued input after exiting before the updated queue is saved', async () => {
    const id = 'dispatched';
    const fresh = makeMeta(id, '/repo/.cindy-worktrees/fresh');
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: vi.fn<HandoffProvisioningPorts['createWorktree']>()
        .mockResolvedValueOnce({ ok: false, message: 'first attempt failed' })
        .mockResolvedValue({ ok: true, sessionId: id, meta: fresh }),
    });
    await h.service.beginProvisioning({ sessionId: id, baseRepo: '/repo', workingDir: '/repo' });
    await h.service.whenIdle(id);
    expect(await h.service.retryProvisioning(id)).toMatchObject({ ok: true });
    await h.service.whenIdle(id);
    const restarted = createHandoffProvisioningService(h.ports);
    expect(restarted.isBlocked(id)).toBe(false);
    const sendToAgent = makeSender();
    const queue = makeQueue(sendToAgent, restarted, {
      resolveRestoredWorkingDir: async (sid: string) => {
        const lifecycle = h.lifecycles.get(sid);
        return lifecycle?.worktreePath && lifecycle.workingDir === lifecycle.worktreePath ? lifecycle.worktreePath : null;
      },
    });
    await queue.ensureQueueRestored(id);
    const queued = queue.getProjection(id).pendingQueue[0]!;
    expect(queued.workingDir).toBe(fresh.path);
    expect(queued.createOpts.workingDir).toBe(fresh.path);
    await runStartup(queue, id);
    await vi.waitFor(() => expect(sendToAgent).toHaveBeenCalledOnce());
    await settle();
    expect(sendToAgent).toHaveBeenCalledOnce();
    expect(sendToAgent.mock.calls[0]![2]).toMatchObject({ workingDir: fresh.path });
  });


  const corruptRecordFile = async (userDataDir: string, content = '{"entries":[') => {
    const file = path.join(userDataDir, 'worktree-provisioning.json');
    await fs.writeFile(file, content);
    return file;
  };
  const extraQueuedItem = (clientId: string, text: string) => ({
    ...queuedItem(),
    clientId,
    text,
    persistedContent: text,
    chatMessage: { ...queuedItem().chatMessage, clientId, content: text },
  });
  const writeDuplicateRecord = async (
    userDataDir: string,
    first: Record<string, unknown>,
    second: Record<string, unknown>,
  ) => {
    const file = path.join(userDataDir, 'worktree-provisioning.json');
    await fs.writeFile(file, JSON.stringify({ version: 1, entries: [first, second] }));
  };

  it('does not auto-send a restored resumable Worker report while the worktree record is corrupt', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    const send = makeSender();
    const report = {
      ...queuedItem(),
      clientId: 'report-1',
      origin: { kind: 'orca', senderLabel: 'worker-1' },
      orcaReportDelivery: { workerId: 'worker-1' },
    };
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => [report],
      canRestoreOrcaReport: async () => true,
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue.getQueueControlSnapshot(id).pendingQueue.map(item => item.clientId)).toEqual(['report-1']);
    expect(queue.getProjection(id).queuePaused).toBe(true);
    queue.resume(id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await settle();
    expect(send.mock.calls[0]?.[0]).toBe(id);
    expect(send.mock.calls[0]?.[2]).toMatchObject({ workingDir: '/repo' });
  });

  it('queues a manual message behind both restored messages until continue', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    const send = makeSender();
    let saved = {
      items: [queuedItem(), extraQueuedItem('second', 'go again')],
      queuePausedByUser: false,
    };
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => saved,
      persistQueueSnapshot: (_sid: string, items: typeof saved.items, _stopped: boolean, paused = false) => {
        saved = JSON.parse(JSON.stringify({ items, queuePausedByUser: paused }));
      },
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    queue.enqueue(id, extraQueuedItem('next', 'next') as never, {
      resumeRestorePausedQueue: true,
      manualUiSend: true,
    });
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue.getProjection(id).queuePaused).toBe(true);
    expect(saved.queuePausedByUser).toBe(true);
    expect(saved.items.map(item => item.clientId)).toEqual(['first', 'second', 'next']);
    queue.resume(id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    for (const count of [2, 3]) {
      queue.onTurnEvent(id, 'done');
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count));
    }
    expect(send.mock.calls.map(call => (call[1] as { content: string }).content)).toEqual(['go', 'go again', 'next']);
    expect(queue.getProjection(id).queuePaused).toBe(false);
  });

  it('does not resend restored messages after the corrupt record file was archived and the app restarts', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    const send = makeSender();
    let saved = { items: [queuedItem()], queuePausedByUser: false };
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => saved,
      persistQueueSnapshot: (_sid: string, items: typeof saved.items, _stopped: boolean, paused = false) => {
        saved = JSON.parse(JSON.stringify({ items, queuePausedByUser: paused }));
      },
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(saved.queuePausedByUser).toBe(true);
    expect(await service.beginProvisioning({ sessionId: 'other', baseRepo: '/repo', workingDir: '/repo' }))
      .toMatchObject({ state: 'ready' });
    expect((await fs.readdir(h.userDataDir)).some(name => name.startsWith('worktree-provisioning.json.'))).toBe(true);
    const restarted = createHandoffProvisioningService(h.ports);
    expect(restarted.holdsRestoredQueue(saved.items[0].hostAcceptedAtMs)).toBe(false);
    const nextSend = makeSender();
    const nextQueue = makeQueue(nextSend, restarted, {
      loadQueueSnapshot: async () => saved,
      persistQueueSnapshot: async () => {},
    });
    await runStartup(nextQueue, id);
    await settle();
    expect(nextSend).not.toHaveBeenCalled();
    expect(nextQueue.getProjection(id).queuePaused).toBe(true);
  });

  it('keeps restored messages blocked after a crash before the paused queue snapshot is flushed', async () => {
    const id = 'dispatched';
    const h = await createHarness({ now: Date.now });
    const stale = { items: [queuedItem()], queuePausedByUser: false };
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    const send = makeSender();
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => JSON.parse(JSON.stringify(stale)),
      persistQueueSnapshot: async () => {},
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    const restarted = createHandoffProvisioningService(h.ports);
    expect(restarted.holdsRestoredQueue()).toBe(true);
    const nextSend = makeSender();
    const nextQueue = makeQueue(nextSend, restarted, {
      loadQueueSnapshot: async () => JSON.parse(JSON.stringify(stale)),
      persistQueueSnapshot: async () => {},
    });
    await runStartup(nextQueue, id);
    await settle();
    expect(nextSend).not.toHaveBeenCalled();
    expect(nextQueue.getProjection(id).queuePaused).toBe(true);
  });

  it('preserves a saved user pause when the worktree record is corrupt', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    const send = makeSender();
    let saved = { items: [queuedItem()], queuePausedByUser: true };
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => JSON.parse(JSON.stringify(saved)),
      persistQueueSnapshot: (_sid: string, items: typeof saved.items, _stopped: boolean, paused = false) => {
        saved = JSON.parse(JSON.stringify({ items, queuePausedByUser: paused }));
      },
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(saved.queuePausedByUser).toBe(true);
    expect(queue.resumeRestoredQueueForStartup(id)).toBe(false);
    queue.resume(id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await settle();
    expect(send.mock.calls[0]?.[2]).toMatchObject({ workingDir: '/repo' });
  });

  it('auto-releases an ordinary restore-paused legacy queue', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    const send = makeSender();
    let saved = { items: [queuedItem()], queuePausedByUser: false };
    const queue = makeQueue(send, h.service, {
      loadQueueSnapshot: async () => JSON.parse(JSON.stringify(saved)),
      persistQueueSnapshot: (_sid: string, items: typeof saved.items, _stopped: boolean, paused = false) => {
        saved = JSON.parse(JSON.stringify({ items, queuePausedByUser: paused }));
      },
      holdRestorePausedQueue: () => false,
    });
    await queue.ensureQueueRestored(id);
    expect(queue.getProjection(id).queuePaused).toBe(true);
    expect(saved.queuePausedByUser).toBe(false);
    await runStartup(queue, id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await settle();
    expect(queue.getProjection(id).queuePaused).toBe(false);
    expect(queue.getQueueControlSnapshot(id).pendingQueue).toEqual([]);
  });

  it('persists a user pause for a legacy snapshot when a worktree record is corrupt', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    const send = makeSender();
    let saved = { items: [queuedItem()], queuePausedByUser: false };
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => JSON.parse(JSON.stringify(saved)),
      persistQueueSnapshot: (_sid: string, items: typeof saved.items, _stopped: boolean, paused = false) => {
        saved = JSON.parse(JSON.stringify({ items, queuePausedByUser: paused }));
      },
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue.getProjection(id).queuePaused).toBe(true);
    expect(saved.queuePausedByUser).toBe(true);
    expect(await queue.resumeRestoredQueueForStartup(id)).toBe(false);
    await settle();
    expect(send).not.toHaveBeenCalled();
    queue.resume(id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await settle();
    await vi.waitFor(() => expect(saved.queuePausedByUser).toBe(false));
  });

  it('does not auto-send an unconfirmed restored report or let a new message jump ahead of it', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    const service = createHandoffProvisioningService(h.ports);
    const send = makeSender();
    const report = {
      ...queuedItem(),
      clientId: 'report-1',
      origin: { kind: 'orca', senderLabel: 'worker-1' },
      orcaReportDelivery: { workerId: 'worker-1' },
      orcaBatchDispatch: 'unconfirmed',
    };
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => [report],
      canRestoreOrcaReport: async () => true,
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    queue.enqueue(id, extraQueuedItem('next', 'next') as never, {
      resumeRestorePausedQueue: true,
      manualUiSend: true,
    });
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual(['report-1', 'next']);
  });

  it('limits a same-account same-task duplicate record to that task', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    const duplicate = {
      sessionId: id,
      baseRepo: '/repo',
      workingDir: '/repo',
      ownerScopeKey: 'owner-a',
      status: 'failed',
      startedAt: 10,
    };
    await writeDuplicateRecord(h.userDataDir, duplicate, duplicate);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    expect(service.holdsRestoredQueue()).toBe(false);
    expect(service.isBlocked(id)).toBe(true);
    const send = makeSender();
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => [queuedItem()],
    });
    await runStartup(queue, 'unaffected');
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await settle();
    expect(send.mock.calls[0]?.[0]).toBe('unaffected');
    await service.dismissFailure(id);
    expect(createHandoffProvisioningService(h.ports).holdsRestoredQueue()).toBe(false);
  });

  it.each([
    ['cross-account', { ownerScopeKey: 'owner-a' }, { ownerScopeKey: 'owner-b' }],
    ['unclear owner', { ownerScopeKey: 'owner-a' }, {}],
  ] as const)('keeps %s duplicate record conservative for other tasks', async (_label, firstOwner, secondOwner) => {
    const id = 'dispatched';
    const h = await createHarness();
    const base = { sessionId: id, baseRepo: '/repo', workingDir: '/repo', status: 'failed', startedAt: 10 };
    await writeDuplicateRecord(h.userDataDir, { ...base, ...firstOwner }, { ...base, ...secondOwner });
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    expect(service.holdsRestoredQueue()).toBe(true);
    const send = makeSender();
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => [queuedItem()],
    });
    await runStartup(queue, 'unaffected');
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue.getProjection('unaffected').queuePaused).toBe(true);
    queue.resume('unaffected');
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await settle();
    expect(send.mock.calls[0]?.[0]).toBe('unaffected');
  });

  it('archives truncated records at startup without waiting for another write', async () => {
    const stamp = Date.now();
    const h = await createHarness({ now: () => stamp });
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    const backup = 'worktree-provisioning.json.corrupt-' + stamp + '-' + process.pid;
    expect(await fs.readdir(h.userDataDir)).toEqual([backup]);
    expect(await fs.readFile(path.join(h.userDataDir, backup), 'utf8')).toBe('{"entries":[');
    expect(service.holdsRestoredQueue(stamp + 1)).toBe(true);
    const restarted = createHandoffProvisioningService(h.ports);
    await restarted.reconcileForCurrentOwner();
    expect(restarted.holdsRestoredQueue(stamp)).toBe(true);
    expect(restarted.holdsRestoredQueue(stamp + 1)).toBe(false);
  });

  it.each(['EACCES', 'EBUSY'])('never renames or replaces a record file after a read failure (%s)', async code => {
    const h = await createHarness();
    const file = path.join(h.userDataDir, 'worktree-provisioning.json');
    const original = '{"version":1,"entries":[]}';
    await fs.writeFile(file, original);
    const service = createHandoffProvisioningService(h.ports);
    const read = vi.spyOn(syncFs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error(code), { code });
    });
    try {
      await service.reconcileForCurrentOwner();
      expect(read).toHaveBeenCalledWith(file, 'utf8');
    } finally {
      read.mockRestore();
    }
    expect(service.holdsRestoredQueue()).toBe(true);
    expect(await fs.readdir(h.userDataDir)).toEqual([path.basename(file)]);
    await service.beginProvisioning({ sessionId: 'other', baseRepo: '/repo', workingDir: '/repo' });
    await service.whenIdle('other');
    expect(await fs.readdir(h.userDataDir)).toEqual([path.basename(file)]);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it.each(['insert', 'stop'] as const)('releases an ordinary user-paused queue as before (%s)', async action => {
    const h = await createHarness();
    const send = makeSender();
    let running = true;
    const queue = makeQueue(send, h.service, {
      loadQueueSnapshot: async () => [],
      isTurnRunning: () => running,
      steerToAgent: vi.fn(async () => ({ accepted: true, dispatched: true })),
    });
    await queue.ensureQueueRestored('ordinary');
    const manual = { manualUiSend: true, resumeRestorePausedQueue: true };
    for (const text of ['a', 'b', 'c']) queue.enqueue('ordinary', extraQueuedItem(text, text) as never, manual);
    queue.stop('ordinary', { keepQueue: true, pauseQueue: true });
    await settle();
    running = false;
    queue.onTurnEvent('ordinary', 'done');
    await settle();
    expect(queue.getProjection('ordinary').queuePaused).toBe(true);
    running = true;
    if (action === 'insert') {
      const row = queue.getProjection('ordinary').pendingQueue.find(item => item.clientId === 'b')!;
      expect(await queue.steer('ordinary', row as never, { removeFromQueue: true })).toBe(true);
    } else {
      queue.stop('ordinary', { keepQueue: true, pauseQueue: true, resumeOnUserInput: true });
      queue.enqueue('ordinary', extraQueuedItem('next', 'next') as never, manual);
    }
    running = false;
    queue.onTurnEvent('ordinary', 'done');
    const expected = action === 'insert' ? ['a', 'c'] : ['a', 'b', 'c', 'next'];
    for (let n = 1; n <= expected.length; n++) {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(n));
      queue.onTurnEvent('ordinary', 'done');
    }
    expect(send.mock.calls.map(call => (call[1] as { content: string }).content)).toEqual(expected);
    expect(queue.getProjection('ordinary').queuePaused).toBe(false);
  });

  it.each(['mixed', 'another-worktree'] as const)('preserves a legacy snapshot across early archive (%s)', async mode => {
    const id = 'dispatched';
    const h = await createHarness({ now: Date.now });
    const other = { sessionId: 'other', baseRepo: '/repo', workingDir: '/repo', ownerScopeKey: 'owner-a', status: 'provisioning', startedAt: Date.now() };
    await corruptRecordFile(h.userDataDir, mode === 'mixed'
      ? JSON.stringify({ version: 1, entries: [null, other] }) : '{"entries":[');
    const snapshot = { items: [queuedItem()], queuePausedByUser: false };
    const service = createHandoffProvisioningService(h.ports);
    await service.reconcileForCurrentOwner();
    expect(service.holdsRestoredQueue()).toBe(true);
    if (mode === 'another-worktree') {
      await service.beginProvisioning({ sessionId: 'other', baseRepo: '/repo', workingDir: '/repo' });
      await service.whenIdle('other');
    }
    expect((await fs.readdir(h.userDataDir)).some(name => name.includes('.corrupt-'))).toBe(true);
    const restarted = createHandoffProvisioningService(h.ports);
    await restarted.reconcileForCurrentOwner();
    const send = makeSender();
    const queue = makeQueue(send, restarted, {
      loadQueueSnapshot: async () => structuredClone(snapshot),
    });
    await runStartup(queue, id);
    await settle();
    expect(send).not.toHaveBeenCalled();
    queue.resume(id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  });

  it.each([false, true])('keeps a user pause across another stop (resumeOnUserInput=%s)', async resumeOnUserInput => {
    const id = 'dispatched';
    const h = await createHarness();
    const send = makeSender();
    const queue = makeQueue(send, h.service, { holdRestorePausedQueue: () => true });
    await runStartup(queue, id);
    queue.stop(id, { keepQueue: true, pauseQueue: true, resumeOnUserInput, discardActiveInput: true });
    await settle();
    queue.enqueue(id, extraQueuedItem('new', 'next') as never, { manualUiSend: true, resumeRestorePausedQueue: true });
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue.getProjection(id).queuePaused).toBe(true);
    expect(queue.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual(['first', 'new']);
    queue.resume(id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  });

  it('uses only the latest whole-file archive and releases newer snapshots', async () => {
    const h = await createHarness();
    const at = Date.now() - 1000;
    for (const suffix of [`${at}-123-2`, `${at - 500}-321`, `entry-${at + 500}-456`]) {
      await fs.writeFile(path.join(h.userDataDir, 'worktree-provisioning.json.corrupt-' + suffix), 'bad');
    }
    const service = createHandoffProvisioningService(h.ports);
    expect(service.holdsRestoredQueue()).toBe(true);
    expect(service.holdsRestoredQueue(at)).toBe(true);
    expect(service.holdsRestoredQueue(at + 1)).toBe(false);
    const send = makeSender();
    const queue = makeQueue(send, service, {
      loadQueueSnapshot: async () => [{ ...queuedItem(), hostAcceptedAtMs: at + 1 }],
    });
    await runStartup(queue, 'newer');
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  });

  it('still shows the queue as paused after a new message is inserted into the running turn', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    await corruptRecordFile(h.userDataDir);
    const service = createHandoffProvisioningService(h.ports);
    const send = makeSender();
    const queue = makeQueue(send, service, {
      steerToAgent: vi.fn(async () => ({ accepted: true, dispatched: true })),
      isTurnRunning: () => true,
      loadQueueSnapshot: async () => [queuedItem(), extraQueuedItem('second', 'second')],
    });
    await runStartup(queue, id);
    const manual = { resumeRestorePausedQueue: true, manualUiSend: true };
    const inserted = extraQueuedItem('inserted', 'inserted') as never;
    queue.enqueue(id, inserted, manual);
    expect(await queue.steer(id, inserted, { removeFromQueue: true })).toBe(true);
    await settle();
    expect(queue.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual(['first', 'second']);
    expect(send).not.toHaveBeenCalled();
    expect(queue.getProjection(id).queuePaused).toBe(true);
    queue.resume(id);
    expect(queue.getProjection(id).queuePaused).toBe(false);
  });

  it('keeps other paused messages waiting if a queued insertion falls back to a new turn', async () => {
    const id = 'dispatched';
    const h = await createHarness();
    const send = makeSender();
    const queue = makeQueue(send, h.service, { holdRestorePausedQueue: () => true });
    await runStartup(queue, id);
    const inserted = extraQueuedItem('inserted', 'inserted') as never;
    queue.enqueue(id, inserted, { manualUiSend: true, resumeRestorePausedQueue: true });
    await queue.steer(id, inserted, { removeFromQueue: true });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect((send.mock.calls[0]?.[1] as { content: string }).content).toBe('inserted');
    queue.onTurnEvent(id, 'done');
    await settle();
    expect(queue.getProjection(id).queuePaused).toBe(true);
    expect(queue.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual(['first']);
    expect(send).toHaveBeenCalledOnce();
    queue.resume(id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect((send.mock.calls[1]?.[1] as { content: string }).content).toBe('go');
  });

  it('leaves no lock behind when the task was archived before the record was restored', async () => {
    const h = await createHarness({ isQueueBusy: async () => true, createWorktree: async () => ({ ok: false, message: 'failed' }) });
    await h.service.beginProvisioning({ sessionId: 'archived', baseRepo: '/repo', workingDir: '/repo' });
    await h.service.whenIdle('archived');
    const restarted = createHandoffProvisioningService({ ...h.ports, readSessionLifecycle: async () => ({ state: 'terminal' }) });
    expect(restarted.enforceLockIfBlocked('archived')).toBe(true);
    await restarted.reconcileForCurrentOwner();
    expect(restarted.isBlocked('archived')).toBe(false);
    expect(h.locks.get('archived')).toBe(false);
  });

  it.each([
    ['another project', { baseRepo: '/elsewhere' }],
    ['another account', { ownerStamp: { dataOwnerId: 'owner-b' } }],
    ['a pending cleanup', { quarantinePath: '/quarantine' }],
  ] as const)('never replaces a worktree registered for %s', async (_label, other) => {
    const canReplace = vi.fn(async () => true);
    const create = vi.fn<HandoffProvisioningPorts['createWorktree']>().mockResolvedValue({ ok: false, message: 'failed' });
    const h = await createHarness({
      isQueueBusy: async () => true, createWorktree: create, canReplaceRegisteredWorktree: canReplace,
      getRegisteredWorktree: () => ({ ...makeMeta('kept'), backgroundCheckoutPending: true, ...other }) as WorktreeMeta,
    });
    await h.service.beginProvisioning({ sessionId: 'kept', baseRepo: '/repo', workingDir: '/repo' });
    await h.service.whenIdle('kept');
    expect(await h.service.retryProvisioning('kept')).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(canReplace).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledOnce();
    expect(h.service.isBlocked('kept')).toBe(true);
  });
});
