import { describe, expect, it, vi } from 'vitest';
import {
  NETWORK_RECOVERY_PROBE_BACKOFF_MS,
  NetworkRecoveryAutoResume,
  type NetworkRecoveryAutoResumeDeps,
} from '../networkRecoveryAutoResume.js';
import {
  USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES,
  UsageLimitAutoResume,
  type UsageLimitAutoResumeDeps,
} from '../usageLimitAutoResume.js';

interface FakeTimer {
  fn: () => void;
  fireAt: number;
  delayMs: number;
  cleared: boolean;
}

function createHarness(overrides: Partial<NetworkRecoveryAutoResumeDeps> = {}) {
  let now = 1_000_000;
  let tokenSeq = 0;
  const timers: FakeTimer[] = [];
  const current = new Set<number>();

  const deps: NetworkRecoveryAutoResumeDeps = {
    now: () => now,
    random: () => 0,
    setTimer: (fn, delayMs) => {
      const timer: FakeTimer = { fn, fireAt: now + delayMs, delayMs, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
    isEligible: vi.fn(async () => true),
    isLocallyOffline: () => false,
    probeConnectivity: vi.fn(async () => false),
    arm: vi.fn((_sessionId, token) => {
      current.add(token);
      return true;
    }),
    isCurrent: (_sessionId, token) => current.has(token),
    cancel: vi.fn((_sessionId, token) => {
      current.delete(token);
    }),
    continueSession: vi.fn(async () => 'resumed' as const),
    log: () => {},
    ...overrides,
  };

  const service = new NetworkRecoveryAutoResume(deps);
  const nextToken = () => ++tokenSeq;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };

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
      await flushMicrotasks();
    }
    now = target;
  };

  return {
    service,
    deps,
    nextToken,
    advanceBy,
    flushMicrotasks,
    activeTimers: () => timers.filter((t) => !t.cleared),
  };
}

describe('NetworkRecoveryAutoResume backoff cancellation boundary', () => {
  it.each(['noteUserAction', 'noteSessionClosed', 'clear'] as const)(
    'resets probe backoff when the last wait is cancelled via %s during an in-flight offline probe',
    async (cancelMethod) => {
      const inFlightProbe = Promise.withResolvers<boolean>();
      let probeCalls = 0;
      const probeConnectivity = vi.fn(() => {
        probeCalls += 1;
        if (probeCalls <= 2) return Promise.resolve(false);
        if (probeCalls === 3) return inFlightProbe.promise;
        return Promise.resolve(true);
      });
      const h = createHarness({ probeConnectivity });

      const t1 = h.nextToken();
      expect(await h.service.onRecoverableError('s1', { message: 'ECONNREFUSED' }, t1)).toBe(true);
      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[1]);
      expect(probeCalls).toBe(2);

      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[2]);
      expect(probeCalls).toBe(3);

      h.service[cancelMethod]('s1');
      expect(h.service.waitingCount).toBe(0);

      inFlightProbe.resolve(false);
      await h.flushMicrotasks();
      expect(h.activeTimers()).toHaveLength(0);

      const t2 = h.nextToken();
      expect(await h.service.onRecoverableError('s2', { message: 'ECONNREFUSED' }, t2)).toBe(true);
      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
      expect(probeCalls).toBe(4);
      expect(h.deps.continueSession).toHaveBeenCalledWith(
        's2',
        t2,
        expect.objectContaining({ attempt: 1 }),
        expect.any(Number),
      );
      expect(h.activeTimers()).toHaveLength(0);
    },
  );
});

describe('UsageLimitAutoResume explicit cancel and stop boundary', () => {
  it('clears cross-turn consecutive retry state and drops in-flight scheduling on noteUserAction', async () => {
    const now = 1_000_000;
    const resetAt = now + 60_000;
    const timers: Array<{ fn: () => void; cleared: boolean }> = [];
    const current = new Set<number>();
    let tokenSeq = 0;
    const inFlightReset = Promise.withResolvers<number>();
    let deferReset = false;

    const deps: UsageLimitAutoResumeDeps = {
      now: () => now,
      random: () => 0,
      setTimer: (fn) => {
        const handle = { fn, cleared: false };
        timers.push(handle);
        return handle;
      },
      clearTimer: (handle) => {
        (handle as { cleared: boolean }).cleared = true;
      },
      isEligible: vi.fn(async () => true),
      resolveResetAt: vi.fn(() => (deferReset ? inFlightReset.promise : Promise.resolve(resetAt))),
      arm: vi.fn((_sessionId, token) => {
        current.add(token);
        return true;
      }),
      isCurrent: (_sessionId, token) => current.has(token),
      cancel: vi.fn((_sessionId, token) => {
        current.delete(token);
      }),
      continueSession: vi.fn(async () => 'resumed' as const),
      log: () => {},
    };

    const guard = new UsageLimitAutoResume(deps);
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    for (let i = 0; i < USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES; i += 1) {
      expect(await guard.onTurnError('s1', { usageLimit: true }, ++tokenSeq)).toBe(true);
      timers.at(-1)!.fn();
      await flush();
    }
    expect(await guard.onTurnError('s1', { usageLimit: true }, ++tokenSeq)).toBe(false);

    guard.noteUserAction('s1');
    deferReset = true;
    const pending = guard.onTurnError('s1', { usageLimit: true }, ++tokenSeq);
    await flush();
    guard.noteUserAction('s1');
    inFlightReset.resolve(resetAt);
    expect(await pending).toBe(false);

    deferReset = false;
    expect(await guard.onTurnError('s1', { usageLimit: true }, ++tokenSeq)).toBe(true);
    guard.dispose();
  });
});
