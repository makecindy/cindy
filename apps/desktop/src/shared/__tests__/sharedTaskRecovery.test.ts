import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, providerShareHostPeer, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import { createResponsivenessTracker } from '../../main/device-link/responsivenessTracker';
import { ensureInvokeLinkReady } from '../../main/device-link/linkRecovery';
import { canRecoverUndeliveredOrcaReport, canSwitchSharedHistoryOnRestoreFailure, isRemoteStartupRestartRecoverableError, probeSharedTask, sharedTaskFailureReason, sharedTaskRecoveryError, sharedTaskRecoveryI18nKey, sharedTaskRecoveryStage } from '../sharedTaskRecovery.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
describe('shared task report preparation recovery', () => {
  it('recovers only the failed read after a short outage', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const read = vi.fn().mockRejectedValueOnce({ code: 'LINK_CLOSED' })
      .mockRejectedValueOnce({ code: 'TIMEOUT' }).mockResolvedValue({ available: true });
    const result = probeSharedTask('capability', read, () => {});
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual({ available: true });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([{ outage: 30_000, calls: 7 }, { outage: 150_000, calls: 13 }])('waits for the original executor after a $outage ms outage', async ({ outage, calls }) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let online = false;
    const read = vi.fn(async () => {
      if (!online) throw { code: 'DEVICE_UNRESPONSIVE' };
      return 'original-executor';
    });
    const result = probeSharedTask('executor', read, () => {})
      .then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(outage);
    online = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual({ value: 'original-executor' });
    expect(read).toHaveBeenCalledTimes(calls);
  });

  it.each([
    { name: 'two serial RPCs', linkWaits: [30_000], capsWaits: [30_000], availableAt: 120_000, expectedProbes: 2 },
    { name: 'late recovery after two failed probes', linkWaits: [1_500, 29_999, 29_999], capsWaits: [29_999, 9_999, 29_999], availableAt: 400_000, expectedProbes: 3 },
    { name: 'recovery at the tolerated outage boundary', linkWaits: [1_500, 29_999, 29_999], capsWaits: [29_999, 9_999, 29_999], availableAt: 413_000, expectedProbes: 3 },
  ])('survives a complete breaker cycle with $name', async ({ linkWaits, capsWaits, availableAt, expectedProbes }) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const peer = providerShareHostPeer('shared', 'executor-m');
    let offset = 0, warming = true, linkReady = false, probes = 0;
    const delay = async (waits: number[]) => {
      for (const ms of waits) await new Promise<void>(resolve => setTimeout(resolve, ms));
    };
    const timeout = () => new DeviceLinkError('INVOKE_TIMEOUT', 'probe timed out');
    const tracker = createResponsivenessTracker({
      now: () => offset + performance.now(),
      isProbeEligible: () => true,
      onUnresponsiveChanged: () => {},
      probeInvoke: async () => {
        if (warming) throw timeout();
        probes++;
        await ensureInvokeLinkReady(() => !linkReady, async () => {
          await delay(linkWaits);
          linkReady = true;
        }, () => {});
        const responds = performance.now() >= availableAt;
        await delay(capsWaits);
        if (!responds) { linkReady = false; throw timeout(); }
        return 'caps';
      },
    });
    for (let i = 0; i < 3; i++)
      await expect(tracker.guardInvoke(peer, REMOTE_AGENT_CHANNEL, async () => { throw timeout(); }))
        .rejects.toThrow('probe timed out');
    for (const cooldown of [10_000, 20_000, 40_000, 80_000]) {
      offset += cooldown;
      tracker.probeTick();
      await vi.advanceTimersByTimeAsync(0);
    }
    offset += 120_000;
    warming = false;
    tracker.probeTick();
    const result = probeSharedTask('capability', () => tracker.guardInvoke(peer, REMOTE_AGENT_CHANNEL,
      async () => 'original-executor'), () => {})
      .then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(4_999);
    const tick = setInterval(() => tracker.probeTick(), 5_000);
    try {
      await expect(tracker.guardInvoke('other-peer', REMOTE_AGENT_CHANNEL, async () => 'healthy'))
        .resolves.toBe('healthy');
      await vi.advanceTimersByTimeAsync(826_000 - 4_999);
      await expect(result).resolves.toEqual({ value: 'original-executor' });
      expect(probes).toBe(expectedProbes);
      expect(tracker.isUnresponsive(peer)).toBe(false);
      expect(tracker.isUnresponsive('other-peer')).toBe(false);
    } finally {
      clearInterval(tick);
      tracker.resetAll();
    }
  });

  it.each([0, 0.5, 1])('keeps the last permitted read through the hard stop (random=%s)', async random => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const started = performance.now();
    const attempts: number[] = [];
    const read = vi.fn(async () => {
      attempts.push(performance.now() - started);
      if (performance.now() - started < 826_000) throw { code: 'DEVICE_UNRESPONSIVE' };
      return 'original-executor';
    });
    const result = probeSharedTask('executor', read, () => {})
      .then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(826_000);
    await expect(result).resolves.toEqual({ value: 'original-executor' });
    expect(attempts.at(-1)).toBe(826_000);
    expect(attempts.length).toBeLessThanOrEqual(63);
  });

  it('cancels a delayed probe before another remote request', async () => {
    vi.useFakeTimers();
    let current = true;
    const read = vi.fn().mockRejectedValue({ code: 'TIMEOUT' });
    const result = probeSharedTask('executor', read, () => { if (!current) throw new Error('cancelled'); });
    const rejected = expect(result).rejects.toThrow('cancelled');
    await vi.advanceTimersByTimeAsync(0);
    current = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await rejected;
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('preserves the classified error when the bounded probe retries are exhausted', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const read = vi.fn().mockRejectedValue({ code: 'TIMEOUT' });
    const rejected = expect(probeSharedTask('capability', read, () => {}))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_capability]');
    await vi.advanceTimersByTimeAsync(900_000);
    await rejected;
    expect(read).toHaveBeenCalledTimes(47);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds slow failed probes by elapsed time as well as attempt count', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const read = vi.fn(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 30_000));
      throw { code: 'TIMEOUT' };
    });
    const rejected = expect(probeSharedTask('capability', read, () => {}))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_timeout]');
    await vi.advanceTimersByTimeAsync(900_000);
    await rejected;
    expect(read).toHaveBeenCalledTimes(19);
  });

  it('ends backoff immediately on cancellation without another probe or a leftover timer', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('archived');
    const read = vi.fn().mockRejectedValue({ code: 'DEVICE_UNRESPONSIVE' });
    const rejected = expect(probeSharedTask('executor', read, () => {}, controller.signal)).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    controller.abort(reason);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not start a stale retry when its backoff timer runs after the deadline', async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const read = vi.fn().mockRejectedValue({ code: 'TIMEOUT' });
    const rejected = expect(probeSharedTask('executor', read, () => {})).rejects.toThrow('[SHARED_TASK_RECOVERY_timeout]');
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    now.mockReturnValue(826_001);
    await vi.advanceTimersByTimeAsync(2_000);
    await rejected;
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([0, 1])('jitters retry timing within its bounded window (random=%s)', async random => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const read = vi.fn().mockRejectedValueOnce({ code: 'TIMEOUT' })
      .mockRejectedValueOnce({ code: 'TIMEOUT' }).mockResolvedValue('ready');
    const result = probeSharedTask('capability', read, () => {});
    const delay = random === 0 ? 750 : 1_250;
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('ready');
  });

  it.each(['ACCESS_REVOKED', 'REMOTE_AGENT_BUSY', 'REMOTE_AGENT_UNAVAILABLE'])('does not retry a definitive or unknown %s failure', async code => {
    const read = vi.fn().mockRejectedValue({ code });
    await expect(probeSharedTask('capability', read, () => {})).rejects.toThrow();
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(['allocation', 'authorization', 'executor', 'capability'])('does not replay startup after a possible grant write at %s', stage => {
    expect(canRecoverUndeliveredOrcaReport(
      `[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_${stage}]`,
    )).toBe(false);
  });
});

