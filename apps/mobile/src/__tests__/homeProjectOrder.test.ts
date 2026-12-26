import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyHostProjectOrder,
  applyRemoteProjectOrderPush,
  fetchHostProjectOrder,
  HOST_PROJECT_ORDER_FRESH_MS,
  resetRemoteProjectOrderPushFence,
  startHostProjectOrderLoad,
} from '@/session/remoteProjectOrder';
import {
  mergeVisibleReorder,
  moveVisibleProjectOrder,
  normalizeManualProjectOrder,
  projectDropIndexFromY,
  reorderVisibleProjectByDropIndex,
  reorderVisibleProjectToIndex,
  resolveVirtualizedDropIndex,
  snapshotManualProjectOrder,
} from '@/session/homeProjectOrder';

describe('normalizeManualProjectOrder', () => {
  it('keeps known keys and appends new ones', () => {
    expect(normalizeManualProjectOrder(['b', 'a'], ['a', 'c', 'b'])).toEqual(['b', 'a', 'c']);
  });

  it('drops keys that are no longer active', () => {
    expect(normalizeManualProjectOrder(['gone', 'a'], ['a', 'b'])).toEqual(['a', 'b']);
  });
});

describe('snapshotManualProjectOrder', () => {
  it('fills visible slots with the pre-switch visual order and keeps hidden keys in place', () => {
    expect(
      snapshotManualProjectOrder(['local:b', 'local:a'], ['local:a', 'local:hidden', 'local:b']),
    ).toEqual(['local:b', 'local:hidden', 'local:a']);
  });

  it('falls back to baseline when the visual snapshot is empty', () => {
    expect(snapshotManualProjectOrder([], ['local:a', 'local:b'])).toEqual(['local:a', 'local:b']);
  });
});

describe('mergeVisibleReorder', () => {
  it('reorders only the visible subset in place', () => {
    expect(mergeVisibleReorder(['a', 'hidden', 'b'], ['b', 'a'])).toEqual(['b', 'hidden', 'a']);
  });
});

describe('moveVisibleProjectOrder', () => {
  it('swaps a visible project with its neighbor and keeps hidden keys', () => {
    expect(moveVisibleProjectOrder(['a', 'hidden', 'b'], ['a', 'b'], 'a', 1))
      .toEqual(['b', 'hidden', 'a']);
    expect(moveVisibleProjectOrder(['a', 'hidden', 'b'], ['a', 'b'], 'a', -1)).toBeNull();
  });
});

describe('reorderVisibleProjectToIndex', () => {
  it('moves a visible project to an arbitrary index and keeps hidden keys', () => {
    expect(reorderVisibleProjectToIndex(['a', 'hidden', 'b', 'c'], ['a', 'b', 'c'], 'c', 0))
      .toEqual(['c', 'hidden', 'a', 'b']);
    expect(reorderVisibleProjectToIndex(['a', 'hidden', 'b'], ['a', 'b'], 'a', 0)).toBeNull();
  });
});

describe('reorderVisibleProjectByDropIndex', () => {
  it('inserts into the remaining list so dragging down does not skip a slot', () => {
    expect(reorderVisibleProjectByDropIndex(['a', 'b', 'c'], ['a', 'b', 'c'], 'a', 1))
      .toEqual(['b', 'a', 'c']);
    expect(reorderVisibleProjectByDropIndex(['a', 'b', 'c'], ['a', 'b', 'c'], 'a', 2))
      .toEqual(['b', 'c', 'a']);
  });
});

describe('projectDropIndexFromY', () => {
  const layouts = [
    { height: 56, y: 100 },
    { height: 56, y: 160 },
    { height: 56, y: 220 },
  ];

  it('uses midpoints so crossing the lower half of a row targets the next slot', () => {
    expect(projectDropIndexFromY(layouts, 110)).toBe(0);
    expect(projectDropIndexFromY(layouts, 190)).toBe(2);
    expect(projectDropIndexFromY(layouts, 400)).toBe(3);
  });
});

describe('resolveVirtualizedDropIndex', () => {
  const visible = ['a', 'b', 'c', 'd', 'e'];

  it('passes the drop index through when every visible row is mounted', () => {
    expect(resolveVirtualizedDropIndex(visible, visible, 'e', 1)).toBe(1);
  });

  it('adds the scrolled-past prefix so a drop does not jump to the front', () => {
    expect(resolveVirtualizedDropIndex(visible, ['c', 'd', 'e'], 'e', 0)).toBe(2);
    expect(resolveVirtualizedDropIndex(visible, ['c', 'd', 'e'], 'e', 2)).toBe(4);
  });

  it('aborts (null) when the dragged row itself was not measured', () => {
    expect(resolveVirtualizedDropIndex(visible, ['a', 'b'], 'e', 0)).toBeNull();
  });
});


