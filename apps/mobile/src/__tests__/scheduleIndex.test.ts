import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { startLocalStallWork, startStallWork } from '@/debug/stallWork';
import type { MobileMakerTransport, RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { HomeDeviceSyncLimiter } from '@/session/homeDeviceSync';
import {
  clearConfirmedScheduleRunReads,
  getScheduleIndexInvalidationVersion,
  invalidateOfflineScheduleIndexFailureFor,
  invalidateRunningSessionScheduleEntries,
  invalidateScheduleIndexForDevice,
  invalidateScheduleIndexesAfterLinkRecovery,
  loadDeviceSessionScheduleIndex,
  loadLightweightSessionScheduleIndex,
  loadSessionScheduleIndex,
  loadSharedSessionScheduleIndex,
  loadSessionScheduleIndexThrottled,
  noteScheduleEventInIndexCache,
  replaceSessionScheduleIndexEntries,
  restoreSessionScheduleIndexEntries,
  resetScheduleIndexThrottleForTesting,
  SCHEDULE_DEFINITIONS_MAX_AGE_MS,
  SCHEDULE_DEFINITIONS_MAX_REREADS,
  SCHEDULE_INDEX_EVENT_COALESCE_MS,
  SCHEDULE_INDEX_FAILURE_TTL_MS,
  SCHEDULE_INDEX_RECOVERY_COOLDOWN_MS,
  SCHEDULE_INDEX_THROTTLE_TTL_MS,
} from '@/session/scheduleIndex';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import { resolveMobileSessionRightStatus } from '@/session/sessionRightStatus';
import { markSessionScheduleRunsRead } from '@/session/scheduleRunRead';

function makerWithSchedules(
  listRuns: (scheduleId: string, limit?: number) => Promise<unknown>,
): Pick<MobileMakerTransport, 'schedule'> {
  return {
    schedule: {
      list: async () => [
        { id: 'sched-1', name: '巡检', status: 'active' },
        { id: 'broken', name: '失败任务', status: 'active' },
      ],
      listRuns,
    },
  } as unknown as Pick<MobileMakerTransport, 'schedule'>;
}

describe('scheduleIndex', () => {
  it('attributes synchronous sidebar index construction without RPC time', async () => {
    let now = 0;
    const readClock = vi.fn(() => now);
    const automaticClock = vi.fn(() => now);
    const automatic = startStallWork(automaticClock);
    const local = startLocalStallWork(readClock);
    const invoke: RemoteInvoke = async <T,>() => {
      now += 7_000;
      const returnedAt = now;
      return { runs: [{
        scheduleId: 'schedule', runId: 'run', sessionId: 'session', status: 'running',
        get scheduleName() {
          now = returnedAt + 4_000;
          return 'schedule';
        },
      }] } as T;
    };
    try {
      const index = await loadLightweightSessionScheduleIndex('device', invoke);
      expect(index.get('session')?.scheduleId).toBe('schedule');
      expect(local.takePhase(true)).toEqual({ phase: 'schedule_index', phaseMs: 4_000 });
      local.stop();
      readClock.mockClear();
      await loadLightweightSessionScheduleIndex('device', invoke);
      expect(readClock).not.toHaveBeenCalled();
      expect(automaticClock).not.toHaveBeenCalled();
    } finally {
      local.stop();
      automatic.stop();
    }
  });

  it.each([false, true])('refreshes a stale history index at recovery before the event window ends (queued=%s)', async (queued) => {
    vi.useFakeTimers();
    resetScheduleIndexThrottleForTesting();
    try {
      const deviceId = 'recover-event-invalidated-history';
      const listSidebarIndexRuns = vi.fn(async () => ({ runs: [] }));
      const maker = { schedule: { list: async () => [], listSidebarIndexRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
      const load = () => loadSharedSessionScheduleIndex(deviceId, maker, undefined, { includeHistory: true });
      await load();
      await vi.advanceTimersByTimeAsync(1_000);
      noteScheduleEventInIndexCache(deviceId, { invalidate: true, sessionId: 'task', scheduleListChanged: false });
      const pending = queued ? load() : undefined;
      expect(listSidebarIndexRuns).toHaveBeenCalledTimes(1);
      const beforeRecovery = getScheduleIndexInvalidationVersion(deviceId, true);
      invalidateScheduleIndexesAfterLinkRecovery(queued ? deviceId : undefined);
      const refreshed = await load();
      if (pending) expect(await pending).toBe(refreshed);
      expect(getScheduleIndexInvalidationVersion(deviceId, true)).toBe(beforeRecovery + 1);
      expect(listSidebarIndexRuns.mock.calls).toEqual([[], []]);
      await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
      expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
    } finally {
      resetScheduleIndexThrottleForTesting();
      vi.useRealTimers();
    }
  });

  it.each([false, true])('clears transient recovery only for its own index (compact failed=%s)', async (compactFailed) => {
    resetScheduleIndexThrottleForTesting();
    const deviceId = 'split-recovery';
    const transientMode = { includeHistory: !compactFailed };
    const offlineMode = { includeHistory: compactFailed };
    const transient = vi.fn().mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'reconnect'))
      .mockResolvedValue(new Map());
    const offline = vi.fn().mockRejectedValue(new DeviceLinkError('DEVICE_OFFLINE', 'offline'));
    const loadTransient = () => loadSessionScheduleIndexThrottled(deviceId, transient, transientMode);
    const loadOffline = () => loadSessionScheduleIndexThrottled(deviceId, offline, offlineMode);
    await expect(loadTransient()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(loadOffline()).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    invalidateScheduleIndexesAfterLinkRecovery(deviceId);
    await expect(loadTransient()).resolves.toEqual(new Map());
    await expect(loadOffline()).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(transient).toHaveBeenCalledTimes(2);
    expect(offline).toHaveBeenCalledTimes(1);
    expect(getScheduleIndexInvalidationVersion(deviceId, offlineMode.includeHistory)).toBe(0);
  });

  it('keeps a warmed history index in cooldown while a transient compact failure recovers', async () => {
    resetScheduleIndexThrottleForTesting();
    const deviceId = 'recovery-cooldown-history';
    let clock = 1_000;
    const now = () => clock;
    const history = vi.fn(async () => new Map());
    const compact = vi.fn().mockRejectedValueOnce(new DeviceLinkError('LINK_NOT_OPEN', 'reconnect'))
      .mockResolvedValue(new Map());
    const loadHistory = () => loadSessionScheduleIndexThrottled(deviceId, history, { now, includeHistory: true });
    const loadCompact = () => loadSessionScheduleIndexThrottled(deviceId, compact, { now });
    await loadHistory();
    invalidateScheduleIndexesAfterLinkRecovery(deviceId, now);
    const warmed = await loadHistory();
    await expect(loadCompact()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    clock += 1_000;
    invalidateScheduleIndexesAfterLinkRecovery(deviceId, now);
    await loadCompact();
    expect(await loadHistory()).toBe(warmed);
    expect(history).toHaveBeenCalledTimes(2);
    expect(compact).toHaveBeenCalledTimes(2);
  });

  it('shares one trailing history read across waiting and in-flight event refreshes', async () => {
    vi.useFakeTimers();
    resetScheduleIndexThrottleForTesting();
    try {
      let finishFirst!: (value: { runs: unknown[] }) => void;
      const first = new Promise<{ runs: unknown[] }>(resolve => { finishFirst = resolve; });
      const listSidebarIndexRuns = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ runs: [] });
      const list = vi.fn(async () => []);
      const maker = { schedule: { list, listSidebarIndexRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
      const deviceId = 'history-events';
      const loadHistory = (canStart?: () => boolean) => loadSharedSessionScheduleIndex(deviceId, maker, canStart, { includeHistory: true });
      const event = () => noteScheduleEventInIndexCache(deviceId, { invalidate: true, sessionId: 'task', scheduleListChanged: false });
      const initial = loadHistory();
      const joined = loadHistory();
      await vi.advanceTimersByTimeAsync(1_000);
      event();
      const firstEvent = loadHistory();
      finishFirst({ runs: [] });
      await initial;
      await vi.advanceTimersByTimeAsync(5_000);
      event();
      const secondEvent = loadHistory();
      expect(listSidebarIndexRuns.mock.calls).toEqual([[]]);
      await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS - 6_000);
      await Promise.all([joined, firstEvent, secondEvent]);
      expect(listSidebarIndexRuns.mock.calls).toEqual([[], []]);
      expect(list).toHaveBeenCalledTimes(1);

      let focused = true;
      event();
      const abandoned = expect(loadHistory(() => focused)).rejects.toThrow('consumer inactive');
      focused = false;
      await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
      await abandoned;
      expect(list).toHaveBeenCalledTimes(1);
      expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
    } finally {
      resetScheduleIndexThrottleForTesting();
      vi.useRealTimers();
    }
  });

  it('keeps the all-runs history index separate from the compact sidebar index', async () => {
    const schedule = { id: 'history-schedule', name: 'Review', status: 'active' };
    const archivedRun = {
      runId: 'old-run', scheduleId: schedule.id, scheduleName: schedule.name,
      sessionId: 'old-archive', status: 'success', firedAt: 1, readAt: 2,
    };
    const listSidebarIndexRuns = vi.fn(async (options?: { compact?: boolean }) => ({
      runs: options?.compact ? [] : [archivedRun],
    }));
    const maker = { schedule: { list: async () => [schedule], listSidebarIndexRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    const device = 'history-index-device';
    const loadHistory = () => loadSharedSessionScheduleIndex(device, maker, undefined, { includeHistory: true });

    expect((await loadSharedSessionScheduleIndex(device, maker)).has('old-archive')).toBe(false);
    const [history, duplicate] = await Promise.all([loadHistory(), loadHistory()]);
    expect(history.get('old-archive')?.scheduleId).toBe(schedule.id);
    expect(duplicate).toBe(history);
    expect(await loadHistory()).toBe(history);
    expect((await loadSharedSessionScheduleIndex(device, maker)).has('old-archive')).toBe(false);
    expect(listSidebarIndexRuns.mock.calls).toEqual([[{ compact: true }], []]);

    invalidateScheduleIndexForDevice(device);
    await loadHistory();
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(3);
  });

  it('keeps the failure dot only while an unconfirmed failed run remains unread', async () => {
    const index = await loadLightweightSessionScheduleIndex('device', vi.fn().mockResolvedValue({ runs: [
      { runId: 'success', scheduleId: 'sched-1', scheduleName: 'Check', sessionId: 'task', status: 'success', firedAt: 1 },
      { runId: 'failure', scheduleId: 'sched-1', scheduleName: 'Check', sessionId: 'task', status: 'failed', firedAt: 2 },
      { runId: 'other-failure', scheduleId: 'sched-2', scheduleName: 'Other check', sessionId: 'task', status: 'failed', firedAt: 3 },
    ] }));
    expect(clearConfirmedScheduleRunReads(index, 'task', [])).toBe(index);
    const partial = clearConfirmedScheduleRunReads(index, 'task', ['success']);
    expect(partial.get('task')).toMatchObject({ unreadRunIds: ['failure', 'other-failure'], unreadCount: 2, hasUnreadFailedRun: true });
    expect(clearConfirmedScheduleRunReads(partial, 'task', ['success'])).toBe(partial);
    const oneFailureLeft = clearConfirmedScheduleRunReads(index, 'task', ['other-failure']);
    expect(oneFailureLeft.get('task')).toMatchObject({ unreadRunIds: ['success', 'failure'], unreadCount: 2, hasUnreadFailedRun: true });
    const successLeft = clearConfirmedScheduleRunReads(oneFailureLeft, 'task', ['failure']);
    expect(successLeft.get('task')).toMatchObject({ unreadRunIds: ['success'], unreadCount: 1, hasUnreadFailedRun: false, latestFailedRun: { runId: 'other-failure' } });
    expect(clearConfirmedScheduleRunReads(successLeft, 'task', ['success']).get('task'))
      .toMatchObject({ unreadRunIds: [], unreadCount: 0, hasUnreadFailedRun: false });
  });

  it.each(['lightweight', 'legacy'] as const)('reconciles recovered failure dots with task details through %s reads', async (source) => {
    const failure = { id: 'failure', runId: 'failure', scheduleId: 'sched-1', scheduleName: 'Check',
      scheduleStatus: 'active', sessionId: 'task', status: 'failed', firedAt: 1, errorMsg: 'provider mismatch' };
    const success = { ...failure, id: 'success', runId: 'success', status: 'success', firedAt: 2 };
    const rows = [failure, success];
    const maker = makerWithSchedules(async (id) => id === 'sched-1' ? rows : []);
    const load = async () => source === 'lightweight'
      ? loadLightweightSessionScheduleIndex('device', vi.fn().mockResolvedValue({ runs: rows }))
      : loadSessionScheduleIndex(maker);
    const dot = (info: RemoteSessionScheduleInfo) => resolveMobileSessionRightStatus({
      livePhase: undefined, liveAttention: false, pendingInteractionCount: 0, running: false,
      scheduleUnreadCount: info.unreadCount, scheduleHasUnreadFailedRun: info.hasUnreadFailedRun,
    });
    const recovered = (await load()).get('task')!;
    expect(recovered.latestFailedRun).toBeUndefined();
    expect(dot(recovered)).toBe('done');
    expect(recovered.unreadRunIds).toEqual(['success']);

    rows.push({ ...failure, id: 'new-failure', runId: 'new-failure', firedAt: 3 });
    const failed = (await load()).get('task')!;
    expect(failed.latestFailedRun).toMatchObject({ runId: 'new-failure', errorMsg: 'provider mismatch' });
    expect(dot(failed)).toBe('error');

    rows.push({ ...failure, id: 'interrupted', runId: 'interrupted', status: 'interrupted', firedAt: 4 });
    expect((await load()).get('task')!.latestFailedRun).toMatchObject({
      runId: 'interrupted', errorMsg: undefined,
    });
  });

  it.each([false, true])('peer recovery invalidates only its success or pending snapshot (pending=%s)', async (pending) => {
    resetScheduleIndexThrottleForTesting();
    let finish!: (value: Map<string, RemoteSessionScheduleInfo>) => void;
    const fresh = new Map<string, RemoteSessionScheduleInfo>();
    const loadA = vi.fn(async () => new Map<string, RemoteSessionScheduleInfo>());
    const loadB = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue(fresh);
    const a = await loadSessionScheduleIndexThrottled('a', loadA);
    const old = loadSessionScheduleIndexThrottled('b', loadB);
    if (!pending) { finish(new Map()); await old; }
    invalidateScheduleIndexesAfterLinkRecovery('b');
    const next = loadSessionScheduleIndexThrottled('b', loadB);
    if (pending) { expect(loadB).toHaveBeenCalledTimes(1); finish(new Map()); await old; }
    expect(await next).toBe(fresh);
    expect(loadB).toHaveBeenCalledTimes(2);
    expect(await loadSessionScheduleIndexThrottled('a', loadA)).toBe(a);
    expect(loadA).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('restores older running ownership from the same snapshot (lightweight=%s)', async (lightweight) => {
    const schedules = [{ id: 'sched', name: 'run', status: 'active', targetSessionId: 'task' }];
    const row = { scheduleId: 'sched', scheduleName: 'run', scheduleStatus: 'active', readAt: 1 };
    const snapshot = {
      runs: [
        { ...row, runId: 'new', sessionId: 'task', status: 'success', firedAt: 20 },
        { ...row, runId: 'old', status: 'running', firedAt: 10 },
        { ...row, runId: 'unbound', status: 'running', firedAt: 5 },
        { ...row, runId: 'historical', status: 'failed', firedAt: 3 },
      ],
      inflightPolicies: [
        { runId: 'old', sessionId: 'task', silenced: false },
        { runId: 'historical', sessionId: 'must-not-restore', silenced: false },
      ],
    };
    const listRuns = vi.fn();
    const maker = { schedule: { list: async () => schedules, listSidebarIndexRuns: async () => snapshot, listRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    const index = lightweight
      ? await loadLightweightSessionScheduleIndex('device', vi.fn().mockResolvedValue(snapshot))
      : await loadSessionScheduleIndex(maker);
    expect(index.get('task')).toMatchObject({ running: true, latestRunAt: 20, unreadCount: 0 });
    expect(index.has('must-not-restore')).toBe(false);
    expect(index.size).toBe(1);
    expect(listRuns).not.toHaveBeenCalled();
    snapshot.inflightPolicies = [];
    const withoutPolicies = await loadSessionScheduleIndex(maker);
    expect(withoutPolicies.get('task')?.running).toBe(false);
    snapshot.runs[1] = { ...snapshot.runs[1], sessionId: 'task' };
    snapshot.inflightPolicies = [{ runId: 'old', sessionId: 'other', silenced: false }];
    expect((await loadSessionScheduleIndex(maker)).get('task')?.running).toBe(true);
    schedules[0].targetSessionId = 'rebound';
    expect((await loadSessionScheduleIndex(maker)).has('task')).toBe(false);
  });
  it.each([false, true])('lets joined visible consumers take over a blurred initiator (visible=%s)', async (visible) => {
    vi.useFakeTimers();
    resetScheduleIndexThrottleForTesting();
    try {
      let ownerActive = true;
      let waitersActive = true;
      let rejectFirst!: (error: Error) => void;
      const list = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
        .mockResolvedValue([{ id: 'sched-1', name: 'run', status: 'active', targetSessionId: 'task' }]);
      const listRuns = vi.fn(async () => [{ id: 'run', sessionId: 'task', scheduleId: 'sched-1', status: 'failed', firedAt: 1 }]);
      const markRunRead = vi.fn(async () => ({}));
      const maker = { schedule: { list, listRuns, markRunRead } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
      const first = loadSharedSessionScheduleIndex('handoff', maker, () => ownerActive);
      const onIndex = vi.fn();
      const task = markSessionScheduleRunsRead(maker, 'task', 'handoff', () => waitersActive, { onIndex });
      const joined = loadSharedSessionScheduleIndex('handoff', maker, () => waitersActive);
      const outcomes = Promise.allSettled([first, task, joined]);
      ownerActive = false;
      waitersActive = visible;
      rejectFirst(new Error('[NOT_CONNECTED] offline'));
      await vi.runAllTimersAsync();
      const [ownerResult, taskResult, joinedResult] = await outcomes;
      expect(ownerResult).toMatchObject({ status: 'rejected', reason: new Error('Schedule index consumer inactive') });
      expect(taskResult.status).toBe(visible ? 'fulfilled' : 'rejected');
      expect(joinedResult.status).toBe(visible ? 'fulfilled' : 'rejected');
      if (taskResult.status === 'fulfilled') expect(taskResult.value).toEqual(['run']);
      expect(list).toHaveBeenCalledTimes(visible ? 2 : 1);
      expect(listRuns).toHaveBeenCalledTimes(visible ? 1 : 0);
      expect(markRunRead).toHaveBeenCalledTimes(visible ? 1 : 0);
      expect(onIndex).toHaveBeenCalledTimes(visible ? 1 : 0);
      if (visible) expect(onIndex.mock.calls[0][0].get('task').latestFailedRun).toMatchObject({ runId: 'run', firedAt: 1, scheduleId: 'sched-1', failureKind: 'execution' });
    } finally {
      resetScheduleIndexThrottleForTesting();
      vi.useRealTimers();
    }
  });
  it.each([false, true, 'structured', 'capability'])('shares complete schedule metadata and historical failures with legacy fallback=%s', async (legacy) => {
    resetScheduleIndexThrottleForTesting();
    const list = vi.fn(async () => [
      { id: 'sched-1', name: 'run', status: 'active', targetSessionId: 'current' },
      { id: 'zero', name: 'no runs', status: 'paused', targetSessionId: 'zero-task' },
    ]);
    const run = { runId: 'old-failure', scheduleId: 'sched-1', scheduleName: 'run', scheduleStatus: 'active',
      sessionId: 'current', status: 'failed', firedAt: 1, readAt: 2 };
    const listSidebarIndexRuns = vi.fn(async () => {
      if (legacy === 'structured') throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'maker:schedule:list-sidebar-index-runs' not allowed remotely");
      if (legacy === 'capability') throw Object.assign(new Error('Unsupported endpoint'), { code: 'UNSUPPORTED_CAPABILITY' });
      if (legacy) throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
      return { runs: [run, { ...run, runId: 'old-binding', sessionId: 'previous' }] };
    });
    const listRuns = vi.fn(async (id: string) => id === 'zero' ? [] : [{ ...run, id: run.runId }]);
    const maker = { schedule: { list, listRuns, listSidebarIndexRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    const [home, task] = await Promise.all([
      loadSharedSessionScheduleIndex('shared-lightweight', maker),
      loadSharedSessionScheduleIndex('shared-lightweight', maker),
    ]);
    expect(home).toBe(task);
    expect(home.get('current')?.latestFailedRun).toMatchObject({ runId: 'old-failure', firedAt: 1, scheduleId: 'sched-1', failureKind: 'execution' });
    expect(home.has('previous')).toBe(false);
    expect(home.get('zero-task')?.allSchedulesStopped).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(1);
    expect(listRuns).toHaveBeenCalledTimes(legacy ? 2 : 0);
    resetScheduleIndexThrottleForTesting();
  });

  it.each(['ACCESS_REVOKED', 'INVOKE_TIMEOUT'])('does not turn %s into a legacy scan', async (code) => {
    const error = Object.assign(new Error('Request failed'), { code });
    const listRuns = vi.fn();
    const maker = { schedule: {
      list: async () => [{ id: 'schedule', name: 'run', status: 'active' }],
      listSidebarIndexRuns: async () => { throw error; },
      listRuns,
    } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await expect(loadSessionScheduleIndex(maker)).rejects.toBe(error);
    expect(listRuns).not.toHaveBeenCalled();
  });

  it('stops retries after blur without negative-caching cancellation for the next screen', async () => {
    vi.useFakeTimers();
    resetScheduleIndexThrottleForTesting();
    try {
      let active = true;
      const list = vi.fn().mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline')).mockResolvedValue([]);
      const maker = { schedule: { list, listRuns: vi.fn() } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
      const first = loadSharedSessionScheduleIndex('blur-device', maker, () => active);
      const rejected = expect(first).rejects.toThrow('consumer inactive');
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledTimes(1);
      active = false;
      await vi.runAllTimersAsync();
      await rejected;
      expect(list).toHaveBeenCalledTimes(1);
      await expect(loadSharedSessionScheduleIndex('blur-device', maker)).resolves.toEqual(new Map());
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      resetScheduleIndexThrottleForTesting();
      vi.useRealTimers();
    }
  });

  it('loads schedule unread and running metadata without failing the whole index on one bad schedule', async () => {
    const listRuns = vi.fn(async (scheduleId: string) => {
      if (scheduleId === 'broken') throw new Error('remote schedule runs unavailable');
      return [
        {
          id: 'run-unread',
          scheduleId: 'sched-1',
          sessionId: 'session-1',
          status: 'success',
          firedAt: Date.parse('2026-01-01T00:01:00.000Z'),
        },
        {
          id: 'run-running',
          scheduleId: 'sched-1',
          sessionId: 'session-1',
          status: 'running',
          firedAt: Date.parse('2026-01-01T00:02:00.000Z'),
        },
      ];
    });

    const index = await loadSessionScheduleIndex(makerWithSchedules(listRuns));

    expect(listRuns).toHaveBeenCalledWith('sched-1', 50);
    expect(listRuns).toHaveBeenCalledWith('broken', 50);
    expect(index.get('session-1')).toMatchObject({
      allSchedulesStopped: false,
      running: true,
      scheduleId: 'sched-1',
      scheduleName: '巡检',
      unreadCount: 1,
      unreadRunIds: ['run-unread'],
    });
  });

  it('only stops a multi-schedule session when every known binding is paused or expired', async () => {
    const maker = {
      schedule: {
        list: async () => [
          {
            id: 'active-without-run',
            name: '仍在运行',
            status: 'active',
            targetSessionId: 'session-mixed',
          },
          {
            id: 'paused',
            name: '已暂停',
            status: 'paused',
            targetSessionId: 'session-mixed',
          },
          {
            id: 'expired',
            name: '已过期',
            status: 'expired',
            targetSessionId: 'session-stopped',
          },
          {
            id: 'paused-stopped',
            name: '也已暂停',
            status: 'paused',
            targetSessionId: 'session-stopped',
          },
        ],
        listRuns: async (scheduleId: string) => {
          if (scheduleId === 'paused') {
            return [{
              id: 'run-paused',
              scheduleId,
              sessionId: 'session-mixed',
              status: 'success',
              firedAt: 200,
            }];
          }
          if (scheduleId === 'expired') {
            return [{
              id: 'run-expired',
              scheduleId,
              sessionId: 'session-stopped',
              status: 'success',
              firedAt: 100,
            }];
          }
          if (scheduleId === 'paused-stopped') {
            return [{
              id: 'run-paused-stopped',
              scheduleId,
              sessionId: 'session-stopped',
              status: 'success',
              firedAt: 200,
            }];
          }
          return [];
        },
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;

    const index = await loadSessionScheduleIndex(maker);

    expect(index.get('session-mixed')).toMatchObject({
      scheduleStatus: 'paused',
      allSchedulesStopped: false,
    });
    expect(index.get('session-stopped')).toMatchObject({
      scheduleStatus: 'paused',
      allSchedulesStopped: true,
    });
  });

  it('indexes targetSessionId bindings before their first run', async () => {
    const maker = {
      schedule: {
        list: async () => [
          {
            id: 'paused-no-run',
            name: '等待恢复',
            status: 'paused',
            targetSessionId: 'session-paused-no-run',
          },
          {
            id: 'active-no-run',
            name: '等待首次执行',
            status: 'active',
            targetSessionId: 'session-active-no-run',
          },
        ],
        listRuns: async () => [],
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;

    const index = await loadSessionScheduleIndex(maker);

    expect(index.get('session-paused-no-run')).toMatchObject({
      scheduleId: 'paused-no-run',
      scheduleName: '等待恢复',
      scheduleStatus: 'paused',
      allSchedulesStopped: true,
      unreadRunIds: [],
      unreadCount: 0,
      running: false,
      latestRunAt: 0,
    });
    expect(index.get('session-active-no-run')).toMatchObject({
      scheduleId: 'active-no-run',
      scheduleStatus: 'active',
      allSchedulesStopped: false,
    });
  });

  it('ignores historical runs after a schedule is rebound to another session', async () => {
    const maker = {
      schedule: {
        list: async () => [
          {
            id: 'rebound-active',
            name: '已改绑任务',
            status: 'active',
            targetSessionId: 'session-new',
          },
          {
            id: 'paused-old',
            name: '旧会话暂停任务',
            status: 'paused',
            targetSessionId: 'session-old',
          },
        ],
        listRuns: async (scheduleId: string) => scheduleId === 'rebound-active'
          ? [{
              id: 'historical-run',
              scheduleId,
              sessionId: 'session-old',
              status: 'success',
              firedAt: 200,
            }]
          : [],
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;

    const index = await loadSessionScheduleIndex(maker);

    expect(index.get('session-old')).toMatchObject({
      scheduleId: 'paused-old',
      scheduleStatus: 'paused',
      allSchedulesStopped: true,
      unreadCount: 0,
    });
    expect(index.get('session-new')).toMatchObject({
      scheduleId: 'rebound-active',
      scheduleStatus: 'active',
      allSchedulesStopped: false,
      unreadCount: 0,
    });
  });

  it('clears running only for soft-offline device sessions', () => {
    const current = new Map<string, RemoteSessionScheduleInfo>([
      ['session-1', { scheduleId: 'sched-1', scheduleName: 'Daily', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: ['run-1'], unreadCount: 1, running: true, latestRunAt: 2 }],
      ['session-2', { scheduleId: 'sched-2', scheduleName: 'Weekly', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 3 }],
      ['other-device-session', { scheduleId: 'keep', scheduleName: 'Keep', scheduleStatus: 'paused', allSchedulesStopped: true, unreadRunIds: ['keep-run'], unreadCount: 1, running: true, latestRunAt: 4 }],
    ]);

    const next = invalidateRunningSessionScheduleEntries(current, ['session-1', 'session-2']);

    expect(next).not.toBe(current);
    expect(next.get('session-1')).toEqual({
      ...current.get('session-1'),
      running: false,
      runningBeforeOffline: true,
    });
    expect(next.get('session-2')).toBe(current.get('session-2'));
    expect(next.get('other-device-session')).toBe(current.get('other-device-session'));
  });

  it('keeps the existing map reference when no selected schedule is running', () => {
    const current = new Map<string, RemoteSessionScheduleInfo>([
      ['session-1', { scheduleId: 'sched-1', scheduleName: 'Daily', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 2 }],
      ['other-device-session', { scheduleId: 'keep', scheduleName: 'Keep', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: [], unreadCount: 0, running: true, latestRunAt: 1 }],
    ]);

    const next = invalidateRunningSessionScheduleEntries(current, ['session-1', 'missing']);

    expect(next).toBe(current);
  });

  it('replaces only entries for the refreshed device sessions', () => {
    const current = new Map([
      ['session-1', { scheduleId: 'old', scheduleName: 'Old', allSchedulesStopped: false, unreadRunIds: ['old-run'], unreadCount: 1, running: false, latestRunAt: 1 }],
      ['other-device-session', { scheduleId: 'keep', scheduleName: 'Keep', allSchedulesStopped: false, unreadRunIds: ['keep-run'], unreadCount: 1, running: false, latestRunAt: 1 }],
    ]);
    const next = new Map([
      ['session-1', { scheduleId: 'new', scheduleName: 'New', allSchedulesStopped: false, unreadRunIds: [], unreadCount: 0, running: true, latestRunAt: 2 }],
      ['outside-refreshed-window', { scheduleId: 'ignored', scheduleName: 'Ignored', allSchedulesStopped: false, unreadRunIds: ['ignored'], unreadCount: 1, running: false, latestRunAt: 2 }],
    ]);

    const merged = replaceSessionScheduleIndexEntries(current, ['session-1', 'session-2'], next);

    expect(merged.get('session-1')).toMatchObject({ running: true, scheduleId: 'new' });
    expect(merged.get('other-device-session')).toMatchObject({ scheduleId: 'keep' });
    expect(merged.has('outside-refreshed-window')).toBe(false);
  });

  it('keeps the existing map reference when a refresh is value-equivalent', () => {
    const current = new Map<string, RemoteSessionScheduleInfo>([
      ['session-1', { scheduleId: 'sched-1', scheduleName: 'Daily', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: ['run-1'], unreadCount: 1, running: true, latestRunAt: 2 }],
      ['other-device-session', { scheduleId: 'keep', scheduleName: 'Keep', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 1 }],
    ]);
    const next = new Map<string, RemoteSessionScheduleInfo>([
      ['session-1', { scheduleId: 'sched-1', scheduleName: 'Daily', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: ['run-1'], unreadCount: 1, running: true, latestRunAt: 2 }],
    ]);

    const merged = replaceSessionScheduleIndexEntries(current, ['session-1'], next);

    expect(merged).toBe(current);
  });

  it('updates the map when only schedule status changes', () => {
    const current = new Map<string, RemoteSessionScheduleInfo>([
      ['session-1', { scheduleId: 'sched-1', scheduleName: 'Daily', scheduleStatus: 'active', allSchedulesStopped: false, unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 2 }],
    ]);
    const next = new Map<string, RemoteSessionScheduleInfo>([
      ['session-1', { scheduleId: 'sched-1', scheduleName: 'Daily', scheduleStatus: 'paused', allSchedulesStopped: true, unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 2 }],
    ]);

    const merged = replaceSessionScheduleIndexEntries(current, ['session-1'], next);

    expect(merged).not.toBe(current);
    expect(merged.get('session-1')?.scheduleStatus).toBe('paused');
    expect(merged.get('session-1')?.allSchedulesStopped).toBe(true);
  });
});

describe('loadSessionScheduleIndexThrottled (单飞 + TTL 节流)', () => {
  it('shares an in-flight scan even when network delay exceeds the success TTL', async () => {
    resetScheduleIndexThrottleForTesting();
    let finish!: (index: Map<string, RemoteSessionScheduleInfo>) => void;
    const load = vi.fn(() => new Promise<Map<string, RemoteSessionScheduleInfo>>((resolve) => { finish = resolve; }));
    let at = 0;
    const options = { now: () => at };
    const first = loadSessionScheduleIndexThrottled('dev-1', load, options);
    at += SCHEDULE_INDEX_THROTTLE_TTL_MS * 2;
    const joined = loadSessionScheduleIndexThrottled('dev-1', load, options);
    expect(load).toHaveBeenCalledTimes(1);
    finish(new Map());
    await first;
    expect(await joined).toBe(await first);
    expect(loadSessionScheduleIndexThrottled('dev-1', load, options)).toBe(first);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]].flatMap(([rejected, recovered]) =>
    [false, true].map((early) => [rejected, recovered, early])))('coalesces invalidated scans after the old scan settles (rejected=%s, recovered=%s, joinedEarly=%s)', async (rejected, recovered, early) => {
    resetScheduleIndexThrottleForTesting();
    let finish!: (index: Map<string, RemoteSessionScheduleInfo>) => void;
    let fail!: (error: Error) => void;
    const fresh = new Map<string, RemoteSessionScheduleInfo>();
    const load = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }))
      .mockResolvedValue(fresh);
    const old = loadSessionScheduleIndexThrottled('dev-1', load).catch(() => undefined);
    const earlyWaiter = early ? loadSessionScheduleIndexThrottled('dev-1', load) : undefined;
    if (recovered) invalidateScheduleIndexesAfterLinkRecovery();
    else invalidateScheduleIndexForDevice('dev-1');
    const home = loadSessionScheduleIndexThrottled('dev-1', load);
    const task = loadSessionScheduleIndexThrottled('dev-1', load);
    expect(load).toHaveBeenCalledTimes(1);
    if (rejected) fail(new Error('old request failed')); else finish(new Map());
    await old;
    expect(await home).toBe(fresh);
    expect(await task).toBe(fresh);
    if (earlyWaiter) expect(await earlyWaiter).toBe(fresh);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('TTL 内的重复触发复用同一结果,不重复加载', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn(async () => new Map<string, RemoteSessionScheduleInfo>());
    let clock = 1000;
    const now = () => clock;
    const first = loadSessionScheduleIndexThrottled('dev-1', load, { now });
    clock += 5_000;
    const second = loadSessionScheduleIndexThrottled('dev-1', load, { now });
    expect(await second).toBe(await first);
    expect(load).toHaveBeenCalledTimes(1);
    await first;
  });

  it('TTL 过期后重新加载;不同 key 互不影响', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn(async () => new Map<string, RemoteSessionScheduleInfo>());
    let clock = 1000;
    const now = () => clock;
    await loadSessionScheduleIndexThrottled('dev-1', load, { now });
    clock += SCHEDULE_INDEX_THROTTLE_TTL_MS + 1;
    await loadSessionScheduleIndexThrottled('dev-1', load, { now });
    expect(load).toHaveBeenCalledTimes(2);
    await loadSessionScheduleIndexThrottled('dev-2', load, { now });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('force 绕过 TTL 立即重拉', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn(async () => new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;
    await loadSessionScheduleIndexThrottled('dev-1', load, { now });
    await loadSessionScheduleIndexThrottled('dev-1', load, { now, force: true });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('offline invalidation evicts success cache and increments generation', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn()
      .mockResolvedValueOnce(new Map([['s1', { running: true } as RemoteSessionScheduleInfo]]))
      .mockResolvedValueOnce(new Map([['s1', { running: false } as RemoteSessionScheduleInfo]]));
    const now = () => 1000;
    await loadSessionScheduleIndexThrottled('dev-1', load, { now });
    const before = getScheduleIndexInvalidationVersion('dev-1');
    invalidateScheduleIndexForDevice('dev-1');
    expect(getScheduleIndexInvalidationVersion('dev-1')).toBe(before + 1);
    const next = await loadSessionScheduleIndexThrottled('dev-1', load, { now });
    expect(next.get('s1')?.running).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('stale in-flight completion cannot repopulate after offline invalidation', async () => {
    resetScheduleIndexThrottleForTesting();
    let resolveLoad!: (value: Map<string, RemoteSessionScheduleInfo>) => void;
    const load = vi.fn(() => new Promise<Map<string, RemoteSessionScheduleInfo>>((resolve) => {
      resolveLoad = resolve;
    }));
    const first = loadSessionScheduleIndexThrottled('dev-1', load);
    invalidateScheduleIndexForDevice('dev-1');
    resolveLoad(new Map([['s1', { running: true } as RemoteSessionScheduleInfo]]));
    await first;
    expect(getScheduleIndexInvalidationVersion('dev-1')).toBe(1);
  });

  it('失败负缓存:reject 后 TTL 内复用同一次失败不重放批次,过期后正常重试', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    let at = 1000;
    const now = () => at;
    await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now })).rejects.toThrow('boom');
    await Promise.resolve();
    at += SCHEDULE_INDEX_FAILURE_TTL_MS - 1;
    await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now })).rejects.toThrow('boom');
    expect(load).toHaveBeenCalledTimes(1);
    at += 1;
    await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now })).resolves.toBeInstanceOf(Map);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('失败负缓存:force(用户显式动作)穿透负缓存立即重拉', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;
    await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now })).rejects.toThrow('boom');
    await Promise.resolve();
    await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now, force: true })).resolves.toBeInstanceOf(Map);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each(['NOT_CONNECTED', 'BACKPRESSURE'])(
    '瞬态失败(%s)的负缓存在重连失效钩子后立即重拉(review P1)',
    async (code) => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('not connected'), { code }))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;
    await expect(loadSessionScheduleIndexThrottled('dev-n', load, { now })).rejects.toMatchObject({
      code,
    });
    await Promise.resolve();
    await expect(loadSessionScheduleIndexThrottled('dev-n', load, { now })).rejects.toMatchObject({
      code,
    });
    expect(load).toHaveBeenCalledTimes(1);
    invalidateScheduleIndexesAfterLinkRecovery();
    await expect(loadSessionScheduleIndexThrottled('dev-n', load, { now })).resolves.toBeInstanceOf(Map);
    expect(load).toHaveBeenCalledTimes(2);
    },
  );

  it('逐 peer 恢复只清目标设备的瞬态负缓存', async () => {
    resetScheduleIndexThrottleForTesting();
    const loadA = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('not connected'), { code: 'NOT_CONNECTED' }))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const loadB = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('not connected'), { code: 'NOT_CONNECTED' }))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;

    await expect(loadSessionScheduleIndexThrottled('dev-a', loadA, { now })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
    await expect(loadSessionScheduleIndexThrottled('dev-b', loadB, { now })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
    await Promise.resolve();

    invalidateScheduleIndexesAfterLinkRecovery('dev-b');
    await expect(loadSessionScheduleIndexThrottled('dev-a', loadA, { now })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
    await expect(loadSessionScheduleIndexThrottled('dev-b', loadB, { now })).resolves.toBeInstanceOf(Map);
    expect(loadA).toHaveBeenCalledTimes(1);
    expect(loadB).toHaveBeenCalledTimes(2);
  });

  it('DEVICE_OFFLINE 负缓存:仅该设备 presence 恢复时失效,全局重连钩子不碰(review P1)', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('device offline'), { code: 'DEVICE_OFFLINE' }))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;
    await expect(loadSessionScheduleIndexThrottled('dev-o', load, { now })).rejects.toMatchObject({
      code: 'DEVICE_OFFLINE',
    });
    await Promise.resolve();
    invalidateScheduleIndexesAfterLinkRecovery();
    await expect(loadSessionScheduleIndexThrottled('dev-o', load, { now })).rejects.toMatchObject({
      code: 'DEVICE_OFFLINE',
    });
    expect(load).toHaveBeenCalledTimes(1);
    invalidateOfflineScheduleIndexFailureFor('dev-other');
    await expect(loadSessionScheduleIndexThrottled('dev-o', load, { now })).rejects.toMatchObject({
      code: 'DEVICE_OFFLINE',
    });
    expect(load).toHaveBeenCalledTimes(1);
    invalidateOfflineScheduleIndexFailureFor('dev-o');
    await expect(loadSessionScheduleIndexThrottled('dev-o', load, { now })).resolves.toBeInstanceOf(Map);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('DEVICE_OFFLINE 的 message-only 形态同样按离线分类(review:不只认 code)', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('[DEVICE_OFFLINE] target host not online'))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;
    await expect(loadSessionScheduleIndexThrottled('dev-m', load, { now })).rejects.toThrow('DEVICE_OFFLINE');
    await Promise.resolve();
    invalidateOfflineScheduleIndexFailureFor('dev-m');
    await expect(loadSessionScheduleIndexThrottled('dev-m', load, { now })).resolves.toBeInstanceOf(Map);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('末项竞态的 INVOKE_TIMEOUT 失败:熔断 open 时同样按未响应记负缓存,恢复即旁路', async () => {
    resetScheduleIndexThrottleForTesting();
    const load = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('invoke timed out'), { code: 'INVOKE_TIMEOUT' }))
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;
    unresponsiveDevicesStore.markUnresponsive('dev-t');
    try {
      await expect(loadSessionScheduleIndexThrottled('dev-t', load, { now })).rejects.toMatchObject({
        code: 'INVOKE_TIMEOUT',
      });
      await Promise.resolve();
      unresponsiveDevicesStore.clearUnresponsive('dev-t');
      await expect(loadSessionScheduleIndexThrottled('dev-t', load, { now })).resolves.toBeInstanceOf(Map);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      unresponsiveDevicesStore.clearUnresponsive('dev-t');
    }
  });

  it('DEVICE_UNRESPONSIVE 负缓存:熔断仍 open 时复用,恢复后立即旁路重拉(review P1)', async () => {
    resetScheduleIndexThrottleForTesting();
    const unresponsiveError = Object.assign(
      new Error('target device dev-1 is unresponsive (circuit open)'),
      { code: 'DEVICE_UNRESPONSIVE' },
    );
    const load = vi.fn()
      .mockRejectedValueOnce(unresponsiveError)
      .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
    const now = () => 1000;
    unresponsiveDevicesStore.markUnresponsive('dev-1');
    try {
      await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now })).rejects.toMatchObject({
        code: 'DEVICE_UNRESPONSIVE',
      });
      await Promise.resolve();
      invalidateScheduleIndexesAfterLinkRecovery();
      await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now })).rejects.toMatchObject({
        code: 'DEVICE_UNRESPONSIVE',
      });
      expect(load).toHaveBeenCalledTimes(1);
      unresponsiveDevicesStore.clearUnresponsive('dev-1');
      await expect(loadSessionScheduleIndexThrottled('dev-1', load, { now })).resolves.toBeInstanceOf(Map);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      unresponsiveDevicesStore.clearUnresponsive('dev-1');
    }
  });

  it('DEVICE_UNRESPONSIVE:批循环命中立即止损并上抛,不产出部分索引', async () => {
    const listRuns = vi.fn(async () => {
      throw Object.assign(
        new Error('target device dev-1 is unresponsive (circuit open)'),
        { code: 'DEVICE_UNRESPONSIVE' },
      );
    });
    const maker = {
      schedule: {
        list: async () => [
          { id: 'sched-1', name: 'a', status: 'active', targetSessionId: 'session-a' },
          { id: 'sched-2', name: 'b', status: 'active' },
          { id: 'sched-3', name: 'c', status: 'active' },
        ],
        listRuns,
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await expect(loadSessionScheduleIndex(maker)).rejects.toMatchObject({
      code: 'DEVICE_UNRESPONSIVE',
    });
    expect(listRuns).toHaveBeenCalledTimes(1);
  });

  it('末项竞态:最后一个 listRuns 的超时恰好开熔断时同样上抛,不产出部分索引(review P1)', async () => {
    let calls = 0;
    const maker = {
      schedule: {
        list: async () => [
          { id: 'sched-1', name: 'a', status: 'active', targetSessionId: 'session-a' },
          { id: 'sched-2', name: 'b', status: 'active', targetSessionId: 'session-b' },
        ],
        listRuns: vi.fn(async () => {
          calls += 1;
          if (calls === 1) return [];
          throw Object.assign(new Error('invoke timed out'), { code: 'INVOKE_TIMEOUT' });
        }),
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await expect(
      loadSessionScheduleIndex(maker, { isDeviceUnresponsive: () => calls >= 2 }),
    ).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  });

  it('listRuns 串行执行(同一时刻最多一个在途,不挤占 device-link 管道)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const maker = {
      schedule: {
        list: async () => [
          { id: 'sched-1', name: 'a', status: 'active' },
          { id: 'sched-2', name: 'b', status: 'active' },
          { id: 'sched-3', name: 'c', status: 'active' },
        ],
        listRuns: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Promise.resolve();
          inFlight -= 1;
          return [];
        },
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await loadSessionScheduleIndex(maker);
    expect(maxInFlight).toBe(1);
  });
});

it('a drawer status read never replaces the full home binding cache', async () => {
  resetScheduleIndexThrottleForTesting();
  const full = new Map<string, RemoteSessionScheduleInfo>([['bound-no-run', {
    scheduleId: 'a', scheduleName: 'a', unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 0,
  }]]);
  await loadSessionScheduleIndexThrottled('device', async () => full);
  const invoke = vi.fn().mockResolvedValue({ runs: [] });
  expect((await loadLightweightSessionScheduleIndex('device', invoke)).size).toBe(0);
  const reload = vi.fn(async () => new Map<string, RemoteSessionScheduleInfo>());
  expect(await loadSessionScheduleIndexThrottled('device', reload)).toBe(full);
  expect(reload).not.toHaveBeenCalled();
});

it('publishes a follow-up binding change even when the latest run metadata is unchanged', () => {
  const info: RemoteSessionScheduleInfo = { scheduleId: 'paused', scheduleName: 'Paused', scheduleStatus: 'paused',
    running: false, latestRunAt: 1, unreadCount: 0, unreadRunIds: [], hasActiveFollowUp: true };
  const current = new Map([['task', info]]);
  const next = new Map([['task', { ...info, hasActiveFollowUp: false }]]);
  const updated = replaceSessionScheduleIndexEntries(current, ['task'], next);
  expect(updated).not.toBe(current);
  expect(updated.get('task')?.hasActiveFollowUp).toBe(false);
});

it('restores saved entries without replacing loaded ones and forgets the remembered run on refresh', () => {
  const saved: RemoteSessionScheduleInfo = { scheduleId: 'watch', scheduleName: 'Saved', running: false,
    runningBeforeOffline: true, latestRunAt: 1, unreadCount: 0, unreadRunIds: [], hasActiveFollowUp: true };
  const loaded = { ...saved, scheduleName: 'Loaded', runningBeforeOffline: undefined };
  const current = new Map([['loaded', loaded]]);

  const restored = restoreSessionScheduleIndexEntries(current, { loaded: saved, missing: saved });
  expect([...restored]).toEqual([['loaded', loaded], ['missing', saved]]);
  expect(restoreSessionScheduleIndexEntries(restored, { missing: saved })).toBe(restored);

  const { runningBeforeOffline: _ended, ...refreshed } = saved;
  const updated = replaceSessionScheduleIndexEntries(restored, ['missing'], new Map([['missing', refreshed]]));
  expect(updated.get('missing')).toEqual(refreshed);
});

it('detects latestFailedRun.scheduleStatus changes when updating session schedule entries', () => {
  const info: RemoteSessionScheduleInfo = {
    scheduleId: 'other', scheduleName: 'Other', scheduleStatus: 'active',
    running: false, latestRunAt: 20, unreadCount: 0, unreadRunIds: [],
    latestFailedRun: { runId: 'r1', firedAt: 10, finishedAt: 11, scheduleId: 'one-shot', scheduleStatus: 'active' },
  };
  const current = new Map([['task', info]]);
  const next = new Map([['task', { ...info, latestFailedRun: { ...info.latestFailedRun!, scheduleStatus: 'expired' as const } }]]);
  const updated = replaceSessionScheduleIndexEntries(current, ['task'], next);
  expect(updated).not.toBe(current);
  expect(updated.get('task')?.latestFailedRun?.scheduleStatus).toBe('expired');
});

it('requests summaryOnly schedules and compact sidebar index runs when building the schedule index', async () => {
  resetScheduleIndexThrottleForTesting();
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:schedule:list') return [{ id: 's1', name: 'Heartbeat', status: 'active', targetSessionId: 'task-1' }];
    if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
    throw new Error(channel);
  });
  await loadDeviceSessionScheduleIndex('dev-summary', invoke as unknown as RemoteInvoke);
  expect(invoke).toHaveBeenCalledWith('dev-summary', 'maker:schedule:list', [null, { summaryOnly: true }]);
  expect(invoke).toHaveBeenCalledWith('dev-summary', 'maker:schedule:list-sidebar-index-runs', [{ compact: true }]);

  const lightInvoke = vi.fn(async () => ({ runs: [] }));
  await loadLightweightSessionScheduleIndex('dev-light', lightInvoke as unknown as RemoteInvoke);
  expect(lightInvoke).toHaveBeenCalledWith('dev-light', 'maker:schedule:list-sidebar-index-runs', [{ compact: true }]);
});

