import { afterEach, expect, it, vi } from 'vitest';
import { createTrackingReuse } from '../trackingReuse.js';

function fixture() {
  const warn = vi.fn();
  const reuse = createTrackingReuse(warn);
  const parent = new AbortController();
  const current = vi.fn(() => true);
  const create = vi.fn(() => ({
    close: vi.fn().mockResolvedValue(undefined),
    restartTracking: vi.fn(() => true),
    terra: { metrics: { sent: 2, accepted: 2, confirmed: 2, stale: 0 } },
  }));
  const acquire = (key = 'same') => reuse.acquire(key, parent.signal, current,
    create as unknown as Parameters<typeof reuse.acquire>[3]);
  return { reuse, parent, current, create, acquire, warn };
}

afterEach(() => vi.useRealTimers());

it('reuses for at most four verified rounds and immediately releases a changed binding', async () => {
  const f = fixture();
  const first = await f.acquire();
  await first.finish(true);
  for (let count = 2; count <= 4; count++) {
    const next = await f.acquire();
    expect(next.run).toBe(first.run);
    await next.finish(true);
  }
  expect(first.run.close).toHaveBeenCalledOnce();
  expect(first.run.restartTracking).toHaveBeenCalledTimes(3);
  const second = await f.acquire();
  expect(second.run).not.toBe(first.run);
  await second.finish(true);
  const changed = await f.acquire('different');
  expect(second.run.close).toHaveBeenCalledOnce();
  expect(changed.run).not.toBe(second.run);
  await changed.finish(false);
  expect(changed.run.close).toHaveBeenCalledOnce();
});

it('frees the shared slot after twenty seconds and refuses a previous owner', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const first = await f.acquire();
  await first.finish(true);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(first.run.close).toHaveBeenCalledOnce();
  const other = await f.acquire();
  await other.finish(true);
  f.current.mockReturnValue(false);
  await expect(f.acquire()).rejects.toThrow('SESSION_CHANGED');
  expect(other.run.close).toHaveBeenCalledOnce();
});

it.each(['failed', 'stale', 'missing', 'stop', 'cancel', 'reset'])('drops %s runs', async cause => {
  const f = fixture();
  const lease = await f.acquire();
  if (cause === 'stale') lease.run.terra!.metrics.stale++;
  if (cause === 'missing') lease.run.terra!.metrics.confirmed--;
  if (cause === 'stop') await f.reuse.discard();
  if (cause === 'cancel') f.parent.abort();
  if (cause === 'reset') f.create.mock.results[0].value.restartTracking.mockReturnValue(false);
  await lease.finish(cause !== 'failed');
  if (cause !== 'cancel') {
    const next = await f.acquire();
    expect(next.run).not.toBe(lease.run);
    await next.finish(false);
  }
  expect(lease.run.close).toHaveBeenCalled();
});
