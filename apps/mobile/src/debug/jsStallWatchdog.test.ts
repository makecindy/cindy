import { afterEach, describe, expect, it, vi } from 'vitest';

const appState = vi.hoisted(() => ({
  current: 'active',
  listeners: new Set<(state: string) => void>(),
}));

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return appState.current;
    },
    addEventListener: (_type: string, listener: (state: string) => void) => {
      appState.listeners.add(listener);
      return { remove: () => appState.listeners.delete(listener) };
    },
  },
}));

const { createSevereJsStallMonitor, startSevereJsStallMonitor, SEVERE_JS_STALL_COOLDOWN_MS } = await import('./jsStallWatchdog');
const { startStallWork, timedStallWork } = await import('./stallWork');
const foreground = await import('@/platform/appForegroundState');

function setup(active = true) {
  let now = 0;
  let foreground = active;
  const report = vi.fn();
  const monitor = createSevereJsStallMonitor({ now: () => now, isActive: () => foreground, report });
  return {
    monitor,
    report,
    tickAfter(ms: number) {
      now += ms;
      monitor.tick();
    },
    setActive(next: boolean) {
      foreground = next;
    },
  };
}

describe('severe JS stall monitor', () => {
  it('ignores ordinary ticks and short stalls', () => {
    const env = setup();
    env.tickAfter(1_000);
    env.tickAfter(4_000);
    expect(env.report).not.toHaveBeenCalled();
  });

  it('reports a severe stall once per cooldown window', () => {
    const env = setup();
    env.tickAfter(8_000);
    expect(env.report).toHaveBeenCalledWith(7_000);
    env.tickAfter(9_000);
    expect(env.report).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 60; i += 1) env.tickAfter(1_000);
    env.tickAfter(8_000);
    expect(env.report).toHaveBeenCalledTimes(2);
  });

  it('ignores background time and suspected process suspension', () => {
    const env = setup(false);
    env.tickAfter(30_000);
    env.setActive(true);
    env.tickAfter(200_000);
    expect(env.report).not.toHaveBeenCalled();
  });

  it('suppresses gaps at 45s or when wall clock jumps ahead of monotonic time', () => {
    let mono = 0;
    let wall = 100_000;
    const report = vi.fn();
    const monitor = createSevereJsStallMonitor({
      now: () => mono,
      wallNow: () => wall,
      isActive: () => true,
      report,
    });
    mono += 46_000;
    wall += 46_000;
    monitor.tick();
    expect(report).not.toHaveBeenCalled();

    mono += 8_000;
    wall += 25_000;
    monitor.tick();
    expect(report).not.toHaveBeenCalled();

    mono += 8_000;
    wall += 8_000;
    monitor.tick();
    expect(report).toHaveBeenCalledExactlyOnceWith(7_000);
  });
});

describe('severe JS stall monitor lifecycle', () => {
  let clock = 0;

  function changeAppState(next: string) {
    appState.current = next;
    for (const listener of [...appState.listeners]) listener(next);
  }

  function start() {
    clock = 0;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const report = vi.fn();
    const stop = startSevereJsStallMonitor(report);
    return { report, stop };
  }

  function tickAfter(ms: number) {
    clock += ms;
    vi.advanceTimersByTime(1_000);
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    foreground.resetAppForegroundStateForTests();
    appState.current = 'active';
    appState.listeners.clear();
  });

  it('stops ticking off-foreground so a timer flushed on resume cannot report suspended time', () => {
    const { report, stop } = start();
    expect(vi.getTimerCount()).toBe(1);
    changeAppState('background');
    expect(vi.getTimerCount()).toBe(0);
    appState.current = 'active';
    tickAfter(12_000);
    expect(report).not.toHaveBeenCalled();
    changeAppState('active');
    expect(vi.getTimerCount()).toBe(1);
    tickAfter(1_000);
    expect(report).not.toHaveBeenCalled();
    tickAfter(8_000);
    expect(report).toHaveBeenCalledWith(7_000);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(appState.listeners.size).toBe(0);
  });

  it('starts only once the effective foreground state becomes active', () => {
    appState.current = 'background';
    const { report, stop } = start();
    expect(vi.getTimerCount()).toBe(0);
    tickAfter(9_000);
    expect(report).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + foreground.BACKGROUND_TOUCH_SETTLE_MS);
    expect(foreground.noteUserForegroundInteraction('touch')).toBe(true);
    tickAfter(1_000);
    expect(report).not.toHaveBeenCalled();
    tickAfter(9_000);
    expect(report).toHaveBeenCalledWith(8_000);
    stop();
  });
});

