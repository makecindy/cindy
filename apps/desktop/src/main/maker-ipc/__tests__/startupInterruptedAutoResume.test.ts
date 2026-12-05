// Standard tier: pure startup interrupted auto-resume orchestrator (online stagger, offline park, kill-switch, cancellation).
import { describe, expect, it, vi } from 'vitest';
import {
  StartupInterruptedAutoResumeRunner,
  type StartupInterruptedAutoResumeDeps,
} from '../startupInterruptedAutoResume.js';
import { NETWORK_RECOVERY_STAGGER_STEP_MS } from '../networkRecoveryAutoResume.js';

interface FakeTimer {
  fn: () => void;
  fireAt: number;
  cleared: boolean;
}

function createHarness(overrides: Partial<StartupInterruptedAutoResumeDeps> = {}) {
  let now = 10_000;
  const timers: FakeTimer[] = [];
  const deps: StartupInterruptedAutoResumeDeps = {
    isAutoResumeEnabled: () => true,
    listCandidates: vi.fn(async () => []),
    isEligible: vi.fn(async () => true),
    isAutoResumeStopped: vi.fn(async () => false),
    probeConnectivity: vi.fn(async () => true),
    isStillEligible: vi.fn(async () => true),
    resumeSessionNow: vi.fn(async () => true),
    parkForNetworkRecovery: vi.fn(async () => true),
    setTimer: (fn, delayMs) => {
      const timer: FakeTimer = { fn, fireAt: now + delayMs, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
    log: () => {},
    ...overrides,
  };
  const runner = new StartupInterruptedAutoResumeRunner(deps);
  const advanceBy = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = timers
        .filter((t) => !t.cleared && t.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!due) break;
      due.cleared = true;
      now = Math.max(now, due.fireAt);
      due.fn();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    }
    now = target;
  };
  return { runner, deps, timers, advanceBy };
}

