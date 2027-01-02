import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../scheduler-host/pre-run-hook-windows.desktop.js', () => ({}));

const h = vi.hoisted(() => {
  const webContentsSend = vi.fn();
  return {
    webContentsSend,
    ownerScope: 'owner-a:1',
    boundaryPending: false,
    getAllWindows: vi.fn(() => [
      { isDestroyed: () => false, webContents: { send: webContentsSend } },
    ]),
    tapWindowBroadcast: vi.fn(),
    handleScheduleEvent: vi.fn(),
  };
});

vi.mock('../../appSessionState.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  activeOwnerScopeKey: () => h.ownerScope,
  isAppSessionBoundaryPending: () => h.boundaryPending,
}));

vi.mock('../../cindy-brain/index.js', () => ({ getGhostManager: vi.fn() }));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: h.getAllWindows },
  app: {
    getPath: vi.fn(() => '/tmp/cindy-test-user-data'),
  },
}));

vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  captureDataOwnerBroadcastScope: vi.fn(() => ({
    ownerScopeKey: h.ownerScope,
    ownerStamp: { dataOwnerId: h.ownerScope, ownerGeneration: 1 },
  })),
  isDataOwnerBroadcastScopeCurrent: vi.fn(
    (scope: { ownerScopeKey?: string } | undefined) =>
      !h.boundaryPending && scope?.ownerScopeKey === h.ownerScope,
  ),
  tapWindowBroadcast: h.tapWindowBroadcast,
}));

vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => ({ handleScheduleEvent: h.handleScheduleEvent }),
}));

import {
  setSchedulerReady,
  resetSchedulerReady,
  awaitReadyWithTimeout,
  awaitAccountSchedulerReady,
  attachSchedulerEventListeners,
  __resetReadinessForTest,
} from '../schedule';

const scheduler1 = { id: 'scheduler-1' } as never;
const storage1 = { id: 'storage-1' } as never;
const scheduler2 = { id: 'scheduler-2' } as never;
const storage2 = { id: 'storage-2' } as never;

