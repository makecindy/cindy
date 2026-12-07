import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  createRemoteSessionSyncEngine,
  type RemoteSyncEngineDeps,
  type RemoteSyncTarget,
} from '@/features/cc-agent/hooks/useRemoteSessionSync';

const DEBOUNCE = 100;
const SID = 's1';
const DEV = 'dev-A';

function setup(target: RemoteSyncTarget = { sessionId: SID, deviceId: DEV }) {
  const deps = {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    reconcile: vi.fn(),
    refreshList: vi.fn(),
    debounceMs: DEBOUNCE,
  } satisfies RemoteSyncEngineDeps;
  const engine = createRemoteSessionSyncEngine(() => target, deps);
  return { engine, deps };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('createRemoteSessionSyncEngine', () => {
  it('keeps an offline running view quiet and resumes using the existing recovery path', async () => {
    let available = false;
    const deps = { canRead: () => available, subscribe: vi.fn(), unsubscribe: vi.fn(), reconcile: vi.fn(),
      refreshList: vi.fn(), getLastEventAt: () => 0, isRunningNow: () => true,
      queryTurnRunning: vi.fn(async () => true), finalize: vi.fn(), reconcileForce: vi.fn(),
      onSuspectStall: vi.fn(), stallThresholdMs: 1, watchdogIntervalMs: 10 };
    const engine = createRemoteSessionSyncEngine(() => ({ sessionId: SID, deviceId: DEV }), deps);
    engine.subscribeHeavy(); engine.reconcileOnMount(); engine.startWatchdog();
    engine.handleFocus(); engine.resync();
    await vi.advanceTimersByTimeAsync(2_000);
    for (const call of [deps.subscribe, deps.reconcile, deps.queryTurnRunning, deps.refreshList, deps.onSuspectStall]) {
      expect(call).not.toHaveBeenCalled();
    }
    available = true;
    engine.handleOnline();
    await vi.advanceTimersByTimeAsync(200);
    expect(deps.subscribe).toHaveBeenCalled();
    expect(deps.reconcile).toHaveBeenCalled();
    engine.dispose();
  });
  it('subscribeHeavy 订阅正确重 topic;无 device/session → no-op', () => {
    const { engine, deps } = setup();
    engine.subscribeHeavy();
    expect(deps.subscribe).toHaveBeenCalledWith(DEV, ['session:s1']);

    const local = setup({ sessionId: SID, deviceId: undefined });
    local.engine.subscribeHeavy();
    expect(local.deps.subscribe).not.toHaveBeenCalled();
  });

  it('handleOnline(WS 重连):重订阅 + 去抖后对账', () => {
    const { engine, deps } = setup();
    engine.handleOnline();
    expect(deps.subscribe).toHaveBeenCalledWith(DEV, ['session:s1']);
    expect(deps.reconcile).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledWith('s1');
  });

  it('handlePresence:仅本会话设备 + online 生效', () => {
    const { engine, deps } = setup();
    engine.handlePresence('dev-OTHER', true);
    engine.handlePresence(DEV, false);
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.subscribe).not.toHaveBeenCalled();
    expect(deps.reconcile).not.toHaveBeenCalled();

    engine.handlePresence(DEV, true);
    expect(deps.subscribe).toHaveBeenCalledWith(DEV, ['session:s1']);
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledTimes(1);
  });

  it('turn 结束(true→false)边沿对账;false→false / false→true 不触发', () => {
    const { engine, deps } = setup();
    engine.handleRunningChange(true);
    engine.handleRunningChange(false);
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledTimes(1);

    deps.reconcile.mockClear();
    engine.handleRunningChange(false);
    engine.handleRunningChange(true);
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).not.toHaveBeenCalled();
  });

  it('primeRunning:mount-mid-run(初始 running=true)后第一次 false 才算 turn 结束', () => {
    const { engine, deps } = setup();
    engine.primeRunning(true);
    engine.handleRunningChange(false);
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledTimes(1);
  });

  it('handleFocus → 对账', () => {
    const { engine, deps } = setup();
    engine.handleFocus();
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledTimes(1);
  });

  it('去抖:窗口内多触发源合并成一次对账', () => {
    const { engine, deps } = setup();
    engine.handleOnline();
    engine.handleFocus();
    engine.handlePresence(DEV, true);
    engine.handleRunningChange(true);
    engine.handleRunningChange(false);
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledTimes(1);

    engine.handleFocus();
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledTimes(2);
  });

  it('resync:重订阅 + 对账 + 重拉列表', () => {
    const { engine, deps } = setup();
    engine.resync();
    expect(deps.subscribe).toHaveBeenCalledWith(DEV, ['session:s1']);
    expect(deps.refreshList).toHaveBeenCalledWith(DEV);
    vi.advanceTimersByTime(DEBOUNCE);
    expect(deps.reconcile).toHaveBeenCalledWith('s1');
  });

  it('dispose:退订 + 清 pending 定时器(之后不再对账)', () => {
    const { engine, deps } = setup();
    engine.handleFocus();
    engine.dispose();
    expect(deps.unsubscribe).toHaveBeenCalledWith(DEV, ['session:s1']);
    vi.advanceTimersByTime(DEBOUNCE * 5);
    expect(deps.reconcile).not.toHaveBeenCalled();
  });

  it('无看门狗 deps → startWatchdog 是 dormant no-op', async () => {
    const { engine, deps } = setup();
    engine.startWatchdog();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deps.reconcile).not.toHaveBeenCalled();
  });
});