it('coalesces rapid event-invalidated schedule index refreshes over the 15s window while keeping force immediate', async () => {
  vi.useFakeTimers();
  try {
    resetScheduleIndexThrottleForTesting();
    expect(SCHEDULE_INDEX_EVENT_COALESCE_MS).toBe(15_000);
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [{ id: 's1', name: 'Heartbeat', status: 'active', targetSessionId: 'task-1' }];
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      throw new Error(channel);
    });
    await loadDeviceSessionScheduleIndex('dev-burst', invoke as unknown as RemoteInvoke);
    expect(invoke).toHaveBeenCalledTimes(2);
    noteScheduleEventInIndexCache('dev-burst', { invalidate: true, sessionId: 'task-1', scheduleListChanged: false });
    const p1 = loadDeviceSessionScheduleIndex('dev-burst', invoke as unknown as RemoteInvoke);
    await vi.advanceTimersByTimeAsync(5_000);
    noteScheduleEventInIndexCache('dev-burst', { invalidate: true, sessionId: 'task-1', scheduleListChanged: false });
    const p2 = loadDeviceSessionScheduleIndex('dev-burst', invoke as unknown as RemoteInvoke);
    await vi.advanceTimersByTimeAsync(5_000);
    noteScheduleEventInIndexCache('dev-burst', { invalidate: true, sessionId: 'task-1', scheduleListChanged: false });
    const p3 = loadDeviceSessionScheduleIndex('dev-burst', invoke as unknown as RemoteInvoke);
    expect(invoke).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS - 10_000);
    await Promise.all([p1, p2, p3]);
    expect(invoke.mock.calls.map(call => call[1])).toEqual([
      'maker:schedule:list', 'maker:schedule:list-sidebar-index-runs', 'maker:schedule:list-sidebar-index-runs',
    ]);

    const forcedLoad = vi.fn(async () => new Map<string, RemoteSessionScheduleInfo>());
    await loadSessionScheduleIndexThrottled('dev-burst', forcedLoad, { force: true });
    expect(forcedLoad).toHaveBeenCalledTimes(1);
  } finally {
    resetScheduleIndexThrottleForTesting();
    vi.useRealTimers();
  }
});