it('reads long tasks only for qualifying stalls and reports the longest one', () => {
  let now = 0;
  const reportHealth = vi.fn();
  const readLongTaskMs = vi.fn((from: number, to: number) => (to - from === 2300 ? undefined : 400));
  const monitor = createSevereJsStallMonitor({ now: () => now, report: vi.fn(), reportHealth, readLongTaskMs, isActive: () => true });
  const tick = (stall: number) => { now += 1_000 + stall; monitor.tick(); };
  tick(0);
  tick(900);
  tick(6000);
  tick(50_000);
  expect(readLongTaskMs).not.toHaveBeenCalled();
  monitor.resetBaseline();
  const base = now;
  tick(1100);
  tick(2300);
  tick(1200);
  expect(readLongTaskMs.mock.calls.map((range) => range.map((at) => at - base))).toEqual([[1000, 2100], [3100, 5400], [6400, 7600]]);
  expect(reportHealth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durationMs: 2300, longTaskMs: undefined }));
  tick(1100);
  expect(readLongTaskMs).toHaveBeenCalledTimes(3);
});

it('samples through one unregistered observer across foreground visits and restarts', () => {
  let now = 0;
  let tick!: () => void;
  let change!: (state: 'active' | 'background') => void;
  let constructed = 0;
  let registered = 0;
  vi.stubGlobal('PerformanceObserver', class {
    static supportedEntryTypes = ['longtask'];
    constructor() { constructed += 1; }
    observe() { registered += 1; }
    disconnect() { registered -= 1; }
    takeRecords() { return [{ startTime: now - 2000, duration: 2000 }]; }
  });
  const reportHealth = vi.fn();
  const start = () => startSevereJsStallMonitor(vi.fn(), {
    now: () => now,
    getAppState: () => 'active',
    subscribeAppState(listener) { change = listener; return { remove: vi.fn() }; },
    setInterval(callback) { tick = callback; return 1; },
    clearInterval: vi.fn(),
  }, { reportHealth });
  const frame = timedStallWork('frameHandleMs', () => { now += 500; });
  const stallThreeTimes = () => {
    for (const ms of [3300, 2100, 2200]) {
      now += ms;
      tick();
      expect(registered).toBe(0);
    }
  };
  let stop = start();
  try {
    for (let visit = 1; visit <= 3; visit += 1) {
      stallThreeTimes();
      expect(reportHealth).toHaveBeenCalledTimes(visit);
      expect(reportHealth).toHaveBeenLastCalledWith({ code: 'JS_STALL_BURST', durationMs: 2300, stallCount: 3,
        foregroundElapsedMs: 7600, longTaskMs: 2000,
        home_restore: 0, home_build: 0, store_notify: 0, code_lex: 0, history_fit: 0, history_json: 0, history_fs: 0,
        history_compare: 0, react_render: NaN, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0, longestCallMs: {} });
      frame();
      change('background');
      now += 120_000;
      change('active');
    }
    stop();
    stop = start();
    stallThreeTimes();
    expect(reportHealth).toHaveBeenCalledTimes(4);
    expect(constructed).toBe(1);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it('detects repeated foreground stalls below five seconds, isolating suspends and limiting reports', () => {
  let now = 0;
  const report = vi.fn();
  const reportHealth = vi.fn();
  const monitor = createSevereJsStallMonitor({ now: () => now, report, reportHealth, isActive: () => true });
  const tick = (stall: number) => { now += 1_000 + stall; monitor.tick(); };
  tick(1100);
  tick(1300);
  monitor.resetBaseline();
  tick(1250);
  tick(50_000);
  tick(1100);
  tick(1200);
  expect(reportHealth).not.toHaveBeenCalled();
  tick(2900);
  expect(reportHealth).toHaveBeenCalledExactlyOnceWith({ code: 'JS_STALL_BURST', durationMs: 2900,
    stallCount: 3, foregroundElapsedMs: 8200 });
  tick(5000);
  tick(2000);
  tick(2000);
  tick(2000);
  expect(report).toHaveBeenCalledExactlyOnceWith(5000);
  expect(reportHealth).toHaveBeenCalledTimes(1);
});

it('pairs each reported delay with its own phase totals and only reads severe tasks after cooldown checks', () => {
  let now = 0;
  const work = startStallWork(() => now);
  const report = vi.fn();
  const reportHealth = vi.fn();
  const readLongTaskMs = vi.fn((from: number, to: number) => to - from - 10);
  const monitor = createSevereJsStallMonitor({
    now: () => now, isActive: () => true, report, reportHealth, readLongTaskMs, takeWork: work.take,
  });
  const tick = (ms: number, key: 'home_restore' | 'history_fs') => {
    timedStallWork(key, () => { now += ms; })();
    monitor.tick();
  };
  try {
    tick(2200, 'home_restore');
    tick(4200, 'history_fs');
    tick(2300, 'home_restore');
    expect(reportHealth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      durationMs: 3200, longTaskMs: 3190, history_fs: 4200, home_restore: 0,
    }));
    tick(8700, 'home_restore');
    tick(9900, 'history_fs');
    expect(report).toHaveBeenCalledExactlyOnceWith(7700, expect.objectContaining({
      longTaskMs: 7690, home_restore: 8700, history_fs: 0,
    }));
    expect(readLongTaskMs).toHaveBeenCalledTimes(4);
  } finally {
    work.stop();
  }
});
