import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '../protocol.js';
import { readViewPackageBlocks, ViewPackageBlockQueue, waitForViewPackageTransfer } from '../viewPackageTransfer.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('waits for the active block to drain and alternates between ready devices', async () => {
  const queue = new ViewPackageBlockQueue();
  const events: string[] = [];
  const job = (peer: string, requestId: string) => queue.enqueue({
    peer, requestId, isCurrent: () => true, isPressured: () => false,
    run: async signal => {
      events.push('start ' + requestId);
      await waitForViewPackageTransfer(20, signal);
      events.push('done ' + requestId);
    },
  });
  const jobs = [job('one', 'a1'), job('one', 'a2'), job('two', 'b1')];
  await vi.advanceTimersByTimeAsync(19);
  expect(events).toEqual(['start a1']);
  expect(queue.signalFor('one', 'a1')?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(41);
  await Promise.all(jobs);
  expect(events).toEqual(['start a1', 'done a1', 'start b1', 'done b1', 'start a2', 'done a2']);
});

it('does not hold a healthy device behind a pressured or disconnected device', async () => {
  const queue = new ViewPackageBlockQueue();
  const blocked = vi.fn(async () => {});
  const healthy = vi.fn(async () => {});
  let connected = true;
  const waiting = queue.enqueue({ peer: 'one', requestId: 'a', isCurrent: () => connected,
    isPressured: () => true, run: blocked }).catch(error => error);
  const sent = queue.enqueue({ peer: 'two', requestId: 'b', isCurrent: () => true,
    isPressured: () => false, run: healthy });
  await vi.advanceTimersByTimeAsync(0);
  await sent;
  expect(healthy).toHaveBeenCalledOnce();
  expect(blocked).not.toHaveBeenCalled();
  connected = false;
  await vi.advanceTimersByTimeAsync(16);
  await expect(waiting).resolves.toMatchObject({ code: 'LINK_NOT_OPEN' });
});

it('expires a stuck block so another device can use the next slot', async () => {
  const queue = new ViewPackageBlockQueue();
  const run = vi.fn(async () => {});
  const stuck = queue.enqueue({ peer: 'one', requestId: 'a', isCurrent: () => true, isPressured: () => false,
    run: () => new Promise(() => {}) }).catch(error => error);
  await vi.advanceTimersByTimeAsync(500);
  const next = queue.enqueue({ peer: 'two', requestId: 'b', isCurrent: () => true, isPressured: () => false, run });
  await vi.advanceTimersByTimeAsync(1_500);
  await expect(stuck).resolves.toMatchObject({ code: 'BACKPRESSURE' });
  await next;
  expect(run).toHaveBeenCalledOnce();
});

it('only retries backpressure or read timeout, once for the same offset', async () => {
  const retryable = new DeviceLinkError('BACKPRESSURE', 'busy');
  const read = vi.fn<(offset: number) => Promise<number>>(async offset => offset)
    .mockRejectedValueOnce(retryable);
  const blocks = readViewPackageBlocks({ size: 256, blockSize: 128, read });
  await vi.advanceTimersByTimeAsync(32);
  await expect(blocks).resolves.toEqual([0, 128]);
  expect(read.mock.calls.map(([offset]) => offset)).toEqual([0, 0, 128]);

  const failed = vi.fn().mockRejectedValue(retryable);
  const exhausted = readViewPackageBlocks({ size: 128, blockSize: 128, read: failed }).catch(error => error);
  await vi.advanceTimersByTimeAsync(32);
  await expect(exhausted).resolves.toBe(retryable);
  expect(failed).toHaveBeenCalledTimes(2);
  failed.mockClear();
  const denied = new DeviceLinkError('ACCESS_REVOKED', 'revoked');
  failed.mockRejectedValue(denied);
  await expect(readViewPackageBlocks({ size: 128, blockSize: 128, read: failed })).rejects.toBe(denied);
  expect(failed).toHaveBeenCalledOnce();
});

it('shares one transfer deadline across all reads and aborts an active read on close', async () => {
  const timeouts: number[] = [];
  const start = performance.now();
  const read = vi.fn(async (_offset: number, timeout: number, signal: AbortSignal) => {
    timeouts.push(timeout);
    await waitForViewPackageTransfer(2_000, signal);
  });
  const outcome = readViewPackageBlocks({ size: 16, blockSize: 1, read }).catch(error => error);
  await vi.advanceTimersByTimeAsync(15_000);
  await expect(outcome).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  expect(performance.now() - start).toBe(15_000);
  expect(timeouts).toEqual([2600, 2600, 2600, 2600, 2600, 2600, 2600, 1000]);

  const close = new AbortController();
  const stop = new Error('view closed');
  const pending = readViewPackageBlocks({ size: 2, blockSize: 1, signal: close.signal, read }).catch(error => error);
  await vi.advanceTimersByTimeAsync(1);
  close.abort(stop);
  await expect(pending).resolves.toBe(stop);
  expect(vi.getTimerCount()).toBe(0);
});
