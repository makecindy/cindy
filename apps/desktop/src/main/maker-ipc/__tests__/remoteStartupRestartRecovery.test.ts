import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRemoteStartupRestartRecovery,
  REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS,
  REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS,
} from '../remoteStartupRestartRecovery.js';
import { REMOTE_STARTUP_RESTART_RECOVERY_REASON } from '../botCandidateRecovery.js';

// Unit: universal queue-head startup retry fallback for remote providers (built-in & plugin engines).
// Covers: restart-noticed vs no-notice attempt caps, instant peer-recovery wakeup, fail-fast on
// terminal errors (denials/quota/share-paused/history), eligibility recheck abandonment, and timer cleanup.
// Minimal failing input: `LAZY_CREATE_FAILED: [DEVICE_OFFLINE]` on a remote session without notice.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('remoteStartupRestartRecovery', () => {
  it('schedules silent retry without notice (up to 5 attempts) and wakes immediately when peer recovers', async () => {
    vi.useFakeTimers();
    let wakeCb: (() => void) | null = null;
    const retry = vi.fn(async () => ({ outcome: 'retried' }));
    const abandon = vi.fn();
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: (_id, wake) => {
        wakeCb = wake;
        return () => { if (wakeCb === wake) wakeCb = null; };
      },
      isEligible: async () => true,
      retry,
      abandon,
      delayMs: () => 20_000,
    });

    const info = recovery.schedule('sess-1', 'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_offline] [SHARED_TASK_STAGE_owner]');
    expect(info).toMatchObject({
      reason: REMOTE_STARTUP_RESTART_RECOVERY_REASON,
      attempt: 1,
      maxAttempts: REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS,
    });
    expect(info?.providerRestarting).toBeUndefined();
    expect(retry).not.toHaveBeenCalled();

    // Peer comes back online after 100ms — must wake immediately without waiting 20s.
    expect(wakeCb).toBeTypeOf('function');
    wakeCb!();
    await vi.advanceTimersByTimeAsync(0);
    expect(retry).toHaveBeenCalledExactlyOnceWith('sess-1', info!.sessionTotal);
    expect(abandon).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sets providerRestarting=true and allows 6 attempts when a restart notice was received', () => {
    vi.useFakeTimers();
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'dev-remote',
      isPeerRestarting: () => true,
      onPeerRecovered: () => () => {},
      isEligible: async () => true,
      retry: async () => {},
      abandon: () => {},
      delayMs: () => 5_000,
    });

    for (let i = 1; i <= REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS; i += 1) {
      const info = recovery.schedule('sess-2', 'LAZY_CREATE_FAILED: [DEVICE_OFFLINE] peer restarting');
      expect(info).toMatchObject({
        attempt: i,
        maxAttempts: REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS,
        providerRestarting: true,
      });
    }
    expect(recovery.schedule('sess-2', 'LAZY_CREATE_FAILED: [DEVICE_OFFLINE] peer restarting')).toBeNull();
    recovery.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    'LAZY_CREATE_FAILED: [ACCESS_REVOKED] access revoked',
    'LAZY_CREATE_FAILED: [REMOTE_DISABLED] remote disabled',
    'LAZY_CREATE_FAILED: [REMOTE_AGENT_SHARE_PAUSED] share paused',
    'LAZY_CREATE_FAILED: [REMOTE_AGENT_SHARE_REMOVED] share removed',
    'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_denied] [SHARED_TASK_STAGE_authorization]',
    'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_history] [SHARED_TASK_STAGE_allocation]',
    'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_budget] [SHARED_TASK_STAGE_allocation]',
    'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_capacity] [SHARED_TASK_STAGE_allocation]',
    'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_UNAVAILABLE] unavailable',
  ])('fails fast without retrying terminal error: %s', (message) => {
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => true,
      onPeerRecovered: () => () => {},
      isEligible: async () => true,
      retry: async () => {},
      abandon: () => {},
    });
    expect(recovery.schedule('sess-3', message)).toBeNull();
  });

  it('skips local sessions (no agentDeviceId) and abandons cleanly when eligibility fails at wakeup', async () => {
    vi.useFakeTimers();
    const retry = vi.fn(async () => {});
    const abandon = vi.fn();
    let eligible = false;
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: (sid) => (sid === 'local' ? null : 'dev-1'),
      isPeerRestarting: () => false,
      onPeerRecovered: () => () => {},
      isEligible: async () => eligible,
      retry,
      abandon,
      delayMs: () => 1_000,
    });

    expect(recovery.schedule('local', 'LAZY_CREATE_FAILED: [DEVICE_OFFLINE]')).toBeNull();

    const info = recovery.schedule('remote', 'LAZY_CREATE_FAILED: [LINK_CLOSED]');
    expect(info).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(retry).not.toHaveBeenCalled();
    expect(abandon).toHaveBeenCalledExactlyOnceWith('remote', 'LAZY_CREATE_FAILED: [LINK_CLOSED]', info!.sessionTotal);

    // Reset before timer fires cancels cleanly with zero timers left.
    eligible = true;
    const second = recovery.schedule('remote', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(second).not.toBeNull();
    recovery.reset('remote');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(retry).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Unit: when a user reorders the failed item away from queue head while waiting,
  // `autoRetryLastError` returns `no-progress` leaving `autoResumePending` set;
  // recovery must abandon the pending takeover instead of stalling forever.
  // When `superseded` is returned, state is cleared without double-abandoning.
  it('abandons cleanly on no-progress retry outcome and clears state on superseded', async () => {
    vi.useFakeTimers();
    const retry = vi.fn()
      .mockResolvedValueOnce('no-progress')
      .mockResolvedValueOnce('superseded');
    const abandon = vi.fn();
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: () => () => {},
      isEligible: async () => true,
      retry,
      abandon,
      delayMs: () => 500,
    });

    const first = recovery.schedule('sess-reorder', 'LAZY_CREATE_FAILED: [DEVICE_OFFLINE]');
    expect(first).not.toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(abandon).toHaveBeenCalledExactlyOnceWith(
      'sess-reorder',
      'LAZY_CREATE_FAILED: [DEVICE_OFFLINE]',
      first!.sessionTotal,
    );

    const second = recovery.schedule('sess-superseded', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(second).not.toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Regression: when a slow startup probe (e.g. shared-task recovery up to 826s) fails after
  // exceeding the 3-minute outer window without hitting a reset boundary (dispatch/enqueue/Stop),
  // `schedule()` must give up (`null`) rather than resetting `used` back to 0 and looping at
  // attempt 1 forever. A fresh budget only opens after an explicit reset or after giving up.
  it('bounds slow startup failures to a fixed 3-minute deadline instead of resetting attempt to 1', () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: () => () => {},
      isEligible: async () => true,
      retry: async () => 'resumed',
      abandon: () => {},
      now: () => clock,
      delayMs: () => 5_000,
    });

    // Case A: a single slow probe takes > 3 minutes (181s) between attempts — must stop instead of returning attempt 1 again.
    expect(recovery.schedule('sess-slow', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toMatchObject({ attempt: 1 });
    clock += 181_000;
    expect(recovery.schedule('sess-slow', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toBeNull();

    // Case B: failures within 3 minutes accumulate attempts against the fixed initial deadline (no sliding extension).
    expect(recovery.schedule('sess-fixed', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toMatchObject({ attempt: 1 });
    clock += 60_000;
    expect(recovery.schedule('sess-fixed', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toMatchObject({ attempt: 2 });
    clock += 60_000;
    expect(recovery.schedule('sess-fixed', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toMatchObject({ attempt: 3 });
    clock += 61_000; // 181s after first failure of `sess-fixed`
    expect(recovery.schedule('sess-fixed', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toBeNull();

    // Explicit reset boundary (e.g. new user input / dispatch / Stop) opens a fresh budget.
    expect(recovery.schedule('sess-reset', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toMatchObject({ attempt: 1 });
    recovery.reset('sess-reset');
    clock += 181_000;
    expect(recovery.schedule('sess-reset', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toMatchObject({ attempt: 1 });

    recovery.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Regression (P1 #7): when an older generation's async `isEligible()` (or `retry()`) settles
  // AFTER `reset()` + a fresh `schedule()` (new token, attempt also starts at 1), the stale
  // callback must NOT delete the newer generation's state, leak its `onPeerRecovered` listener,
  // or dispatch/abandon with the old token.
  it.each([false, true] as const)('isolates newer generation state and listeners when stale isEligible settles (%s) across reset + reschedule', async (staleEligible) => {
    vi.useFakeTimers();
    let activeRecoveredListeners = 0;
    const eligibleGates: Array<(ok: boolean) => void> = [];
    const retry = vi.fn(async () => 'resumed');
    const abandon = vi.fn();
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: () => {
        activeRecoveredListeners += 1;
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          activeRecoveredListeners -= 1;
        };
      },
      isEligible: () => new Promise<boolean>((resolve) => {
        eligibleGates.push(resolve);
      }),
      retry,
      abandon,
      delayMs: () => 500,
    });

    // Generation 1 (token 1, attempt 1) fires and blocks inside async `isEligible`.
    const gen1 = recovery.schedule('sess-race', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(gen1).toMatchObject({ attempt: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(eligibleGates).toHaveLength(1);

    // User resets (Stop / new enqueue) and a new queue head enters Generation 2 (token 2, attempt 1).
    recovery.reset('sess-race');
    const gen2 = recovery.schedule('sess-race', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(gen2).toMatchObject({ attempt: 1 });
    expect(gen2!.sessionTotal).not.toBe(gen1!.sessionTotal);
    expect(activeRecoveredListeners).toBe(1);

    // Stale Generation 1 `isEligible` resolves (false or true): must be completely ignored.
    eligibleGates[0]!(staleEligible);
    await vi.advanceTimersByTimeAsync(0);
    expect(retry).not.toHaveBeenCalled();
    expect(abandon).not.toHaveBeenCalled();

    // Generation 2's timer must still fire, run `isEligible`, and call `retry` with token 2.
    await vi.advanceTimersByTimeAsync(500);
    expect(eligibleGates).toHaveLength(2);
    eligibleGates[1]!(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(retry).toHaveBeenCalledExactlyOnceWith('sess-race', gen2!.sessionTotal);
    expect(abandon).not.toHaveBeenCalled();

    recovery.dispose();
    expect(activeRecoveredListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Regression (P1 #7): stale retry settlement (`no-progress`, `superseded`, or thrown error)
  // after `reset()` + new `schedule()` must also leave the newer generation state and listeners intact.
  it.each(['no-progress', 'superseded', 'throw'] as const)('ignores stale retry settlement (%s) after reset + reschedule', async (staleResult) => {
    vi.useFakeTimers();
    let activeRecoveredListeners = 0;
    const retryGates: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
    const retry = vi.fn(() => new Promise((resolve, reject) => {
      retryGates.push({ resolve, reject });
    }));
    const abandon = vi.fn();
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: () => {
        activeRecoveredListeners += 1;
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          activeRecoveredListeners -= 1;
        };
      },
      isEligible: async () => true,
      retry,
      abandon,
      delayMs: () => 500,
    });

    const gen1 = recovery.schedule('sess-retry-race', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(gen1).toMatchObject({ attempt: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(retryGates).toHaveLength(1);

    recovery.reset('sess-retry-race');
    const gen2 = recovery.schedule('sess-retry-race', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(gen2).toMatchObject({ attempt: 1 });
    expect(activeRecoveredListeners).toBe(1);

    if (staleResult === 'throw') retryGates[0]!.reject(new Error('stale retry boom'));
    else retryGates[0]!.resolve(staleResult);
    await vi.advanceTimersByTimeAsync(0);
    expect(abandon).not.toHaveBeenCalled();

    // Generation 2 still fires cleanly and dispatches retry with token 2.
    await vi.advanceTimersByTimeAsync(500);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenLastCalledWith('sess-retry-race', gen2!.sessionTotal);
    retryGates[1]!.resolve('resumed');
    await vi.advanceTimersByTimeAsync(0);

    recovery.dispose();
    expect(activeRecoveredListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Regression (P1 #8): a pending retry timer or recovery callback must never execute `retry()`
  // after the 3-minute deadline — whether the host slept for an hour before timer fire, a
  // near-deadline backoff crossed the deadline, or `isEligible()` resolved after the deadline.
  it('abandons without retrying when wake/timer/isEligible crosses the 3-minute deadline', async () => {
    vi.useFakeTimers();

    // Case A: laptop sleeps 1 hour while backoff timer is pending, then wakes and timer fires.
    let clockA = 0;
    let timerCbA: (() => void) | null = null;
    const retryA = vi.fn(async () => 'resumed');
    const abandonA = vi.fn();
    const isEligibleA = vi.fn(async () => true);
    const recoveryA = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: () => () => {},
      isEligible: isEligibleA,
      retry: retryA,
      abandon: abandonA,
      now: () => clockA,
      delayMs: () => 5_000,
      setTimer: (fn) => {
        timerCbA = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });
    const firstA = recoveryA.schedule('sess-sleep', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(firstA).toMatchObject({ attempt: 1 });
    clockA = 3_600_000;
    timerCbA!();
    await vi.advanceTimersByTimeAsync(0);
    expect(isEligibleA).not.toHaveBeenCalled();
    expect(retryA).not.toHaveBeenCalled();
    expect(abandonA).toHaveBeenCalledExactlyOnceWith('sess-sleep', 'LAZY_CREATE_FAILED: [TIMEOUT]', firstA!.sessionTotal);

    // Case B: failure 1s before the 3-minute deadline with 5s backoff clamps timer to remaining 1s
    // and abandons cleanly at the deadline instead of retrying past 3 minutes.
    let clockB = 0;
    const retryB = vi.fn(async () => 'resumed');
    const abandonB = vi.fn();
    const recoveryB = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: () => () => {},
      isEligible: async () => true,
      retry: retryB,
      abandon: abandonB,
      now: () => clockB,
      delayMs: () => 5_000,
    });
    expect(recoveryB.schedule('sess-boundary', 'LAZY_CREATE_FAILED: [TIMEOUT]')).toMatchObject({ attempt: 1 });
    clockB = 179_000;
    const secondB = recoveryB.schedule('sess-boundary', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    expect(secondB).toMatchObject({ attempt: 2 });
    clockB = 180_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(retryB).not.toHaveBeenCalled();
    expect(abandonB).toHaveBeenCalledExactlyOnceWith('sess-boundary', 'LAZY_CREATE_FAILED: [TIMEOUT]', secondB!.sessionTotal);

    // Case C: `isEligible()` starts before deadline but resolves after deadline -> abandon, no retry.
    let clockC = 0;
    let resolveEligibleC: ((ok: boolean) => void) | null = null;
    const retryC = vi.fn(async () => 'resumed');
    const abandonC = vi.fn();
    const recoveryC = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => false,
      onPeerRecovered: () => () => {},
      isEligible: () => new Promise<boolean>((resolve) => { resolveEligibleC = resolve; }),
      retry: retryC,
      abandon: abandonC,
      now: () => clockC,
      delayMs: () => 500,
    });
    const firstC = recoveryC.schedule('sess-slow-elig', 'LAZY_CREATE_FAILED: [TIMEOUT]');
    clockC = 179_500;
    await vi.advanceTimersByTimeAsync(500);
    expect(resolveEligibleC).toBeTypeOf('function');
    clockC = 180_100;
    resolveEligibleC!(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(retryC).not.toHaveBeenCalled();
    expect(abandonC).toHaveBeenCalledExactlyOnceWith('sess-slow-elig', 'LAZY_CREATE_FAILED: [TIMEOUT]', firstC!.sessionTotal);

    recoveryA.dispose();
    recoveryB.dispose();
    recoveryC.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Regression (Contract 3): non-idempotent shared-task `allocation` or post-allocate
  // (`executor` / `capability`) transient failures must NEVER cause outer queue-head recovery
  // to re-enter full bootstrap and replay `op: 'allocate'`, whereas read-only `owner` stage
  // transient failures remain safely retryable.
  it('refuses outer full-bootstrap replay on uncertain allocation or post-allocate failures, while retrying read-only owner stage', () => {
    const recovery = createRemoteStartupRestartRecovery({
      getRemoteAgentDeviceId: () => 'share:s1',
      isPeerRestarting: () => true,
      onPeerRecovered: () => () => {},
      isEligible: async () => true,
      retry: async () => 'resumed',
      abandon: () => {},
    });

    // Non-idempotent allocate timeout/relay and post-allocate failures: MUST NOT replay full bootstrap.
    expect(recovery.schedule(
      'sess-alloc',
      'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_allocation] timed out',
    )).toBeNull();
    expect(recovery.schedule(
      'sess-alloc-relay',
      'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_relay] [SHARED_TASK_STAGE_allocation] link closed',
    )).toBeNull();
    expect(recovery.schedule(
      'sess-post-alloc',
      'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_executor] link open timed out',
    )).toBeNull();

    // Read-only owner stage (locate / pre-allocate caps) transient failure: safe to retry.
    const ownerRetry = recovery.schedule(
      'sess-owner',
      'LAZY_CREATE_FAILED: [SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_owner] owner restarting',
    );
    expect(ownerRetry).toMatchObject({ attempt: 1, providerRestarting: true });
    recovery.dispose();
  });
});