const STALL_MS = 1000;
const TICK_MS = 100;

function setupWatchdog(overrides: Partial<RemoteSyncEngineDeps> = {}) {
  let nowMs = 0;
  let running = true;
  const deps = {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    reconcile: vi.fn(),
    refreshList: vi.fn(),
    debounceMs: DEBOUNCE,
    now: () => nowMs,
    getLastEventAt: vi.fn((): number | undefined => undefined),
    isRunningNow: vi.fn(() => running),
    queryTurnRunning: vi.fn(async (): Promise<boolean> => false),
    finalize: vi.fn(() => {
      running = false;
    }),
    reconcileForce: vi.fn(),
    onSuspectStall: vi.fn(),
    onRecovered: vi.fn(),
    stallThresholdMs: STALL_MS,
    watchdogIntervalMs: TICK_MS,
    ...overrides,
  } satisfies RemoteSyncEngineDeps;
  const target: RemoteSyncTarget = { sessionId: SID, deviceId: DEV };
  const engine = createRemoteSessionSyncEngine(() => target, deps);
  return {
    engine,
    deps,
    setNow: (n: number) => {
      nowMs = n;
    },
    setRunning: (r: boolean) => {
      running = r;
    },
  };
}

describe('createRemoteSessionSyncEngine — stall 看门狗', () => {
  it.each([false, true, 'unreachable'] as const)('checks host turn state after content recovery: %s', async (hostState) => {
    const { engine, deps } = setupWatchdog({
      getLastEventAt: () => 0,
      queryTurnRunning: vi.fn(async () => {
        if (hostState === 'unreachable') throw new Error('offline');
        return hostState;
      }),
    });
    engine.startWatchdog();
    engine.handleContentRecovered();
    engine.handleContentRecovered();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.queryTurnRunning).toHaveBeenCalledTimes(1);
    expect(deps.finalize).toHaveBeenCalledTimes(hostState === false ? 1 : 0);
    expect(deps.reconcileForce).toHaveBeenCalledTimes(hostState === false ? 1 : 0);
    engine.dispose();
  });

  it('lastEventAt 新鲜(静默 < 阈值)→ 不触发恢复', async () => {
    const { engine, deps, setNow } = setupWatchdog();
    engine.startWatchdog();
    setNow(STALL_MS - 1);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(deps.queryTurnRunning).not.toHaveBeenCalled();
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  it('isRunning + 静默 ≥ 阈值 → 重订阅 → 查询 →(not-running)→ finalize + 强制对账(按序)', async () => {
    const { engine, deps, setNow } = setupWatchdog();
    engine.startWatchdog();
    setNow(STALL_MS * 2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(deps.subscribe).toHaveBeenCalledWith(DEV, ['session:s1']);
    expect(deps.queryTurnRunning).toHaveBeenCalledWith(SID);
    expect(deps.reconcileForce).toHaveBeenCalledWith(SID);
    const order = (f: unknown): number =>
      (f as { mock: { invocationCallOrder: number[] } }).mock.invocationCallOrder[0];
    expect(order(deps.subscribe)).toBeLessThan(order(deps.queryTurnRunning));
    expect(order(deps.queryTurnRunning)).toBeLessThan(order(deps.reconcileForce));
  });

  it('被控端 not-running → finalize 恰一次(收尾后 isRunning=false,后续 tick 不再触发)', async () => {
    const { engine, deps, setNow } = setupWatchdog();
    engine.startWatchdog();
    setNow(STALL_MS * 2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(deps.finalize).toHaveBeenCalledTimes(1);
    expect(deps.reconcileForce).toHaveBeenCalledWith(SID);
    await vi.advanceTimersByTimeAsync(TICK_MS * 5);
    expect(deps.finalize).toHaveBeenCalledTimes(1);
  });

  it('被控端仍在跑 → 不 finalize,backoff 后再核', async () => {
    const { engine, deps, setNow } = setupWatchdog({
      queryTurnRunning: vi.fn(async (): Promise<boolean> => true),
    });
    engine.startWatchdog();
    setNow(STALL_MS * 2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    expect(deps.finalize).not.toHaveBeenCalled();
    expect(deps.reconcileForce).not.toHaveBeenCalled();
    expect((deps.queryTurnRunning as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('恢复(查询成功连上被控端)→ onRecovered 清残留兜底态,不 finalize(仍在跑)', async () => {
    const { engine, deps, setNow } = setupWatchdog({
      queryTurnRunning: vi.fn(async (): Promise<boolean> => true),
    });
    engine.startWatchdog();
    setNow(STALL_MS * 2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(deps.onRecovered).toHaveBeenCalledWith(SID);
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  it('恢复(新事件到达,静默重置)→ onRecovered 清残留兜底态', async () => {
    const { engine, deps, setNow } = setupWatchdog();
    engine.startWatchdog();
    (deps.getLastEventAt as ReturnType<typeof vi.fn>).mockReturnValue(STALL_MS * 2 - 1);
    setNow(STALL_MS * 2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(deps.onRecovered).toHaveBeenCalledWith(SID);
    expect(deps.queryTurnRunning).not.toHaveBeenCalled();
  });

  it('查询失败(不可达/旧端/超时)→ onSuspectStall,不 auto-finalize', async () => {
    const { engine, deps, setNow } = setupWatchdog({
      queryTurnRunning: vi.fn(async (): Promise<boolean> => {
        throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] unreachable');
      }),
    });
    engine.startWatchdog();
    setNow(STALL_MS * 2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(deps.onSuspectStall).toHaveBeenCalledWith(SID);
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  it('dispose 后看门狗停止(不再查询 / finalize)', async () => {
    const { engine, deps, setNow } = setupWatchdog();
    engine.startWatchdog();
    setNow(STALL_MS * 2);
    engine.dispose();
    await vi.advanceTimersByTimeAsync(TICK_MS * 5);
    expect(deps.queryTurnRunning).not.toHaveBeenCalled();
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  it('查询 await 期间 dispose → 迟到结果丢弃(不 finalize / 不弹兜底,防错挂到新会话)', async () => {
    let resolveQuery!: (v: boolean) => void;
    const deferred = new Promise<boolean>((res) => {
      resolveQuery = res;
    });
    const { engine, deps, setNow } = setupWatchdog({
      queryTurnRunning: vi.fn(() => deferred),
    });
    engine.startWatchdog();
    setNow(STALL_MS * 2);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(deps.queryTurnRunning).toHaveBeenCalledTimes(1);
    engine.dispose();
    resolveQuery(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.finalize).not.toHaveBeenCalled();
    expect(deps.onSuspectStall).not.toHaveBeenCalled();
  });
});

const MOUNT_DELAY = 1000;

describe('createRemoteSessionSyncEngine — reconcileOnMount', () => {
  it('isRunning=true + 延迟后仍 running → 查询被控端 → not-running → finalize + 强制对账', async () => {
    const { engine, deps } = setupWatchdog();
    engine.primeRunning(true);
    engine.startWatchdog();
    engine.reconcileOnMount();
    await vi.advanceTimersByTimeAsync(MOUNT_DELAY - 1);
    expect(deps.queryTurnRunning).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.queryTurnRunning).toHaveBeenCalledTimes(1);
    expect(deps.finalize).toHaveBeenCalledTimes(1);
    expect(deps.reconcileForce).toHaveBeenCalledTimes(1);
  });

  it('延迟期间 isRunning 变 false(正常 done 到达)→ 不查询', async () => {
    const { engine, deps, setRunning } = setupWatchdog();
    engine.primeRunning(true);
    engine.startWatchdog();
    engine.reconcileOnMount();
    await vi.advanceTimersByTimeAsync(500);
    setRunning(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(deps.queryTurnRunning).not.toHaveBeenCalled();
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  it('isRunning=false → reconcileOnMount 立即 no-op', async () => {
    const { engine, deps, setRunning } = setupWatchdog();
    setRunning(false);
    engine.primeRunning(false);
    engine.startWatchdog();
    engine.reconcileOnMount();
    await vi.advanceTimersByTimeAsync(MOUNT_DELAY * 2);
    expect(deps.queryTurnRunning).not.toHaveBeenCalled();
  });

  it('dispose 后 mount reconcile 定时器被清(不再查询)', async () => {
    const { engine, deps } = setupWatchdog();
    engine.primeRunning(true);
    engine.startWatchdog();
    engine.reconcileOnMount();
    engine.dispose();
    await vi.advanceTimersByTimeAsync(MOUNT_DELAY * 2);
    expect(deps.queryTurnRunning).not.toHaveBeenCalled();
  });

  it('无看门狗 deps → reconcileOnMount 是 no-op', async () => {
    const { engine, deps } = setup();
    engine.primeRunning(true);
    engine.reconcileOnMount();
    await vi.advanceTimersByTimeAsync(MOUNT_DELAY * 2);
    expect(deps.reconcile).not.toHaveBeenCalled();
  });
});
