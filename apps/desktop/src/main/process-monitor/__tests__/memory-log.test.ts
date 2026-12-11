import { describe, expect, it } from 'vitest';

import { createEventLoopDelayCounters, formatMemorySample } from '../memory-log.js';

const MB = 1024 * 1024;

describe('formatMemorySample', () => {
  it('groups processes by type largest first and never includes names', () => {
    const metrics = [
      { type: 'Browser', memory: { workingSetSize: 1720 * 1024 } },
      { type: 'Tab', memory: { workingSetSize: 180 * 1024 }, name: 'Secret task title' },
      { type: 'Tab', memory: { workingSetSize: 1366 * 1024 } },
      { type: 'Utility', memory: { workingSetSize: 49 * 1024 }, serviceName: 'plugin-private-id' },
    ];
    const line = formatMemorySample(
      { rss: 1720 * MB, heapUsed: 640 * MB, heapTotal: 700 * MB, external: 85 * MB, arrayBuffers: 40 * MB },
      metrics,
      { mcpBridgeSessions: 66 },
    );
    expect(line).toBe(
      'sample main{rss=1720 heapUsed=640 heapTotal=700 external=85 arrayBuffers=40} ' +
        'processes=4 total=3315 mcpBridgeSessions=66 Browser=1720 Tab=1366,180 Utility=49 (MB)',
    );
  });
});

describe('createEventLoopDelayCounters', () => {
  it('reports whole milliseconds for the current window and starts a new one', () => {
    let resets = 0;
    const histogram = {
      percentile: (p: number) => (p === 99 ? 41_600_000 : 0),
      max: 9_871_200_000,
      reset: () => { resets += 1; },
      disable: () => true,
    };
    const counters = createEventLoopDelayCounters(histogram).counters();
    expect(counters).toEqual({ eventLoopDelayP99Ms: 42, eventLoopDelayMaxMs: 9871 });
    expect(resets).toBe(1);
    expect(formatMemorySample(
      { rss: 0, heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0 }, [], counters,
    )).toContain('eventLoopDelayP99Ms=42 eventLoopDelayMaxMs=9871 ');
  });
});
