/**
 * Test value (engineering-conventions §3.2)
 * Basis: P1-1 two-phase async worktree provisioning state machine (fast-path success/failure,
 * async yield, busy-queue immediate yield, failure lock retention + retry, delete/archive abort
 * & orphan cleanup, restart reconciliation + multi-owner isolation). PR #13831 review additionally
 * found partial DB binding and temporary Host profile holds could unlock the base repo or strand a task.
 * Coverage gap: new production entry createHandoffProvisioningService has no prior tests.
 * Minimal failing input: slow createWorktree crossing fastWaitMs, failing after async handoff,
 * cancelling mid-flight, restarting with a partial DB binding, or yielding to Desktop during creation.
 * Tier: unit (temp dir for JSON store + fake timers; no real git or Electron).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createHandoffProvisioningService,
  INTERRUPTED_PROVISIONING_MESSAGE,
  type HandoffProvisioningPorts,
} from '../handoffProvisioning.js';
import type { WorktreeMeta } from '../types.js';
import type { WorktreeProvisioningSnapshot } from '../../../shared/worktreeProvisioning.js';
import type { PrepareHandoffWorktreeResult } from '../../maker-ipc/handoffWorktree.js';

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

    // Complete background worktree creation.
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
    expect(h.changes.at(-1)).toEqual({ sessionId: 's-slow', snapshot: null });
  });

  it('yields immediately into provisioning when queue is already busy', async () => {
    const createGate = deferred<PrepareHandoffWorktreeResult>();
    const h = await createHarness({
      isQueueBusy: async () => true,
      createWorktree: () => createGate.promise,
    });

    // Must resolve without advancing any timer (fastWaitMs bypassed to 0ms).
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

    // Lock MUST stay held so queued messages never drain into baseRepo.
    expect(h.locks.get('s-fail')).toBe(true);
    expect(h.service.isBlocked('s-fail')).toBe(true);
    const failedSnap = h.service.getSnapshot('s-fail');
    expect(failedSnap?.status).toBe('failed');
    expect(failedSnap?.error).toContain('[REDACTED]');
    expect(failedSnap?.error).not.toContain('SYNTHETIC_TEST_MARKER');
    expect(failedSnap?.error).not.toContain('/Users/example');

    // Retry transitions back to provisioning and unlocks upon success.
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

    // Even if git finishes concurrently with ok:true, orphan worktree must be discarded.
    gate.resolve({ ok: true, sessionId: 's-cancel', meta: makeMeta('s-cancel') });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.discarded).toEqual([
      { sessionId: 's-cancel', path: '/repo/.cindy-worktrees/s-cancel' },
    ]);
    expect(h.boundWorktrees.has('s-cancel')).toBe(false);

    // Second scenario: session marked terminal in DB right before worktree finishes.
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

    // Simulate process restart with a fresh service instance reading the same userDataDir.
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
    // Foreign owner must not see or delete owner-a's entry.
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

    // Clean up gate from first harness.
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
    // WorktreeManager persisted the path, but the session's workingDir is still the base repo.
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

    h.service.onOwnerChanged(); // Host temporarily yields the profile to Desktop.
    ownerCurrent = false;
    await h.service.reconcileForCurrentOwner(); // A held profile must not consume the one-time reconciliation.
    ownerCurrent = true;
    await h.service.reconcileForCurrentOwner(); // Same owner and DB token after Desktop exits.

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
});