describe('reusing the schedule list while only runs change', () => {
  const device = 'dev-definitions';
  const setup = () => {
    let schedules = [{ id: 's1', name: 'Follow PR', status: 'active', targetSessionId: 'task-1', nextFireAt: 1_000 }];
    let runs: Record<string, unknown>[] = [];
    const get = vi.fn(async (id: unknown): Promise<unknown> => {
      const schedule = schedules.find(item => item.id === id);
      return schedule ? { ...schedule, prompt: 'Review the pull request', preRunHook: { command: 'check' } } : null;
    });
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[] = []) => (
      channel === 'maker:schedule:list' ? schedules
        : channel === 'maker:schedule:get' ? get(args[0]) : { runs }
    ));
    return {
      get,
      reads: () => ({
        lists: invoke.mock.calls.filter(call => call[1] === 'maker:schedule:list').length,
        single: invoke.mock.calls.filter(call => call[1] === 'maker:schedule:get').map(call => call[2]?.[0]),
      }),
      load: () => loadDeviceSessionScheduleIndex(device, invoke as unknown as RemoteInvoke),
      count: (channel: string) => invoke.mock.calls.filter(call => call[1] === channel).length,
      setSchedules: (next: typeof schedules) => { schedules = next; },
      setRuns: (next: typeof runs) => { runs = next; },
    };
  };
  const event = async (payload: Record<string, unknown>) => {
    remoteScheduleEventStore.apply(device, payload);
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    resetScheduleIndexThrottleForTesting();
    remoteScheduleEventStore.clearDevice(device);
  });
  afterEach(() => {
    resetScheduleIndexThrottleForTesting();
    remoteScheduleEventStore.clearDevice(device);
    vi.useRealTimers();
  });

  it('reads only run status for fired, completed and skipped runs and keeps the shown state fresh', async () => {
    const host = setup();
    await host.load();
    await event({ type: 'fired', scheduleId: 's1', runId: 'r1' });
    host.setRuns([{
      runId: 'r1', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'active',
      sessionId: 'task-1', status: 'running', firedAt: 900, nextFireAt: 2_000,
    }]);
    expect((await host.load()).get('task-1')).toMatchObject({ running: true, nextFireAt: 2_000 });
    await event({ type: 'completed', scheduleId: 's1', runId: 'r1', sessionId: 'task-1' });
    host.setRuns([{
      runId: 'r1', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'expired',
      sessionId: 'task-1', status: 'success', firedAt: 900,
    }]);
    const finished = (await host.load()).get('task-1');
    expect(finished).toMatchObject({ running: false, scheduleStatus: 'expired', allSchedulesStopped: true });
    expect(finished).not.toHaveProperty('nextFireAt');
    expect(host.count('maker:schedule:list')).toBe(1);
    expect(host.count('maker:schedule:list-sidebar-index-runs')).toBe(3);
  });

  it('keeps the list and the session list when a script-only run without a session completes', async () => {
    const host = setup();
    await host.load();
    const { sessionListVersion } = remoteScheduleEventStore.getSnapshot(device);
    await event({ type: 'fired', scheduleId: 's1', runId: 'r1' });
    await event({ type: 'completed', scheduleId: 's1', runId: 'r1', sessionId: '' });
    await host.load();
    expect(host.reads()).toEqual({ lists: 1, single: [] });
    expect(remoteScheduleEventStore.getSnapshot(device).sessionListVersion).toBe(sessionListVersion);
  });

  it('uses the time carried by a skipped run when no run row describes the schedule', async () => {
    const host = setup();
    await host.load();
    await event({ type: 'fired', scheduleId: 's1', runId: 'r1' });
    await event({ type: 'skipped', scheduleId: 's1', runId: 'r1', sessionId: '', nextFireAt: 5_000 });
    await event({ type: 'changed', scheduleId: 's1', skippedRunId: 'r1' });
    expect((await host.load()).get('task-1')?.nextFireAt).toBe(5_000);
    expect(host.count('maker:schedule:list')).toBe(1);
  });

  it('reads only the changed schedule when the skipped run itself never arrived', async () => {
    const host = setup();
    await host.load();
    host.setSchedules([{ id: 's1', name: 'Follow PR', status: 'active', targetSessionId: 'task-1', nextFireAt: 7_000 }]);
    await event({ type: 'changed', scheduleId: 's1', skippedRunId: 'lost' });
    expect((await host.load()).get('task-1')?.nextFireAt).toBe(7_000);
    expect(host.reads()).toEqual({ lists: 1, single: ['s1'] });
  });

  it('reads only the schedules that were edited, deleted or created', async () => {
    const host = setup();
    const schedule = (id: string, name: string, targetSessionId: string) => (
      { id, name, status: 'active', targetSessionId, nextFireAt: 1_000 }
    );
    host.setSchedules([schedule('s1', 'Kept', 'task-1'), schedule('s2', 'Old name', 'task-2'), schedule('s3', 'Deleted', 'task-3')]);
    await host.load();
    host.setSchedules([schedule('s1', 'Kept', 'task-1'), schedule('s2', 'New name', 'task-9'), schedule('s4', 'Created', 'task-4')]);
    for (const scheduleId of ['s2', 's3', 's4', 's2']) remoteScheduleEventStore.apply(device, { type: 'changed', scheduleId });
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    const names = (index: Awaited<ReturnType<typeof host.load>>) => (
      Object.fromEntries([...index].map(([sessionId, info]) => [sessionId, info.scheduleName]))
    );
    const expected = { 'task-1': 'Kept', 'task-9': 'New name', 'task-4': 'Created' };
    expect(names(await host.load())).toEqual(expected);
    await event({ type: 'fired', scheduleId: 's1', runId: 'r1' });
    expect(names(await host.load())).toEqual(expected);
    expect(host.reads()).toEqual({ lists: 1, single: ['s2', 's3', 's4'] });
  });

  it('reads a schedule again when it changes while it is being read', async () => {
    const host = setup();
    await host.load();
    let finish: (value: unknown) => void = () => undefined;
    host.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await event({ type: 'changed', scheduleId: 's1' });
    const loading = host.load();
    await vi.advanceTimersByTimeAsync(0);
    host.setSchedules([{ id: 's1', name: 'Newest', status: 'active', targetSessionId: 'task-2', nextFireAt: 1_000 }]);
    remoteScheduleEventStore.apply(device, { type: 'changed', scheduleId: 's1' });
    finish({ id: 's1', name: 'Older', status: 'active', targetSessionId: 'task-1' });
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    await loading;
    expect((await host.load()).get('task-2')?.scheduleName).toBe('Newest');
    expect(host.reads()).toEqual({ lists: 1, single: ['s1', 's1'] });
  });

  it('keeps a skipped run time that arrives while the schedule is being read', async () => {
    const host = setup();
    await host.load();
    let finish: (value: unknown) => void = () => undefined;
    host.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await event({ type: 'changed', scheduleId: 's1' });
    const loading = host.load();
    await vi.advanceTimersByTimeAsync(0);
    host.setSchedules([{ id: 's1', name: 'Follow PR', status: 'active', targetSessionId: 'task-1', nextFireAt: 9_000 }]);
    remoteScheduleEventStore.apply(device, { type: 'skipped', scheduleId: 's1', runId: 'r1', sessionId: '', nextFireAt: 9_000 });
    remoteScheduleEventStore.apply(device, { type: 'changed', scheduleId: 's1', skippedRunId: 'r1' });
    finish({ id: 's1', name: 'Follow PR', status: 'active', targetSessionId: 'task-1', nextFireAt: 1_000 });
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    await loading;
    expect((await host.load()).get('task-1')?.nextFireAt).toBe(9_000);
    expect(host.reads().lists).toBe(1);
  });

  it.each([
    ['the computer does not offer the single read', new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'CHANNEL_NOT_ALLOWED')],
    ['the single read keeps timing out', new DeviceLinkError('INVOKE_TIMEOUT', 'INVOKE_TIMEOUT')],
    ['the reply is not that schedule', { id: 'other', name: 'Other', status: 'active' }],
  ])('downloads the whole list once when %s', async (_name, reply) => {
    const host = setup();
    await host.load();
    host.get.mockImplementation(async () => { if (reply instanceof Error) throw reply; return reply; });
    await event({ type: 'changed', scheduleId: 's1' });
    host.setSchedules([{ id: 's1', name: 'Renamed', status: 'active', targetSessionId: 'task-2', nextFireAt: 1_000 }]);
    const loading = host.load();
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    expect((await loading).get('task-2')?.scheduleName).toBe('Renamed');
    expect(host.reads()).toEqual({ lists: 2, single: ['s1'] });
  });

  it.each([
    [SCHEDULE_DEFINITIONS_MAX_REREADS, { lists: 1, singles: SCHEDULE_DEFINITIONS_MAX_REREADS }],
    [SCHEDULE_DEFINITIONS_MAX_REREADS + 1, { lists: 2, singles: 0 }],
  ])('chooses the smaller download when %i schedules change together', async (changes, expected) => {
    const host = setup();
    const schedules = Array.from({ length: changes }, (_, i) => (
      { id: `s${i}`, name: 'Old', status: 'active', targetSessionId: `task-${i}`, nextFireAt: 1_000 }
    ));
    host.setSchedules(schedules);
    await host.load();
    host.setSchedules(schedules.map(schedule => ({ ...schedule, name: 'New' })));
    for (const { id } of schedules) remoteScheduleEventStore.apply(device, { type: 'changed', scheduleId: id });
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    const index = await host.load();
    expect([...index.values()].every(info => info.scheduleName === 'New')).toBe(true);
    expect({ lists: host.reads().lists, singles: host.reads().single.length }).toEqual(expected);
  });

  it.each([
    ['an unrecognised event', () => remoteScheduleEventStore.apply(device, { type: 'later-version' })],
    ['a restarted scheduler', () => remoteScheduleEventStore.apply(device, { type: 'ready' })],
    ['a recovered link', () => invalidateScheduleIndexesAfterLinkRecovery(device)],
    ['an expired copy', () => vi.advanceTimersByTime(SCHEDULE_DEFINITIONS_MAX_AGE_MS)],
  ])('downloads the list again after %s', async (_name, change) => {
    const host = setup();
    await host.load();
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    host.setSchedules([{ id: 's1', name: 'Renamed', status: 'paused', targetSessionId: 'task-2', nextFireAt: 0 }]);
    change();
    const index = await host.load();
    expect(index.has('task-1')).toBe(false);
    expect(index.get('task-2')).toMatchObject({ scheduleName: 'Renamed', scheduleStatus: 'paused' });
    expect(host.reads()).toEqual({ lists: 2, single: [] });
  });

  it.each([
    ['the computer was offline', new DeviceLinkError('DEVICE_OFFLINE', 'device offline'), () => invalidateOfflineScheduleIndexFailureFor(device)],
    ['the index load failed', new Error('boom'), () => invalidateScheduleIndexesAfterLinkRecovery(device)],
  ])('downloads the list again after reconnecting when %s', async (_name, error, recover) => {
    const host = setup();
    await host.load();
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    await expect(loadSessionScheduleIndexThrottled(device, async () => { throw error; }, { force: true })).rejects.toBe(error);
    await Promise.resolve();
    host.setSchedules([{ id: 's1', name: 'Renamed', status: 'paused', targetSessionId: 'task-2', nextFireAt: 0 }]);
    recover();
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_FAILURE_TTL_MS);
    const index = await host.load();
    expect(index.get('task-2')).toMatchObject({ scheduleName: 'Renamed', scheduleStatus: 'paused' });
    expect(host.reads().lists).toBe(2);
  });

  it('corrects a schedule that changed while the list was downloading', async () => {
    const list = vi.fn();
    let finish: (value: unknown) => void = () => undefined;
    list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const invoke = async (_device: string, channel: string) => (
      channel === 'maker:schedule:list' ? list()
        : channel === 'maker:schedule:get' ? { id: 's1', name: 'New', status: 'active', targetSessionId: 'task-2' } : { runs: [] }
    );
    const load = () => loadDeviceSessionScheduleIndex(device, invoke as unknown as RemoteInvoke);
    const first = load();
    await vi.advanceTimersByTimeAsync(0);
    remoteScheduleEventStore.apply(device, { type: 'changed', scheduleId: 's1' });
    finish([{ id: 's1', name: 'Old', status: 'active', targetSessionId: 'task-1' }]);
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    await first;
    expect([...(await load()).keys()]).toEqual(['task-2']);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('keeps the next run time when an archived run row also describes the schedule', async () => {
    resetScheduleIndexThrottleForTesting();
    const device = 'archived-row-overlay';
    let runs: unknown[] = [];
    const listSidebarIndexRuns = vi.fn(async () => ({ runs }));
    const maker = {
      schedule: {
        list: async () => [{ id: 's1', name: 'Follow PR', status: 'active', nextFireAt: 5_000 }],
        listSidebarIndexRuns,
        get: async (id: string) => ({ id, name: 'Follow PR', status: 'active', nextFireAt: 5_000 }),
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await loadSessionScheduleIndex(maker, { definitionsDeviceId: device });
    runs = [
      {
        runId: 'r-old', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'active',
        sessionId: 'old-archive', status: 'success', firedAt: 100, readAt: 100,
      },
      {
        runId: 'r-new', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'active',
        sessionId: 'task-1', status: 'success', firedAt: 200, nextFireAt: 5_000,
      },
    ];
    const index = await loadSessionScheduleIndex(maker, { definitionsDeviceId: device });
    expect(index.get('task-1')?.nextFireAt).toBe(5_000);
    expect(index.get('old-archive')?.nextFireAt).toBe(5_000);
  });

  it('freshens the next run time from a later run row after an archived row', async () => {
    resetScheduleIndexThrottleForTesting();
    const device = 'archived-row-then-active';
    let runs: unknown[] = [];
    const list = vi.fn(async () => [
      { id: 's1', name: 'Follow PR', status: 'active', targetSessionId: 'task-1', nextFireAt: 1_000 },
    ]);
    const maker = {
      schedule: {
        list,
        listSidebarIndexRuns: async () => ({ runs }),
        get: async (id: string) => ({
          id, name: 'Follow PR', status: 'active', targetSessionId: 'task-1', nextFireAt: 5_000,
        }),
      },
    } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    const first = await loadSessionScheduleIndex(maker, { definitionsDeviceId: device });
    expect(first.get('task-1')?.nextFireAt).toBe(1_000);
    runs = [
      {
        runId: 'r-old', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'active',
        sessionId: 'old-archive', status: 'success', firedAt: 100, readAt: 100,
      },
      {
        runId: 'r-new', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'active',
        sessionId: 'task-1', status: 'success', firedAt: 200, nextFireAt: 5_000,
      },
    ];
    const index = await loadSessionScheduleIndex(maker, { definitionsDeviceId: device });
    expect(list).toHaveBeenCalledTimes(1);
    expect(index.get('task-1')?.nextFireAt).toBe(5_000);
    expect(index.get('task-1')?.autoRuns).toEqual([{ scheduleId: 's1', nextFireAt: 5_000 }]);
  });

  it('freshens the next run time after a completed run when an archived row also describes the schedule', async () => {
    const host = setup();
    await host.load();
    await event({ type: 'completed', scheduleId: 's1', runId: 'r1', sessionId: 'task-1' });
    host.setRuns([
      {
        runId: 'r-old', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'active',
        sessionId: 'old-archive', status: 'success', firedAt: 100, readAt: 100,
      },
      {
        runId: 'r1', scheduleId: 's1', scheduleName: 'Follow PR', scheduleStatus: 'active',
        sessionId: 'task-1', status: 'success', firedAt: 900, nextFireAt: 5_000,
      },
    ]);
    const index = await host.load();
    expect(index.get('task-1')?.nextFireAt).toBe(5_000);
    expect(index.get('task-1')?.autoRuns).toEqual([{ scheduleId: 's1', nextFireAt: 5_000 }]);
    expect(host.count('maker:schedule:list')).toBe(1);
  });
});

it('throttles repeated link-recovery invalidations within the cooldown while preserving real reconnects and transient-failure recovery', async () => {
  resetScheduleIndexThrottleForTesting();
  expect(SCHEDULE_INDEX_RECOVERY_COOLDOWN_MS).toBe(15_000);
  let clock = 1_000;
  const now = () => clock;
  const load = vi.fn()
    .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>([['s1', {
      scheduleId: 'a', scheduleName: 'A', unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 1,
    }]]))
    .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>([['s1', {
      scheduleId: 'a', scheduleName: 'A', unreadRunIds: ['r1'], unreadCount: 1, running: false, latestRunAt: 2,
    }]]))
    .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>([['s1', {
      scheduleId: 'a', scheduleName: 'A', unreadRunIds: ['r2'], unreadCount: 1, running: false, latestRunAt: 3,
    }]]));

  await loadSessionScheduleIndexThrottled('dev-flap', load, { now });
  expect(load).toHaveBeenCalledTimes(1);

  invalidateScheduleIndexesAfterLinkRecovery('dev-flap', now);
  const afterFirstRecovery = await loadSessionScheduleIndexThrottled('dev-flap', load, { now });
  expect(load).toHaveBeenCalledTimes(2);
  expect(afterFirstRecovery.get('s1')?.unreadRunIds).toEqual(['r1']);

  clock += 4_000;
  invalidateScheduleIndexesAfterLinkRecovery('dev-flap', now);
  invalidateScheduleIndexesAfterLinkRecovery(undefined, now);
  const duringChurn = await loadSessionScheduleIndexThrottled('dev-flap', load, { now });
  expect(duringChurn).toBe(afterFirstRecovery);
  expect(load).toHaveBeenCalledTimes(2);

  clock += SCHEDULE_INDEX_RECOVERY_COOLDOWN_MS - 4_000;
  invalidateScheduleIndexesAfterLinkRecovery('dev-flap', now);
  const afterCooldown = await loadSessionScheduleIndexThrottled('dev-flap', load, { now });
  expect(load).toHaveBeenCalledTimes(3);
  expect(afterCooldown.get('s1')?.unreadRunIds).toEqual(['r2']);

  const transientLoad = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NOT_CONNECTED' }))
    .mockResolvedValueOnce(new Map<string, RemoteSessionScheduleInfo>());
  await expect(loadSessionScheduleIndexThrottled('dev-flap', transientLoad, { force: true, now })).rejects.toMatchObject({
    code: 'NOT_CONNECTED',
  });
  await Promise.resolve();
  clock += 1_000;
  invalidateScheduleIndexesAfterLinkRecovery('dev-flap', now);
  await expect(loadSessionScheduleIndexThrottled('dev-flap', transientLoad, { now })).resolves.toBeInstanceOf(Map);
  expect(transientLoad).toHaveBeenCalledTimes(2);
});