beforeEach(() => {
  __resetReadinessForTest();
  h.ownerScope = 'owner-a:1';
  h.boundaryPending = false;
  h.webContentsSend.mockClear();
  h.getAllWindows.mockClear();
  h.tapWindowBroadcast.mockClear();
  h.handleScheduleEvent.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('scheduler readiness holder', () => {
  it('waits for startup but rejects a continuation into another owner', async () => {
    const waiting = awaitAccountSchedulerReady();
    h.ownerScope = 'owner-b:2';
    setSchedulerReady(scheduler2, storage2);
    await expect(waiting).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(awaitAccountSchedulerReady()).resolves.toBeUndefined();
  });

  it('keeps readiness waiting bounded and does not admit calls during an account boundary', async () => {
    vi.useFakeTimers();
    h.boundaryPending = true;
    await expect(awaitAccountSchedulerReady()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(vi.getTimerCount()).toBe(0);
    h.boundaryPending = false;
    const failure = expect(awaitAccountSchedulerReady()).rejects.toMatchObject({ code: 'INTERNAL' });
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cold-start: setSchedulerReady drains in-flight awaits with that instance', async () => {
    const p1 = awaitReadyWithTimeout();
    const p2 = awaitReadyWithTimeout();

    let resolved1 = false;
    let resolved2 = false;
    void p1.then(() => { resolved1 = true; });
    void p2.then(() => { resolved2 = true; });
    await Promise.resolve();
    expect(resolved1).toBe(false);
    expect(resolved2).toBe(false);

    setSchedulerReady(scheduler1, storage1);

    const r1 = await p1;
    const r2 = await p2;
    expect(r1.scheduler).toBe(scheduler1);
    expect(r1.storage).toBe(storage1);
    expect(r2.scheduler).toBe(scheduler1);
    expect(r2.storage).toBe(storage1);
  });

  it('post-ready: subsequent awaits resolve immediately with current instance', async () => {
    setSchedulerReady(scheduler1, storage1);

    const r = await awaitReadyWithTimeout();
    expect(r.scheduler).toBe(scheduler1);
    expect(r.storage).toBe(storage1);
  });

  it('relogin: reset clears current but next setReady(new) resolves pending with NEW instance', async () => {
    setSchedulerReady(scheduler1, storage1);
    const r0 = await awaitReadyWithTimeout();
    expect(r0.scheduler).toBe(scheduler1);

    resetSchedulerReady();

    const pPending = awaitReadyWithTimeout();
    let resolvedEarly = false;
    void pPending.then(() => { resolvedEarly = true; });
    await Promise.resolve();
    expect(resolvedEarly).toBe(false);

    setSchedulerReady(scheduler2, storage2);

    const r = await pPending;
    expect(r.scheduler).toBe(scheduler2);
    expect(r.storage).toBe(storage2);
    expect(r.scheduler).not.toBe(scheduler1);
  });

  it('relogin 后再 await: 拿到 NEW instance,不会回归 scheduler1', async () => {
    setSchedulerReady(scheduler1, storage1);
    resetSchedulerReady();
    setSchedulerReady(scheduler2, storage2);

    const r = await awaitReadyWithTimeout();
    expect(r.scheduler).toBe(scheduler2);
    expect(r.storage).toBe(storage2);
  });

  it('teardown window: reset 后立即 await 必须 pending,绝不 resolve 到刚 reset 的旧实例', async () => {
    setSchedulerReady(scheduler1, storage1);
    expect((await awaitReadyWithTimeout()).scheduler).toBe(scheduler1);

    resetSchedulerReady();

    const pDuringTeardown = awaitReadyWithTimeout();
    let resolved = false;
    void pDuringTeardown.then(() => { resolved = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);

    setSchedulerReady(scheduler2, storage2);
    const r = await pDuringTeardown;
    expect(r.scheduler).toBe(scheduler2);
    expect(r.scheduler).not.toBe(scheduler1);
  });

  it('timeout: 30s 内不 setReady,awaitReadyWithTimeout reject 出 readiness timeout error', async () => {
    vi.useFakeTimers();

    const p = awaitReadyWithTimeout();
    p.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(30_000);

    await expect(p).rejects.toThrow(/readiness timeout/);
  });

  it('clearTimeout: setSchedulerReady 先到时 timer 被释放,不会在 30s 后泄漏', async () => {
    vi.useFakeTimers();

    const p = awaitReadyWithTimeout();
    setSchedulerReady(scheduler1, storage1);
    const r = await p;
    expect(r.scheduler).toBe(scheduler1);

    await vi.advanceTimersByTimeAsync(60_000);
    const r2 = await awaitReadyWithTimeout();
    expect(r2.scheduler).toBe(scheduler1);
  });

  it('multiple resolvers fire in registration order, all see same deps', async () => {
    const order: number[] = [];
    const p1 = awaitReadyWithTimeout().then((d) => { order.push(1); return d; });
    const p2 = awaitReadyWithTimeout().then((d) => { order.push(2); return d; });
    const p3 = awaitReadyWithTimeout().then((d) => { order.push(3); return d; });

    setSchedulerReady(scheduler1, storage1);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.scheduler).toBe(scheduler1);
    expect(r2.scheduler).toBe(scheduler1);
    expect(r3.scheduler).toBe(scheduler1);
    expect(order).toEqual([1, 2, 3]);
  });

  it('resetSchedulerReady is idempotent — calling twice doesn\'t break next setReady', async () => {
    setSchedulerReady(scheduler1, storage1);
    resetSchedulerReady();
    resetSchedulerReady();
    setSchedulerReady(scheduler2, storage2);

    const r = await awaitReadyWithTimeout();
    expect(r.scheduler).toBe(scheduler2);
  });

  it('broadcasts scheduler events before isolated Agent Island updates', () => {
    const handlers = new Map<string, (event: never) => void>();
    const scheduler = {
      on: vi.fn((name: string, handler: (event: never) => void) => {
        handlers.set(name, handler);
      }),
    } as never;

    attachSchedulerEventListeners(scheduler, storage1);
    h.webContentsSend.mockClear();
    h.tapWindowBroadcast.mockClear();
    h.handleScheduleEvent.mockClear();
    h.handleScheduleEvent.mockImplementationOnce(() => {
      throw new Error('agent island unavailable');
    });

    const event = { type: 'completed', scheduleId: 'schedule-1', runId: 'run-1' } as never;
    expect(() => handlers.get('completed')!(event)).not.toThrow();

    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('maker:schedule:event', event);
    expect(h.webContentsSend).toHaveBeenCalledWith('maker:schedule:event', event);
    expect(h.handleScheduleEvent).toHaveBeenCalledWith(event);
    expect(h.webContentsSend.mock.invocationCallOrder[0]).toBeLessThan(
      h.handleScheduleEvent.mock.invocationCallOrder[0],
    );
  });

  it('coalesces steady-state skipped into owner-scoped remote changed with skippedRunId and drops cross-owner timers', async () => {
    vi.useFakeTimers();
    const handlers = new Map<string, (event: never) => void>();
    const scheduler = {
      on: vi.fn((name: string, handler: (event: never) => void) => {
        handlers.set(name, handler);
      }),
    } as never;

    attachSchedulerEventListeners(scheduler, storage1);
    h.webContentsSend.mockClear();
    h.tapWindowBroadcast.mockClear();

    const emitSkipped = (scheduleId: string, runId: string) =>
      handlers.get('skipped')!({
        type: 'skipped',
        scheduleId,
        runId,
        sessionId: '',
        lastFiredAt: Date.now(),
        lastFinishedAt: Date.now(),
        nextFireAt: Date.now() + 300_000,
        preRunCheckSucceeded: true,
      } as never);

    for (let i = 0; i < 6; i += 1) {
      emitSkipped('sched-burst', `r-${i}`);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(vi.getTimerCount()).toBe(0);
    const localChanged = h.webContentsSend.mock.calls.filter(
      ([, payload]) => (payload as { type?: string })?.type === 'changed',
    );
    const remoteChangedAfterCap = h.tapWindowBroadcast.mock.calls.filter(
      ([, payload]) => (payload as { type?: string })?.type === 'changed',
    );
    expect(localChanged).toEqual([]);
    expect(remoteChangedAfterCap).toEqual([
      [
        'maker:schedule:event',
        { type: 'changed', scheduleId: 'sched-burst', skippedRunId: 'r-5' },
        { dataOwnerId: 'owner-a:1', ownerGeneration: 1 },
      ],
    ]);

    h.tapWindowBroadcast.mockClear();
    emitSkipped('sched-recover', 'r-rec');
    handlers.get('changed')!({ type: 'changed', scheduleId: 'sched-recover' } as never);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(
      h.tapWindowBroadcast.mock.calls.filter(
        ([, payload]) => (payload as { type?: string })?.type === 'changed',
      ),
    ).toEqual([['maker:schedule:event', { type: 'changed', scheduleId: 'sched-recover' }]]);

    emitSkipped('sched-owner-a', 'r-a');
    expect(vi.getTimerCount()).toBe(1);
    h.tapWindowBroadcast.mockClear();
    resetSchedulerReady();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();

    emitSkipped('sched-cross-owner', 'r-cross');
    h.tapWindowBroadcast.mockClear();
    h.ownerScope = 'owner-b:2';
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();

    emitSkipped('sched-boundary', 'r-bound');
    h.tapWindowBroadcast.mockClear();
    h.boundaryPending = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });
});
