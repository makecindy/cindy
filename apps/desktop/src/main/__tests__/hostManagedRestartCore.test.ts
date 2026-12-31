import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import type { CutoverEndpoint } from '../host-cutover-launch';
import type { ControlledHostStopOptions, ControlledHostStopResult } from '../hostAttachConsistencyCore';
import { recoveryFailure } from '../handoverFailureCore';
import { reconcileStaleMacLoginSession, restartManagedHost } from '../hostManagedRestartCore';

function makeEndpoint(overrides: Partial<CutoverEndpoint> = {}): CutoverEndpoint {
  return {
    instanceId: randomUUID(),
    baseUrl: 'http://127.0.0.1:43210',
    pid: 20001,
    version: '0.1.216',
    commit: '1234567890abcdef',
    region: 'global',
    ...overrides,
  };
}

describe('restartManagedHost', () => {
  let profile: string;

  beforeEach(() => {
    profile = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-managed-restart-')));
  });

  afterEach(() => {
    rmSync(profile, { recursive: true, force: true });
  });

  it('stops an idle Host cleanly, verifies clean exit, starts a fresh Host, and authenticates it', async () => {
    const oldEp = makeEndpoint({ pid: 10001 });
    const newEp = makeEndpoint({ pid: 10002, baseUrl: 'http://127.0.0.1:43211' });
    let current: CutoverEndpoint | null = oldEp;
    let lockFree = false;
    const stopCalls: ControlledHostStopOptions[] = [];
    const auth = vi.fn(async () => {});

    const result = await restartManagedHost({
      profile,
      reason: 'login-session-changed',
      mode: 'if-idle',
      startRetryDelayMs: 0,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      verifyCleanExit: () => true,
      stopHost: async (_profile, ep, opts): Promise<ControlledHostStopResult> => {
        expect(ep.instanceId).toBe(oldEp.instanceId);
        stopCalls.push(opts);
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false, statusCode: 202 };
      },
      startFreshHost: async () => {
        current = newEp;
        lockFree = false;
        return newEp;
      },
      authenticate: auth,
    });

    expect(result).toEqual({
      status: 'restarted',
      endpoint: newEp,
      previousInstanceId: oldEp.instanceId,
      startAttempts: 1,
    });
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]).toMatchObject({ upgrade: false, whenIdle: true, unlessBusy: true });
    expect(auth).toHaveBeenCalledTimes(1);
  });

  it.each(['tasks_running', 'requests_active'] as const)(
    'returns busy (%s) in if-idle mode without disrupting or respawning Host',
    async busyReason => {
      const oldEp = makeEndpoint();
      const startFreshHost = vi.fn(async () => makeEndpoint());

      const result = await restartManagedHost({
        profile,
        reason: 'user-action',
        mode: 'if-idle',
        startRetryDelayMs: 0,
        readEndpoint: () => ({ state: 'present', endpoint: oldEp }),
        isLockFree: () => false,
        stopHost: async () => ({ status: 'unconfirmed', reason: busyReason, statusCode: 409 }),
        startFreshHost,
        authenticate: async () => {},
      });

      expect(result).toEqual({ status: 'busy', reason: busyReason, endpoint: oldEp });
      expect(startFreshHost).not.toHaveBeenCalled();
    },
  );

  it('uses drain mode (unlessBusy=false, whenIdle=false) after user confirmation to replace a busy Host', async () => {
    const oldEp = makeEndpoint({ pid: 20100 });
    const newEp = makeEndpoint({ pid: 20101 });
    let current: CutoverEndpoint | null = oldEp;
    let lockFree = false;
    const stopCalls: ControlledHostStopOptions[] = [];

    const result = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'drain',
      startRetryDelayMs: 0,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      verifyCleanExit: () => true,
      stopHost: async (_profile, _ep, opts) => {
        stopCalls.push(opts);
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false, statusCode: 202 };
      },
      startFreshHost: async () => {
        current = newEp;
        return newEp;
      },
      authenticate: async () => {},
    });

    expect(result).toEqual({
      status: 'restarted',
      endpoint: newEp,
      previousInstanceId: oldEp.instanceId,
      startAttempts: 1,
    });
    expect(stopCalls[0]).toMatchObject({ upgrade: false, whenIdle: false, unlessBusy: false });
  });

  it('starts a fresh Host directly when no endpoint exists and locks are free, and refuses if locks are busy', async () => {
    const newEp = makeEndpoint();
    let current: CutoverEndpoint | null = null;
    const stopHost = vi.fn();

    const busyResult = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'if-idle',
      startRetryDelayMs: 0,
      readEndpoint: () => ({ state: 'absent' }),
      isLockFree: () => false,
      stopHost,
      startFreshHost: async () => newEp,
      authenticate: async () => {},
    });
    expect(busyResult).toEqual({ status: 'failed', reason: 'lock_busy_without_endpoint' });
    expect(stopHost).not.toHaveBeenCalled();

    const okResult = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'if-idle',
      startRetryDelayMs: 0,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => true,
      stopHost,
      startFreshHost: async () => {
        current = newEp;
        return newEp;
      },
      authenticate: async () => {},
    });
    expect(okResult).toEqual({
      status: 'restarted',
      endpoint: newEp,
      previousInstanceId: null,
      startAttempts: 1,
    });
    expect(stopHost).not.toHaveBeenCalled();
  });

  it('returns reboot-required when clean exit was not recorded or stop times out', async () => {
    const oldEp = makeEndpoint();
    let current: CutoverEndpoint | null = oldEp;
    let lockFree = false;
    const startFreshHost = vi.fn(async () => makeEndpoint());

    const noClean = await restartManagedHost({
      profile,
      reason: 'login-session-changed',
      mode: 'if-idle',
      startRetryDelayMs: 0,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      verifyCleanExit: () => false,
      stopHost: async () => {
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false };
      },
      startFreshHost,
      authenticate: async () => {},
    });
    expect(noClean).toEqual({ status: 'reboot-required', reason: 'clean_exit_missing' });
    expect(startFreshHost).not.toHaveBeenCalled();

    current = oldEp;
    lockFree = false;
    const timedOut = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'drain',
      startRetryDelayMs: 0,
      readEndpoint: () => ({ state: 'present', endpoint: oldEp }),
      isLockFree: () => false,
      stopHost: async () => ({ status: 'timeout', pidAlive: true, endpointPresent: true, lockBusy: true }),
      startFreshHost,
      authenticate: async () => {},
    });
    expect(timedOut).toEqual({ status: 'reboot-required', reason: 'stop_timeout' });
    expect(startFreshHost).not.toHaveBeenCalled();
  });

  it('automatically retries startFreshHost once after stop succeeds, and returns start-failed if both attempts fail', async () => {
    const oldEp = makeEndpoint();
    const newEp = makeEndpoint();
    let current: CutoverEndpoint | null = oldEp;
    let lockFree = false;
    let attempts = 0;
    const sleeps: number[] = [];

    const recovered = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'if-idle',
      startRetryDelayMs: 50,
      sleep: async ms => { sleeps.push(ms); },
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      verifyCleanExit: () => true,
      stopHost: async () => {
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false };
      },
      startFreshHost: async () => {
        attempts++;
        if (attempts === 1) throw recoveryFailure('OFFLINE');
        current = newEp;
        return newEp;
      },
      authenticate: async () => {},
    });

    expect(recovered).toEqual({
      status: 'restarted',
      endpoint: newEp,
      previousInstanceId: oldEp.instanceId,
      startAttempts: 2,
    });
    expect(sleeps).toEqual([50]);

    current = oldEp;
    lockFree = false;
    let failCount = 0;
    const failedBoth = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'drain',
      startRetryDelayMs: 0,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      verifyCleanExit: () => true,
      stopHost: async () => {
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false };
      },
      startFreshHost: async () => {
        failCount++;
        throw recoveryFailure('OFFLINE');
      },
      authenticate: async () => {},
    });

    expect(failCount).toBe(2);
    expect(failedBoth).toEqual({
      status: 'start-failed',
      reason: 'handover_offline',
      attempts: 2,
      previousInstanceId: oldEp.instanceId,
    });
  });

  it('does not retry when startFreshHost requires a computer reboot, and rejects stale reused instanceId', async () => {
    const oldEp = makeEndpoint();
    let current: CutoverEndpoint | null = oldEp;
    let lockFree = false;
    let calls = 0;

    const rebootNeeded = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'if-idle',
      startRetryDelayMs: 0,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      stopHost: async () => {
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false };
      },
      startFreshHost: async () => {
        calls++;
        throw new AdmissionError('WRITER_RESTART_REQUIRED');
      },
      authenticate: async () => {},
    });
    expect(calls).toBe(1);
    expect(rebootNeeded).toEqual({ status: 'reboot-required', reason: 'start_reboot_required' });

    current = oldEp;
    lockFree = false;
    const staleReused = await restartManagedHost({
      profile,
      reason: 'login-session-changed',
      mode: 'if-idle',
      startRetryDelayMs: 0,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      stopHost: async () => {
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false };
      },
      startFreshHost: async () => {
        current = oldEp;
        return oldEp;
      },
      authenticate: async () => {},
    });
    expect(staleReused).toEqual({
      status: 'start-failed',
      reason: 'start_failed',
      attempts: 2,
      previousInstanceId: oldEp.instanceId,
    });
  });

  it('respects caller AbortSignal without retrying', async () => {
    const oldEp = makeEndpoint();
    let current: CutoverEndpoint | null = oldEp;
    let lockFree = false;
    const controller = new AbortController();
    let calls = 0;

    const aborted = await restartManagedHost({
      profile,
      reason: 'user-action',
      mode: 'if-idle',
      startRetryDelayMs: 0,
      signal: controller.signal,
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      stopHost: async () => {
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false };
      },
      startFreshHost: async () => {
        calls++;
        controller.abort();
        throw new Error('interrupted');
      },
      authenticate: async () => {},
    });

    expect(calls).toBe(1);
    expect(aborted).toEqual({
      status: 'start-failed',
      reason: 'aborted',
      attempts: 1,
      previousInstanceId: oldEp.instanceId,
    });
  });
});