it.each([false, true])('reads the index without joining limiter-queued Home work (explicit=%s)', async (explicitRefresh) => {
  resetScheduleIndexThrottleForTesting();
  const limiter = new HomeDeviceSyncLimiter(1);
  let release!: () => void;
  const blocked = limiter.run(() => new Promise<void>(resolve => { release = resolve; }), 'foreground');
  let homeVisible = true;
  const backgroundInvoke = vi.fn(async () => []);
  const list = vi.fn(async () => []);
  const listSidebarIndexRuns = vi.fn(async () => ({ runs: [] }));
  const maker = { schedule: { list, listSidebarIndexRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
  const homeRead = loadDeviceSessionScheduleIndex('limiter-queued', backgroundInvoke as unknown as RemoteInvoke, () => homeVisible, {
    run: task => limiter.run(task),
  });
  void homeRead.catch(() => undefined);
  let visibleRead: Promise<Map<string, RemoteSessionScheduleInfo>> | undefined;
  try {
    homeVisible = !explicitRefresh;
    visibleRead = loadSharedSessionScheduleIndex('limiter-queued', maker, undefined, { explicitRefresh });
    void visibleRead.catch(() => undefined);
    await Promise.resolve();
    expect(list).toHaveBeenCalledTimes(1);
    const index = await visibleRead;
    release();
    if (homeVisible) await expect(homeRead).resolves.toBe(index);
    else await expect(homeRead).rejects.toThrow('consumer inactive');
    expect(backgroundInvoke).not.toHaveBeenCalled();
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await Promise.allSettled([blocked, homeRead, visibleRead]);
  }
});

it('flushes coalesced refreshes and bypasses throttle TTL on explicit refresh without holding limiter slots during coalesce waits', async () => {
  vi.useFakeTimers();
  try {
    resetScheduleIndexThrottleForTesting();
    let runVersion = 0;
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [{ id: 's1', name: 'Heartbeat', status: 'active', targetSessionId: 'task-1' }];
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        runVersion += 1;
        return {
          runs: runVersion === 1
            ? []
            : [{ runId: `run-${runVersion}`, scheduleId: 's1', scheduleName: 'Heartbeat', sessionId: 'task-1', status: 'success', firedAt: runVersion * 1000 }],
        };
      }
      throw new Error(channel);
    });
    let activeLimiterSlots = 0;
    let maxLimiterSlots = 0;
    let limiterCallCount = 0;
    const limiterRuns = async <T,>(task: () => Promise<T>): Promise<T> => {
      limiterCallCount += 1;
      activeLimiterSlots += 1;
      maxLimiterSlots = Math.max(maxLimiterSlots, activeLimiterSlots);
      try {
        return await task();
      } finally {
        activeLimiterSlots -= 1;
      }
    };

    await loadDeviceSessionScheduleIndex('dev-explicit', invoke as unknown as RemoteInvoke, () => true, { run: limiterRuns });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(limiterCallCount).toBe(1);

    for (let i = 0; i < 8; i += 1) {
      noteScheduleEventInIndexCache('dev-explicit', { invalidate: true, sessionId: 'task-1', scheduleListChanged: false });
    }
    const pending = Array.from({ length: 8 }, () =>
      loadDeviceSessionScheduleIndex('dev-explicit', invoke as unknown as RemoteInvoke, () => true, { run: limiterRuns }),
    );
    expect(activeLimiterSlots).toBe(0);
    expect(limiterCallCount).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    const explicit = loadDeviceSessionScheduleIndex('dev-explicit', invoke as unknown as RemoteInvoke, () => true, {
      run: limiterRuns, explicitRefresh: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke.mock.calls.map(call => call[1])).toEqual([
      'maker:schedule:list', 'maker:schedule:list-sidebar-index-runs', 'maker:schedule:list-sidebar-index-runs',
    ]);
    const settled = await Promise.all([...pending, explicit]);
    expect(limiterCallCount).toBe(2);
    expect(maxLimiterSlots).toBe(1);
    expect(settled.every(index => index === settled[0])).toBe(true);
    expect(settled[0]?.get('task-1')?.unreadRunIds).toEqual(['run-2']);

    await vi.advanceTimersByTimeAsync(1_000);
    const refreshed = await loadDeviceSessionScheduleIndex('dev-explicit', invoke as unknown as RemoteInvoke, () => true, {
      run: limiterRuns, explicitRefresh: true,
    });
    expect(invoke.mock.calls.map(call => call[1])).toEqual([
      'maker:schedule:list',
      'maker:schedule:list-sidebar-index-runs',
      'maker:schedule:list-sidebar-index-runs',
      'maker:schedule:list-sidebar-index-runs',
    ]);
    expect(limiterCallCount).toBe(3);
    expect(refreshed.get('task-1')?.unreadRunIds).toEqual(['run-3']);
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    expect(invoke).toHaveBeenCalledTimes(4);
  } finally {
    resetScheduleIndexThrottleForTesting();
    vi.useRealTimers();
  }
});

