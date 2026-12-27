import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRecentMainLoopOperations, resetMainLoopOperationsForTest } from '../eventLoopLagMonitorCore.js';
import { startMemoryLog } from '../../process-monitor/memory-log.js';
import { LinkTrafficMeter } from '../../device-link/linkTraffic.js';
import { createTaskActivityPublisher } from '../../device-link/taskActivity.js';
import { createGroupFastPolicySync } from '../../provider-group/fastPolicySyncCore.js';

describe('main loop timer operation tags', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMainLoopOperationsForTest();
  });

  afterEach(() => {
    resetMainLoopOperationsForTest();
    vi.useRealTimers();
  });

  it('records fixed timer tags when periodic callbacks run', async () => {
    const stopMemory = startMemoryLog({
      intervalMs: 1_000,
      memoryUsage: () => ({ rss: 1, heapUsed: 1, heapTotal: 1, external: 0, arrayBuffers: 0 }),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readRecentMainLoopOperations()).toContain('timer:memory-log');
    stopMemory();

    resetMainLoopOperationsForTest();
    const meter = new LinkTrafficMeter();
    const closeTraffic = meter.track('device-link', () => ({ sent: 1, received: 2 }));
    vi.advanceTimersByTime(2_000);
    expect(readRecentMainLoopOperations()).toContain('timer:link-traffic');
    closeTraffic();

    resetMainLoopOperationsForTest();
    const publisher = createTaskActivityPublisher(vi.fn(async () => {}), () => undefined);
    publisher.setOnline(true);
    vi.advanceTimersByTime(60_000);
    expect(readRecentMainLoopOperations()).toContain('timer:task-activity');
    publisher.dispose();

    resetMainLoopOperationsForTest();
    const sync = createGroupFastPolicySync({
      store: { outgoing: () => ({}), prepare: vi.fn(), acknowledge: vi.fn() } as never,
      readGroup: () => null,
      listGroups: () => ({}),
      eligible: () => false,
      ownerKey: () => 'owner',
      captureScope: () => () => {},
      invoke: async () => ({ ok: true }),
      receiveLocal: async () => {},
      notify: async () => {},
    });
    const stopSync = sync.start();
    vi.advanceTimersByTime(5_000);
    expect(readRecentMainLoopOperations()).toContain('timer:provider-policy-sync');
    stopSync();
  });
});
