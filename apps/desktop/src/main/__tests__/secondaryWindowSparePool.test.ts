/**
 * secondaryWindowSparePool.test.ts
 * ---------------------------------------------------------------------------
 * 测试价值:
 * - 生产入口与可观察结果: SecondaryWindowSparePool 的完整生命周期（prewarm、markRendererReady、
 *   takeReadySpare、trackPresentation / markPresentationReady、兼容性失配淘汰、崩溃有界恢复、
 *   destroySpare / dispose）。
 * - Bug／规则依据: docs/dev-rules/electron-security-and-process-boundaries.md §3.1 统一辅助窗
 *   生命周期基线，以及「在新窗口打开」慢启动的预热池优化。
 * - 现有覆盖缺口: SecondaryWindowSparePool 为新增核心生命周期模块，此前无单元测试覆盖状态机、
 *   节流切换、首帧展示兜底与有界故障恢复。
 * - 最小失败输入: 纯依赖注入 Fake BrowserWindow + vi.useFakeTimers()。
 * - tier: unit。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, WebContents } from 'electron';

import {
  SecondaryWindowSparePool,
  type SecondaryWindowSpareCompatibility,
} from '../secondaryWindowSparePool.js';
import { isPrewarmedSecondaryWindow } from '../secondaryWindowRegistry.js';

interface FakeSpareWindow {
  win: BrowserWindow;
  webContents: WebContents;
  destroyed: boolean;
  destroyCalls: number;
  setBackgroundThrottling: ReturnType<typeof vi.fn>;
  emit: (event: string, ...args: unknown[]) => void;
  emitWebContents: (event: string, ...args: unknown[]) => void;
}

function createFakeSpareWindow(id: number): FakeSpareWindow {
  let destroyed = false;
  let destroyCalls = 0;
  const winListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const setBackgroundThrottling = vi.fn();

  const addListener = (
    map: Map<string, Array<(...args: unknown[]) => void>>,
    event: string,
    fn: (...args: unknown[]) => void,
  ) => {
    const list = map.get(event) ?? [];
    list.push(fn);
    map.set(event, list);
  };

  const addOnceListener = (
    map: Map<string, Array<(...args: unknown[]) => void>>,
    event: string,
    fn: (...args: unknown[]) => void,
  ) => {
    const wrapper = (...args: unknown[]) => {
      const list = map.get(event);
      if (list) {
        const idx = list.indexOf(wrapper);
        if (idx >= 0) list.splice(idx, 1);
      }
      fn(...args);
    };
    addListener(map, event, wrapper);
  };

  const emitFrom = (
    map: Map<string, Array<(...args: unknown[]) => void>>,
    event: string,
    ...args: unknown[]
  ) => {
    for (const fn of [...(map.get(event) ?? [])]) fn(...args);
  };

  const webContents = {
    id,
    isDestroyed: () => destroyed,
    setBackgroundThrottling,
    on: (event: string, fn: (...args: unknown[]) => void) => addListener(wcListeners, event, fn),
    once: (event: string, fn: (...args: unknown[]) => void) =>
      addOnceListener(wcListeners, event, fn),
  } as unknown as WebContents;

  const win = {
    id,
    webContents,
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyCalls += 1;
      if (destroyed) return;
      destroyed = true;
      emitFrom(winListeners, 'closed');
    },
    on: (event: string, fn: (...args: unknown[]) => void) => addListener(winListeners, event, fn),
    once: (event: string, fn: (...args: unknown[]) => void) =>
      addOnceListener(winListeners, event, fn),
  } as unknown as BrowserWindow;

  return {
    win,
    webContents,
    get destroyed() {
      return destroyed;
    },
    get destroyCalls() {
      return destroyCalls;
    },
    setBackgroundThrottling,
    emit: (event, ...args) => {
      if (event === 'closed') destroyed = true;
      emitFrom(winListeners, event, ...args);
    },
    emitWebContents: (event, ...args) => emitFrom(wcListeners, event, ...args),
  };
}

const DEFAULT_COMPAT: SecondaryWindowSpareCompatibility = {
  transparent: false,
  gpuFallback: false,
  swallowActivationClick: false,
};

function makeHarness(overrides?: {
  compatibility?: () => SecondaryWindowSpareCompatibility;
  isQuitting?: () => boolean;
  openFallbackTimeoutMs?: number;
  replenishDelayMs?: number;
  recoveryStabilityMs?: number;
  maxRecoveryAttempts?: number;
}) {
  let seq = 100;
  const created: FakeSpareWindow[] = [];
  const log = { info: vi.fn(), warn: vi.fn() };
  const pool = new SecondaryWindowSparePool({
    createSpareWindow: () => {
      const fake = createFakeSpareWindow(++seq);
      created.push(fake);
      return {
        win: fake.win,
        compatibility: overrides?.compatibility?.() ?? { ...DEFAULT_COMPAT },
      };
    },
    isQuitting: overrides?.isQuitting ?? (() => false),
    log,
    openFallbackTimeoutMs: overrides?.openFallbackTimeoutMs ?? 800,
    replenishDelayMs: overrides?.replenishDelayMs ?? 2_000,
    recoveryStabilityMs: overrides?.recoveryStabilityMs ?? 30_000,
    maxRecoveryAttempts: overrides?.maxRecoveryAttempts ?? 1,
  });
  return { pool, created, log };
}

describe('SecondaryWindowSparePool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('prewarms idempotently, gates takeReadySpare on renderer-ready, toggles throttling, and replenishes', () => {
    const { pool, created } = makeHarness();

    // 未启预热时 takeReadySpare 不创建 spare 也不触发后台补建
    expect(pool.takeReadySpare(DEFAULT_COMPAT)).toBeNull();
    vi.advanceTimersByTime(5_000);
    expect(created).toHaveLength(0);

    pool.prewarm();
    pool.prewarm(); // 幂等
    expect(created).toHaveLength(1);
    const first = created[0]!;
    expect(isPrewarmedSecondaryWindow(first.win)).toBe(true);
    expect(pool.hasSpareForTests()).toBe(true);
    expect(pool.hasReadySpareForTests()).toBe(false);

    // 尚未 renderer-ready 前不能消费
    expect(pool.takeReadySpare(DEFAULT_COMPAT)).toBeNull();

    // 错误 sender 上报无效
    const alien = createFakeSpareWindow(999);
    expect(pool.markRendererReady(alien.webContents)).toBe(false);

    // 正确 sender 上报后切回后台节流待命
    expect(pool.markRendererReady(first.webContents)).toBe(true);
    expect(first.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    expect(pool.hasReadySpareForTests()).toBe(true);

    // 消费热窗：摘除预热标记、临时关闭后台节流供隐藏导航提交首帧、并调度延迟补建
    const taken = pool.takeReadySpare(DEFAULT_COMPAT);
    expect(taken).toEqual({ win: first.win, assignmentId: 1 });
    expect(isPrewarmedSecondaryWindow(first.win)).toBe(false);
    expect(first.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    expect(pool.hasSpareForTests()).toBe(false);

    vi.advanceTimersByTime(1_999);
    expect(created).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(created).toHaveLength(2);
    expect(isPrewarmedSecondaryWindow(created[1]!.win)).toBe(true);

    pool.dispose();
  });

  it('reveals immediately on matching presentation-ready, ignores wrong sender/id, and falls back on timeout', () => {
    const { pool, created } = makeHarness({ openFallbackTimeoutMs: 500 });
    pool.prewarm();
    const first = created[0]!;
    pool.markRendererReady(first.webContents);
    const taken = pool.takeReadySpare(DEFAULT_COMPAT)!;

    const onReveal = vi.fn();
    pool.trackPresentation(taken.win, taken.assignmentId, onReveal);

    const alien = createFakeSpareWindow(888);
    expect(pool.markPresentationReady(alien.webContents, taken.assignmentId)).toBe(false);
    expect(pool.markPresentationReady(first.webContents, taken.assignmentId + 99)).toBe(false);
    expect(onReveal).not.toHaveBeenCalled();

    expect(pool.markPresentationReady(first.webContents, taken.assignmentId)).toBe(true);
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(onReveal).toHaveBeenCalledWith('presentation-ready');
    expect(first.setBackgroundThrottling).toHaveBeenLastCalledWith(true);

    // 超时不应重复展示
    vi.advanceTimersByTime(1_000);
    expect(onReveal).toHaveBeenCalledTimes(1);

    // 第二个窗口走兜底超时路径，确保不会永远卡在隐藏态
    vi.advanceTimersByTime(2_000);
    const second = created[1]!;
    pool.markRendererReady(second.webContents);
    const taken2 = pool.takeReadySpare(DEFAULT_COMPAT)!;
    const onReveal2 = vi.fn();
    pool.trackPresentation(taken2.win, taken2.assignmentId, onReveal2);

    vi.advanceTimersByTime(499);
    expect(onReveal2).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onReveal2).toHaveBeenCalledTimes(1);
    expect(onReveal2).toHaveBeenCalledWith('timeout');
    expect(second.setBackgroundThrottling).toHaveBeenLastCalledWith(true);

    pool.dispose();
  });

  it('discards incompatible spare windows and schedules a fresh replenish', () => {
    let compat: SecondaryWindowSpareCompatibility = { ...DEFAULT_COMPAT };
    const { pool, created } = makeHarness({ compatibility: () => ({ ...compat }) });

    pool.prewarm();
    const stale = created[0]!;
    pool.markRendererReady(stale.webContents);

    // 模拟透明/GPU/点击穿透偏好变化
    compat = { ...DEFAULT_COMPAT, transparent: true };
    expect(pool.takeReadySpare(compat)).toBeNull();
    expect(stale.destroyed).toBe(true);
    expect(isPrewarmedSecondaryWindow(stale.win)).toBe(false);

    vi.advanceTimersByTime(2_000);
    expect(created).toHaveLength(2);
    const fresh = created[1]!;
    pool.markRendererReady(fresh.webContents);
    expect(pool.takeReadySpare(compat)?.win).toBe(fresh.win);

    pool.dispose();
  });

  it('bounds automatic recovery after crashes and resets quota after the stability window', () => {
    const { pool, created } = makeHarness({
      replenishDelayMs: 1_000,
      recoveryStabilityMs: 10_000,
      maxRecoveryAttempts: 1,
    });

    pool.prewarm();
    expect(created).toHaveLength(1);
    // 第 1 次失败：消耗唯一自动恢复额度并触发补建
    created[0]!.emitWebContents('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'http://x', true);
    expect(created[0]!.destroyed).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(created).toHaveLength(2);

    // 第 2 次短时间内再崩：已达恢复上限，不再死循环重建
    created[1]!.emitWebContents('render-process-gone', {}, { reason: 'crashed' });
    expect(created[1]!.destroyed).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(created).toHaveLength(2);

    // 显式重新开窗恢复额度，并在稳定运行超过 recoveryStabilityMs 后也自动恢复额度
    expect(pool.takeReadySpare(DEFAULT_COMPAT)).toBeNull();
    vi.advanceTimersByTime(1_000);
    expect(created).toHaveLength(3);
    pool.markRendererReady(created[2]!.webContents);
    vi.advanceTimersByTime(10_000);
    created[2]!.emitWebContents('render-process-gone', {}, { reason: 'oom' });
    vi.advanceTimersByTime(1_000);
    expect(created).toHaveLength(4);

    // destroySpare 销毁待命窗且不自动重建
    pool.destroySpare();
    expect(created[3]!.destroyed).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(created).toHaveLength(4);

    pool.dispose();
  });
});