it.each([false, true])('rechecks event coalescing outside the limiter when queued reads obtain a slot after an invalidated RPC (tailReader=%s)', async (hasTailReader) => {
  vi.useFakeTimers();
  try {
    resetScheduleIndexThrottleForTesting();
    const limiter = new HomeDeviceSyncLimiter(1);
    let releaseForeground!: () => void;
    const foreground = limiter.run(() => new Promise<void>(resolve => { releaseForeground = resolve; }), 'foreground');
    let finishFirstRpc!: () => void;
    let indexCalls = 0;
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        return [{ id: 's1', name: 'Heartbeat', status: 'active', targetSessionId: 'task-1' }];
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        indexCalls += 1;
        const call = indexCalls;
        if (call === 1) {
          await new Promise<void>(resolve => { finishFirstRpc = resolve; });
        }
        return {
          runs: [{ runId: `run-${call}`, scheduleId: 's1', scheduleName: 'Heartbeat', sessionId: 'task-1', status: 'success', firedAt: call * 1000 }],
        };
      }
      throw new Error(channel);
    });
    const run = <T,>(task: () => Promise<T>) => limiter.run(task);
    const read = (explicitRefresh = false) =>
      loadDeviceSessionScheduleIndex('queued-coalesce', invoke as unknown as RemoteInvoke, () => true, { run, explicitRefresh });

    const first = read();
    const second = read();
    const third = read();
    releaseForeground();
    await foreground;
    await vi.advanceTimersByTimeAsync(0);
    expect(indexCalls).toBe(1);

    noteScheduleEventInIndexCache('queued-coalesce', { invalidate: true, sessionId: 'task-1', scheduleListChanged: false });
    const tailReader = hasTailReader ? read() : undefined;
    finishFirstRpc();
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(indexCalls).toBe(1);

    let probeRan = false;
    await limiter.run(async () => { probeRan = true; }, 'foreground');
    expect(probeRan).toBe(true);
    expect(indexCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS - 1);
    expect(indexCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const tailResults = await Promise.all(tailReader ? [second, third, tailReader] : [second, third]);
    expect(indexCalls).toBe(2);
    expect(tailResults.every(index => index === tailResults[0])).toBe(true);
    expect(tailResults[0]?.get('task-1')?.unreadRunIds).toEqual(['run-2']);

    let releaseSecondForeground!: () => void;
    const secondForeground = limiter.run(() => new Promise<void>(resolve => { releaseSecondForeground = resolve; }), 'foreground');
    const explicit = read(true);
    noteScheduleEventInIndexCache('queued-coalesce', { invalidate: true, sessionId: 'task-1', scheduleListChanged: false });
    const coalescedWhileQueued = read();
    releaseSecondForeground();
    await secondForeground;
    const [explicitIndex, coalescedIndex] = await Promise.all([explicit, coalescedWhileQueued]);
    expect(indexCalls).toBe(3);
    expect(coalescedIndex).toBe(explicitIndex);
    expect(explicitIndex.get('task-1')?.unreadRunIds).toEqual(['run-3']);
  } finally {
    resetScheduleIndexThrottleForTesting();
    vi.useRealTimers();
  }
});