describe('shared task bounded diagnostic cause', () => {
  it('retains a safe source code and classification without retaining the upstream object', () => {
    const source = Object.assign(new Error('https://private.invalid secret-account'), { code: 'TIMEOUT', privateData: 'secret' });
    const error = sharedTaskRecoveryError('owner', sharedTaskFailureReason(source), source);
    expect(error.cause).toEqual({ reason: 'timeout', code: 'TIMEOUT' });
    expect(error.cause).not.toBe(source);
    expect(Object.keys(error)).not.toContain('cause');
    expect(JSON.stringify(error.cause)).not.toMatch(/private|secret|https/);
    expect(error.message).toContain('[SHARED_TASK_CODE_TIMEOUT]');
  });

  it('does not guess a business reason or retain unknown source metadata', () => {
    const source = Object.assign(new Error('Provider share access is unavailable https://private.invalid'), { code: 'PRIVATE_CODE' });
    const error = sharedTaskRecoveryError('owner', sharedTaskFailureReason(source), source);
    expect(error.cause).toEqual({ reason: 'unknown' });
    expect(error.message).toContain('[SHARED_TASK_RECOVERY_unknown]');
    expect(error.message).not.toMatch(/PRIVATE_CODE|private|https/);
  });

  it.each([
    ['authorization', 'unknown', true],
    ['capability', 'offline', true],
    ['executor', 'timeout', true],
    ['allocation', 'history', true],
    ['allocation', 'capacity', true],
    ['authorization', 'authorization', true],
    ['owner', 'offline', false],
    ['owner', 'authorization', false],
    ['allocation', 'denied', false],
    ['allocation', 'model', false],
    ['allocation', 'policy', false],
  ] as const)('classifies %s/%s restore failure for in-group switch: %s', (stage, reason, expected) => {
    const error = sharedTaskRecoveryError(stage, reason);
    expect(sharedTaskRecoveryStage(error.message)).toBe(stage);
    expect(canSwitchSharedHistoryOnRestoreFailure(error)).toBe(expected);
  });

  it.each([
    '[REMOTE_AGENT_SHARE_PAUSED] paused',
    '[REMOTE_AGENT_SHARE_REMOVED] removed',
    '[REMOTE_AGENT_SHARE_LEGACY_DISABLED] legacy',
    'plain runtime error',
  ])('never switches within the group for non-recovery or share-state error: %s', message => {
    expect(canSwitchSharedHistoryOnRestoreFailure(new Error(message))).toBe(false);
  });

  it('retries offline probes while peer is restarting and wakes immediately on recovery', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let wakeCb: (() => void) | null = null;
    let online = false;
    const read = vi.fn(async () => {
      if (!online) throw { code: 'DEVICE_OFFLINE' };
      return 'reconnected';
    });
    const result = probeSharedTask('executor', read, () => {}, undefined, {
      isRestarting: () => true,
      onRecovered: (wake) => {
        wakeCb = wake;
        return () => { if (wakeCb === wake) wakeCb = null; };
      },
      restartingOfflineBudgetMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(wakeCb).toBeTypeOf('function');
    online = true;
    wakeCb!();
    await expect(result).resolves.toBe('reconnected');
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats REMOTE_AGENT_GROUP_COOLING as terminal for remote startup restart recovery', () => {
    expect(
      isRemoteStartupRestartRecoverableError(
        '[REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=claude-fable-5-2\nresetAtMs=1900000000000',
      ),
    ).toBe(false);
    expect(
      isRemoteStartupRestartRecoverableError(
        '[DEVICE_OFFLINE] [REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=claude-fable-5-2\nresetAtMs=1900000000000',
      ),
    ).toBe(false);
  });
});

it.each([
  ['executor', true], ['capability', true], ['allocation', false], ['owner', false],
] as const)('keeps only a controlled marker when the app is not running at the %s stage', (stage, marked) => {
  const source = Object.assign(new Error('CINDY_UPSTREAM_DISCONNECTED private-detail'), { code: 'IPC_ERROR' });
  const error = sharedTaskRecoveryError(stage, sharedTaskFailureReason(source), source);
  expect(error.message.includes('[SHARED_TASK_CODE_APP_NOT_RUNNING]')).toBe(marked);
  expect(error.message).not.toMatch(/CINDY_UPSTREAM_DISCONNECTED|private-detail/);
  expect(sharedTaskRecoveryI18nKey(error)).toBe(marked
    ? 'ccAgent.remoteSession.agentAppNotRunning' : 'sharedTaskRecovery.reason.unknown');
});