describe('reconcileStaleMacLoginSession', () => {
  let profile: string;

  beforeEach(() => {
    profile = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-mac-login-reconcile-')));
  });

  afterEach(() => {
    rmSync(profile, { recursive: true, force: true });
  });

  it.each([
    ['same audit session after screen lock or fast user switching', 'darwin-audit:100003', 'darwin-audit:100003'],
    ['unreadable current session', 'darwin-audit:100003', null],
    ['legacy Host endpoint without loginSession', undefined, 'darwin-audit:100010'],
  ] as const)('keeps existing Host without stopping when %s', async (_label, endpointSession, currentSession) => {
    const ep = makeEndpoint({ loginSession: endpointSession });
    const stopHost = vi.fn();
    const startFreshHost = vi.fn();

    const result = await reconcileStaleMacLoginSession({
      profile,
      endpoint: ep,
      readCurrentLoginSession: async () => currentSession,
      readEndpoint: () => ({ state: 'present', endpoint: ep }),
      isLockFree: () => false,
      stopHost,
      startFreshHost,
      authenticate: async () => {},
    });

    expect(result).toEqual({ status: 'keep', endpoint: ep });
    expect(stopHost).not.toHaveBeenCalled();
    expect(startFreshHost).not.toHaveBeenCalled();
  });

  it('replaces an idle Host from a prior login session cleanly in the new login session', async () => {
    const oldEp = makeEndpoint({ pid: 30001, loginSession: 'darwin-audit:100003' });
    const newEp = makeEndpoint({ pid: 30002, loginSession: 'darwin-audit:100010' });
    let current: CutoverEndpoint | null = oldEp;
    let lockFree = false;

    const result = await reconcileStaleMacLoginSession({
      profile,
      endpoint: oldEp,
      startRetryDelayMs: 0,
      readCurrentLoginSession: async () => 'darwin-audit:100010',
      readEndpoint: () => current ? { state: 'present', endpoint: current } : { state: 'absent' },
      isLockFree: () => lockFree,
      verifyCleanExit: () => true,
      stopHost: async (_profile, _ep, opts) => {
        expect(opts).toMatchObject({ whenIdle: true, unlessBusy: true, upgrade: false });
        current = null;
        lockFree = true;
        return { status: 'stopped', alreadyStopped: false, statusCode: 202 };
      },
      startFreshHost: async () => {
        current = newEp;
        return newEp;
      },
      authenticate: async () => {},
    });

    expect(result).toEqual({
      status: 'restarted',
      endpoint: newEp,
      previousInstanceId: oldEp.instanceId,
      startAttempts: 1,
    });
  });

  it('attaches to the prior-session Host without interrupting when tasks are running', async () => {
    const oldEp = makeEndpoint({ pid: 30010, loginSession: 'darwin-audit:100003' });
    const startFreshHost = vi.fn();

    const result = await reconcileStaleMacLoginSession({
      profile,
      endpoint: oldEp,
      startRetryDelayMs: 0,
      readCurrentLoginSession: async () => 'darwin-audit:100010',
      readEndpoint: () => ({ state: 'present', endpoint: oldEp }),
      isLockFree: () => false,
      stopHost: async () => ({ status: 'unconfirmed', reason: 'tasks_running', statusCode: 409 }),
      startFreshHost,
      authenticate: async () => {},
    });

    expect(result).toEqual({
      status: 'attach-stale-busy',
      endpoint: oldEp,
      reason: 'tasks_running',
    });
    expect(startFreshHost).not.toHaveBeenCalled();
  });
});
