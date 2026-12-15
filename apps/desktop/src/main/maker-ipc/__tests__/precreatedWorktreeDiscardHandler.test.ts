import { describe, expect, it, vi } from 'vitest';

import { parsePrecreatedWorktreePreserveReasonFromMessage } from '../../../shared/remotePrecreatedWorktreeLedger';
import {
  registerPrecreatedWorktreeDiscardHandler,
  WORKTREE_DISCARD_PRECREATED_CHANNEL,
  WORKTREE_CANCEL_PRECREATED_CHANNEL,
  type PrecreatedWorktreeDiscardHandlerDeps,
} from '../precreatedWorktreeDiscardHandler';
import { IpcHarness } from './helpers/ipcHarness';

function createDeps(
  overrides: Partial<PrecreatedWorktreeDiscardHandlerDeps> = {},
): PrecreatedWorktreeDiscardHandlerDeps {
  return {
    assertCaller: vi.fn(),
    withSessionLock: vi.fn(async (_sessionId, task) => task()),
    isSessionClaimed: vi.fn(async () => false),
    discard: vi.fn(async () => ({
      status: 'discarded' as const,
      branchDeleted: true,
    })),
    discardByRecoveryKey: vi.fn(async () => ({
      status: 'discarded' as const,
      branchDeleted: true,
    })),
    ...overrides,
  };
}

