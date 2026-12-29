import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_STOP_GRACE_MS,
  BACKGROUND_SHORT_KEEPALIVE_MS,
  createBackgroundConnection,
  type BackgroundKeepAliveLease,
} from '@/device-link/backgroundConnection';
import { createRemoteSyncCoordinator, retryRemoteSyncRead } from '@/device-link/remoteSyncTask';
import { readProgressiveMessageWindow, settleProgressiveSnapshot, runSessionMessagesSnapshotSingleFlight } from '@/device-link/sessionSnapshotSingleFlight';
import { notificationRecoveryRoute } from '@/notifications/pushRegistrationModel';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { classifySnapshotBatchFailure, rehydrateDeviceLinkPeer } from '@/device-link/rehydrate';
import type { RemoteMessage } from '@/session/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('background push recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(100_000); });
  afterEach(() => vi.useRealTimers());

  function fixture(pendingTransitions?: () => Promise<void>[]) {
    let background = true;
    const release = deferred<void>();
    const stop = vi.fn();
    const connect = vi.fn();
    const report = vi.fn();
    const releaseTopics = vi.fn(() => [release.promise]);
    let holds = 0;
    const lifecycle = createBackgroundConnection({
      isBackground: () => background,
      isHeld: () => holds > 0,
      releaseTopics, stop, connect, report,
      pendingTransitions,
      graceMs: 2500, releaseWaitMs: 1000, suspendMs: 10_000,
    });
    const hold = () => {
      holds += 1;
      lifecycle.held();
      let released = false;
      return () => { if (released) return; released = true; holds -= 1; if (holds === 0) lifecycle.unheld(); };
    };
    return { lifecycle, hold, release, stop, connect, releaseTopics, report, active: () => { background = false; lifecycle.active(); } };
  }

  it('keeps stopping and reconnecting when a diagnostic sink throws', async () => {
    const f = fixture();
    f.report.mockImplementation(() => { throw new Error('diagnostic unavailable'); });
    f.lifecycle.background();
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.stop).toHaveBeenCalledTimes(1);
    f.active();
    expect(f.connect).toHaveBeenCalledTimes(1);
    f.release.resolve();
    f.lifecycle.dispose();
  });

  it('records grace execution and ignores release completion from an old background', async () => {
    const f = fixture();
    f.lifecycle.background();
    expect(f.report).toHaveBeenLastCalledWith({ phase: 'background', generation: 1, elapsedMs: 0, releases: 1 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(f.report).toHaveBeenLastCalledWith({ phase: 'grace-fired', generation: 1, elapsedMs: 2500, transitions: 0 });
    f.active();
    const count = f.report.mock.calls.length;
    f.release.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.report).toHaveBeenCalledTimes(count);
    expect(f.stop).not.toHaveBeenCalled();
  });

  it('a hold defers the grace stop and its release stops the connection in the background', async () => {
    const f = fixture();
    f.lifecycle.background();
    const release = f.hold();
    expect(f.connect).toHaveBeenLastCalledWith('hold');
    f.release.resolve();
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.stop).not.toHaveBeenCalled();
    release();
    release();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.report).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'stop', reason: 'hold-released' }));
  });

  it('a hold released before the grace period leaves the stop to the grace period', async () => {
    const f = fixture();
    f.lifecycle.background();
    f.hold()();
    expect(f.stop).not.toHaveBeenCalled();
    f.release.resolve();
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it('a hold restarts a stopped connection, keeps it for overlapping work, and never stops a foreground one', async () => {
    const f = fixture();
    f.lifecycle.background();
    f.release.resolve();
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.stop).toHaveBeenCalledTimes(1);
    const first = f.hold();
    const second = f.hold();
    expect(f.connect).toHaveBeenCalledTimes(2);
    first();
    expect(f.stop).toHaveBeenCalledTimes(1);
    f.active();
    second();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.connect).toHaveBeenLastCalledWith('active');
  });

  it('replaces a half-open socket immediately when JS was suspended during the final unsubscribe', async () => {
    const f = fixture();
    f.lifecycle.background();
    await vi.advanceTimersByTimeAsync(2500);
    expect(f.releaseTopics).toHaveBeenCalledTimes(2);
    expect(f.stop).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 60_000);
    f.active();
    expect(f.report).toHaveBeenCalledWith({ phase: 'active', generation: 1, elapsedMs: 62500 });
    expect(f.report).toHaveBeenLastCalledWith({ phase: 'stop', generation: 1, elapsedMs: 62500, reason: 'suspended' });
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(f.stop.mock.invocationCallOrder[0]).toBeLessThan(f.connect.mock.invocationCallOrder[0]);
    f.release.resolve();
    await vi.runAllTimersAsync();
    expect(f.stop).toHaveBeenCalledTimes(1);
    f.lifecycle.dispose();
  });

  it('keeps an explicitly held connection intact across a long background stay when returning to foreground', async () => {
    const f = fixture();
    const releaseHold = f.hold();
    f.lifecycle.background();
    f.release.resolve();
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.stop).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 60_000);
    f.active();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.connect).toHaveBeenLastCalledWith('active');
    releaseHold();
    f.lifecycle.dispose();
  });

  it('keeps the healthy socket for a quick app switch and releases heavy topics immediately', async () => {
    const f = fixture();
    f.lifecycle.background();
    expect(f.releaseTopics).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    f.active();
    f.release.resolve();
    await vi.runAllTimersAsync();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it.each(['authorize', 'reject', 'timeout', 'foreground', 'dispose'])(
    'keeps signaling through a slow media handoff without retaining heavy topics: %s', async (outcome) => {
      const handoff = deferred<void>();
      const f = fixture(() => [handoff.promise]);
      f.lifecycle.background();
      expect(f.releaseTopics).toHaveBeenCalledTimes(1);
      f.release.resolve();
      await vi.advanceTimersByTimeAsync(3200);
      expect(f.stop).not.toHaveBeenCalled();
      if (outcome === 'foreground') f.active();
      if (outcome === 'dispose') f.lifecycle.dispose();
      if (outcome === 'reject') handoff.reject(new Error('denied'));
      else if (outcome !== 'timeout') handoff.resolve();
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === 'timeout') {
        await vi.advanceTimersByTimeAsync(799);
        expect(f.stop).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(f.stop).toHaveBeenCalledTimes(['foreground', 'dispose'].includes(outcome) ? 0 : 1);
      handoff.resolve();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.stop).toHaveBeenCalledTimes(['foreground', 'dispose'].includes(outcome) ? 0 : 1);
      f.lifecycle.dispose();
    },
  );

  it('bounds final unsubscribe and prevents an old tail from stopping a later background generation', async () => {
    const f = fixture();
    f.lifecycle.background();
    await vi.advanceTimersByTimeAsync(2500);
    f.active();
    f.lifecycle.background();
    f.release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stop).not.toHaveBeenCalled();
    f.lifecycle.dispose();
    await vi.runAllTimersAsync();
    expect(f.stop).not.toHaveBeenCalled();
    const g = fixture();
    g.lifecycle.background();
    await vi.advanceTimersByTimeAsync(3500);
    expect(g.stop).toHaveBeenCalledTimes(1);
    expect(g.report).toHaveBeenLastCalledWith({ phase: 'stop', generation: 1, elapsedMs: 3500, reason: 'grace', releaseOutcome: 'timed-out' });
    g.lifecycle.dispose();
  });

  function keepAliveFixture(options?: {
    canKeepAlive?: () => boolean;
    budgetMs?: number;
    granted?: boolean;
    deferGrant?: boolean;
    releaseTopics?: () => Promise<void>[];
    pendingTransitions?: () => Promise<void>[];
  }) {
    let background = true;
    let holds = 0;
    const stop = vi.fn();
    const connect = vi.fn();
    const report = vi.fn();
    const releaseTopics = vi.fn(options?.releaseTopics ?? (() => []));
    const leaseEnds: ReturnType<typeof vi.fn>[] = [];
    const expiringCallbacks: Array<() => void> = [];
    const pendingGrants: Array<ReturnType<typeof deferred<BackgroundKeepAliveLease>>> = [];
    const beginKeepAliveLease = vi.fn(
      (maxMs: number, leaseOptions: { onExpiring: () => void }) => {
        expiringCallbacks.push(leaseOptions.onExpiring);
        const end = vi.fn();
        leaseEnds.push(end);
        const lease: BackgroundKeepAliveLease = {
          granted: options?.granted ?? true,
          budgetMs: options?.budgetMs ?? maxMs,
          end,
        };
        if (options?.deferGrant) {
          const pending = deferred<BackgroundKeepAliveLease>();
          pendingGrants.push(pending);
          return pending.promise;
        }
        return Promise.resolve(lease);
      },
    );
    const lifecycle = createBackgroundConnection({
      isBackground: () => background,
      isHeld: () => holds > 0,
      canKeepAlive: options?.canKeepAlive ?? (() => true),
      shortKeepAliveMs: BACKGROUND_SHORT_KEEPALIVE_MS,
      beginKeepAliveLease,
      releaseTopics,
      pendingTransitions: options?.pendingTransitions,
      stop,
      connect,
      report,
      graceMs: 2_500,
      releaseWaitMs: 1_000,
      suspendMs: 10_000,
    });
    const hold = () => {
      holds += 1;
      lifecycle.held();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds === 0) lifecycle.unheld();
      };
    };
    return {
      lifecycle,
      hold,
      stop,
      connect,
      report,
      releaseTopics,
      beginKeepAliveLease,
      leaseEnds,
      expiringCallbacks,
      pendingGrants,
      enterBackground: (allowShortKeepAlive = true) => {
        background = true;
        lifecycle.background({ allowShortKeepAlive });
      },
      active: () => {
        background = false;
        lifecycle.active();
      },
    };
  }

  it('keeps the underlying link alive up to 12s while releasing session topics at t=0 and avoids the 10s suspend reset when JS stays alive', async () => {
    const f = keepAliveFixture();
    f.enterBackground(true);
    expect(f.releaseTopics).toHaveBeenCalledTimes(1);
    expect(f.beginKeepAliveLease).toHaveBeenCalledTimes(1);
    expect(f.beginKeepAliveLease.mock.calls[0][0]).toBe(13_000);

    await vi.advanceTimersByTimeAsync(11_000);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.leaseEnds[0]).not.toHaveBeenCalled();

    f.active();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(f.connect).toHaveBeenCalledExactlyOnceWith('active');
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'active',
      keepAlive: true,
    }));
    f.lifecycle.dispose();
  });

  it('keeps the original grace retry when the initial topic release rejects', async () => {
    let releaseCalls = 0;
    const f = keepAliveFixture({
      releaseTopics: () => {
        releaseCalls += 1;
        return [releaseCalls === 1 ? Promise.reject(new Error('unsubscribe failed')) : Promise.resolve()];
      },
    });
    f.enterBackground(true);
    await Promise.resolve();
    expect(f.beginKeepAliveLease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_500);
    expect(f.releaseTopics).toHaveBeenCalledTimes(2);
    expect(f.stop).toHaveBeenCalledTimes(1);
    f.lifecycle.dispose();
  });

  it('keeps the original grace timeout when the initial topic release never settles', async () => {
    const pending = deferred<void>();
    let releaseCalls = 0;
    const f = keepAliveFixture({
      releaseTopics: () => {
        releaseCalls += 1;
        return [releaseCalls === 1 ? pending.promise : new Promise<void>(() => {})];
      },
    });
    f.enterBackground(true);
    await Promise.resolve();
    expect(f.beginKeepAliveLease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_500);
    expect(f.releaseTopics).toHaveBeenCalledTimes(2);
    expect(f.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(f.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.stop).toHaveBeenCalledTimes(1);

    pending.resolve();
    await vi.runAllTimersAsync();
    expect(f.beginKeepAliveLease).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledTimes(1);
    f.lifecycle.dispose();
  });

  it('ends a late keepalive grant after the grace shutdown has already started', async () => {
    const transitions = deferred<void>();
    const f = keepAliveFixture({
      deferGrant: true,
      pendingTransitions: () => [transitions.promise],
    });
    f.enterBackground(true);
    expect(f.beginKeepAliveLease).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(f.stop).not.toHaveBeenCalled();

    const staleEnd = vi.fn();
    f.pendingGrants[0].resolve({ granted: true, budgetMs: 13_000, end: staleEnd });
    await Promise.resolve();
    expect(staleEnd).toHaveBeenCalledOnce();
    expect(f.report).not.toHaveBeenCalledWith(expect.objectContaining({ phase: 'keepalive-granted' }));

    transitions.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.stop).toHaveBeenCalledTimes(1);
    f.lifecycle.dispose();
  });

  it('stops cleanly at 12s, releases the native lease, and triggers suspend reset when returning later', async () => {
    const f = keepAliveFixture();
    f.enterBackground(true);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(f.stop).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(f.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'grace',
    }));

    vi.setSystemTime(Date.now() + 30_000);
    f.active();
    expect(f.stop).toHaveBeenCalledTimes(2);
    expect(f.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'suspended',
    }));
    expect(f.connect).toHaveBeenLastCalledWith('active');
    f.lifecycle.dispose();
  });

  it('stops immediately without waiting releaseWaitMs when iOS fires onExpiring early', async () => {
    const f = keepAliveFixture();
    f.enterBackground(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.stop).not.toHaveBeenCalled();

    f.expiringCallbacks[0]();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(f.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'lease-expiring',
    }));

    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.stop).toHaveBeenCalledTimes(1);
    f.lifecycle.dispose();
  });

  it('lets native expiry interrupt a pending graceful shutdown', async () => {
    const transitions = deferred<void>();
    const f = keepAliveFixture({
      pendingTransitions: () => [transitions.promise],
    });
    f.enterBackground(true);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.stop).not.toHaveBeenCalled();

    f.expiringCallbacks[0]();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(f.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'lease-expiring',
    }));

    transitions.resolve();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.leaseEnds[0]).toHaveBeenCalledTimes(1);
    f.lifecycle.dispose();
  });

  it('detects real OS suspend wall-clock drift at 0ms even before 10s and forces suspend reset', async () => {
    const f = keepAliveFixture();
    f.enterBackground(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.stop).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 5_000);
    f.active();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'suspended',
    }));
    expect(f.connect).toHaveBeenLastCalledWith('active');
    f.lifecycle.dispose();
  });

  it('never requests short keepalive on cold background wakes or offline entries and falls back to 2.5s when lease is too short', async () => {
    const cold = keepAliveFixture();
    cold.enterBackground(false);
    expect(cold.beginKeepAliveLease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(cold.stop).toHaveBeenCalledTimes(1);
    cold.lifecycle.dispose();

    const offline = keepAliveFixture({ canKeepAlive: () => false });
    offline.enterBackground(true);
    expect(offline.beginKeepAliveLease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(offline.stop).toHaveBeenCalledTimes(1);
    offline.lifecycle.dispose();

    const shortLease = keepAliveFixture({ budgetMs: 3_000 });
    shortLease.enterBackground(true);
    await Promise.resolve();
    expect(shortLease.leaseEnds[0]).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(shortLease.stop).toHaveBeenCalledTimes(1);
    shortLease.lifecycle.dispose();
  });

  it('releases late native grants across rapid foreground cycling and cancels keepalive when connection drops', async () => {
    const f = keepAliveFixture({ deferGrant: true });
    f.enterBackground(true);
    f.active();
    const staleEnd = vi.fn();
    f.pendingGrants[0].resolve({ granted: true, budgetMs: 13_000, end: staleEnd });
    await Promise.resolve();
    expect(staleEnd).toHaveBeenCalledTimes(1);
    expect(f.stop).not.toHaveBeenCalled();

    const dropping = keepAliveFixture();
    dropping.enterBackground(true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(dropping.stop).not.toHaveBeenCalled();
    dropping.lifecycle.noteConnectionLost();
    expect(dropping.stop).toHaveBeenCalledTimes(1);
    expect(dropping.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(dropping.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'connection-lost',
    }));

    const heldDropping = keepAliveFixture();
    const releaseHold = heldDropping.hold();
    heldDropping.enterBackground(true);
    await vi.advanceTimersByTimeAsync(4_000);
    heldDropping.lifecycle.noteConnectionLost();
    expect(heldDropping.stop).not.toHaveBeenCalled();
    expect(heldDropping.leaseEnds[0]).toHaveBeenCalledTimes(1);
    releaseHold();
    expect(heldDropping.stop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(heldDropping.stop).toHaveBeenCalledTimes(1);
    heldDropping.lifecycle.dispose();
    f.lifecycle.dispose();
    dropping.lifecycle.dispose();
  });

  it('stops on mid-background suspend drift without duplicate suspend stop on immediate foreground return, and hands off keepalive lease to active hold at 12s', async () => {
    const drifting = keepAliveFixture();
    drifting.enterBackground(true);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(Date.now() + 5_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(drifting.stop).toHaveBeenCalledTimes(1);
    expect(drifting.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(drifting.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'suspended',
    }));

    drifting.active();
    expect(drifting.stop).toHaveBeenCalledTimes(1);
    expect(drifting.connect).toHaveBeenLastCalledWith('active');
    drifting.lifecycle.dispose();

    const handedOff = keepAliveFixture();
    handedOff.enterBackground(true);
    const releaseHold = handedOff.hold();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(handedOff.stop).not.toHaveBeenCalled();
    expect(handedOff.leaseEnds[0]).toHaveBeenCalledTimes(1);
    expect(handedOff.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'grace-fired',
      held: true,
    }));

    releaseHold();
    expect(handedOff.stop).toHaveBeenCalledTimes(1);
    expect(handedOff.report).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'stop',
      reason: 'hold-released',
    }));
    handedOff.lifecycle.dispose();
  });
});