it('preserves running, unread, and failure-notice semantics from compact sidebar index snapshots', async () => {
  const schedules = [{ id: 's1', name: 'PR Check', status: 'active', nextFireAt: 5_000 }];
  const compactSnapshot = {
    runs: [
      { runId: 'r-unread', scheduleId: 's1', scheduleName: 'PR Check', scheduleStatus: 'active', nextFireAt: 5_000, sessionId: 'sess-a', status: 'success', firedAt: 10 },
      { runId: 'r-running-older', scheduleId: 's1', scheduleName: 'PR Check', scheduleStatus: 'active', nextFireAt: 5_000, status: 'running', firedAt: 15 },
      {
        runId: 'r-failed',
        scheduleId: 's1',
        scheduleName: 'PR Check',
        scheduleStatus: 'active',
        nextFireAt: 5_000,
        sessionId: 'sess-b',
        status: 'failed',
        firedAt: 20,
        finishedAt: 25,
        failureKind: 'precheck',
        preRunBlocked: true,
        precheckContext: { script: 'check.mjs', failures: 2 },
        errorMsg: 'pre-run hook failed',
        prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 2, retryAt: 9_000 },
        missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
      },
      { runId: 'r-recovered', scheduleId: 's1', scheduleName: 'PR Check', scheduleStatus: 'active', nextFireAt: 5_000, sessionId: 'sess-c', status: 'failed', firedAt: 5, failureRecovered: true },
    ],
    inflightRunIds: [],
    inflightPolicies: [{ runId: 'r-running-older', sessionId: 'sess-a', silenced: false }],
  };
  const listSidebarIndexRuns = vi.fn(async () => compactSnapshot);
  const maker = {
    schedule: {
      list: async () => schedules,
      listSidebarIndexRuns,
      listRuns: vi.fn(),
    },
  } as unknown as Pick<MobileMakerTransport, 'schedule'>;

  const index = await loadSessionScheduleIndex(maker);
  expect(listSidebarIndexRuns).toHaveBeenCalledWith({ compact: true });
  expect(index.get('sess-a')).toMatchObject({
    running: true,
    unreadCount: 1,
    unreadRunIds: ['r-unread'],
    nextFireAt: 5_000,
  });
  expect(index.get('sess-b')).toMatchObject({
    running: false,
    unreadCount: 1,
    hasUnreadFailedRun: true,
    latestFailedRun: {
      runId: 'r-failed',
      preRunBlocked: true,
      scheduleName: 'PR Check',
      precheckContext: { script: 'check.mjs', failures: 2 },
      failureKind: 'precheck',
      errorMsg: 'pre-run hook failed',
      prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 2, retryAt: 9_000 },
      missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
    },
  });
  expect(index.get('sess-c')).toMatchObject({
    unreadCount: 0,
    hasUnreadFailedRun: false,
    latestFailedRun: undefined,
  });
});