describe('worktree:discard-precreated IPC handler', () => {
  it('serializes cancellation with create and rechecks ownership at removal', async () => {
    const harness = new IpcHarness();
    let locked = false;
    const cancel = vi.fn<NonNullable<PrecreatedWorktreeDiscardHandlerDeps['cancel']>>(async (_id, _locator, options) => {
      expect(locked).toBe(true);
      expect(await options.canRemove()).toBe(true);
      return { status: 'absent' as const };
    });
    const deps = createDeps({ cancel, withSessionLock: async (_id, task) => {
      locked = true;
      try { return await task(); } finally { locked = false; }
    } });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);
    await expect(harness.invoke(WORKTREE_CANCEL_PRECREATED_CHANNEL, { sessionId: 'id', recoveryKey: 'key' }))
      .resolves.toEqual({ discarded: true });
    expect(deps.isSessionClaimed).toHaveBeenCalledTimes(2);
    expect(deps.discard).not.toHaveBeenCalled();
    expect(deps.discardByRecoveryKey).not.toHaveBeenCalled();
  });

  it.each([true, 'unreadable'])('does not cancel when ownership is %s', async (ownership) => {
    const harness = new IpcHarness();
    const deps = createDeps({
      cancel: vi.fn(),
      isSessionClaimed: async () => { if (ownership === 'unreadable') throw new Error('DB unavailable'); return true; },
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);
    await expect(harness.invoke(WORKTREE_CANCEL_PRECREATED_CHANNEL, { sessionId: 'id', path: '/repo/worktree' })).rejects.toThrow();
    expect(deps.cancel).not.toHaveBeenCalled();
  });
  it('validates the caller and payload before touching ownership or worktree state', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, null)).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });

    expect(deps.assertCaller).toHaveBeenCalledTimes(1);
    expect(deps.isSessionClaimed).not.toHaveBeenCalled();
    expect(deps.discard).not.toHaveBeenCalled();
    expect(deps.discardByRecoveryKey).not.toHaveBeenCalled();
  });

  it('requires exactly one valid path or recoveryKey locator', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    for (const payload of [
      { sessionId: 'session-1' },
      {
        sessionId: 'session-1',
        path: '/repo/.cindy-worktrees/one',
        recoveryKey: 'recovery-key-123456',
      },
      { sessionId: 'session-1', recoveryKey: 123 },
    ]) {
      await expect(
        harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, payload),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }

    expect(deps.discard).not.toHaveBeenCalled();
    expect(deps.discardByRecoveryKey).not.toHaveBeenCalled();
  });

  it('runs the ownership check and discard under the shared session lock', async () => {
    const harness = new IpcHarness();
    const order: string[] = [];
    const deps = createDeps({
      withSessionLock: vi.fn(async (sessionId, task) => {
        order.push(`lock:${sessionId}:start`);
        const result = await task();
        order.push(`lock:${sessionId}:end`);
        return result;
      }),
      isSessionClaimed: vi.fn(async () => {
        order.push('claimed');
        return false;
      }),
      discard: vi.fn(async (_sessionId, _expectedPath, options) => {
        order.push('discard');
        expect(await options.canRemove()).toBe(true);
        return { status: 'discarded' as const, branchDeleted: true };
      }),
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(
      harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        path: '/repo/.cindy-worktrees/one',
      }),
    ).resolves.toEqual({ discarded: true, branchDeleted: true });

    expect(order).toEqual([
      'lock:session-1:start',
      'claimed',
      'discard',
      'claimed',
      'lock:session-1:end',
    ]);
  });

  it('routes a recoveryKey locator through the same ownership lock and guard', async () => {
    const harness = new IpcHarness();
    const recoveryKey = 'recovery-key-123456';
    const discardByRecoveryKey = vi.fn(
      async (_sessionId, _recoveryKey, options) => {
        expect(await options.canRemove()).toBe(true);
        return { status: 'discarded' as const, branchDeleted: false };
      },
    );
    const deps = createDeps({ discardByRecoveryKey });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(
      harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        recoveryKey,
      }),
    ).resolves.toEqual({ discarded: true, branchDeleted: false });

    expect(discardByRecoveryKey).toHaveBeenCalledWith(
      'session-1',
      recoveryKey,
      expect.objectContaining({ canRemove: expect.any(Function) }),
    );
    expect(deps.discard).not.toHaveBeenCalled();
    expect(deps.isSessionClaimed).toHaveBeenCalledTimes(2);
  });

  it('fails closed when the session is already claimed', async () => {
    const harness = new IpcHarness();
    const deps = createDeps({
      isSessionClaimed: vi.fn(async () => true),
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(
      harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        path: '/repo/.cindy-worktrees/one',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(deps.discard).not.toHaveBeenCalled();
  });

  it('reclaims only a failed-create residue of a claimed session, under the same lock and write scope', async () => {
    const scope = { assertWriteAllowed: vi.fn(), ownerId: 'owner-a' };
    const reclaimFailedCreate = vi.fn<NonNullable<PrecreatedWorktreeDiscardHandlerDeps['reclaimFailedCreate']>>()
      .mockResolvedValueOnce({ status: 'discarded', branchDeleted: false })
      .mockResolvedValueOnce(null);
    const harness = new IpcHarness();
    const deps = createDeps({
      isSessionClaimed: vi.fn(async () => true), captureWriteScope: () => scope, reclaimFailedCreate, cancel: vi.fn(),
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(harness.invoke(WORKTREE_CANCEL_PRECREATED_CHANNEL, { sessionId: 'session-1', path: '/repo/.cindy-worktrees/one' }))
      .resolves.toEqual({ discarded: true, branchDeleted: false });
    expect(reclaimFailedCreate).toHaveBeenLastCalledWith('session-1', { path: '/repo/.cindy-worktrees/one' }, scope);
    await expect(harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, { sessionId: 'session-1', recoveryKey: 'recovery-key-123456' }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(reclaimFailedCreate).toHaveBeenLastCalledWith('session-1', { recoveryKey: 'recovery-key-123456' }, scope);
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.discard).not.toHaveBeenCalled();
    expect(deps.discardByRecoveryKey).not.toHaveBeenCalled();

    const unclaimed = new IpcHarness();
    const unclaimedDeps = createDeps({ captureWriteScope: () => scope, reclaimFailedCreate });
    registerPrecreatedWorktreeDiscardHandler(unclaimed, unclaimedDeps);
    await unclaimed.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, { sessionId: 'session-1', path: '/repo/.cindy-worktrees/one' });
    expect(reclaimFailedCreate).toHaveBeenCalledTimes(2);
    expect(unclaimedDeps.discard).toHaveBeenCalledTimes(1);
  });

  it('maps a registered path mismatch to a permission error', async () => {
    const harness = new IpcHarness();
    const deps = createDeps({
      discard: vi.fn(async () => ({ status: 'path-mismatch' as const })),
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(
      harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        path: '/untrusted/path',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('maps a recoveryKey mismatch to a permission error without falling back to path deletion', async () => {
    const harness = new IpcHarness();
    const deps = createDeps({
      discardByRecoveryKey: vi.fn(async () => ({ status: 'path-mismatch' as const })),
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(
      harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        recoveryKey: 'wrong-recovery-key-123456',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(deps.discard).not.toHaveBeenCalled();
  });

  it('preserves dirty, kept, or live-referenced worktrees', async () => {
    const harness = new IpcHarness();
    const deps = createDeps({
      discard: vi.fn(async () => ({ status: 'preserved' as const })),
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(
      harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        path: '/repo/.cindy-worktrees/one',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('treats an already-absent pre-created worktree as idempotent success', async () => {
    const harness = new IpcHarness();
    const deps = createDeps({
      discard: vi.fn(async () => ({ status: 'absent' as const })),
    });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    await expect(
      harness.invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        path: '/repo/.cindy-worktrees/one',
      }),
    ).resolves.toEqual({ discarded: true });
  });

  it('encodes structured preserve reasons into PRECONDITION_FAILED, maps lock contention to in-progress, and reclaims orphaned leases', async () => {
    const harness = new IpcHarness();
    const discardByRecoveryKey = vi.fn(async () => ({
      status: 'preserved' as const,
      reason: 'dirty' as const,
    }));
    const deps = createDeps({ discardByRecoveryKey });
    registerPrecreatedWorktreeDiscardHandler(harness, deps);

    const dirtyErr = await harness
      .invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        recoveryKey: 'recovery-key-123456',
      })
      .catch((err: unknown) => err) as Error & { code?: string };

    expect(dirtyErr.code).toBe('PRECONDITION_FAILED');
    expect(parsePrecreatedWorktreePreserveReasonFromMessage(dirtyErr.message)).toBe('dirty');
    expect(discardByRecoveryKey).toHaveBeenCalledWith(
      'session-1',
      'recovery-key-123456',
      expect.objectContaining({ reclaimOrphanedRuntimeLeases: true }),
    );

    const busyHarness = new IpcHarness();
    registerPrecreatedWorktreeDiscardHandler(
      busyHarness,
      createDeps({
        withSessionLock: vi.fn(async () => {
          throw new Error('Worktree creation or cancellation is still in progress');
        }),
      }),
    );

    const busyErr = await busyHarness
      .invoke(WORKTREE_DISCARD_PRECREATED_CHANNEL, {
        sessionId: 'session-1',
        recoveryKey: 'recovery-key-123456',
      })
      .catch((err: unknown) => err) as Error & { code?: string };

    expect(busyErr.code).toBe('PRECONDITION_FAILED');
    expect(parsePrecreatedWorktreePreserveReasonFromMessage(busyErr.message)).toBe('in-progress');
  });
});