describe('progressive push snapshots', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); remoteSessionStore.clear(); });
  afterEach(() => { remoteSessionStore.clear(); vi.useRealTimers(); });

  const message: RemoteMessage = {
    id: 'latest', sessionId: 'session-1', role: 'assistant', content: 'latest response',
    clientId: 'latest', toolUseId: null, agentMeta: null, createdAt: '2026-09-05T00:00:00Z',
  };

  it('shows push messages at 100ms while metadata and control state are still pending', async () => {
    const metadata = deferred<number>();
    const history = deferred<RemoteMessage[]>();
    const projection = deferred<void>();
    let recovered = false;
    const timeline: number[] = [];
    const result = readProgressiveMessageWindow({
      readMetadata: () => metadata.promise,
      readMessages: () => history.promise,
      eager: true, shouldReadMessages: () => true, isCurrent: () => true,
      commitMessages: (value) => { remoteSessionStore.setMessages('session-1', value); timeline.push(Date.now()); },
    });
    const complete = Promise.all([result, projection.promise]).then(() => { recovered = true; });
    await vi.advanceTimersByTimeAsync(100);
    history.resolve([message]);
    await vi.advanceTimersByTimeAsync(0);
    expect(remoteSessionStore.getMessages('session-1')).toEqual([message]);
    expect(timeline).toEqual([100]);
    expect(recovered).toBe(false);
    metadata.resolve(1);
    await vi.advanceTimersByTimeAsync(14_900);
    expect(recovered).toBe(false);
    projection.resolve();
    await complete;
    expect(recovered).toBe(true);
  });

  it('starts history on changed metadata without waiting for any auxiliary read', async () => {
    const metadata = deferred<number>();
    const readMessages = vi.fn(async () => [message]);
    const result = readProgressiveMessageWindow({
      readMetadata: () => metadata.promise, readMessages,
      eager: false, shouldReadMessages: (version) => version === 2,
      isCurrent: () => true, commitMessages: () => undefined,
    });
    expect(readMessages).not.toHaveBeenCalled();
    metadata.resolve(2);
    await result;
    expect(readMessages).toHaveBeenCalledTimes(1);
    await readProgressiveMessageWindow({
      readMetadata: async () => 1, readMessages,
      eager: false, shouldReadMessages: () => false,
      isCurrent: () => true, commitMessages: () => undefined,
    });
    expect(readMessages).toHaveBeenCalledTimes(1);
  });

  it('commits a recovery response before a sibling times out and retains the failure classification', async () => {
    const goal = deferred<void>();
    const result = Promise.all([
      settleProgressiveSnapshot(Promise.resolve([message]), (value) => remoteSessionStore.setMessages('session-1', value)),
      settleProgressiveSnapshot(goal.promise, () => undefined),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(remoteSessionStore.getMessages('session-1')).toEqual([message]);
    goal.reject(new Error('INVOKE_TIMEOUT'));
    const settled = await result;
    expect(settled.map((item) => item.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('does not reuse a pre-ACK message request for the post-ACK gap reconciliation', async () => {
    const old = deferred<string>();
    const scope = { deviceId: 'device', sessionId: 'session', connectionEpoch: 1 };
    const fence = { kind: 'detail' as const, generation: 1 };
    const before = runSessionMessagesSnapshotSingleFlight({ ...scope, subscriptionIdentity: null }, 20, fence, () => old.promise);
    const read = vi.fn(async () => 'after-ack');
    expect(await runSessionMessagesSnapshotSingleFlight({ ...scope, subscriptionIdentity: 7 }, 20, fence, read)).toBe('after-ack');
    expect(read).toHaveBeenCalledTimes(1);
    old.resolve('before-ack');
    await before;
  });

  it('cancels shared stale snapshots without touching another peer and fetches a fresh replacement', async () => {
    const old = deferred<string>();
    const other = deferred<string>();
    const scope = { deviceId: 'device-a', sessionId: 'session', connectionEpoch: 1 };
    const fence = { kind: 'detail' as const, generation: 1 };
    const rehydrate = runSessionMessagesSnapshotSingleFlight(scope, 20, fence, () => old.promise);
    const controller = new AbortController();
    const detail = runSessionMessagesSnapshotSingleFlight({ ...scope, signal: controller.signal }, 20, fence, async () => 'unused');
    expect(detail).toBe(rehydrate);
    const peerB = runSessionMessagesSnapshotSingleFlight({ ...scope, deviceId: 'device-b' }, 20, fence, () => other.promise);
    const cancelled = expect(detail).rejects.toThrow('superseded');
    controller.abort();
    await cancelled;
    expect(await runSessionMessagesSnapshotSingleFlight(scope, 20, fence, async () => 'fresh')).toBe('fresh');
    old.reject(new Error('late transport failure'));
    other.resolve('peer-b');
    expect(await peerB).toBe('peer-b');
  });

  it('rejects a late progressive window after its detail authority has been revoked', async () => {
    const history = deferred<RemoteMessage[]>();
    const authority = remoteSessionStore.enterSessionMessageDetail('session-1');
    const result = readProgressiveMessageWindow({
      readMetadata: async () => 1, readMessages: () => history.promise,
      eager: true, shouldReadMessages: () => true,
      isCurrent: () => remoteSessionStore.isSessionMessageAuthorityCurrent(authority),
      commitMessages: (value) => remoteSessionStore.setMessages('session-1', value, { authority }),
    });
    remoteSessionStore.clear();
    history.resolve([message]);
    await result;
    expect(remoteSessionStore.getMessages('session-1')).toEqual([]);
  });

  it('retries still-current rehydrate after a sharing detail is cancelled, fencing the late old reply', async () => {
    const old = deferred<RemoteMessage[]>();
    const scope = { deviceId: 'device-a', sessionId: 'session-1', connectionEpoch: 1 };
    const fence = { kind: 'detail' as const, generation: 1 };
    const read = vi.fn<() => Promise<RemoteMessage[]>>().mockImplementationOnce(() => old.promise).mockResolvedValue([message]);
    const deps = {
      createDeviceSendCohort: () => 1,
      capturePresenceEpoch: () => 1,
      captureResponseEvidenceEpoch: () => 1,
      isPresenceEpochCurrent: () => true,
      isResponseEvidenceEpochCurrent: () => true,
      openLink: () => ({ capturedPresenceEpoch: 1, capturedResponseEvidenceEpoch: 1, request: Promise.resolve() }),
      subscribe: async () => undefined,
      requestSessionsReseed: () => undefined,
      rebuildSessionSnapshot: async () => {
        const settled = await settleProgressiveSnapshot(
          runSessionMessagesSnapshotSingleFlight(scope, 20, fence, read),
          (value) => remoteSessionStore.setMessages('session-1', value),
        );
        const failure = classifySnapshotBatchFailure([settled]);
        if (failure.kind === 'partial-transient') throw Object.assign(new Error('partial snapshot needs retry'), { code: 'INVOKE_TIMEOUT' });
        if (failure.kind === 'reject') throw failure.error;
      },
    };
    const plan = { deviceId: 'device-a', openLink: false, topics: ['session:session-1' as const] };
    const recovery = rehydrateDeviceLinkPeer(plan, deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const detail = runSessionMessagesSnapshotSingleFlight({ ...scope, signal: controller.signal }, 20, fence, read);
    const cancelled = expect(detail).rejects.toThrow('superseded');
    controller.abort();
    await cancelled;
    expect((await recovery).transientFailures).toBe(1);
    expect(remoteSessionStore.getMessages('session-1')).toEqual([]);
    expect((await rehydrateDeviceLinkPeer(plan, deps)).transientFailures).toBe(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(remoteSessionStore.getMessages('session-1')).toEqual([message]);
    old.resolve([{ ...message, content: 'obsolete' }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(remoteSessionStore.getMessages('session-1')).toEqual([message]);
  });

  it('preserves the device query and fragment while replacing an untrusted duplicate navigation hint', () => {
    const route = notificationRecoveryRoute('/sessions/a?deviceId=d&notificationResponse=old#tail', 'id:push&2');
    expect(route).toBe('/sessions/a?deviceId=d&notificationResponse=id%3Apush%262#tail');
    expect(notificationRecoveryRoute('/sessions/a', '1')).toBe('/sessions/a?notificationResponse=1');
  });

  it('keeps the teammate resource params a host adds so the chat opens as that teammate', () => {
    const route = notificationRecoveryRoute(
      '/sessions/chat?deviceId=mac&resourceCollectionId=teammates&resourceId=bot%2F1&resourceKind=bot', 'id:1');
    const query = new URLSearchParams(route.split('?')[1]);
    expect(route.startsWith('/sessions/chat?')).toBe(true);
    expect(Object.fromEntries(query)).toEqual({ deviceId: 'mac', resourceCollectionId: 'teammates',
      resourceId: 'bot/1', resourceKind: 'bot', notificationResponse: 'id:1' });
  });

  const topicLink = { deviceId: 'mac', resourceCollectionId: 'teammates', resourceId: 'bot', resourceKind: 'bot',
    resourceThreadRootSessionId: 'chat', resourceThreadRootClientId: 'root/1' };
  const openedParams = (params: Record<string, string>) => Object.fromEntries(new URLSearchParams(
    notificationRecoveryRoute(`/sessions/topic?${new URLSearchParams(params)}`, 'id:1').split('?')[1]));
  it('opens the topic a host names, and ignores a topic that is only partly named', () => {
    expect(openedParams(topicLink)).toEqual({ ...topicLink, notificationResponse: 'id:1' });
    const { resourceThreadRootSessionId: _session, resourceThreadRootClientId: _client, ...teammate } = topicLink;
    expect(openedParams({ ...teammate, resourceThreadRootSessionId: 'chat' })).toEqual({ ...teammate, notificationResponse: 'id:1' });
    expect(openedParams({ ...teammate, resourceThreadRootClientId: 'root/1' })).toEqual({ ...teammate, notificationResponse: 'id:1' });
    expect(openedParams({ deviceId: 'mac', resourceThreadRootSessionId: 'chat', resourceThreadRootClientId: 'root/1' }))
      .toEqual({ deviceId: 'mac', notificationResponse: 'id:1' });
  });
});

describe('superseded recovery reads', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('starts the new connection without waiting for the old transport timeout and ignores its late reply', async () => {
    const old = deferred<string>();
    const committed: string[] = [];
    const coordinator = createRemoteSyncCoordinator(async (run) => {
      const value = await retryRemoteSyncRead(run, () => run.reasons.includes('old') ? old.promise : Promise.resolve('new'));
      if (!run.isStale()) committed.push(value);
    });
    coordinator.setContext('connection-1');
    const task = coordinator.request({ reason: 'old' });
    coordinator.setContext('connection-2');
    void coordinator.request({ reason: 'new' });
    await vi.advanceTimersByTimeAsync(0);
    await task;
    expect(committed).toEqual(['new']);
    old.resolve('obsolete');
    await vi.advanceTimersByTimeAsync(0);
    expect(committed).toEqual(['new']);
  });

  it('does not retry or reopen after invalidation during backoff', async () => {
    const read = vi.fn(async () => { throw new Error('INVOKE_TIMEOUT'); });
    const coordinator = createRemoteSyncCoordinator((run) => retryRemoteSyncRead(run, read));
    coordinator.setContext('old');
    const task = coordinator.request({ reason: 'start' });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    coordinator.setContext('new');
    await task;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('drops only a covered ACK follow-up and preserves manual refresh', async () => {
    const gate = deferred<void>();
    const runs: string[][] = [];
    const coordinator = createRemoteSyncCoordinator(async (run) => {
      runs.push([...run.reasons]);
      if (runs.length === 1) { await gate.promise; run.satisfy('subscription-acked'); }
    });
    const result = coordinator.request({ reason: 'mount' });
    void coordinator.request({ reason: 'subscription-acked' });
    void coordinator.request({ reason: 'manual' });
    gate.resolve();
    await result;
    expect(runs).toEqual([['mount'], ['manual']]);
  });

  it('invalidates late siblings of a failed batch when the same-context retry starts', async () => {
    const oldHistory = deferred<void>();
    const committed: string[] = [];
    let late!: Promise<void>;
    const coordinator = createRemoteSyncCoordinator(async (run) => {
      if (run.reasons.includes('old')) {
        late = oldHistory.promise.then(() => { if (!run.isStale()) committed.push('old'); });
        throw new Error('projection failed');
      }
      committed.push('new');
    });
    await expect(coordinator.request({ reason: 'old' })).rejects.toThrow('projection failed');
    await coordinator.request({ reason: 'retry' });
    oldHistory.resolve();
    await late;
    expect(committed).toEqual(['new']);
  });

  it('rejects an awaited authoritative refresh with its real error while cancelling sibling reads', async () => {
    const failed = deferred<void>();
    const history = deferred<void>();
    const error = new Error('projection failed');
    const committed = vi.fn();
    let signal!: AbortSignal;
    const coordinator = createRemoteSyncCoordinator(async (run) => {
      signal = run.signal;
      await Promise.all([
        failed.promise,
        retryRemoteSyncRead(run, () => history.promise).then(() => { if (!run.isStale()) committed(); }),
      ]);
    });
    const refresh = coordinator.request({ reason: 'rewind-commit', replaceMessages: true });
    const rejected = expect(refresh).rejects.toBe(error);
    failed.reject(error);
    await rejected;
    expect(signal.aborted).toBe(true);
    history.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(committed).not.toHaveBeenCalled();
  });

  it.each([1_000, 2_500, 5_000, 10_000])('keeps connection alive across a %i ms short background switch with an explicit keepalive lease', async (awayMs) => {
    let background = false;
    const stop = vi.fn();
    const connect = vi.fn();
    const leaseEnd = vi.fn();
    const beginKeepAliveLease = vi.fn(async (maxMs: number) => ({
      granted: true,
      budgetMs: maxMs,
      end: leaseEnd,
    }));
    const lifecycle = createBackgroundConnection({
      isBackground: () => background,
      releaseTopics: () => [],
      stop,
      connect,
      shortKeepAliveMs: BACKGROUND_SHORT_KEEPALIVE_MS,
      beginKeepAliveLease,
      graceMs: BACKGROUND_STOP_GRACE_MS,
      releaseWaitMs: 1_000,
      suspendMs: 18_000,
    });
    expect(BACKGROUND_STOP_GRACE_MS).toBe(2_500);
    background = true;
    lifecycle.background({ allowShortKeepAlive: true });
    await vi.advanceTimersByTimeAsync(awayMs);
    expect(stop).not.toHaveBeenCalled();
    background = false;
    lifecycle.active();
    expect(stop).not.toHaveBeenCalled();
    expect(beginKeepAliveLease).toHaveBeenCalledOnce();
    expect(leaseEnd).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledExactlyOnceWith('active');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stop).not.toHaveBeenCalled();
    lifecycle.dispose();
  });

  it('cleanly stops after long background exceeding grace and stops as suspended after OS freeze', async () => {
    let background = true;
    const stop = vi.fn();
    const connect = vi.fn();
    const report = vi.fn();
    const lifecycle = createBackgroundConnection({
      isBackground: () => background,
      releaseTopics: () => [],
      stop,
      connect,
      report,
      graceMs: BACKGROUND_STOP_GRACE_MS,
      releaseWaitMs: 1_000,
      suspendMs: 18_000,
    });

    lifecycle.background();
    await vi.advanceTimersByTimeAsync(BACKGROUND_STOP_GRACE_MS - 100);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ phase: 'stop', reason: 'grace' }));

    background = false;
    lifecycle.active();
    expect(connect).toHaveBeenLastCalledWith('active');

    background = true;
    lifecycle.background();
    vi.setSystemTime(Date.now() + 25_000);
    background = false;
    lifecycle.active();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ phase: 'stop', reason: 'suspended' }));
    lifecycle.dispose();
  });
});
