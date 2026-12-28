import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyRemoteScheduleTimingsToIndex,
  remoteScheduleEventStore,
} from '@/scheduler/remoteScheduleEvents';
import {
  getScheduleIndexInvalidationVersion,
  loadSessionScheduleIndexThrottled,
  loadSharedSessionScheduleIndex,
  resetScheduleIndexThrottleForTesting,
} from '@/session/scheduleIndex';

describe('remote schedule event store', () => {
  beforeEach(() => {
    remoteScheduleEventStore.clearAll();
    resetScheduleIndexThrottleForTesting();
  });

  it('invalidates once before consumers reload and preserves unrelated device caches', async () => {
    const load = vi.fn(async () => new Map());
    const loadOther = vi.fn(async () => new Map());
    await loadSessionScheduleIndexThrottled('dev-1', load);
    await loadSessionScheduleIndexThrottled('dev-2', loadOther);
    const requests: Promise<unknown>[] = [];
    const off = remoteScheduleEventStore.subscribe(() => {
      requests.push(loadSessionScheduleIndexThrottled('dev-1', load));
      requests.push(loadSessionScheduleIndexThrottled('dev-1', load));
    });
    try {
      remoteScheduleEventStore.apply('dev-1', { type: 'read', scheduleId: 'sched-1' });
      await Promise.all(requests);
      await loadSessionScheduleIndexThrottled('dev-2', loadOther);
      expect(load).toHaveBeenCalledTimes(2);
      expect(loadOther).toHaveBeenCalledTimes(1);
      expect(getScheduleIndexInvalidationVersion('dev-1')).toBe(1);
    } finally { off(); }
  });

  it('preserves a completed-event probe while read feedback does not request another probe', () => {
    const probeVersion = () => {
      const state = remoteScheduleEventStore.getSnapshot('dev-1');
      return state.unreadVersion - state.unreadClearVersion;
    };
    remoteScheduleEventStore.apply('dev-1', { type: 'completed', scheduleId: 'sched-1', runId: 'run-1', sessionId: 'task-1' });
    const completedVersion = probeVersion();
    expect(completedVersion).toBeGreaterThan(0);
    remoteScheduleEventStore.apply('dev-1', { type: 'read', scheduleId: 'sched-1' });
    remoteScheduleEventStore.apply('dev-1', { type: 'all-read' });
    expect(probeVersion()).toBe(completedVersion);
  });

  it('increments per-device versions for pushed schedule events', () => {
    const sub = vi.fn();
    const off = remoteScheduleEventStore.subscribe(sub);

    remoteScheduleEventStore.apply('dev-1', { type: 'changed', scheduleId: 'sched-1' });
    remoteScheduleEventStore.apply('dev-1', { type: 'fired', scheduleId: 'sched-1', runId: 'run-1' });
    remoteScheduleEventStore.apply('dev-2', { type: 'ready' });

    expect(remoteScheduleEventStore.getVersion('dev-1')).toBe(2);
    expect(remoteScheduleEventStore.getVersion('dev-2')).toBe(1);
    expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({
      runsVersion: 2,
      scheduleListVersion: 1,
      sessionIndexVersion: 2,
      unreadVersion: 1,
      version: 2,
    });
    expect(remoteScheduleEventStore.getSnapshot('dev-2')).toMatchObject({
      runsVersion: 0,
      scheduleListVersion: 1,
      sessionIndexVersion: 1,
      unreadVersion: 0,
      version: 1,
    });
    expect(sub).toHaveBeenCalledTimes(3);

    off();
  });

  it('publishes mirror invalidation even without an existing schedule event snapshot', () => {
    const before = remoteScheduleEventStore.getMirrorInvalidationSnapshot();
    const sub = vi.fn();
    const off = remoteScheduleEventStore.subscribe(sub);

    remoteScheduleEventStore.invalidateDeviceMirror('dev-1');

    const afterFirst = remoteScheduleEventStore.getMirrorInvalidationSnapshot();
    expect(afterFirst).not.toBe(before);
    expect(afterFirst.get('dev-1')).toBeGreaterThan(0);
    expect(remoteScheduleEventStore.getVersion('dev-1')).toBe(0);
    expect(sub).toHaveBeenCalledTimes(1);

    remoteScheduleEventStore.invalidateDeviceMirror('dev-1');
    const afterSecond = remoteScheduleEventStore.getMirrorInvalidationSnapshot();
    expect(afterSecond).toBe(afterFirst);
    expect(sub).toHaveBeenCalledTimes(1);

    off();
  });

  it.each([40, 80, 100])('batch-invalidates %i devices with a single notification', (count) => {
    const sub = vi.fn();
    const off = remoteScheduleEventStore.subscribe(sub);
    const deviceIds = Array.from({ length: count }, (_, i) => `wave-dev-${i}`);

    remoteScheduleEventStore.invalidateDeviceMirrors(deviceIds);

    expect(sub).toHaveBeenCalledTimes(1);
    const snapshot = remoteScheduleEventStore.getMirrorInvalidationSnapshot();
    expect(snapshot.size).toBe(count);
    for (const deviceId of deviceIds) expect(snapshot.get(deviceId)).toBeGreaterThan(0);

    remoteScheduleEventStore.invalidateDeviceMirrors(deviceIds);
    expect(sub).toHaveBeenCalledTimes(1);
    expect(remoteScheduleEventStore.getMirrorInvalidationSnapshot()).toBe(snapshot);

    off();
  });

  it('re-arms after a fresh event or recovery, with monotonic generations', () => {
    remoteScheduleEventStore.invalidateDeviceMirrors(['a', 'a', '', 'b']);
    const first = remoteScheduleEventStore.getMirrorInvalidationSnapshot();
    const notify = vi.fn();
    const off = remoteScheduleEventStore.subscribe(notify);
    try {
      for (let i = 0; i < 100; i++) remoteScheduleEventStore.invalidateDeviceMirrors(['a', 'b']);
      expect(notify).not.toHaveBeenCalled();
      expect(remoteScheduleEventStore.getMirrorInvalidationSnapshot()).toBe(first);
      remoteScheduleEventStore.apply('a', { type: 'ready' });
      remoteScheduleEventStore.invalidateDeviceMirrors(['a', 'b']);
      const second = remoteScheduleEventStore.getMirrorInvalidationSnapshot();
      expect(second.get('a')).toBeGreaterThan(first.get('a')!);
      expect(second.get('b')).toBe(first.get('b'));
      expect(remoteScheduleEventStore.getVersion('a')).toBe(0);
      expect(notify).toHaveBeenCalledTimes(2);
      remoteScheduleEventStore.clearDeviceMirrorInvalidation('a');
      remoteScheduleEventStore.invalidateDeviceMirror('a');
      expect(remoteScheduleEventStore.getMirrorInvalidationSnapshot().get('a')).toBeGreaterThan(second.get('a')!);
      expect(notify).toHaveBeenCalledTimes(4);
      remoteScheduleEventStore.clearDevice('a');
      expect(remoteScheduleEventStore.getMirrorInvalidationSnapshot().has('a')).toBe(true);
    } finally { off(); }
  });

  it('refreshes the schedule list when a manual start moves lastFiredAt or is reverted', () => {
    remoteScheduleEventStore.apply('dev-1', { type: 'fired', scheduleId: 'sched-1', runId: 'run-1', lastFiredAt: 20 });
    expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({ scheduleListVersion: 1 });
    remoteScheduleEventStore.apply('dev-1', {
      type: 'deferred', scheduleId: 'sched-1', runId: 'run-1', revertedFire: { firedAt: 20, lastFiredAt: 10 },
    });
    expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({ scheduleListVersion: 2 });
    remoteScheduleEventStore.apply('dev-1', { type: 'fired', scheduleId: 'sched-1', runId: 'run-1' });
    expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({ scheduleListVersion: 2 });
  });

  it('projects run lifecycle and read events into targeted refresh versions', () => {
    remoteScheduleEventStore.apply('dev-1', { type: 'fired', scheduleId: 'sched-1', runId: 'run-1' });
    expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({
      runsVersion: 1,
      scheduleListVersion: 0,
      sessionIndexVersion: 1,
      unreadVersion: 0,
    });

    remoteScheduleEventStore.apply('dev-1', {
      type: 'completed',
      scheduleId: 'sched-1',
      runId: 'run-1',
      sessionId: 'chat-1',
    });
    expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({
      runsVersion: 2,
      scheduleListVersion: 0,
      sessionIndexVersion: 2,
      unreadVersion: 1,
    });
    expect(remoteScheduleEventStore.getSnapshot('dev-1').lastProjection).toMatchObject({
      runPatch: {
        scheduleId: 'sched-1',
        runId: 'run-1',
        sessionId: 'chat-1',
        status: 'terminal',
      },
      unreadImpact: 'may-increase',
    });

    remoteScheduleEventStore.apply('dev-1', { type: 'all-read' });
    expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({
      runsVersion: 3,
      sessionIndexVersion: 3,
      unreadVersion: 2,
    });
    expect(remoteScheduleEventStore.getSnapshot('dev-1').lastProjection?.refresh.runRefresh).toEqual({ mode: 'all' });
  });

  it('ignores runtime-state diagnostics without invalidating, notifying, or replacing the last projection', () => {
    remoteScheduleEventStore.apply('dev-1', {
      type: 'completed', scheduleId: 'sched-1', runId: 'run-1', sessionId: 'chat-1',
    });
    const before = remoteScheduleEventStore.getSnapshot('dev-1');
    const invalidationVersion = getScheduleIndexInvalidationVersion('dev-1');
    const sub = vi.fn();
    const off = remoteScheduleEventStore.subscribe(sub);
    try {
      remoteScheduleEventStore.apply('dev-1', { type: 'runtime-state', snapshot: { inFlight: 0 } });
      expect(sub).not.toHaveBeenCalled();
      expect(remoteScheduleEventStore.getSnapshot('dev-1')).toBe(before);
      expect(getScheduleIndexInvalidationVersion('dev-1')).toBe(invalidationVersion);

      remoteScheduleEventStore.apply('dev-1', { type: 'future-event' });
      expect(sub).toHaveBeenCalledTimes(1);
      expect(getScheduleIndexInvalidationVersion('dev-1')).toBe(invalidationVersion + 1);
      expect(remoteScheduleEventStore.getSnapshot('dev-1')).toMatchObject({
        runsVersion: before.runsVersion + 1,
        scheduleListVersion: before.scheduleListVersion + 1,
        sessionIndexVersion: before.sessionIndexVersion + 1,
        unreadVersion: before.unreadVersion + 1,
      });
    } finally { off(); }
  });

  it('unreadClearVersion 只随未读清除类事件(read / all-read)递增', () => {
    remoteScheduleEventStore.apply('dev-1', { type: 'fired', scheduleId: 'sched-1', runId: 'run-1' });
    remoteScheduleEventStore.apply('dev-1', {
      type: 'completed', scheduleId: 'sched-1', runId: 'run-1', sessionId: 'chat-1',
    });
    expect(remoteScheduleEventStore.getSnapshot('dev-1').unreadClearVersion).toBe(0);

    remoteScheduleEventStore.apply('dev-1', { type: 'read', scheduleId: 'sched-1', runIds: ['run-1'] });
    expect(remoteScheduleEventStore.getSnapshot('dev-1').unreadClearVersion).toBe(1);

    remoteScheduleEventStore.apply('dev-1', { type: 'all-read' });
    expect(remoteScheduleEventStore.getSnapshot('dev-1').unreadClearVersion).toBe(2);
  });

  it('clears stale device versions when a host disappears', () => {
    remoteScheduleEventStore.apply('dev-1', { type: 'changed', scheduleId: 'sched-1' });
    remoteScheduleEventStore.apply('dev-2', { type: 'changed', scheduleId: 'sched-2' });

    remoteScheduleEventStore.clearDevice('dev-1');
    expect(remoteScheduleEventStore.getVersion('dev-1')).toBe(0);
    expect(remoteScheduleEventStore.getVersion('dev-2')).toBe(1);

    remoteScheduleEventStore.clearAll();
    expect(remoteScheduleEventStore.getVersion('dev-2')).toBe(0);
    expect(remoteScheduleEventStore.getMirrorInvalidationSnapshot().size).toBe(0);
  });

  it('eliminates sessions:list and duplicate compat-changed reads across >=2 60s skip ticks while preserving legacy reconciliation, dropped-frame, first-load, and failure recovery', async () => {
    remoteScheduleEventStore.apply('unseeded-host', {
      type: 'skipped',
      scheduleId: 'sched-first',
      runId: 'r-first',
      sessionId: '',
      lastFiredAt: 1_000,
      lastFinishedAt: 1_020,
      nextFireAt: 61_020,
    });
    expect(remoteScheduleEventStore.getSnapshot('unseeded-host')).toMatchObject({
      sessionIndexVersion: 1,
      sessionListVersion: 0,
      scheduleListVersion: 0,
    });

    remoteScheduleEventStore.apply('old-host', {
      type: 'skipped',
      scheduleId: 'sched-legacy',
      runId: 'r-old',
      sessionId: '',
    });
    expect(remoteScheduleEventStore.getSnapshot('old-host')).toMatchObject({
      sessionIndexVersion: 1,
      sessionListVersion: 0,
    });

    let hostNextFireAt = 60_000;
    let hostRunning = false;
    let hostFailedRun: { id: string; firedAt: number; finishedAt: number; errorMsg: string } | null = null;

    let modernSessionsListCalls = 0;
    let modernScheduleListCalls = 0;
    let modernIndexRunsCalls = 0;
    const maker = {
      schedule: {
        list: vi.fn(async () => {
          modernScheduleListCalls += 1;
          return [
            {
              id: 'sched-1',
              name: 'Follow PR',
              status: 'active',
              source: 'user',
              targetSessionId: 'sess-1',
              nextFireAt: hostRunning ? undefined : hostNextFireAt,
            },
          ] as never;
        }),
        listSidebarIndexRuns: vi.fn(async () => {
          modernIndexRunsCalls += 1;
          const runs: Array<Record<string, unknown>> = [
            {
              runId: 'r-init',
              scheduleId: 'sched-1',
              scheduleName: 'Follow PR',
              scheduleStatus: 'active',
              sessionId: 'sess-1',
              status: hostRunning ? 'running' : 'success',
              firedAt: 1_000,
              finishedAt: hostRunning ? undefined : 1_050,
              readAt: 1_050,
              nextFireAt: hostRunning ? undefined : hostNextFireAt,
            },
          ];
          if (hostFailedRun) {
            runs.push({
              runId: hostFailedRun.id,
              scheduleId: 'sched-1',
              scheduleName: 'Follow PR',
              scheduleStatus: 'active',
              sessionId: 'sess-1',
              status: 'failed',
              firedAt: hostFailedRun.firedAt,
              finishedAt: hostFailedRun.finishedAt,
              errorMsg: hostFailedRun.errorMsg,
              nextFireAt: hostRunning ? undefined : hostNextFireAt,
            });
          }
          return { runs } as never;
        }),
        listRuns: vi.fn(async () => []),
      },
    } as unknown as Parameters<typeof loadSharedSessionScheduleIndex>[1];

    let modernRawIndex = await loadSharedSessionScheduleIndex('modern-dev', maker);
    modernSessionsListCalls += 1;
    let prevSnap = remoteScheduleEventStore.getSnapshot('modern-dev');
    const syncModernScreen = async () => {
      const snap = remoteScheduleEventStore.getSnapshot('modern-dev');
      if (snap.sessionListVersion > prevSnap.sessionListVersion) {
        modernSessionsListCalls += 1;
      }
      if (
        snap.sessionIndexVersion > prevSnap.sessionIndexVersion ||
        snap.scheduleListVersion > prevSnap.scheduleListVersion ||
        snap.unreadClearVersion > prevSnap.unreadClearVersion
      ) {
        modernRawIndex = await loadSharedSessionScheduleIndex('modern-dev', maker);
      }
      prevSnap = snap;
    };
    const modernEffectiveIndex = () =>
      applyRemoteScheduleTimingsToIndex(
        modernRawIndex,
        remoteScheduleEventStore.getSnapshot('modern-dev').scheduleTimings,
      );

    let legacySessionsListCalls = 0;
    let legacyChangedReconciles = 0;
    let legacyNextFireAt = 60_000;
    const applyLegacyEvent = (event: { type: string }) => {
      if (event.type === 'fired' || event.type === 'skipped' || event.type === 'failed') {
        legacySessionsListCalls += 1;
      } else if (event.type === 'changed') {
        legacySessionsListCalls += 1;
        legacyChangedReconciles += 1;
        legacyNextFireAt = hostNextFireAt;
      }
    };

    modernSessionsListCalls = 0;
    modernScheduleListCalls = 0;
    modernIndexRunsCalls = 0;

    for (const [tickIdx, firedAt] of [60_000, 120_000].entries()) {
      const runId = `r-skip-${tickIdx + 1}`;
      hostRunning = true;
      const firedEvent = { type: 'fired', scheduleId: 'sched-1', runId };
      remoteScheduleEventStore.apply('modern-dev', firedEvent);
      await syncModernScreen();
      applyLegacyEvent(firedEvent);

      hostRunning = false;
      hostNextFireAt = firedAt + 60_000;
      const skippedEvent = {
        type: 'skipped',
        scheduleId: 'sched-1',
        runId,
        sessionId: '',
        lastFiredAt: firedAt,
        lastFinishedAt: firedAt + 25,
        nextFireAt: hostNextFireAt,
        preRunCheckSucceeded: true,
      };
      const indexCallsBeforeSkip = modernIndexRunsCalls;
      remoteScheduleEventStore.apply('modern-dev', skippedEvent);
      await syncModernScreen();
      applyLegacyEvent(skippedEvent);
      expect(modernIndexRunsCalls).toBe(indexCallsBeforeSkip);
      expect(modernEffectiveIndex().get('sess-1')).toMatchObject({
        running: false,
        nextFireAt: hostNextFireAt,
      });

      const compatChanged = { type: 'changed', scheduleId: 'sched-1', skippedRunId: runId };
      const versionBeforeCompatChanged = remoteScheduleEventStore.getVersion('modern-dev');
      remoteScheduleEventStore.apply('modern-dev', compatChanged);
      await syncModernScreen();
      applyLegacyEvent(compatChanged);
      expect(remoteScheduleEventStore.getVersion('modern-dev')).toBe(versionBeforeCompatChanged);
    }

    expect(modernSessionsListCalls).toBe(0);
    expect(modernScheduleListCalls).toBe(0);
    expect(modernIndexRunsCalls).toBe(2);
    expect(modernEffectiveIndex().get('sess-1')?.nextFireAt).toBe(180_000);
    expect(legacyChangedReconciles).toBe(2);
    expect(legacySessionsListCalls).toBe(6);
    expect(legacyNextFireAt).toBe(180_000);

    hostRunning = true;
    remoteScheduleEventStore.apply('modern-dev', { type: 'fired', scheduleId: 'sched-1', runId: 'r-drop' });
    await syncModernScreen();
    hostRunning = false;
    hostNextFireAt = 240_000;
    const indexCallsBeforeDropRecover = modernIndexRunsCalls;
    remoteScheduleEventStore.apply('modern-dev', {
      type: 'changed',
      scheduleId: 'sched-1',
      skippedRunId: 'r-drop',
    });
    await syncModernScreen();
    expect(modernIndexRunsCalls).toBe(indexCallsBeforeDropRecover + 1);
    expect(modernEffectiveIndex().get('sess-1')).toMatchObject({
      running: false,
      nextFireAt: 240_000,
    });

    hostFailedRun = { id: 'r-fail', firedAt: 240_000, finishedAt: 240_030, errorMsg: 'gh network error' };
    hostNextFireAt = 300_000;
    remoteScheduleEventStore.apply('modern-dev', {
      type: 'failed',
      scheduleId: 'sched-1',
      runId: 'r-fail',
      sessionId: '',
    });
    await syncModernScreen();
    expect(modernEffectiveIndex().get('sess-1')?.latestFailedRun?.runId).toBe('r-fail');
    expect(modernSessionsListCalls).toBe(0);

    hostFailedRun = null;
    hostNextFireAt = 360_000;
    const indexCallsBeforeRecovery = modernIndexRunsCalls;
    remoteScheduleEventStore.apply('modern-dev', {
      type: 'skipped',
      scheduleId: 'sched-1',
      runId: 'r-recover',
      sessionId: '',
      lastFiredAt: 300_000,
      lastFinishedAt: 300_020,
      nextFireAt: 360_000,
      preRunCheckSucceeded: true,
    });
    await syncModernScreen();
    expect(modernIndexRunsCalls).toBe(indexCallsBeforeRecovery + 1);
    expect(modernEffectiveIndex().get('sess-1')?.latestFailedRun).toBeUndefined();
    expect(modernEffectiveIndex().get('sess-1')?.nextFireAt).toBe(360_000);
  });

  it('reloads and updates timing for a non-primary failed schedule on a multi-schedule session', async () => {
    let failedActive = true;
    let failedNextFireAt = 100_000;
    let indexReads = 0;
    const maker = {
      schedule: {
        list: vi.fn(async () => [
          { id: 'sched-fail', name: 'Gate A', status: 'active', targetSessionId: 'sess-multi', nextFireAt: failedNextFireAt },
          { id: 'sched-ok', name: 'Watch B', status: 'active', targetSessionId: 'sess-multi', nextFireAt: 200_000 },
        ] as never),
        listSidebarIndexRuns: vi.fn(async () => {
          indexReads += 1;
          const runs: Array<Record<string, unknown>> = [
            ...(failedActive ? [{
              runId: 'r-fail-a',
              scheduleId: 'sched-fail',
              scheduleName: 'Gate A',
              scheduleStatus: 'active',
              sessionId: 'sess-multi',
              status: 'failed',
              firedAt: 10_000,
              finishedAt: 10_050,
              nextFireAt: failedNextFireAt,
              errorMsg: 'pre-run hook failed',
            }] : []),
            {
              runId: 'r-ok-b',
              scheduleId: 'sched-ok',
              scheduleName: 'Watch B',
              scheduleStatus: 'active',
              sessionId: 'sess-multi',
              status: 'success',
              firedAt: 20_000,
              finishedAt: 20_050,
              readAt: 20_050,
              nextFireAt: 200_000,
            },
          ];
          return { runs } as never;
        }),
        listRuns: vi.fn(async () => []),
      },
    } as unknown as Parameters<typeof loadSharedSessionScheduleIndex>[1];

    let rawIndex = await loadSharedSessionScheduleIndex('multi-dev', maker);
    expect(rawIndex.get('sess-multi')?.scheduleId).toBe('sched-ok');
    expect(rawIndex.get('sess-multi')?.failedScheduleIds).toEqual(['sched-fail']);
    let prevSnap = remoteScheduleEventStore.getSnapshot('multi-dev');

    failedNextFireAt = 160_000;
    remoteScheduleEventStore.apply('multi-dev', {
      type: 'skipped',
      scheduleId: 'sched-fail',
      runId: 'r-backoff',
      sessionId: '',
      lastFiredAt: 100_000,
      lastFinishedAt: 100_020,
      nextFireAt: failedNextFireAt,
    });
    const afterBackoffSnap = remoteScheduleEventStore.getSnapshot('multi-dev');
    expect(afterBackoffSnap.sessionIndexVersion).toBe(prevSnap.sessionIndexVersion);
    const patched = applyRemoteScheduleTimingsToIndex(rawIndex, afterBackoffSnap.scheduleTimings);
    expect(patched.get('sess-multi')?.latestFailedRun?.nextFireAt).toBe(160_000);

    const refreshedInfo = rawIndex.get('sess-multi')!;
    const newerFailure = {
      ...refreshedInfo.latestFailedRun!,
      runId: 'r-new-fail-a',
      firedAt: 120_000,
      finishedAt: 120_050,
      nextFireAt: 210_000,
    };
    const refreshed = new Map([['sess-multi', {
      ...refreshedInfo, latestRunAt: 140_000, latestFailedRun: newerFailure,
      autoRuns: refreshedInfo.autoRuns!.map(run => run.scheduleId === 'sched-fail' ? { ...run, nextFireAt: 210_000 } : run),
    }]]);
    expect(applyRemoteScheduleTimingsToIndex(refreshed, afterBackoffSnap.scheduleTimings)).toBe(refreshed);
    expect(refreshed.get('sess-multi')?.latestFailedRun.nextFireAt).toBe(210_000);
    prevSnap = afterBackoffSnap;

    failedActive = false;
    failedNextFireAt = 220_000;
    const readsBeforeRecovery = indexReads;
    remoteScheduleEventStore.apply('multi-dev', {
      type: 'skipped',
      scheduleId: 'sched-fail',
      runId: 'r-recover',
      sessionId: '',
      lastFiredAt: 160_000,
      lastFinishedAt: 160_020,
      nextFireAt: failedNextFireAt,
      preRunCheckSucceeded: true,
    });
    const afterRecoverySnap = remoteScheduleEventStore.getSnapshot('multi-dev');
    expect(afterRecoverySnap.sessionIndexVersion).toBeGreaterThan(prevSnap.sessionIndexVersion);
    rawIndex = await loadSharedSessionScheduleIndex('multi-dev', maker);
    expect(indexReads).toBe(readsBeforeRecovery + 1);
    expect(rawIndex.get('sess-multi')?.latestFailedRun).toBeUndefined();
  });
});

it('moves the next automatic run forward for a schedule that is not the latest one on the task', () => {
  const info = {
    scheduleId: 'daily', running: false, nextFireAt: 90_000, latestRunAt: 1_000,
    autoRuns: [{ scheduleId: 'daily', nextFireAt: 90_000 }, { scheduleId: 'watch', nextFireAt: 5_000 }],
  };
  const index = new Map([['task', info]]);
  const skipped = applyRemoteScheduleTimingsToIndex(index, new Map([['watch', { scheduleId: 'watch', nextFireAt: 8_000 }]]));
  expect(skipped.get('task')).toMatchObject({
    scheduleId: 'daily', nextFireAt: 90_000,
    autoRuns: [{ scheduleId: 'daily', nextFireAt: 90_000 }, { scheduleId: 'watch', nextFireAt: 8_000 }],
  });
  expect(applyRemoteScheduleTimingsToIndex(index, new Map([['watch', { scheduleId: 'watch', nextFireAt: 4_000 }]]))).toBe(index);
});
