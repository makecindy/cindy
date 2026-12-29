import { expect, it, vi } from 'vitest';
import { ScheduleQueueInterruptedError, type FireContext, type FireResult, type Schedule } from '@cindy/maker-scheduler';

import { withQuietRunArchive } from '../quietRunArchive.js';

const schedule = { id: 's1', targetSessionId: 'task' } as unknown as Schedule;
const ctx = (patch: Partial<FireContext> = {}) =>
  ({ runId: 'r1', firedAt: 1000, signal: new AbortController().signal, ...patch }) as unknown as FireContext;

function setup(
  status: string | null,
  result: FireResult,
  silenced = false,
  archivedAt: number | null = null,
) {
  const archiveIfUntouched = vi.fn(async () => {});
  const archivePerRoundIfUntouched = vi.fn(async () => {});
  const deleteUnusedIfUntouched = vi.fn(async () => {});
  const warn = vi.fn();
  const wrapped = withQuietRunArchive({ fire: async (_schedule, context) => {
    if (status === 'archived') context.onTargetRestoredFromArchive?.('task', archivedAt);
    return result;
  } }, {
    isRunSilenced: () => silenced,
    archiveIfUntouched,
    archivePerRoundIfUntouched,
    deleteUnusedIfUntouched,
    warn,
  });
  return { wrapped, archiveIfUntouched, archivePerRoundIfUntouched, deleteUnusedIfUntouched, warn };
}

it('returns an archived target to archived only after a skipped or silenced round', async () => {
  const skipped = setup('archived', { sessionId: '', skipped: true }, false, 500);
  expect(await skipped.wrapped.fire(schedule, ctx())).toEqual({ sessionId: '', skipped: true });
  expect(skipped.archiveIfUntouched).toHaveBeenCalledWith('task', 1000, 500, 'r1');
  expect(skipped.archivePerRoundIfUntouched).not.toHaveBeenCalled();

  const silenced = setup('archived', { sessionId: 'task' }, true);
  await silenced.wrapped.fire(schedule, ctx());
  expect(silenced.archiveIfUntouched).toHaveBeenCalledWith('task', 1000, null, 'r1');
  expect(silenced.archivePerRoundIfUntouched).not.toHaveBeenCalled();

  for (const [status, result, quiet, runCtx] of [
    ['archived', { sessionId: 'task' }, false, ctx()],
    ['active', { sessionId: '', skipped: true }, false, ctx()],
    ['archived', { sessionId: '', deferred: true, deferRetryMs: 1 }, true, ctx()],
    ['archived', { sessionId: 'task' }, true, ctx({ resumeSessionId: 'task' })],
    ['archived', { sessionId: 'task' }, true, ctx({ signal: AbortSignal.abort() })],
    [null, { sessionId: '', skipped: true }, false, ctx()],
  ] as const) {
    const s = setup(status, result as FireResult, quiet);
    await s.wrapped.fire(schedule, runCtx);
    expect(s.archiveIfUntouched).not.toHaveBeenCalled();
    expect(s.archivePerRoundIfUntouched).not.toHaveBeenCalled();
  }
});

it('uses only the last restore of the bound task and forwards restore receipts', async () => {
  const archiveIfUntouched = vi.fn();
  const archivePerRoundIfUntouched = vi.fn();
  const onTargetRestoredFromArchive = vi.fn();
  const wrapped = withQuietRunArchive({ fire: async (_schedule, context) => {
    context.onTargetRestoredFromArchive?.('task', 500);
    context.onTargetRestoredFromArchive?.('task', 1_005);
    context.onTargetRestoredFromArchive?.('other', 1_010);
    return { sessionId: 'task' };
  } }, { isRunSilenced: () => true, archiveIfUntouched, archivePerRoundIfUntouched, warn: vi.fn() });
  await wrapped.fire(schedule, ctx({ onTargetRestoredFromArchive }));
  expect(onTargetRestoredFromArchive).toHaveBeenCalledTimes(3);
  expect(archiveIfUntouched).toHaveBeenCalledExactlyOnceWith('task', 1000, 1_005, 'r1');
  expect(archivePerRoundIfUntouched).not.toHaveBeenCalled();
});

