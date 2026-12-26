import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVideoSettlementScheduler, type VideoSettlementSchedulerPorts } from '../gatewayVideoSettlementScheduler.js';
import type { GatewayVideoSettlementRecord } from '../gatewayVideoSettlementRecord.js';

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(30_000);
  let current = true;
  let record: GatewayVideoSettlementRecord | null = {
    binding: { owner: 'owner', taskId: 'task', model: 'video', gatewayOrigin: 'https://gateway.example',
      pollPath: '/v1/videos/task', createdAt: 0 },
    settlement: { ref: 'ref', state: 'pending', currency: 'USD' }, observedAt: 0, attempt: 0, nextCheckAt: 30_000,
  };
  const ports = {
    now: Date.now, isCurrent: () => current,
    getNextDue: vi.fn(async (now: number) => record?.nextCheckAt !== null && record && record.nextCheckAt <= now ? record : null),
    getNextCheckAt: vi.fn(async () => record?.nextCheckAt ?? null),
    fetch: vi.fn<VideoSettlementSchedulerPorts['fetch']>(async () => ({ projection: { mode: 'unknown' } })),
    observe: vi.fn<VideoSettlementSchedulerPorts['observe']>(async () => 'pending'),
    defer: vi.fn<VideoSettlementSchedulerPorts['defer']>(async (previous, next) => { record = { ...previous, ...next }; }),
    onError: vi.fn(),
  };
  return { ports, scheduler: createVideoSettlementScheduler(ports), clear: () => { record = null; },
    changeOwner: () => { current = false; } };
}

afterEach(() => vi.useRealTimers());

describe('video settlement scheduler', () => {
  it('resumes a due record and backs off without multiple in-flight queries when repeatedly woken', async () => {
    const { ports, scheduler } = fixture();
    let resolve!: (value: Awaited<ReturnType<VideoSettlementSchedulerPorts['fetch']>>) => void;
    ports.fetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    scheduler.wake(); scheduler.wake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    resolve({ projection: { mode: 'unknown' }, retryAt: 120_000 });
    await vi.advanceTimersByTimeAsync(0);
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(79_999);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('stays idle without a pending record and cancels work on account change', async () => {
    const { ports, scheduler, changeOwner, clear } = fixture();
    clear();
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(ports.fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    changeOwner();
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(ports.fetch).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('does not write a query result after stop and leaves no timer', async () => {
    const { ports, scheduler } = fixture();
    let resolve!: (value: Awaited<ReturnType<VideoSettlementSchedulerPorts['fetch']>>) => void;
    ports.fetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    const [, signal] = ports.fetch.mock.calls[0];
    scheduler.stop();
    expect(signal?.aborted).toBe(true);
    resolve({ projection: { mode: 'unknown' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(ports.observe).not.toHaveBeenCalled();
    expect(ports.defer).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
