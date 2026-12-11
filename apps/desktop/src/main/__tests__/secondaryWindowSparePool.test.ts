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
    isVisible: () => false,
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
}) {
  let seq = 100;
  const created: FakeSpareWindow[] = [];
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
    openFallbackTimeoutMs: overrides?.openFallbackTimeoutMs ?? 800,
    replenishDelayMs: overrides?.replenishDelayMs ?? 2_000,
    recoveryStabilityMs: overrides?.recoveryStabilityMs ?? 30_000,
  });
  return { pool, created };
}

describe('SecondaryWindowSparePool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('prewarms idempotently, gates assignReadySpare on renderer-ready, toggles throttling, and replenishes', () => {
    const { pool, created } = makeHarness();

    expect(pool.assignReadySpare(DEFAULT_COMPAT, vi.fn())).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(created).toHaveLength(0);

    pool.prewarm();
    pool.prewarm();
    expect(created).toHaveLength(1);
    const first = created[0]!;
    expect(isPrewarmedSecondaryWindow(first.win)).toBe(true);

    expect(pool.assignReadySpare(DEFAULT_COMPAT, vi.fn())).toBe(false);

    const alien = createFakeSpareWindow(999);
    expect(pool.markRendererReady(alien.webContents)).toBe(false);

    expect(pool.markRendererReady(first.webContents)).toBe(true);
    expect(first.setBackgroundThrottling).toHaveBeenLastCalledWith(true);

    const assign = vi.fn(() => vi.fn());
    expect(pool.assignReadySpare(DEFAULT_COMPAT, assign)).toBe(true);
    expect(assign).toHaveBeenCalledExactlyOnceWith(first.win, 1);
    expect(isPrewarmedSecondaryWindow(first.win)).toBe(false);
    expect(first.setBackgroundThrottling).toHaveBeenLastCalledWith(false);

    expect(pool.markPresentationReady(first.webContents, 1)).toBe(true);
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
    const onReveal = vi.fn();
    expect(pool.assignReadySpare(DEFAULT_COMPAT, () => onReveal)).toBe(true);

    const alien = createFakeSpareWindow(888);
    expect(pool.markPresentationReady(alien.webContents, 1)).toBe(false);
    expect(pool.markPresentationReady(first.webContents, 99)).toBe(false);
    expect(onReveal).not.toHaveBeenCalled();

    expect(pool.markPresentationReady(first.webContents, 1)).toBe(true);
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(onReveal).toHaveBeenCalledWith('presentation-ready');
    expect(first.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    const preventDefault = vi.fn();
    first.emit('close', { preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(onReveal).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    const second = created[1]!;
    pool.markRendererReady(second.webContents);
    const onReveal2 = vi.fn();
    expect(pool.assignReadySpare(DEFAULT_COMPAT, () => onReveal2)).toBe(true);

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

    compat = { ...DEFAULT_COMPAT, transparent: true };
    expect(pool.assignReadySpare(compat, vi.fn())).toBe(false);
    expect(stale.destroyed).toBe(true);
    expect(isPrewarmedSecondaryWindow(stale.win)).toBe(false);

    vi.advanceTimersByTime(2_000);
    expect(created).toHaveLength(2);
    const fresh = created[1]!;
    pool.markRendererReady(fresh.webContents);
    const assign = vi.fn(() => vi.fn());
    expect(pool.assignReadySpare(compat, assign)).toBe(true);
    expect(assign).toHaveBeenCalledExactlyOnceWith(fresh.win, 1);

    pool.dispose();
  });

  it('bounds automatic recovery after crashes and resets quota after the stability window', () => {
    const { pool, created } = makeHarness({
      replenishDelayMs: 1_000,
      recoveryStabilityMs: 10_000,
    });

    pool.prewarm();
    expect(created).toHaveLength(1);
    created[0]!.emitWebContents('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'http://x', true);
    expect(created[0]!.destroyed).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(created).toHaveLength(2);

    created[1]!.emitWebContents('render-process-gone', {}, { reason: 'crashed' });
    expect(created[1]!.destroyed).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(created).toHaveLength(2);

    expect(pool.assignReadySpare(DEFAULT_COMPAT, vi.fn())).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(created).toHaveLength(3);
    pool.markRendererReady(created[2]!.webContents);
    vi.advanceTimersByTime(10_000);
    created[2]!.emitWebContents('render-process-gone', {}, { reason: 'oom' });
    vi.advanceTimersByTime(1_000);
    expect(created).toHaveLength(4);

    pool.destroySpare();
    expect(created[3]!.destroyed).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(created).toHaveLength(4);

    pool.dispose();
  });
});