it('keeps the round result when re-archiving fails, and lets runner failures propagate', async () => {
  const s = setup('archived', { sessionId: '', skipped: true });
  s.archiveIfUntouched.mockRejectedValueOnce(new Error('locked'));
  expect(await s.wrapped.fire(schedule, ctx())).toEqual({ sessionId: '', skipped: true });
  expect(s.warn).toHaveBeenCalledOnce();

  const archiveIfUntouched = vi.fn();
  const archivePerRoundIfUntouched = vi.fn();
  const failing = withQuietRunArchive({ fire: async (_schedule, context) => {
    context.onTargetRestoredFromArchive?.('task', 500);
    throw new Error('agent failed');
  } }, {
    isRunSilenced: () => true, isRunQuietFailure: () => false, archiveIfUntouched, archivePerRoundIfUntouched, warn: vi.fn(),
  });
  await expect(failing.fire(schedule, ctx())).rejects.toThrow('agent failed');
  expect(archiveIfUntouched).not.toHaveBeenCalled();
  expect(archivePerRoundIfUntouched).not.toHaveBeenCalled();

  const quietArchive = vi.fn(async () => {});
  const quietFailing = withQuietRunArchive({ fire: async (_schedule, context) => {
    context.onTargetRestoredFromArchive?.('task', 500);
    throw new Error('pre-run hook failed: rate limit');
  } }, {
    isRunSilenced: () => false,
    isRunQuietFailure: () => true,
    archiveIfUntouched: quietArchive,
    archivePerRoundIfUntouched: vi.fn(async () => {}),
    warn: vi.fn(),
  });
  await expect(quietFailing.fire(schedule, ctx())).rejects.toThrow('pre-run hook failed: rate limit');
  expect(quietArchive).toHaveBeenCalledWith('task', 1000, 500, 'r1');
});

it('archives the task a quiet round of an unbound automation created via archivePerRoundIfUntouched, but keeps notified rounds', async () => {
  const unbound = { id: 's2' } as unknown as Schedule;
  const silent = setup(null, { sessionId: 'run-task' }, true);
  await silent.wrapped.fire(unbound, ctx());
  expect(silent.archivePerRoundIfUntouched).toHaveBeenCalledExactlyOnceWith('run-task', 1000, null, 'r1');
  expect(silent.archiveIfUntouched).not.toHaveBeenCalled();

  const notified = setup(null, { sessionId: 'run-task' }, false);
  await notified.wrapped.fire(unbound, ctx());
  const persistent = setup(null, { sessionId: 'home' }, true);
  await persistent.wrapped.fire({ id: 's3', persistentSession: true } as unknown as Schedule, ctx());
  const noTask = setup(null, { sessionId: '', skipped: true });
  await noTask.wrapped.fire(unbound, ctx());
  for (const s of [notified, persistent, noTask]) {
    expect(s.archiveIfUntouched).not.toHaveBeenCalled();
    expect(s.archivePerRoundIfUntouched).not.toHaveBeenCalled();
  }
});

