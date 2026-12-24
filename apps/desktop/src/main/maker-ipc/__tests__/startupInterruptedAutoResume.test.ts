import { describe, expect, it, vi } from 'vitest';
import {
  StartupInterruptedAutoResumeRunner,
  type StartupInterruptedAutoResumeDeps,
} from '../startupInterruptedAutoResume.js';
import { StartupAutoContinuePending } from '../startupAutoContinuePending.js';
import { NETWORK_RECOVERY_MAX_WAIT_MS, NETWORK_RECOVERY_STAGGER_STEP_MS } from '../networkRecoveryAutoResume.js';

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
    now: () => now,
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

  it('checks every candidate at once so one slow eligibility probe does not delay the others', async () => {
    const pending = new Map<string, (eligible: boolean) => void>();
    const onBatchScheduled = vi.fn();
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 'older', interruptedAt: 100 },
        { sessionId: 'slow-ineligible', interruptedAt: 150 },
        { sessionId: 'newest', interruptedAt: 200 },
      ]),
      isEligible: vi.fn((id: string) => new Promise<boolean>((resolve) => pending.set(id, resolve))),
      onBatchScheduled,
    });

    const run = h.runner.run();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(h.deps.isEligible).toHaveBeenCalledTimes(3);
    pending.get('older')!(true);
    pending.get('newest')!(true);
    pending.get('slow-ineligible')!(false);

    expect(await run).toEqual({ mode: 'resumed', count: 2 });
    expect(onBatchScheduled).toHaveBeenCalledExactlyOnceWith(['newest', 'older']);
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

  it('keeps Workers in memory while ordinary tasks and Leads park, then wakes on the network signal', async () => {
    let online = false;
    const refreshed = vi.fn();
    const batch = vi.fn();
    const h = createHarness({
      listCandidates: async () => [
        { sessionId: 'worker-local', interruptedAt: 4 },
        { sessionId: 'worker-remote', interruptedAt: 3 },
        { sessionId: 'lead', interruptedAt: 2 },
        { sessionId: 'ordinary', interruptedAt: 1 },
      ],
      isEligible: async id => id.startsWith('worker-') ? 'worker' : true,
      probeConnectivity: vi.fn(async () => online),
      isStillEligible: vi.fn(async () => online),
      onNetworkRestored: refreshed,
      onBatchScheduled: batch,
    });
    expect(await h.runner.run()).toEqual({ mode: 'waiting-network', count: 4 });
    expect(h.deps.parkForNetworkRecovery).toHaveBeenCalledTimes(2);
    expect(h.deps.parkForNetworkRecovery).toHaveBeenCalledWith('lead');
    expect(h.deps.parkForNetworkRecovery).toHaveBeenCalledWith('ordinary');
    expect(batch).toHaveBeenCalledExactlyOnceWith(['worker-local', 'worker-remote']);
    expect(h.runner.isCovering('worker-remote')).toBe(true);
    expect(h.deps.isStillEligible).not.toHaveBeenCalled();
    await h.runner.whenDispatchesSettled();
    await h.advanceBy(250);
    online = true;
    h.runner.notifyNetworkChanged();
    await h.advanceBy(0);
    expect(h.deps.resumeSessionNow).toHaveBeenCalledExactlyOnceWith('worker-local', expect.any(Function));
    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(h.deps.resumeSessionNow).toHaveBeenNthCalledWith(2, 'worker-remote', expect.any(Function));
    expect(h.deps.resumeSessionNow).toHaveBeenCalledTimes(2);
    expect(refreshed).toHaveBeenCalledOnce();
  });

  it('releases an offline Worker that is still ineligible after connectivity returns', async () => {
    const probeConnectivity = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const settled = vi.fn();
    const h = createHarness({
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
      isStillEligible: vi.fn(async () => false),
      probeConnectivity,
      onDispatchSettled: settled,
    });
    await h.runner.run();
    expect(h.runner.isCovering('worker')).toBe(true);
    h.runner.notifyNetworkChanged();
    await h.advanceBy(0);
    expect(h.runner.isCovering('worker')).toBe(false);
    expect(settled).toHaveBeenCalledExactlyOnceWith('worker', false);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
  });

  it.each(['stagger', 'provider', 'Lead'] as const)(
    'releases an offline Worker when auto-resume is disabled during %s',
    async stage => {
      let enabled = true;
      const provider = Promise.withResolvers<boolean>();
      const lead = Promise.withResolvers<void>();
      const resumeSessionNow = vi.fn<StartupInterruptedAutoResumeDeps['resumeSessionNow']>(
        async (id, isAttemptCurrent) => {
          if (id === 'worker' && stage === 'Lead') await lead.promise;
          return isAttemptCurrent?.() ?? true;
        },
      );
      const broadcastPatch = vi.fn();
      const registry = new StartupAutoContinuePending({
        currentScope: () => 'owner',
        isEnabled: () => enabled,
        readBootInterruption: async () => 1,
        broadcastPatch,
        setTimer: () => undefined,
        clearTimer: () => {},
        log: () => {},
      });
      const onDispatchSettled = vi.fn((id: string, continued: boolean) => {
        if (!continued) registry.release(id);
      });
      const h = createHarness({
        isAutoResumeEnabled: () => enabled,
        listCandidates: async () => [
          { sessionId: 'first', interruptedAt: 2 },
          { sessionId: 'worker', interruptedAt: 1 },
        ],
        isEligible: async () => 'worker',
        probeConnectivity: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
        isStillEligible: vi.fn(async id => id === 'worker' && stage === 'provider' ? provider.promise : true),
        resumeSessionNow,
        onBatchScheduled: ids => registry.decide('owner', ids),
        onNetworkWaiting: id => registry.noteDispatchStarting(id, 1),
        onDispatchSettled,
      });
      expect(await h.runner.run()).toEqual({ mode: 'waiting-network', count: 2 });
      h.runner.notifyNetworkChanged();
      await h.advanceBy(0);
      expect(resumeSessionNow.mock.calls.map(([id]) => id)).toEqual(['first']);
      if (stage !== 'stagger') {
        await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
        expect(h.deps.isStillEligible).toHaveBeenCalledWith('worker');
      }
      if (stage === 'Lead') expect(resumeSessionNow.mock.calls.map(([id]) => id)).toEqual(['first', 'worker']);
      expect(h.runner.isCovering('worker')).toBe(true);
      expect(registry.isPending('worker', 1)).toBe(true);
      enabled = false;
      provider.resolve(true);
      lead.resolve();
      await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
      await h.runner.whenDispatchesSettled();

      expect(onDispatchSettled.mock.calls).toEqual([['first', true], ['worker', false]]);
      expect(resumeSessionNow.mock.calls.map(([id]) => id))
        .toEqual(stage === 'Lead' ? ['first', 'worker'] : ['first']);
      if (stage === 'stagger') expect(h.deps.isStillEligible).not.toHaveBeenCalledWith('worker');
      expect(h.runner.isCovering('worker')).toBe(false);
      expect(registry.isPending('worker', 1)).toBe(false);
      expect(broadcastPatch).toHaveBeenCalledExactlyOnceWith('worker', {
        interruptedTurnStartedAt: 1, autoContinuePending: false,
      });
    },
  );

  it('keeps the online Worker dispatch when auto-resume is disabled after scheduling', async () => {
    let enabled = true;
    const h = createHarness({
      isAutoResumeEnabled: () => enabled,
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
    });
    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 1 });
    enabled = false;
    await h.advanceBy(0);
    expect(h.deps.resumeSessionNow).toHaveBeenCalledExactlyOnceWith('worker');
    expect(h.runner.isCovering('worker')).toBe(true);
  });

  it.each(['user', 'owner', 'expired'] as const)('drops offline Worker timers after %s', async reason => {
    const settled = vi.fn();
    const h = createHarness({
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
      probeConnectivity: vi.fn(async () => false),
      onDispatchSettled: settled,
    });
    expect(await h.runner.run()).toEqual({ mode: 'waiting-network', count: 1 });
    expect(h.deps.parkForNetworkRecovery).not.toHaveBeenCalled();
    if (reason === 'user') h.runner.cancelSession('worker');
    if (reason === 'owner') h.runner.cancel();
    await h.advanceBy(NETWORK_RECOVERY_MAX_WAIT_MS);
    expect(h.runner.isCovering('worker')).toBe(false);
    expect(h.timers.every(timer => timer.cleared)).toBe(true);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
    if (reason !== 'owner') expect(settled).toHaveBeenCalledExactlyOnceWith('worker', false);
  });

  it('does not revive a Worker taken over while the network probe was in flight', async () => {
    const probe = Promise.withResolvers<boolean>();
    const settled = vi.fn();
    const h = createHarness({
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
      probeConnectivity: vi.fn().mockResolvedValueOnce(false).mockReturnValue(probe.promise),
      onDispatchSettled: settled,
    });
    await h.runner.run();
    expect(h.deps.parkForNetworkRecovery).not.toHaveBeenCalled();
    h.runner.notifyNetworkChanged();
    await h.advanceBy(0);
    expect(h.deps.probeConnectivity).toHaveBeenCalledTimes(2);
    h.runner.cancelWaitingWorker('worker');
    probe.resolve(true);
    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(h.runner.isCovering('worker')).toBe(false);
    expect(settled).toHaveBeenCalledExactlyOnceWith('worker', false);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
  });

  it('keeps the pending marker during network wait and reveals the interruption on expiry', async () => {
    const broadcastPatch = vi.fn();
    const registry = new StartupAutoContinuePending({
      currentScope: () => 'owner',
      isEnabled: () => true,
      readBootInterruption: async () => 1,
      broadcastPatch,
      setTimer: () => undefined,
      clearTimer: () => {},
      log: () => {},
    });
    expect(registry.isPending('worker', 1)).toBe(true);
    const h = createHarness({
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
      probeConnectivity: async () => false,
      onBatchScheduled: ids => registry.decide('owner', ids),
      onDispatchSettled: id => registry.release(id),
    });
    await h.runner.run();
    await h.advanceBy(120_000);
    expect(registry.isPending('worker', 1)).toBe(true);
    expect(broadcastPatch).not.toHaveBeenCalled();
    await h.advanceBy(NETWORK_RECOVERY_MAX_WAIT_MS - 120_000);
    expect(registry.isPending('worker', 1)).toBe(false);
    expect(broadcastPatch).toHaveBeenCalledExactlyOnceWith('worker', {
      interruptedTurnStartedAt: 1, autoContinuePending: false,
    });
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
  });

  it('starts only one continuation after another boot while a Worker was waiting', async () => {
    const listCandidates = async () => [{ sessionId: 'worker', interruptedAt: 1 }];
    const isEligible = async () => 'worker' as const;
    const resumeSessionNow = vi.fn(async () => true);
    const beforeRestart = createHarness({
      listCandidates, isEligible, resumeSessionNow, probeConnectivity: async () => false,
    });
    expect(await beforeRestart.runner.run()).toEqual({ mode: 'waiting-network', count: 1 });
    expect(beforeRestart.deps.parkForNetworkRecovery).not.toHaveBeenCalled();
    beforeRestart.runner.cancel();

    let online = false;
    const afterRestart = createHarness({
      listCandidates, isEligible, resumeSessionNow, probeConnectivity: async () => online,
    });
    expect(await afterRestart.runner.run()).toEqual({ mode: 'waiting-network', count: 1 });
    expect(afterRestart.deps.parkForNetworkRecovery).not.toHaveBeenCalled();
    online = true;
    afterRestart.runner.notifyNetworkChanged();
    await afterRestart.advanceBy(0);
    await beforeRestart.advanceBy(NETWORK_RECOVERY_MAX_WAIT_MS);
    expect(resumeSessionNow).toHaveBeenCalledExactlyOnceWith('worker', expect.any(Function));
  });

  it('leaves a stopped Worker out of the offline wait', async () => {
    const h = createHarness({
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
      isAutoResumeStopped: async () => true,
      probeConnectivity: async () => false,
    });
    expect(await h.runner.run()).toEqual({ mode: 'none', count: 0 });
    expect(h.runner.isCovering('worker')).toBe(false);
    expect(h.deps.parkForNetworkRecovery).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it('keeps the ordinary online Worker eligibility check before scheduling', async () => {
    const h = createHarness({
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
      isStillEligible: vi.fn(async () => false),
    });
    expect(await h.runner.run()).toEqual({ mode: 'none', count: 0 });
    expect(h.runner.isCovering('worker')).toBe(false);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
  });

  it.each([false, true])('continues a Worker once when its provider comes online after 16 seconds (online startup: %s)', async onlineAtStartup => {
    let online = onlineAtStartup;
    let providerReady = false;
    const settled = vi.fn();
    const h = createHarness({
      listCandidates: async () => [
        { sessionId: 'remote', interruptedAt: 2 },
        { sessionId: 'local', interruptedAt: 1 },
      ],
      isEligible: async () => 'worker',
      probeConnectivity: async () => online,
      isStillEligible: async id => id === 'local' || providerReady ? true : 'provider-unreachable',
      onDispatchSettled: settled,
    });
    expect(await h.runner.run()).toEqual(onlineAtStartup
      ? { mode: 'resumed', count: 1 } : { mode: 'waiting-network', count: 2 });
    if (!onlineAtStartup) {
      online = true;
      h.runner.notifyNetworkChanged();
    }
    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(vi.mocked(h.deps.resumeSessionNow).mock.calls.map(([id]) => id)).toEqual(['local']);
    expect(h.runner.isCovering('remote')).toBe(true);
    expect(h.runner.isWaitingForNetwork('remote')).toBe(true);
    await h.advanceBy(16_000 - NETWORK_RECOVERY_STAGGER_STEP_MS);
    providerReady = true;
    h.runner.notifyNetworkChanged();
    await h.advanceBy(0);
    providerReady = false;
    h.runner.notifyNetworkChanged();
    await h.advanceBy(1_500);
    providerReady = true;
    h.runner.notifyNetworkChanged();
    await h.advanceBy(120_000);
    expect(vi.mocked(h.deps.resumeSessionNow).mock.calls.map(([id]) => id)).toEqual(['local', 'remote']);
    expect(settled.mock.calls).toEqual([['local', true], ['remote', true]]);
  });

  it.each(['expiry', 'user', 'stop', 'disabled', 'ineligible'] as const)(
    'releases the interrupted Worker during remote provider wait after %s',
    async reason => {
      let enabled = true;
      let blocked = false;
      const broadcastPatch = vi.fn();
      const registry = new StartupAutoContinuePending({
        currentScope: () => 'owner',
        isEnabled: () => true,
        readBootInterruption: async () => 1,
        broadcastPatch,
        setTimer: () => undefined,
        clearTimer: () => {},
        log: () => {},
      });
      const settled = vi.fn((id: string, continued: boolean) => {
        if (!continued) registry.release(id);
      });
      const h = createHarness({
        isAutoResumeEnabled: () => enabled,
        listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
        isEligible: async () => 'worker',
        isStillEligible: async () => blocked ? false : 'provider-unreachable',
        onBatchScheduled: ids => registry.decide('owner', ids),
        onNetworkWaiting: id => registry.noteDispatchStarting(id, 1),
        onDispatchSettled: settled,
      });
      expect(await h.runner.run()).toEqual({ mode: 'waiting-network', count: 1 });
      await h.advanceBy(reason === 'expiry' ? 119_999 : 20_000);
      expect(h.runner.isCovering('worker')).toBe(true);
      expect(registry.isPending('worker', 1)).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      if (reason === 'user') h.runner.cancelWaitingWorker('worker');
      if (reason === 'stop') h.runner.cancelSession('worker');
      if (reason === 'disabled') {
        enabled = false;
        await h.advanceBy(1_500);
      }
      if (reason === 'ineligible') blocked = true;
      if (reason === 'ineligible') {
        h.runner.notifyNetworkChanged();
        await h.advanceBy(0);
      } else if (reason === 'expiry') {
        await h.advanceBy(1);
      } else {
        await h.advanceBy(0);
      }
      expect(h.runner.isCovering('worker')).toBe(false);
      expect(h.runner.isWaitingForNetwork('worker')).toBe(false);
      expect(registry.isPending('worker', 1)).toBe(false);
      expect(broadcastPatch).toHaveBeenCalledWith('worker', {
        interruptedTurnStartedAt: 1, autoContinuePending: false,
      });
      expect(settled).toHaveBeenCalledExactlyOnceWith('worker', false);
      expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
    },
  );

  it('expires two minutes after the first successful network probe even if a provider check is still pending', async () => {
    let online = false;
    const late = Promise.withResolvers<boolean>();
    const settled = vi.fn();
    const h = createHarness({
      listCandidates: async () => [{ sessionId: 'worker', interruptedAt: 1 }],
      isEligible: async () => 'worker',
      probeConnectivity: async () => online,
      isStillEligible: vi.fn<StartupInterruptedAutoResumeDeps['isStillEligible']>()
        .mockResolvedValueOnce('provider-unreachable').mockReturnValue(late.promise),
      onDispatchSettled: settled,
    });
    await h.runner.run();
    await h.advanceBy(60_000);
    online = true;
    h.runner.notifyNetworkChanged();
    await h.advanceBy(15_000);
    h.runner.notifyNetworkChanged();
    await h.advanceBy(104_999);
    expect(h.runner.isCovering('worker')).toBe(true);
    await h.advanceBy(1);
    expect(h.runner.isCovering('worker')).toBe(false);
    expect(settled).toHaveBeenCalledExactlyOnceWith('worker', false);
    late.resolve(true);
    await h.advanceBy(1_500);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledOnce();
  });

  it.each([true, false])('rechecks the provider after an on-time recovery and a staggered dispatch (still reachable: %s)', async stillReachable => {
    let providerReady = false;
    const settled = vi.fn();
    const h = createHarness({
      listCandidates: async () => [
        { sessionId: 'first', interruptedAt: 2 },
        { sessionId: 'staggered', interruptedAt: 1 },
      ],
      isEligible: async () => 'worker',
      isStillEligible: async () => providerReady ? true : 'provider-unreachable',
      onDispatchSettled: settled,
    });
    expect(await h.runner.run()).toEqual({ mode: 'waiting-network', count: 2 });
    await h.advanceBy(119_000);
    providerReady = true;
    h.runner.notifyNetworkChanged();
    await h.advanceBy(0);
    expect(h.runner.isWaitingForNetwork('staggered')).toBe(false);
    expect(h.deps.resumeSessionNow).toHaveBeenCalledExactlyOnceWith('first', expect.any(Function));
    providerReady = stillReachable;
    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(settled.mock.calls).toEqual([['first', true], ['staggered', stillReachable]]);
    expect(h.runner.isCovering('staggered')).toBe(stillReachable);
    expect(h.runner.isWaitingForNetwork('staggered')).toBe(false);
    expect(vi.mocked(h.deps.resumeSessionNow).mock.calls.map(([id]) => id)).toEqual(stillReachable
      ? ['first', 'staggered'] : ['first']);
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
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();

    h.runner.cancel();
    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS * 2);
    expect(h.deps.resumeSessionNow).not.toHaveBeenCalled();
  });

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

  it('retries a deferred scheduled run every 15s without blocking whenDispatchesSettled', async () => {
    const onDispatchSettled = vi.fn();
    let retryCalls = 0;
    const h = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 'sched-deferred', interruptedAt: 200 },
        { sessionId: 'ordinary', interruptedAt: 100 },
      ]),
      resumeSessionNow: vi.fn(async (id) => (id === 'sched-deferred' ? 'deferred' : true)),
      retryScheduledRun: vi.fn(async () => {
        retryCalls += 1;
        return retryCalls < 4 ? 'deferred' : true;
      }),
      onDispatchSettled,
    });

    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 2 });
    let settled = false;
    void h.runner.whenDispatchesSettled().then(() => { settled = true; });

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(settled).toBe(true);
    expect(h.runner.isCovering('sched-deferred')).toBe(true);
    expect(h.runner.isCovering('ordinary')).toBe(true);
    expect(onDispatchSettled.mock.calls).toEqual([['ordinary', true]]);

    await h.advanceBy(45_000);
    expect(retryCalls).toBe(3);
    expect(h.runner.isCovering('sched-deferred')).toBe(true);
    expect(onDispatchSettled.mock.calls).toEqual([['ordinary', true]]);

    await h.advanceBy(15_000);
    expect(retryCalls).toBe(4);
    expect(h.runner.isCovering('sched-deferred')).toBe(true);
    expect(onDispatchSettled.mock.calls).toEqual([
      ['ordinary', true],
      ['sched-deferred', true],
    ]);
    expect(h.timers.filter((t) => !t.cleared)).toEqual([]);
  });

  it('stops retrying a deferred scheduled run after reaching the max retry cap', async () => {
    const onDispatchSettled = vi.fn();
    const retryScheduledRun = vi.fn(async () => 'deferred' as const);
    const h = createHarness({
      listCandidates: vi.fn(async () => [{ sessionId: 'live-peer', interruptedAt: 200 }]),
      resumeSessionNow: vi.fn(async () => 'deferred' as const),
      retryScheduledRun,
      onDispatchSettled,
    });

    expect(await h.runner.run()).toEqual({ mode: 'resumed', count: 1 });
    await h.advanceBy(0);
    await h.runner.whenDispatchesSettled();
    expect(h.runner.isCovering('live-peer')).toBe(true);

    await h.advanceBy(15_000 * 12);
    expect(retryScheduledRun).toHaveBeenCalledTimes(8);
    expect(h.runner.isCovering('live-peer')).toBe(false);
    expect(onDispatchSettled.mock.calls).toEqual([['live-peer', false]]);
    expect(h.timers.filter((t) => !t.cleared)).toEqual([]);
  });

  it('stops deferred retries on cancelSession, cancel, and auto-resume toggle off', async () => {
    const onDispatchSettled = vi.fn();
    const retryA = vi.fn(async () => 'deferred' as const);
    const a = createHarness({
      listCandidates: vi.fn(async () => [
        { sessionId: 's-cancel', interruptedAt: 200 },
        { sessionId: 's-keep', interruptedAt: 100 },
      ]),
      resumeSessionNow: vi.fn(async (id) => (id === 's-cancel' ? 'deferred' : true)),
      retryScheduledRun: retryA,
      onDispatchSettled,
    });
    await a.runner.run();
    await a.advanceBy(0);
    a.runner.cancelSession('s-cancel');
    expect(a.runner.isCovering('s-cancel')).toBe(false);
    expect(onDispatchSettled.mock.calls).toEqual([['s-cancel', false]]);
    await a.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS + 60_000);
    await a.runner.whenDispatchesSettled();
    expect(retryA).not.toHaveBeenCalled();
    expect(onDispatchSettled.mock.calls).toEqual([
      ['s-cancel', false],
      ['s-keep', true],
    ]);

    const retryB = vi.fn(async () => 'deferred' as const);
    const onSettledB = vi.fn();
    const b = createHarness({
      listCandidates: vi.fn(async () => [{ sessionId: 's-close', interruptedAt: 200 }]),
      resumeSessionNow: vi.fn(async () => 'deferred' as const),
      retryScheduledRun: retryB,
      onDispatchSettled: onSettledB,
    });
    await b.runner.run();
    await b.advanceBy(0);
    b.runner.cancel();
    await b.advanceBy(60_000);
    expect(retryB).not.toHaveBeenCalled();
    expect(onSettledB).not.toHaveBeenCalled();
    expect(b.timers.filter((t) => !t.cleared)).toEqual([]);

    let enabled = true;
    let releaseEligible!: (ok: boolean) => void;
    const retryC = vi.fn(async () => true);
    const onSettledC = vi.fn();
    const c = createHarness({
      isAutoResumeEnabled: () => enabled,
      listCandidates: vi.fn(async () => [{ sessionId: 's-toggle', interruptedAt: 200 }]),
      isStillEligible: vi.fn(async () => {
        if (c.deps.resumeSessionNow && (c.deps.resumeSessionNow as ReturnType<typeof vi.fn>).mock.calls.length === 0) {
          return true;
        }
        return new Promise<boolean>((resolve) => { releaseEligible = resolve; });
      }),
      resumeSessionNow: vi.fn(async () => 'deferred' as const),
      retryScheduledRun: retryC,
      onDispatchSettled: onSettledC,
    });
    await c.runner.run();
    await c.advanceBy(0);
    await c.advanceBy(15_000);
    enabled = false;
    releaseEligible(true);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(retryC).not.toHaveBeenCalled();
    expect(c.runner.isCovering('s-toggle')).toBe(false);
    expect(onSettledC.mock.calls).toEqual([['s-toggle', false]]);
    expect(c.timers.filter((t) => !t.cleared)).toEqual([]);

    let enabledDuringDefer = true;
    let releaseDefer!: (v: 'deferred') => void;
    const retryD = vi.fn(async () => true);
    const onSettledD = vi.fn();
    const d = createHarness({
      isAutoResumeEnabled: () => enabledDuringDefer,
      listCandidates: vi.fn(async () => [{ sessionId: 's-defer-off', interruptedAt: 200 }]),
      resumeSessionNow: vi.fn(() => new Promise<'deferred'>((resolve) => { releaseDefer = resolve; })),
      retryScheduledRun: retryD,
      onDispatchSettled: onSettledD,
    });
    await d.runner.run();
    await d.advanceBy(0);
    enabledDuringDefer = false;
    releaseDefer('deferred');
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    await d.runner.whenDispatchesSettled();
    expect(retryD).not.toHaveBeenCalled();
    expect(d.runner.isCovering('s-defer-off')).toBe(false);
    expect(onSettledD.mock.calls).toEqual([['s-defer-off', false]]);
    expect(d.timers.filter((t) => !t.cleared)).toEqual([]);
  });
});
