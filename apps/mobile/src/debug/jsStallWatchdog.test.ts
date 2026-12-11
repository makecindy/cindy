import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: vi.fn() } }));

const { createSevereJsStallMonitor, SEVERE_JS_STALL_COOLDOWN_MS } = await import('./jsStallWatchdog');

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
