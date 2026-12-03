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
});
