import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { createRemoteReadRecovery } from '@/device-link/remoteReadRecovery';
import {
  getOptimisticallyReadMobileRunIds,
  hasMobilePendingRemoteReadsForDevice,
  markMobileScheduleRunsReadOptimistically,
  replayMobilePendingRemoteReadsForDevice,
  resetMobileRemoteReadReplayForTests,
} from '@/session/remoteReadReplay';
afterEach(() => vi.useRealTimers());
it('backs off failed reads, coalesces events, resets after success and cancels on disposal', async () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const recovery = createRemoteReadRecovery(retry, () => true);
  recovery.failed(new Error('INVOKE_TIMEOUT'));
  recovery.failed(new Error('INVOKE_TIMEOUT'));
  await vi.advanceTimersByTimeAsync(899); expect(retry).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(retry).toHaveBeenCalledTimes(1);
  recovery.failed(new Error('DEVICE_UNRESPONSIVE'));
  await vi.advanceTimersByTimeAsync(1799); expect(retry).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1); expect(retry).toHaveBeenCalledTimes(2);
  recovery.succeeded(); recovery.failed(new Error('NOT_CONNECTED'));
  await vi.advanceTimersByTimeAsync(900); expect(retry).toHaveBeenCalledTimes(3);
  recovery.failed(new Error('NOT_CONNECTED')); recovery.dispose();
  await vi.advanceTimersByTimeAsync(60000); expect(retry).toHaveBeenCalledTimes(3);
});
it.each(['ACCESS_REVOKED', 'NOT_FOUND', 'REMOTE_DISABLED', 'CHANNEL_NOT_ALLOWED', 'PRECONDITION_FAILED', 'INTERNAL'])('does not retry permanent failure %s', async code => {
  vi.useFakeTimers(); const retry = vi.fn(); const recovery = createRemoteReadRecovery(retry, () => true);
  recovery.failed(new Error(code)); await vi.advanceTimersByTimeAsync(60000);
  expect(retry).not.toHaveBeenCalled(); recovery.dispose();
});
it('drops a timer when the account, foreground or page is no longer current', async () => {
  vi.useFakeTimers(); let current = true; const retry = vi.fn();
  const recovery = createRemoteReadRecovery(retry, () => current);
  recovery.failed(new Error('NOT_CONNECTED')); current = false;
  await vi.advanceTimersByTimeAsync(60000); expect(retry).not.toHaveBeenCalled(); recovery.dispose();
});
describe('replayMobilePendingRemoteReadsForDevice', () => {
  beforeEach(() => {
    resetMobileRemoteReadReplayForTests();
  });
  it('issues the whole first chunk of queued schedule run reads before any resolves', async () => {
    const runIds = Array.from({ length: 10 }, (_, index) => `run-${index + 1}`);
    markMobileScheduleRunsReadOptimistically('dev-chunk', 'session-chunk', runIds, { pendingReplay: true });
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let invokeCount = 0;
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      invokeCount += 1;
      if (invokeCount === 1) await firstGate;
      return undefined;
    });
    const progressed = vi.fn();
    const task = replayMobilePendingRemoteReadsForDevice({ deviceId: 'dev-chunk', invoke: invoke as RemoteInvoke, isStillCurrent: () => true, onScheduleReadProgressed: progressed });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(invoke).toHaveBeenCalledTimes(8);
    expect(invoke.mock.calls.map((call) => call[1])).toEqual(Array.from({ length: 8 }, () => 'maker:schedule:mark-run-read'));
    expect(invoke.mock.calls.map((call) => call[2]?.[0])).toEqual(runIds.slice(0, 8));
    releaseFirst();
    await task;
    expect(invoke).toHaveBeenCalledTimes(10);
    expect(hasMobilePendingRemoteReadsForDevice('dev-chunk')).toBe(false);
    expect([...getOptimisticallyReadMobileRunIds('dev-chunk')]).toEqual(runIds);
    expect(progressed).toHaveBeenCalledTimes(1);
    expect(progressed).toHaveBeenCalledWith('dev-chunk');
  });
  it('keeps confirm, retryable requeue and revert bookkeeping per run inside a chunk', async () => {
    const runIds = ['run-ok', 'run-retry', 'run-perm'];
    markMobileScheduleRunsReadOptimistically('dev-book', 'session-book', runIds, { pendingReplay: true });
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const runId = args?.[0];
      if (runId === 'run-retry') throw new Error('INVOKE_TIMEOUT');
      if (runId === 'run-perm') throw new Error('ACCESS_REVOKED');
      return undefined;
    });
    const progressed = vi.fn();
    await replayMobilePendingRemoteReadsForDevice({ deviceId: 'dev-book', invoke: invoke as RemoteInvoke, isStillCurrent: () => true, onScheduleReadProgressed: progressed });
    expect(invoke).toHaveBeenCalledTimes(3);
    const optimistic = getOptimisticallyReadMobileRunIds('dev-book');
    expect(optimistic.has('run-ok')).toBe(true);
    expect(optimistic.has('run-retry')).toBe(true);
    expect(optimistic.has('run-perm')).toBe(false);
    expect(hasMobilePendingRemoteReadsForDevice('dev-book')).toBe(true);
    expect(progressed).toHaveBeenCalledTimes(1);
    const retryInvoke = vi.fn(async (_deviceId: string, _channel: string, _args?: unknown[]) => undefined);
    await replayMobilePendingRemoteReadsForDevice({ deviceId: 'dev-book', invoke: retryInvoke as RemoteInvoke, isStillCurrent: () => true });
    expect(retryInvoke.mock.calls.map((call) => call[2]?.[0])).toEqual(['run-retry']);
    expect(hasMobilePendingRemoteReadsForDevice('dev-book')).toBe(false);
    expect(getOptimisticallyReadMobileRunIds('dev-book').has('run-retry')).toBe(true);
  });
  it('stops issuing further chunks and bookkeeping once validity flips mid replay', async () => {
    const runIds = Array.from({ length: 10 }, (_, index) => `run-v-${index + 1}`);
    markMobileScheduleRunsReadOptimistically('dev-valid', 'session-valid', runIds, { pendingReplay: true });
    let current = true;
    const invoke = vi.fn(async (_deviceId: string, _channel: string) => {
      if (invoke.mock.calls.length >= 8) current = false;
      return undefined;
    });
    await replayMobilePendingRemoteReadsForDevice({ deviceId: 'dev-valid', invoke: invoke as RemoteInvoke, isStillCurrent: () => current });
    expect(invoke).toHaveBeenCalledTimes(8);
    expect(hasMobilePendingRemoteReadsForDevice('dev-valid')).toBe(true);
    const resumeInvoke = vi.fn(async (_deviceId: string, _channel: string, _args?: unknown[]) => undefined);
    await replayMobilePendingRemoteReadsForDevice({ deviceId: 'dev-valid', invoke: resumeInvoke as RemoteInvoke, isStillCurrent: () => true });
    expect(resumeInvoke).toHaveBeenCalledTimes(10);
    expect(hasMobilePendingRemoteReadsForDevice('dev-valid')).toBe(false);
    expect([...getOptimisticallyReadMobileRunIds('dev-valid')]).toEqual(runIds);
  });
});
