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
    env.tickAfter(SEVERE_JS_STALL_COOLDOWN_MS);
    expect(env.report).toHaveBeenCalledTimes(2);
  });

  it('ignores background time and suspected process suspension', () => {
    const env = setup(false);
    env.tickAfter(30_000);
    env.setActive(true);
    env.tickAfter(200_000);
    expect(env.report).not.toHaveBeenCalled();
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