it('discards an unused per-round session when deferred or aborted, but preserves bound, persistent and usage-limit-wait sessions', async () => {
  const unbound = { id: 's2' } as unknown as Schedule;
  const deferred = setup(null, { sessionId: 'orphan-1', deferred: true, deferRetryMs: 90_000, deferReason: 'queue-wait-timeout' });
  expect(await deferred.wrapped.fire(unbound, ctx())).toMatchObject({ sessionId: 'orphan-1', deferred: true });
  expect(deferred.deleteUnusedIfUntouched).toHaveBeenCalledWith('orphan-1', 1000, 'r1');
  expect(deferred.archiveIfUntouched).not.toHaveBeenCalled();
  expect(deferred.archivePerRoundIfUntouched).not.toHaveBeenCalled();

  const abortedReturn = setup(null, { sessionId: 'orphan-2' });
  await abortedReturn.wrapped.fire(unbound, ctx({ signal: AbortSignal.abort() }));
  expect(abortedReturn.deleteUnusedIfUntouched).toHaveBeenCalledWith('orphan-2', 1000, 'r1');

  const deleteUnusedOnAbortThrow = vi.fn(async () => {});
  const onSessionBound = vi.fn(async () => {});
  const abortController = new AbortController();
  const abortThrowing = withQuietRunArchive({
    fire: async (_schedule, runCtx) => {
      await runCtx.onSessionBound?.('orphan-3');
      abortController.abort();
      throw new Error('aborted');
    },
  }, {
    isRunSilenced: () => false,
    archiveIfUntouched: vi.fn(async () => {}),
    archivePerRoundIfUntouched: vi.fn(async () => {}),
    deleteUnusedIfUntouched: deleteUnusedOnAbortThrow,
    warn: vi.fn(),
  });
  await expect(abortThrowing.fire(unbound, ctx({ signal: abortController.signal, onSessionBound }))).rejects.toThrow('aborted');
  expect(onSessionBound).toHaveBeenCalledWith('orphan-3');
  expect(deleteUnusedOnAbortThrow).toHaveBeenCalledWith('orphan-3', 1000, 'r1');

  const deleteUnusedOnQueueInterrupt = vi.fn(async () => {});
  const queueInterrupted = withQuietRunArchive({
    fire: async (_schedule, runCtx) => {
      await runCtx.onSessionBound?.('orphan-interrupted');
      throw new ScheduleQueueInterruptedError('dropped before dispatch');
    },
  }, {
    isRunSilenced: () => false,
    archiveIfUntouched: vi.fn(async () => {}),
    archivePerRoundIfUntouched: vi.fn(async () => {}),
    deleteUnusedIfUntouched: deleteUnusedOnQueueInterrupt,
    warn: vi.fn(),
  });
  await expect(queueInterrupted.fire(unbound, ctx())).rejects.toBeInstanceOf(ScheduleQueueInterruptedError);
  expect(deleteUnusedOnQueueInterrupt).toHaveBeenCalledWith('orphan-interrupted', 1000, 'r1');

  const warnDeferred = setup(null, { sessionId: 'orphan-4', deferred: true, deferRetryMs: 1 });
  warnDeferred.deleteUnusedIfUntouched.mockRejectedValueOnce(new Error('db busy'));
  expect(await warnDeferred.wrapped.fire(unbound, ctx())).toMatchObject({ sessionId: 'orphan-4', deferred: true });
  expect(warnDeferred.warn).toHaveBeenCalledOnce();

  for (const [sched, result, runCtx] of [
    [unbound, { sessionId: 'earlier-quota-session', deferred: true, deferRetryMs: 90_000, deferReason: 'usage-limit-wait' }, ctx()],
    [unbound, { sessionId: 'held-session', deferred: true, deferRetryMs: 60_000, deferReason: 'profile-held' }, ctx()],
    [schedule, { sessionId: 'task', deferred: true, deferRetryMs: 90_000 }, ctx()],
    [{ id: 's3', persistentSession: true } as unknown as Schedule, { sessionId: 'home', deferred: true, deferRetryMs: 90_000 }, ctx()],
    [unbound, { sessionId: 'resumed', deferred: true, deferRetryMs: 90_000 }, ctx({ resumeSessionId: 'resumed' })],
    [unbound, { sessionId: '', deferred: true, deferRetryMs: 90_000 }, ctx()],
  ] as const) {
    const s = setup('archived', result as FireResult);
    await s.wrapped.fire(sched, runCtx);
    expect(s.deleteUnusedIfUntouched).not.toHaveBeenCalled();
  }
});