describe('host project order refresh completion', () => {
  afterEach(() => vi.useRealTimers());

  it('stays pending through both the retry delay and a slow successful retry', async () => {
    vi.useFakeTimers();
    let finishRetry!: (retry: boolean) => void;
    const attempt = vi.fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve; }));
    const load = startHostProjectOrderLoad(attempt);
    let settled = false;
    void load.completion.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1999);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    finishRetry(false);
    await load.completion;
    expect(settled).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('settles after the existing three attempts when every read is transient', async () => {
    vi.useFakeTimers();
    const attempt = vi.fn().mockResolvedValue(true);
    const load = startHostProjectOrderLoad(attempt);
    await vi.advanceTimersByTimeAsync(4000);
    await load.completion;
    await vi.advanceTimersByTimeAsync(4000);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['backoff', 'request'])('cancels during %s without starting another attempt', async phase => {
    vi.useFakeTimers();
    let finishRequest!: (retry: boolean) => void;
    const attempt = vi.fn(() => phase === 'backoff' ? Promise.resolve(true)
      : new Promise<boolean>(resolve => { finishRequest = resolve; }));
    const load = startHostProjectOrderLoad(attempt);
    await vi.advanceTimersByTimeAsync(0);
    load.cancel();
    if (phase === 'request') finishRequest(true);
    await load.completion;
    await vi.advanceTimersByTimeAsync(4000);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('joins pending order reads only until device or account evidence changes', async () => {
  const replies: (() => void)[] = [];
  const invoke = vi.fn(() => new Promise<unknown>(resolve => replies.push(() => resolve({}))));
  const read = (owner: number) => fetchHostProjectOrder(invoke, 'pc', owner, 1);
  const first = read(1);
  expect(read(1)).toBe(first);
  const nextOwner = read(2);
  resetRemoteProjectOrderPushFence('pc');
  const current = read(2);
  expect(invoke).toHaveBeenCalledTimes(3);
  replies[0]!(); replies[1]!();
  await Promise.all([first, nextOwner]);
  expect(read(2)).toBe(current);
  replies[2]!();
  await current;
  resetRemoteProjectOrderPushFence('pc');
});

it('reuses a settled order read inside the freshness window and invalidates on push or TTL expiry', async () => {
  vi.useFakeTimers();
  try {
    resetRemoteProjectOrderPushFence('pc');
    const invoke = vi.fn(async () => ({ projectOrder: 'custom', manualProjectOrder: ['/a'] }));
    const first = await fetchHostProjectOrder(invoke, 'pc', 1, 1);
    const second = await fetchHostProjectOrder(invoke, 'pc', 1, 1);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(applyRemoteProjectOrderPush('pc', { projectOrder: 'activity', manualProjectOrder: [] }, {
      controllerDataOwnerId: 'owner-1',
    })).toBe(true);
    await fetchHostProjectOrder(invoke, 'pc', 1, 1);
    expect(invoke).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(HOST_PROJECT_ORDER_FRESH_MS + 1);
    await fetchHostProjectOrder(invoke, 'pc', 1, 1);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    resetRemoteProjectOrderPushFence('pc');
    vi.useRealTimers();
  }
});

it('bypasses a settled order read for manual refresh but shares the pending request', async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ projectOrder: 'activity', manualProjectOrder: [] })
    .mockResolvedValueOnce({ projectOrder: 'custom', manualProjectOrder: ['local:/fresh'] });
  try {
    await fetchHostProjectOrder(invoke, 'pc', 1, 1);
    const manual = fetchHostProjectOrder(invoke, 'pc', 1, 1, { force: true });
    expect(fetchHostProjectOrder(invoke, 'pc', 1, 1, { force: true })).toBe(manual);
    expect(await manual).toMatchObject({ kind: 'ok', snapshot: { manualProjectOrder: ['local:/fresh'] } });
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    resetRemoteProjectOrderPushFence('pc');
  }
});

it('preserves host manual order across mode switches and seeds only when empty', async () => {
  const saved = ['local:C:/Repo/B', 'local:/hidden', 'local:/A'];
  const ownerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
  const invokeSpy = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => ({
    ...(args[0] as Record<string, unknown>),
    authoritative: true,
    available: true,
    ownerStamp,
  }));
  const invoke = <T,>(deviceId: string, channel: string, args: unknown[]) =>
    invokeSpy(deviceId, channel, args) as Promise<T>;
  await applyHostProjectOrder(invoke, 'pc', {
    knownHostKeys: saved,
    ownerStamp,
    projectOrder: 'activity',
  });
  expect(invokeSpy).toHaveBeenNthCalledWith(1, 'pc', expect.any(String), [{
    ...ownerStamp,
    manualProjectOrder: saved,
    projectOrder: 'activity',
  }]);
  await applyHostProjectOrder(invoke, 'pc', {
    initialManualProjectOrder: ['device:pc:/A', 'device:pc:c:/repo/b'],
    knownHostKeys: saved,
    ownerStamp,
    projectOrder: 'custom',
  });
  expect(invokeSpy).toHaveBeenNthCalledWith(2, 'pc', expect.any(String), [{
    ...ownerStamp,
    manualProjectOrder: saved,
    projectOrder: 'custom',
  }]);
  await applyHostProjectOrder(invoke, 'pc', {
    initialManualProjectOrder: ['device:pc:/A', 'device:pc:c:/repo/b'],
    knownHostKeys: [],
    ownerStamp,
    projectOrder: 'custom',
  });
  expect(invokeSpy).toHaveBeenNthCalledWith(3, 'pc', expect.any(String), [{
    ...ownerStamp,
    manualProjectOrder: ['local:/A', 'local:c:/repo/b'],
    projectOrder: 'custom',
  }]);
});
