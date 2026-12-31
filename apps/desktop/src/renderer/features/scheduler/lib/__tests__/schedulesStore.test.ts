/**
 * schedulesStore — renderer 端 schedule 列表 store 的状态机测试。
 *
 * Cover 的关键设计点:
 *
 *   1. ensure() 单 IPC 去重 — 并发两次 ensure() 只触发一次 list 调用。
 *   2. cache 命中后 ensure() noop —— 不再调 IPC。
 *   3. forceRefresh() 不清 cache,拉到新数据再 swap(SWR);刷新在途 / 失败均保留旧
 *      cache,杜绝 CLAUDE.md §12 的空白帧。
 *   4. 'changed' 事件触发 forceRefresh()。
 *   5. **'ready' 事件在 wasReset(relogin)或 lastError(冷启 >30s 超时报错后自愈)时
 *      触发重拉**;正常冷启动两者都 false → no-op,不重复打冗余 IPC。
 *   6. **logout(authState.isAuthenticated=false)清 cache + 标 wasReset
 *      → 下次 'ready' 触发后台预热**(spec worker bug #1 在 renderer 侧的对偶)。
 *   7. ensure() 失败把错写到 lastError + notify subscriber。
 *
 * 测试不模拟 window listener 注册 — 用 handleSchedulerEvent / handleAuthStateChange
 * 直接 import 调用,跟 schedulesStore.ts 模块加载时挂的 listener 是同一个函数。
 *
 * @vitest-environment node
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import type { Schedule } from '@cindy/maker-scheduler';

import {
  schedulesStore,
  handleSchedulerEvent,
  handleAuthStateChange,
  __resetStoreForTest,
} from '../schedulesStore';

const schedule1 = { id: 's1', name: 'one' } as unknown as Schedule;
const schedule2 = { id: 's2', name: 'two' } as unknown as Schedule;
const schedule3 = { id: 's3', name: 'three' } as unknown as Schedule;

let listMock: ReturnType<typeof vi.fn>;
let listResponses: Schedule[][];
let listCallCount: number;

function stubElectronAPI(): void {
  listCallCount = 0;
  listMock = vi.fn(async () => {
    const idx = listCallCount;
    listCallCount += 1;
    return listResponses[idx] ?? listResponses[listResponses.length - 1] ?? [];
  });
  vi.stubGlobal('window', {
    electronAPI: {
      maker: {
        schedule: {
          list: listMock,
          onEvent: () => () => undefined,
        },
      },
      onAuthStateChange: () => () => undefined,
    },
  });
}

beforeEach(() => {
  listResponses = [[schedule1, schedule2]];
  stubElectronAPI();
  __resetStoreForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('schedulesStore.ensure()', () => {
  it('first call triggers one IPC and caches the result', async () => {
    const list = await schedulesStore.ensure();
    expect(list).toEqual([schedule1, schedule2]);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(schedulesStore.getSnapshot()).toEqual([schedule1, schedule2]);
    expect(schedulesStore.getError()).toBeNull();
  });

  it('cache hit: subsequent ensure() is noop (zero extra IPC)', async () => {
    await schedulesStore.ensure();
    await schedulesStore.ensure();
    await schedulesStore.ensure();
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it('concurrent ensure(): dedupes to single IPC', async () => {
    const p1 = schedulesStore.ensure();
    const p2 = schedulesStore.ensure();
    const p3 = schedulesStore.ensure();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual([schedule1, schedule2]);
    expect(r2).toEqual([schedule1, schedule2]);
    expect(r3).toEqual([schedule1, schedule2]);
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it('failure writes lastError, notifies subscribers, and re-throws', async () => {
    listMock = vi.fn(async () => { throw new Error('boom'); });
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: listMock, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });
    __resetStoreForTest();

    const notifySpy = vi.fn();
    schedulesStore.subscribe(notifySpy);

    await expect(schedulesStore.ensure()).rejects.toThrow('boom');
    expect(schedulesStore.getError()).toBe('boom');
    expect(schedulesStore.getSnapshot()).toBeNull();
    expect(notifySpy).toHaveBeenCalled();
  });
});

describe('schedulesStore.forceRefresh()', () => {
  it('re-fetches with fresh IPC and swaps in new data', async () => {
    listResponses = [[schedule1], [schedule2, schedule3]];
    stubElectronAPI();
    __resetStoreForTest();

    const first = await schedulesStore.ensure();
    expect(first).toEqual([schedule1]);

    const refreshed = await schedulesStore.forceRefresh();
    expect(refreshed).toEqual([schedule2, schedule3]);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(schedulesStore.getSnapshot()).toEqual([schedule2, schedule3]);
  });

  it('keeps old snapshot visible during in-flight fetch (no blank frame, CLAUDE.md §12)', async () => {

    listResponses = [[schedule1]];
    stubElectronAPI();
    __resetStoreForTest();
    await schedulesStore.ensure();
    expect(schedulesStore.getSnapshot()).toEqual([schedule1]);

    let resolveList!: (v: Schedule[]) => void;
    const deferred = new Promise<Schedule[]>((res) => {
      resolveList = res;
    });
    const deferredList = vi.fn(() => deferred);
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: deferredList, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });

    const p = schedulesStore.forceRefresh();
    expect(schedulesStore.getSnapshot()).toEqual([schedule1]);

    resolveList([schedule2, schedule3]);
    await p;
    expect(schedulesStore.getSnapshot()).toEqual([schedule2, schedule3]);
  });

  it('keeps old cache on refresh failure (stale-if-error, no blank frame)', async () => {
    listResponses = [[schedule1]];
    stubElectronAPI();
    __resetStoreForTest();
    await schedulesStore.ensure();
    expect(schedulesStore.getSnapshot()).toEqual([schedule1]);

    const failingList = vi.fn(async () => {
      throw new Error('refresh boom');
    });
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: failingList, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });

    await expect(schedulesStore.forceRefresh()).rejects.toThrow('refresh boom');
    expect(schedulesStore.getError()).toBe('refresh boom');
    expect(schedulesStore.getSnapshot()).toEqual([schedule1]);
  });

  it('clears lastError on success', async () => {
    listMock = vi.fn(async () => { throw new Error('first call fails'); });
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: listMock, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });
    __resetStoreForTest();

    await expect(schedulesStore.ensure()).rejects.toThrow();
    expect(schedulesStore.getError()).toBe('first call fails');

    listMock = vi.fn(async () => [schedule1]);
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: listMock, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });

    const r = await schedulesStore.forceRefresh();
    expect(r).toEqual([schedule1]);
    expect(schedulesStore.getError()).toBeNull();
  });
});

describe('handleSchedulerEvent', () => {
  it('"changed" triggers forceRefresh (one extra IPC)', async () => {
    listResponses = [[schedule1], [schedule2]];
    stubElectronAPI();
    __resetStoreForTest();

    await schedulesStore.ensure();
    expect(listMock).toHaveBeenCalledTimes(1);

    handleSchedulerEvent({ type: 'changed', scheduleId: 'whatever' });
    await new Promise((r) => setTimeout(r, 0));
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(schedulesStore.getSnapshot()).toEqual([schedule2]);
  });

  it('coalesces changed events during a read into one follow-up after that read', async () => {
    const oldRead = Promise.withResolvers<Schedule[]>();
    const freshRead = Promise.withResolvers<Schedule[]>();
    listMock.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise);
    const first = schedulesStore.ensure();

    for (let i = 0; i < 8; i += 1) {
      handleSchedulerEvent({ type: 'changed', scheduleId: schedule1.id });
    }
    const manualRefresh = schedulesStore.forceRefresh();
    expect(listMock).toHaveBeenCalledTimes(1);
    oldRead.resolve([schedule1]);
    await Promise.all([first, manualRefresh]);
    expect(listMock).toHaveBeenCalledTimes(2);

    freshRead.resolve([schedule2]);
    await schedulesStore.pendingRefresh();
    expect(schedulesStore.getSnapshot()).toEqual([schedule2]);
  });

  it('replays a queued change after the pending read failed', async () => {
    const oldRead = Promise.withResolvers<Schedule[]>();
    const freshRead = Promise.withResolvers<Schedule[]>();
    listMock.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise);
    const firstError = expect(schedulesStore.ensure()).rejects.toThrow('initial read failed');
    handleSchedulerEvent({ type: 'changed', scheduleId: schedule2.id });

    oldRead.reject(new Error('initial read failed'));
    await firstError;
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(schedulesStore.getError()).toBe('initial read failed');
    freshRead.resolve([schedule2]);
    await schedulesStore.pendingRefresh();
    expect(schedulesStore.getSnapshot()).toEqual([schedule2]);
    expect(schedulesStore.getError()).toBeNull();
  });

  it('drops an old account’s queued refresh and late list result after logout', async () => {
    const oldRead = Promise.withResolvers<Schedule[]>();
    listMock.mockReturnValueOnce(oldRead.promise).mockResolvedValueOnce([schedule2]);
    const first = schedulesStore.ensure();
    handleSchedulerEvent({ type: 'changed', scheduleId: schedule1.id });

    handleAuthStateChange({ isAuthenticated: false });
    handleSchedulerEvent({ type: 'ready' });
    await schedulesStore.pendingRefresh();
    expect(schedulesStore.getSnapshot()).toEqual([schedule2]);

    oldRead.resolve([schedule1]);
    await first;
    expect(schedulesStore.getSnapshot()).toEqual([schedule2]);
    expect(schedulesStore.pendingRefresh()).toBeNull();
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it('"ready" without prior reset is NO-OP (cold-start path)', async () => {
    await schedulesStore.ensure();
    expect(listMock).toHaveBeenCalledTimes(1);

    handleSchedulerEvent({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 0));
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it('"ready" AFTER reset (logout) triggers background warmup', async () => {
    listResponses = [[schedule1], [schedule2, schedule3]];
    stubElectronAPI();
    __resetStoreForTest();

    await schedulesStore.ensure();
    expect(listMock).toHaveBeenCalledTimes(1);

    handleAuthStateChange({ isAuthenticated: false });
    expect(schedulesStore.getSnapshot()).toBeNull();

    handleSchedulerEvent({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 0));
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(schedulesStore.getSnapshot()).toEqual([schedule2, schedule3]);
  });

  it('"ready" after a fetch error triggers self-heal (cold-start >30s timeout recovery)', async () => {
    const failingList = vi.fn(async () => { throw new Error('scheduler not ready'); });
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: failingList, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });
    __resetStoreForTest();

    await expect(schedulesStore.ensure()).rejects.toThrow('scheduler not ready');
    expect(schedulesStore.getError()).toBe('scheduler not ready');
    expect(schedulesStore.getSnapshot()).toBeNull();

    const okList = vi.fn(async () => [schedule1, schedule2]);
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: okList, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });

    handleSchedulerEvent({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 0));

    expect(okList).toHaveBeenCalledTimes(1);
    expect(schedulesStore.getSnapshot()).toEqual([schedule1, schedule2]);
    expect(schedulesStore.getError()).toBeNull();
  });

  it('"ready" predicate is one-shot — second "ready" without intervening reset is no-op', async () => {
    listResponses = [[schedule1], [schedule2], [schedule3]];
    stubElectronAPI();
    __resetStoreForTest();

    await schedulesStore.ensure();
    handleAuthStateChange({ isAuthenticated: false });

    handleSchedulerEvent({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 0));
    expect(listMock).toHaveBeenCalledTimes(2);

    handleSchedulerEvent({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 0));
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it('unrelated events ("fired"/"completed"/...) do NOT trigger refresh', async () => {
    await schedulesStore.ensure();
    const baseline = listMock.mock.calls.length;

    handleSchedulerEvent({ type: 'fired', scheduleId: 'x', runId: 'r1' });
    handleSchedulerEvent({ type: 'completed', scheduleId: 'x', runId: 'r1', sessionId: 's' });
    handleSchedulerEvent({ type: 'failed', scheduleId: 'x', runId: 'r1', error: 'e' });
    handleSchedulerEvent({ type: 'session-bound', scheduleId: 'x', runId: 'r1', sessionId: 's' });
    handleSchedulerEvent({ type: 'read', scheduleId: 'x' });
    handleSchedulerEvent({ type: 'all-read' });
    await new Promise((r) => setTimeout(r, 0));

    expect(listMock).toHaveBeenCalledTimes(baseline);
  });

  it('keeps the newest persisted start across a slow refresh and an older deferral', async () => {
    const row = { ...schedule1, status: 'active' as const, nextFireAt: 90, lastFiredAt: 10 };
    const slow = Promise.withResolvers<Schedule[]>();
    listMock.mockResolvedValueOnce([row, schedule2]).mockReturnValueOnce(slow.promise);
    await schedulesStore.ensure();
    const refresh = schedulesStore.forceRefresh();
    const notify = vi.fn();
    schedulesStore.subscribe(notify);
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'a', lastFiredAt: 20 });
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'b', lastFiredAt: 30 });
    handleSchedulerEvent({ type: 'deferred', scheduleId: 's1', runId: 'a', revertedFire: { firedAt: 20, lastFiredAt: 10 } });
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'legacy' });
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'bad', lastFiredAt: NaN });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(schedulesStore.getSnapshot()?.[0]).toEqual({ ...row, lastFiredAt: 30 });
    expect(schedulesStore.getSnapshot()?.[1]).toBe(schedule2);
    slow.resolve([{ ...row, name: 'renamed' }, schedule2]);
    expect(await refresh).toEqual([{ ...row, name: 'renamed', lastFiredAt: 30 }, schedule2]);
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, 10])('restores %s after deferral even if a slow list captured the temporary start', async (lastFiredAt) => {
    listMock.mockResolvedValueOnce([{ ...schedule1, lastFiredAt }]);
    await schedulesStore.ensure();
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'a', lastFiredAt: 20 });
    const slow = Promise.withResolvers<Schedule[]>();
    listMock.mockReturnValueOnce(slow.promise);
    const refresh = schedulesStore.forceRefresh();
    handleSchedulerEvent({ type: 'deferred', scheduleId: 's1', runId: 'a', revertedFire: { firedAt: 20, lastFiredAt } });
    expect(schedulesStore.getSnapshot()?.[0]?.lastFiredAt).toBe(lastFiredAt);
    slow.resolve([{ ...schedule1, lastFiredAt: 20 }]);
    await refresh;
    expect(schedulesStore.getSnapshot()?.[0]?.lastFiredAt).toBe(lastFiredAt);
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it.each([10, 30])('keeps both rollbacks when a slow list returns %i and the queued refresh fails', async (captured) => {
    const original = { ...schedule1, lastFiredAt: 10 };
    const slow = Promise.withResolvers<Schedule[]>();
    const retry = Promise.withResolvers<Schedule[]>();
    listMock.mockResolvedValueOnce([original]).mockReturnValueOnce(slow.promise).mockReturnValueOnce(retry.promise);
    await schedulesStore.ensure();
    const refresh = schedulesStore.forceRefresh();
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'a', lastFiredAt: 20 });
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'b', lastFiredAt: 30 });
    for (const [runId, firedAt, lastFiredAt] of [['b', 30, 20], ['a', 20, 10]] as const) {
      handleSchedulerEvent({ type: 'deferred', scheduleId: 's1', runId, revertedFire: { firedAt, lastFiredAt } });
      handleSchedulerEvent({ type: 'changed', scheduleId: 's1' });
    }
    expect(schedulesStore.getSnapshot()).toEqual([original]);
    slow.resolve([{ ...original, lastFiredAt: captured }]);
    expect(await refresh).toEqual([original]);
    expect(listMock).toHaveBeenCalledTimes(3);
    const failed = expect(schedulesStore.pendingRefresh()).rejects.toThrow('offline');
    retry.reject(new Error('offline'));
    await failed;
    expect(schedulesStore.getSnapshot()).toEqual([original]);
  });

  it('merges a start during initial load with skip timing and respects a newer list row', async () => {
    const slow = Promise.withResolvers<Schedule[]>();
    listMock.mockReturnValueOnce(slow.promise);
    const initial = schedulesStore.ensure();
    handleSchedulerEvent({
      type: 'skipped', scheduleId: 's1', runId: 'skip', sessionId: '',
      lastFiredAt: 10, lastFinishedAt: 15, nextFireAt: 100,
    });
    handleSchedulerEvent({ type: 'fired', scheduleId: 's1', runId: 'a', lastFiredAt: 20 });
    handleSchedulerEvent({ type: 'fired', scheduleId: 's2', runId: 'b', lastFiredAt: 25 });
    slow.resolve([schedule1, { ...schedule2, lastFiredAt: 30 }]);
    expect(await initial).toEqual([
      { ...schedule1, lastFiredAt: 20, lastFinishedAt: 15, nextFireAt: 100 },
      { ...schedule2, lastFiredAt: 30 },
    ]);
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it('"skipped" patches schedule timestamps in-place without extra list IPC', async () => {
    await schedulesStore.ensure();
    const baseline = listMock.mock.calls.length;
    const notifySpy = vi.fn();
    schedulesStore.subscribe(notifySpy);

    handleSchedulerEvent({
      type: 'skipped',
      scheduleId: 's1',
      runId: 'r-skip',
      sessionId: '',
      lastFiredAt: 1000,
      lastFinishedAt: 1050,
      nextFireAt: 301050,
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(listMock).toHaveBeenCalledTimes(baseline);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(schedulesStore.getSnapshot()?.[0]).toMatchObject({
      id: 's1',
      lastFiredAt: 1000,
      lastFinishedAt: 1050,
      nextFireAt: 301050,
    });
  });

  it('clears the last slot on a persisted skip and retains that timing across a stale list response', async () => {
    const before = { ...schedule1, lastFinishedAt: 100, nextFireAt: 200 };
    listMock.mockResolvedValueOnce([before]);
    await schedulesStore.ensure();
    let finishRead!: (value: Schedule[]) => void;
    listMock.mockReturnValueOnce(new Promise<Schedule[]>((resolve) => { finishRead = resolve; }));
    const pending = schedulesStore.forceRefresh();
    const legacySkip = { type: 'skipped', scheduleId: 's1', runId: 'r-skip', sessionId: '' };
    handleSchedulerEvent(legacySkip);
    expect(schedulesStore.getSnapshot()?.[0]?.nextFireAt).toBe(200);

    handleSchedulerEvent({ ...legacySkip, lastFiredAt: 200, lastFinishedAt: 210 });
    expect(schedulesStore.getSnapshot()?.[0]?.nextFireAt).toBeUndefined();
    finishRead([before, schedule2]);
    expect(await pending).toEqual([
      { ...before, lastFiredAt: 200, lastFinishedAt: 210, nextFireAt: undefined },
      schedule2,
    ]);
    expect(listMock).toHaveBeenCalledTimes(2);
  });
});

describe('handleAuthStateChange', () => {
  it('isAuthenticated=false: clears cache/error, marks wasReset, notifies', async () => {
    await schedulesStore.ensure();
    expect(schedulesStore.getSnapshot()).not.toBeNull();

    const notifySpy = vi.fn();
    schedulesStore.subscribe(notifySpy);

    handleAuthStateChange({ isAuthenticated: false });

    expect(schedulesStore.getSnapshot()).toBeNull();
    expect(schedulesStore.getError()).toBeNull();
    expect(notifySpy).toHaveBeenCalled();
  });

  it('isAuthenticated=true: no-op (login does not clear cache)', async () => {
    await schedulesStore.ensure();
    const before = schedulesStore.getSnapshot();

    const notifySpy = vi.fn();
    schedulesStore.subscribe(notifySpy);

    handleAuthStateChange({ isAuthenticated: true });

    expect(schedulesStore.getSnapshot()).toBe(before);
    expect(notifySpy).not.toHaveBeenCalled();
  });

  it('cross-account: 账号 A 的 in-flight list 晚到,绝不能覆盖账号 B 的 cache ([阻断])', async () => {

    let resolveA!: (v: Schedule[]) => void;
    const deferredA = new Promise<Schedule[]>((res) => {
      resolveA = res;
    });
    const listA = vi.fn(() => deferredA);
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: listA, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });
    __resetStoreForTest();

    const pA = schedulesStore.ensure();
    expect(schedulesStore.getSnapshot()).toBeNull();

    handleAuthStateChange({ isAuthenticated: false });

    const listB = vi.fn(async () => [schedule2]);
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { schedule: { list: listB, onEvent: () => () => undefined } },
        onAuthStateChange: () => () => undefined,
      },
    });
    handleSchedulerEvent({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 0));
    expect(schedulesStore.getSnapshot()).toEqual([schedule2]);

    resolveA([schedule1]);
    await pA.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(schedulesStore.getSnapshot()).toEqual([schedule2]);
  });
});

describe('subscribe / unsubscribe', () => {
  it('subscribe returns an unsubscribe function that stops notifications', async () => {
    const notifySpy = vi.fn();
    const unsubscribe = schedulesStore.subscribe(notifySpy);

    await schedulesStore.ensure();
    expect(notifySpy).toHaveBeenCalledTimes(1);

    unsubscribe();
    await schedulesStore.forceRefresh();
    expect(notifySpy).toHaveBeenCalledTimes(1);
  });
});
