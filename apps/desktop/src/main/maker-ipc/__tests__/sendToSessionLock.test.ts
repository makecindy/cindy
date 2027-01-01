import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acquireSendToSessionLock,
  handOffSendToSessionLock,
  hasSendToSessionLock,
  setSendToSessionLockStage,
  trackSendToSessionLockRun,
  withSendToSessionLock,
  withSendToSessionLockAndWake,
  withSessionRestartLock,
} from '../sendToSessionLock';

const h = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    info: () => undefined,
    warn: (...args: unknown[]) => h.warn(...args),
    error: () => undefined,
  }),
}));

const warnMock = h.warn;

describe('sendToSessionLock', () => {
  it('runs the wake callback after releasing the target lock', async () => {
    let lockHeldDuringWake = false;

    await withSendToSessionLockAndWake('wake-after-release', async () => {}, () => {
      lockHeldDuringWake = hasSendToSessionLock('wake-after-release');
    });

    expect(lockHeldDuringWake).toBe(false);
  });

  it('defers the wake callback for same-session re-entry until the owner releases', async () => {
    let woke = false;

    await withSendToSessionLock('reentrant-wake', async () => {
      await withSendToSessionLockAndWake('reentrant-wake', async () => {}, () => { woke = true; });
      expect(woke).toBe(false);
    });
    await vi.waitFor(() => expect(woke).toBe(true));
  });

  it('removes a cancelled waiting send without breaking FIFO', async () => {
    const reason = 'cancelled';
    const id = 'cancel-wait';
    const first = await acquireSendToSessionLock(id);
    const abort = new AbortController();
    let cancelledRan = false;
    let failure: unknown;
    const cancelled = withSendToSessionLock(id, async () => { cancelledRan = true; }, undefined, abort.signal)
      .catch(error => { failure = error; });
    let releaseNext!: () => void;
    const next = acquireSendToSessionLock(id).then(release => { releaseNext = release; });
    abort.abort(new Error(reason));
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toBe(abort.signal.reason);
    await cancelled;
    expect(cancelledRan).toBe(false);
    expect(releaseNext).toBeUndefined();
    first(); await next;
    let lastRan = false;
    const last = withSendToSessionLock(id, async () => { lastRan = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(lastRan).toBe(false);
    releaseNext(); await last;
    expect(cancelledRan).toBe(false);
    expect(lastRan).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock(id)).toBe(false);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('releases the rejected call before acquiring its retry slot and preserves the final receipt', async () => {
    const firstSettled = Promise.withResolvers<void>();
    const retrySettled = Promise.withResolvers<string>();
    const priorWaiting = vi.fn(async () => {});
    const retry = vi.fn(() => retrySettled.promise);
    const signal = new AbortController().signal;
    const logicalSend = withSendToSessionLock('retry-handoff', async () => {
      await firstSettled.promise;
      return handOffSendToSessionLock('retry-handoff', retry, signal);
    });
    await vi.advanceTimersByTimeAsync(0);
    const pending = withSendToSessionLock('retry-handoff', priorWaiting);
    expect(priorWaiting).not.toHaveBeenCalled();
    firstSettled.resolve();
    await pending;
    expect(priorWaiting).toHaveBeenCalledOnce();
    retrySettled.resolve('dispatched');
    await expect(logicalSend).resolves.toBe('dispatched');
    expect(retry).toHaveBeenCalledOnce();
    expect(priorWaiting.mock.invocationCallOrder[0]).toBeLessThan(retry.mock.invocationCallOrder[0]);
  });

  it('rejects an already cancelled acquisition without installing a queue entry', async () => {
    const abort = new AbortController(); abort.abort();
    await expect(acquireSendToSessionLock('pre-cancelled', undefined, undefined, abort.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(hasSendToSessionLock('pre-cancelled')).toBe(false);
  });

  it('keeps an acquired operation serialized until its cancellation cleanup actually finishes', async () => {
    const abort = new AbortController();
    let finish!: () => void;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    const held = withSendToSessionLock('cancel-cleanup', () => cleanup, undefined, abort.signal);
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    let nextRan = false;
    const next = withSendToSessionLock('cancel-cleanup', async () => { nextRan = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(nextRan).toBe(false);
    finish(); await held; await next;
    expect(nextRan).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock('cancel-cleanup')).toBe(false);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    warnMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('warns and bails when a chained critical section never settles', async () => {
    let settleRun!: () => void;
    const run = new Promise<void>((resolve) => {
      settleRun = resolve;
    });
    let stage = 'queue-restore';
    const observed = trackSendToSessionLockRun('s1', run, () => stage);

    expect(hasSendToSessionLock('s1')).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock.mock.calls[0][0]).toBe('sendToSession lock still held after expected budget');
    expect(warnMock.mock.calls[0][1]).toMatchObject({ sessionId: 's1', stage: 'queue-restore' });

    stage = 'live-send';
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(warnMock).toHaveBeenCalledTimes(2);
    expect(warnMock.mock.calls[1][0]).toBe(
      'sendToSession lock bailed out; later senders proceed while the stuck holder finishes',
    );
    expect(warnMock.mock.calls[1][1]).toMatchObject({ sessionId: 's1', stage: 'live-send' });
    expect(hasSendToSessionLock('s1')).toBe(false);

    const nextRun = Promise.resolve('next');
    trackSendToSessionLockRun('s1', nextRun, () => 'done');
    await expect(nextRun).resolves.toBe('next');

    settleRun();
    await expect(observed).resolves.toBeUndefined();
    expect(warnMock).toHaveBeenCalledTimes(2);
    expect(hasSendToSessionLock('s1')).toBe(false);
  });

  it('does not warn or bail on a critical section that settles in time', async () => {
    let resolveRun!: (value: string) => void;
    const run = new Promise<string>((resolve) => {
      resolveRun = resolve;
    });
    const observed = trackSendToSessionLockRun('s2', run, () => 'live-send');
    resolveRun('ok');
    await expect(observed).resolves.toBe('ok');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(warnMock).not.toHaveBeenCalled();
    expect(hasSendToSessionLock('s2')).toBe(false);
  });

  it('frees the entry when the critical section rejects and still lets waiters proceed', async () => {
    const run = Promise.reject(new Error('boom'));
    const observed = trackSendToSessionLockRun('s3', run);
    await expect(observed).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock('s3')).toBe(false);
    expect(warnMock).not.toHaveBeenCalled();
    const next = withSendToSessionLock('s3', async () => 'next');
    await expect(next).resolves.toBe('next');
  });

  it('keeps FIFO order for the acquire/release lease form', async () => {
    const first = await acquireSendToSessionLock('s4');
    let secondAcquired = false;
    const second = acquireSendToSessionLock('s4').then((release) => {
      secondAcquired = true;
      release();
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(secondAcquired).toBe(false);
    first();
    await second;
    await vi.advanceTimersByTimeAsync(0);
    expect(secondAcquired).toBe(true);
    expect(hasSendToSessionLock('s4')).toBe(false);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('bails a lease whose holder never releases and does not clobber the successor entry', async () => {
    const first = await acquireSendToSessionLock('s5');
    let secondReleased = false;
    const second = acquireSendToSessionLock('s5').then((release) => {
      secondReleased = true;
      release();
    });
    await vi.advanceTimersByTimeAsync(30_000 + 5 * 60_000);
    await second;
    expect(secondReleased).toBe(true);
    expect(hasSendToSessionLock('s5')).toBe(false);
    first();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(hasSendToSessionLock('s5')).toBe(false));
    expect(warnMock.mock.calls.filter(([m]) => m.includes('bailed out'))).toHaveLength(1);
  });

  it('serializes withSendToSessionLock tasks and cleans up on throw', async () => {
    const order: string[] = [];
    const a = withSendToSessionLock('s6', async () => {
      order.push('a:start');
      // real-wait: keep the first lock holder active while the queued call observes serialization.
      await new Promise((r) => setTimeout(r, 100));
      order.push('a:end');
    });
    const b = withSendToSessionLock('s6', async () => {
      order.push('b');
    });
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([a, b]);
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['a:start', 'a:end', 'b']);
    expect(hasSendToSessionLock('s6')).toBe(false);

    await expect(
      withSendToSessionLock('s6', async () => {
        throw new Error('task failed');
      }),
    ).rejects.toThrow('task failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock('s6')).toBe(false);
  });

  it.each(['lease', 'wrapper'] as const)('reports the current %s holder stage at warn and bail', async (form) => {
    const id = `staged-${form}`;
    let stage = 'prepare';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run = form === 'lease'
      ? acquireSendToSessionLock(id, undefined, () => stage).then(async (unlock) => {
        await gate;
        unlock();
      })
      : withSendToSessionLock(id, () => gate, () => stage);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnMock).toHaveBeenLastCalledWith(
      'sendToSession lock still held after expected budget',
      { sessionId: id, heldMs: 30_000, stage: 'prepare' },
    );
    stage = 'dispatch';
    await vi.advanceTimersByTimeAsync(270_000);
    expect(warnMock).toHaveBeenLastCalledWith(
      'sendToSession lock bailed out; later senders proceed while the stuck holder finishes',
      { sessionId: id, heldMs: 300_000, stage: 'dispatch' },
    );
    expect(hasSendToSessionLock(id)).toBe(false);
    release();
    await run;
  });

  it('samples only the acquired holder, then stops sampling after release', async () => {
    const firstStage = vi.fn(() => 'first');
    const secondStage = vi.fn(() => 'second');
    const first = await acquireSendToSessionLock('staged-queue', undefined, firstStage);
    const secondPending = acquireSendToSessionLock('staged-queue', undefined, secondStage);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(firstStage).toHaveBeenCalledTimes(1);
    expect(secondStage).not.toHaveBeenCalled();
    first();
    const second = await secondPending;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(firstStage).toHaveBeenCalledTimes(1);
    expect(secondStage).toHaveBeenCalledTimes(1);
    second();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(secondStage).toHaveBeenCalledTimes(1);
    expect(hasSendToSessionLock('staged-queue')).toBe(false);
  });

  it('starts each watchdog after acquisition so a stalled holder cannot release all queued sends', async () => {
    const first = await acquireSendToSessionLock('queued-watchdogs');
    let secondRelease: (() => void) | undefined;
    let thirdAcquired = false;
    const second = acquireSendToSessionLock('queued-watchdogs').then((release) => {
      secondRelease = release;
    });
    const third = acquireSendToSessionLock('queued-watchdogs').then((release) => {
      thirdAcquired = true;
      release();
    });

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await second;
    expect(secondRelease).toBeTypeOf('function');
    expect(thirdAcquired).toBe(false);
    expect(hasSendToSessionLock('queued-watchdogs')).toBe(true);

    first();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(thirdAcquired).toBe(false);
    secondRelease!();
    await third;
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock('queued-watchdogs')).toBe(false);
  });

  it('same-chain reentry runs the nested task without deadlocking (reentrancy fix)', async () => {
    let innerRan = false;
    const result = await withSendToSessionLock('s-reentry', async () => {
      const nested = await withSendToSessionLock('s-reentry', async () => {
        innerRan = true;
        return 'inner-ok';
      });
      expect(nested).toBe('inner-ok');
      expect(innerRan).toBe(true);
      return 'outer-ok';
    });
    expect(result).toBe('outer-ok');
    expect(innerRan).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock('s-reentry')).toBe(false);
    expect(warnMock.mock.calls.some((call) => String(call[0]).includes('bailed out'))).toBe(false);
  });

  it('a detached background send spawned inside the critical section re-queues after the outer release', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let bgDone = false;
    let bgFinished!: Promise<void>;
    await withSendToSessionLock('s-bg', async () => {
      bgFinished = gate.then(() =>
        withSendToSessionLock('s-bg', async () => {
          bgDone = true;
        }),
      );
    });

    let releaseOther!: () => void;
    const otherHolding = new Promise<void>((resolve) => {
      releaseOther = resolve;
    });
    const other = withSendToSessionLock('s-bg', () => otherHolding);

    openGate();
    await vi.advanceTimersByTimeAsync(0);
    expect(bgDone).toBe(false);

    releaseOther();
    await other;
    await bgFinished;
    expect(bgDone).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock('s-bg')).toBe(false);
  });

  it('same-chain reentry still passes when another acquisition is queued behind the holder', async () => {
    let innerRan = false;
    let queuedAcquired = false;
    let releaseQueued!: () => void;
    const queuedHolding = new Promise<void>((resolve) => {
      releaseQueued = resolve;
    });
    let queuedDone!: Promise<void>;

    await withSendToSessionLock('s-queue', async () => {
      queuedDone = (async () => {
        const release = await acquireSendToSessionLock('s-queue');
        queuedAcquired = true;
        await queuedHolding;
        release();
      })();
      await vi.advanceTimersByTimeAsync(0);
      expect(queuedAcquired).toBe(false);

      await withSendToSessionLock('s-queue', async () => {
        innerRan = true;
      });
      expect(innerRan).toBe(true);
    });

    releaseQueued();
    await queuedDone;
    expect(innerRan).toBe(true);
    expect(queuedAcquired).toBe(true);
  });

  it('same-chain reentry is refused once a session restart is queued', async () => {
    let nestedRan = false;
    let releaseRestart!: () => void;
    const restartHolding = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    let restartDone!: Promise<void>;

    await withSendToSessionLock('s-restart', async () => {
      restartDone = (async () => {
        const result = await withSessionRestartLock('s-restart', () => restartHolding);
        return result;
      })();
      await vi.advanceTimersByTimeAsync(0);

      await expect(withSendToSessionLock('s-restart', async () => {
        nestedRan = true;
      })).rejects.toThrow('Session restart is still in progress');
      expect(nestedRan).toBe(false);
    });

    releaseRestart();
    await restartDone;
    expect(nestedRan).toBe(false);
  });

  it('reports stages updated via setSendToSessionLockStage at warn and bail, ignoring updates after release or for other sessions', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run = withSendToSessionLock('s-dynamic-stage', async () => {
      setSendToSessionLockStage('s-dynamic-stage', 'read-session-bot-config');
      setSendToSessionLockStage('other-session', 'should-be-ignored');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(warnMock).toHaveBeenLastCalledWith(
        'sendToSession lock still held after expected budget',
        { sessionId: 's-dynamic-stage', heldMs: 30_000, stage: 'read-session-bot-config' },
      );
      setSendToSessionLockStage('s-dynamic-stage', 'lazy-create-bootstrap-session');
      await vi.advanceTimersByTimeAsync(270_000);
      expect(warnMock).toHaveBeenLastCalledWith(
        'sendToSession lock bailed out; later senders proceed while the stuck holder finishes',
        { sessionId: 's-dynamic-stage', heldMs: 300_000, stage: 'lazy-create-bootstrap-session' },
      );
      await gate;
    });

    await vi.advanceTimersByTimeAsync(0);
    setSendToSessionLockStage('s-dynamic-stage', 'outside-lock-ignored');
    release();
    await run;

    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const secondRun = withSendToSessionLock('s-dynamic-stage', () => secondGate);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnMock).toHaveBeenLastCalledWith(
      'sendToSession lock still held after expected budget',
      { sessionId: 's-dynamic-stage', heldMs: 30_000, stage: 'unknown' },
    );
    releaseSecond();
    await secondRun;
  });

  it('prefers the owning lock stage updated by a re-entrant call and ignores detached updates after release', async () => {
    let fireDetached!: () => void;
    let detachedDone!: Promise<void>;
    const triggerDetached = new Promise<void>((resolve) => { fireDetached = resolve; });
    await withSendToSessionLock('s-reentry-stage', async () => {
      setSendToSessionLockStage('s-reentry-stage', 'reconcile-model-route');
      detachedDone = triggerDetached.then(() => {
        setSendToSessionLockStage('s-reentry-stage', 'late-update');
      });
      await withSendToSessionLock('s-reentry-stage', async () => {
        setSendToSessionLockStage('s-reentry-stage', 'bootstrap-create-session');
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(warnMock).toHaveBeenLastCalledWith(
        'sendToSession lock still held after expected budget',
        { sessionId: 's-reentry-stage', heldMs: 30_000, stage: 'bootstrap-create-session' },
      );
    }, () => 'fallback-stage');
    await vi.advanceTimersByTimeAsync(0);
    expect(hasSendToSessionLock('s-reentry-stage')).toBe(false);

    let releaseNext!: () => void;
    const nextGate = new Promise<void>((resolve) => { releaseNext = resolve; });
    const nextRun = withSendToSessionLock('s-reentry-stage', async () => {
      fireDetached();
      await detachedDone;
      await nextGate;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnMock).toHaveBeenLastCalledWith(
      'sendToSession lock still held after expected budget',
      { sessionId: 's-reentry-stage', heldMs: 30_000, stage: 'unknown' },
    );
    releaseNext();
    await nextRun;
  });

  it('extends bailout budget to 11 minutes for compact-session stage without prematurely releasing waiters at 5 minutes', async () => {
    const id = 's-compact-budget';
    let releaseCompact!: () => void;
    const compactGate = new Promise<void>((resolve) => { releaseCompact = resolve; });
    let waiterRan = false;
    const holder = withSendToSessionLock(id, async () => {
      setSendToSessionLockStage(id, 'bootstrap-create-session');
      setSendToSessionLockStage(id, 'compact-session');
      await compactGate;
      return 'compacted';
    }, () => 'compact-session');
    const waiter = withSendToSessionLock(id, async () => {
      waiterRan = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(warnMock).toHaveBeenLastCalledWith(
        'sendToSession lock still held after expected budget',
        { sessionId: id, heldMs: 30_000, stage: 'compact-session' },
      );
      await vi.advanceTimersByTimeAsync(370_000);
      expect(waiterRan).toBe(false);
      expect(hasSendToSessionLock(id)).toBe(true);
      expect(warnMock.mock.calls.some(([m]) => String(m).includes('bailed out'))).toBe(false);
    } finally {
      releaseCompact();
    }
    await expect(holder).resolves.toBe('compacted');
    await waiter;
    await vi.advanceTimersByTimeAsync(0);
    expect(waiterRan).toBe(true);
    expect(hasSendToSessionLock(id)).toBe(false);
  });

  it('bails out a genuinely hung compact-session holder after 11 minutes', async () => {
    const id = 's-compact-hung';
    let releaseCompact!: () => void;
    const compactGate = new Promise<void>((resolve) => { releaseCompact = resolve; });
    const holder = withSendToSessionLock(id, () => compactGate, () => 'compact-session');
    try {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(hasSendToSessionLock(id)).toBe(true);
      expect(warnMock.mock.calls.some(([m]) => String(m).includes('bailed out'))).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(warnMock).toHaveBeenLastCalledWith(
        'sendToSession lock bailed out; later senders proceed while the stuck holder finishes',
        { sessionId: id, heldMs: 11 * 60_000, stage: 'compact-session' },
      );
      expect(hasSendToSessionLock(id)).toBe(false);
    } finally {
      releaseCompact();
    }
    await holder;
  });
});