describe('StartupInterruptedAutoResumeRunner', () => {
  it('returns disabled without listing candidates when auto-resume kill switch is off', async () => {
    const h = createHarness({ isAutoResumeEnabled: () => false });
    expect(await h.runner.run()).toEqual({ mode: 'disabled', count: 0 });
    expect(h.deps.listCandidates).not.toHaveBeenCalled();
  });

  // Production entry: the runner that bootstrap starts after restart. Rule: 2026-12-05 owner
  // request — tasks being resumed must not look failed; red returns only when a resume fails.
  // The sidebar registry needs the decided batch and each dispatch outcome to do that.
  // Minimal failing input: without these hooks every interruption stays red until provider
  // acceptance, and a superseded or failed dispatch is never told apart. Tier: standard.
  it('reports the decided online batch and each dispatch outcome for the waiting presentation', async () => {
    const onBatchScheduled = vi.fn();
    const onDispatchSettled = vi.fn();
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 'continued', interruptedAt: 300 },
        { sessionId: 'taken-over', interruptedAt: 200 },
        { sessionId: 'failed', interruptedAt: 100 },
      ]),
      isStillEligible: vi.fn(async (id) => id !== 'taken-over'),
      resumeSessionNow: vi.fn(async (id) => {
        if (id === 'failed') throw new Error('dispatch failed');
        return true;
      }),
      onBatchScheduled,
      onDispatchSettled,
    });

    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 3 });
    expect(onBatchScheduled).toHaveBeenCalledWith(['continued', 'taken-over', 'failed']);
    expect(onDispatchSettled).not.toHaveBeenCalled();

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS * 2);
    expect(onDispatchSettled.mock.calls).toEqual([
      ['continued', true],
      ['taken-over', false],
      ['failed', false],
    ]);
  });

  it('does not report a batch when offline or cancelled before dispatch', async () => {
    const onBatchScheduled = vi.fn();
    const onDispatchSettled = vi.fn();
    const offline = createHarness({
      listCandidates: vi.fn(async () => [{ sessionId: 'a', interruptedAt: 1 }]),
      probeConnectivity: vi.fn(async () => false),
      onBatchScheduled,
      onDispatchSettled,
    });
    expect(await offline.runner.run()).toEqual({ mode: 'waiting-network', count: 1 });
    expect(onBatchScheduled).not.toHaveBeenCalled();

    const cancelled = createHarness({
      listCandidates: vi.fn(async () => [{ sessionId: 'a', interruptedAt: 1 }]),
      onDispatchSettled,
    });
    await cancelled.runner.run();
    cancelled.runner.cancel();
    await cancelled.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(onDispatchSettled).not.toHaveBeenCalled();
  });

  it('stagger-resumes eligible interrupted sessions in most-recent order when online', async () => {
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 'older', interruptedAt: 100 },
        { sessionId: 'ineligible', interruptedAt: 300 },
        { sessionId: 'newest', interruptedAt: 200 },
      ]),
      isEligible: vi.fn(async (id) => id !== 'ineligible'),
      probeConnectivity: vi.fn(async () => true),
    });

    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 2 });
    await h.advanceBy(0);
    expect(h.deps.resumeSessionNow).toHaveBeenCalledTimes(1);
    expect(h.deps.resumeSessionNow).toHaveBeenNthCalledWith(1, 'newest');

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(h.deps.resumeSessionNow).toHaveBeenCalledTimes(2);
    expect(h.deps.resumeSessionNow).toHaveBeenNthCalledWith(2, 'older');
  });

  it('parks interrupted sessions into durable network recovery when offline at startup', async () => {
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 's1', interruptedAt: 100 },
        { sessionId: 's2', interruptedAt: 200 },
      ]),
      probeConnectivity: vi.fn(async () => false),
    });

    expect(await h.runner.run()).toEqual({ mode: 'waiting-network', count: 2 });
    expect(h.deps.parkForNetworkRecovery).toHaveBeenCalledTimes(2);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
  });

  it('skips an interrupted turn whose previous startup wait already expired', async () => {
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 'expired', interruptedAt: 200 },
        { sessionId: 'fresh', interruptedAt: 100 },
      ]),
      isAutoResumeStopped: vi.fn(async (id) => id === 'expired'),
    });

    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 1 });
    await h.advanceBy(0);
    expect(h.deps.resumeSessionNow).toHaveBeenCalledOnce();
    expect(h.deps.resumeSessionNow).toHaveBeenCalledWith('fresh');
  });

  it('cancels pending staggered dispatches on owner teardown and skips user-superseded tasks', async () => {
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 's1', interruptedAt: 200 },
        { sessionId: 's2', interruptedAt: 100 },
      ]),
      isStillEligible: vi.fn(async (id) => id !== 's1'),
    });

    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 2 });
    await h.advanceBy(0);
    // s1 was superseded before dispatch.
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();

    // Owner switch cancels s2 before its stagger timer fires.
    h.runner.cancel();
    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS * 2);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
  });

  // Regression from #15316: tasks auto-resume does not continue (Orca Workers / remote Leads are
  // ineligible; others give up or fail at dispatch) must stay offered by the batch resume dialog.
  // Main excludes only what isCovering() reports, after whenDispatchesSettled().
  it('covers only tasks it actually continued or parked, once every staggered dispatch settled', async () => {
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 'resumed', interruptedAt: 500 },
        { sessionId: 'orca-worker', interruptedAt: 400 },
        { sessionId: 'superseded', interruptedAt: 300 },
        { sessionId: 'not-dispatched', interruptedAt: 200 },
        { sessionId: 'dispatch-threw', interruptedAt: 100 },
      ]),
      isEligible: vi.fn(async (id) => id !== 'orca-worker'),
      isStillEligible: vi.fn(async (id) => id !== 'superseded'),
      resumeSessionNow: vi.fn(async (id) => {
        if (id === 'dispatch-threw') throw new Error('Startup continuation was superseded');
        return id !== 'not-dispatched';
      }),
    });

    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 4 });
    let settled = false;
    void h.runner.whenDispatchesSettled().then(() => { settled = true; });
    await h.advanceBy(0);
    // Scheduled but not dispatched yet: still covered, so the dialog cannot double-continue it.
    expect(h.runner.isCovering('dispatch-threw')).toBe(true);
    expect(settled).toBe(false);

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS * 3);
    expect(settled).toBe(true);
    expect(['resumed', 'orca-worker', 'superseded', 'not-dispatched', 'dispatch-threw']
      .filter((id) => h.runner.isCovering(id))).toEqual(['resumed']);
  });

  it('covers only tasks actually parked for network recovery and settles immediately offline', async () => {
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 'parked', interruptedAt: 200 },
        { sessionId: 'park-failed', interruptedAt: 100 },
      ]),
      probeConnectivity: vi.fn(async () => false),
      parkForNetworkRecovery: vi.fn(async (id) => id === 'parked'),
    });

    expect(await h.runner.run()).toEqual({ mode: 'waiting-network', count: 1 });
    await h.runner.whenDispatchesSettled();
    expect(h.runner.isCovering('parked')).toBe(true);
    expect(h.runner.isCovering('park-failed')).toBe(false);
  });
});
