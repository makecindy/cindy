import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SIDEBAR_APPLY_PINNED_ORDER_CHANNEL,
  SIDEBAR_GET_PINNED_ORDER_CHANNEL,
} from '@cindy/maker-shared/pinned-order-sync';
import {
  applyHostPinnedOrder,
  applyRemotePinnedOrderPush,
  fetchHostPinnedOrder,
  rememberRemotePinnedOrderStamp,
  resetRemotePinnedOrderPushFence,
  startHostPinnedOrderLoad,
  subscribeRemotePinnedOrderChanged,
} from '@/session/remotePinnedOrder';

describe('remotePinnedOrder', () => {
  afterEach(() => {
    resetRemotePinnedOrderPushFence();
    vi.useRealTimers();
  });

  it('fetches and caches a host pinned order snapshot and maps missing channel to unavailable', async () => {
    const invoke = vi.fn(async () => ({
      authoritative: true,
      available: true,
      pinnedOrder: ['project:local:/repo/a', 'sess-1'],
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
    }));

    const first = await fetchHostPinnedOrder(invoke, 'dev-a', 1, 1);
    const second = await fetchHostPinnedOrder(invoke, 'dev-a', 1, 1);
    expect(first).toEqual({
      kind: 'ok',
      snapshot: {
        authoritative: true,
        available: true,
        pinnedOrder: ['project:local:/repo/a', 'sess-1'],
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
      },
    });
    expect(second).toEqual(first);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('dev-a', SIDEBAR_GET_PINNED_ORDER_CHANNEL, []);

    const unsupportedInvoke = vi.fn(async () => {
      throw new Error('[CHANNEL_NOT_ALLOWED] sidebar-settings:get-pinned-order');
    });
    await expect(fetchHostPinnedOrder(unsupportedInvoke, 'dev-old', 1, 1)).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('applies host pinned order mutations with ownerStamp and invalidates read cache', async () => {
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === SIDEBAR_APPLY_PINNED_ORDER_CHANNEL) {
        return {
          authoritative: true,
          available: true,
          pinnedOrder: ['project:local:/repo/b', 'project:local:/repo/a'],
          ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
        };
      }
      return {
        authoritative: true,
        available: true,
        pinnedOrder: ['project:local:/repo/a'],
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
      };
    });

    await fetchHostPinnedOrder(invoke, 'dev-a', 1, 1);
    const applied = await applyHostPinnedOrder(
      invoke as unknown as <T>(deviceId: string, channel: string, args: unknown[]) => Promise<T>,
      'dev-a',
      {
        mutation: { kind: 'promote', entryId: 'project:local:/repo/b' },
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
      },
    );
    expect(applied).toEqual({
      kind: 'ok',
      snapshot: {
        authoritative: true,
        available: true,
        pinnedOrder: ['project:local:/repo/b', 'project:local:/repo/a'],
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
      },
    });
    expect(invoke).toHaveBeenLastCalledWith('dev-a', SIDEBAR_APPLY_PINNED_ORDER_CHANNEL, [
      {
        dataOwnerId: 'owner-a',
        ownerGeneration: 2,
        mutation: { kind: 'promote', entryId: 'project:local:/repo/b' },
      },
    ]);

    await fetchHostPinnedOrder(invoke, 'dev-a', 1, 1);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('enforces ownerStamp fencing on live remote pinned order pushes', () => {
    const seen: Array<{ deviceId: string; order: string[] }> = [];
    const unsubscribe = subscribeRemotePinnedOrderChanged((deviceId, snapshot) => {
      seen.push({ deviceId, order: snapshot.pinnedOrder });
    });
    rememberRemotePinnedOrderStamp('dev-a', { dataOwnerId: 'owner-a', ownerGeneration: 2 });

    expect(
      applyRemotePinnedOrderPush(
        'dev-a',
        { authoritative: true, available: true, pinnedOrder: ['project:local:/stale'] },
        {
          controllerDataOwnerId: 'owner-a',
          ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
          ownerStampPresent: true,
        },
      ),
    ).toBe(false);

    expect(
      applyRemotePinnedOrderPush(
        'dev-a',
        { authoritative: true, available: true, pinnedOrder: ['project:local:/wrong-owner'] },
        {
          controllerDataOwnerId: 'owner-a',
          ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 3 },
          ownerStampPresent: true,
        },
      ),
    ).toBe(false);

    expect(
      applyRemotePinnedOrderPush(
        'dev-a',
        {
          authoritative: true,
          available: true,
          pinnedOrder: ['project:local:/fresh', 'sess-1'],
          ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
        },
        {
          controllerDataOwnerId: 'owner-a',
          ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 },
          ownerStampPresent: true,
        },
      ),
    ).toBe(true);

    expect(seen).toEqual([{ deviceId: 'dev-a', order: ['project:local:/fresh', 'sess-1'] }]);
    unsubscribe();
  });

  it('retries transient host pinned order reads up to three attempts', async () => {
    vi.useFakeTimers();
    const attempt = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const load = startHostPinnedOrderLoad(attempt);
    await vi.advanceTimersByTimeAsync(2000);
    await load.completion;
    expect(attempt).toHaveBeenCalledTimes(2);
  });
});
