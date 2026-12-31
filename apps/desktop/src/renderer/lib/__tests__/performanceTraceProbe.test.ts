import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectTraceEvent } from '../../../main/performance-trace/report';
import type { PerformanceTraceEvent } from '../../../shared/performanceTrace';
import { installPerformanceTraceProbe } from '../performanceTraceProbe';

const TIME_ORIGIN = 1_700_000_000_000;
const MONOTONIC_NOW = 60_000;
const emitters = new Map<string, (entries: object[]) => void>();

class FakePerformanceObserver {
  private readonly callback: (list: { getEntries: () => object[] }) => void;
  constructor(callback: (list: { getEntries: () => object[] }) => void) {
    this.callback = callback;
  }
  observe({ type }: { type: string }) {
    emitters.set(type, (entries) => this.callback({ getEntries: () => entries }));
  }
  disconnect() {}
}

describe('performance trace probe timestamps', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.stubGlobal('performance', { timeOrigin: TIME_ORIGIN, now: () => MONOTONIC_NOW });
    vi.stubGlobal('PerformanceObserver', FakePerformanceObserver);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  });
  afterEach(() => {
    emitters.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    ['no sleep', 0],
    ['ten minutes of sleep', 10 * 60_000],
    ['eight hours of sleep', 8 * 60 * 60_000],
  ])('keeps long-task and input events in the recording window after %s', (_name, sleptMs) => {
    const now = TIME_ORIGIN + MONOTONIC_NOW + sleptMs;
    const recordingStart = now - 5_000;
    vi.setSystemTime(now);
    const sent: PerformanceTraceEvent[] = [];
    const uninstall = installPerformanceTraceProbe((events) => sent.push(...events));

    emitters.get('longtask')!([{ startTime: MONOTONIC_NOW - 400, duration: 120 }]);
    emitters.get('event')!([
      {
        name: 'click',
        startTime: MONOTONIC_NOW - 200,
        duration: 80,
        processingStart: MONOTONIC_NOW - 170,
        processingEnd: MONOTONIC_NOW - 150,
      },
    ]);
    uninstall();

    const projected = sent
      .filter((event) => event.kind !== 'visibility')
      .map((event) => projectTraceEvent(event, recordingStart, now));
    expect(projected).toEqual([
      { at: now - 400, kind: 'long-task', label: 'main-thread', durationMs: 120 },
      {
        at: now - 200,
        kind: 'input',
        label: 'click',
        durationMs: 80,
        inputDelayMs: 30,
        processingMs: 20,
      },
    ]);
  });
});
