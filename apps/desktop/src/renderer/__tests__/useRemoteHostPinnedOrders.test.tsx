// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SIDEBAR_APPLY_PINNED_ORDER_CHANNEL,
  SIDEBAR_GET_PINNED_ORDER_CHANNEL,
  SIDEBAR_PINNED_ORDER_CHANGED_CHANNEL,
} from '@cindy/maker-shared/pinned-order-sync';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MACHINE_ALL } from '@/features/device-link/selectedMachineStore';
import { useRemoteHostPinnedOrders } from '@/features/cc-agent/hooks/useRemoteHostPinnedOrders';

function installDeviceLink(deviceLink: Record<string, unknown>) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: {
      deviceLink: {
        onRemotePush: () => () => {},
        onPresenceChanged: () => () => {},
        onStatusChanged: () => () => {},
        ...deviceLink,
      },
    },
  });
}

describe('useRemoteHostPinnedOrders', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setDataOwnerGeneration('owner-a', 1);
  });

  afterEach(() => {
    setDataOwnerGeneration(null, 0);
    vi.restoreAllMocks();
  });

  it('fetches remote pinned orders in MACHINE_ALL, handles live pushes, applies mutations, and degrades on old peers', async () => {
    const pushListeners = new Set<
      (
        event: {
          deviceId: string;
          channel: string;
          payload: unknown;
          ownerStamp?: unknown;
        },
        localOwnerStamp?: unknown,
      ) => void
    >();
    const invoke = vi.fn(async (deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === SIDEBAR_GET_PINNED_ORDER_CHANNEL) {
        if (deviceId === 'dev-old') {
          throw new Error('[CHANNEL_NOT_ALLOWED] sidebar-settings:get-pinned-order');
        }
        return {
          authoritative: true,
          available: true,
          pinnedOrder: ['project:local:/repo/alpha', 'sess-1'],
          ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
        };
      }
      if (channel === SIDEBAR_APPLY_PINNED_ORDER_CHANNEL) {
        expect(args).toEqual([
          {
            dataOwnerId: 'owner-a',
            ownerGeneration: 1,
            mutation: { kind: 'promote', entryId: 'project:local:/repo/beta' },
          },
        ]);
        return {
          authoritative: true,
          available: true,
          pinnedOrder: ['project:local:/repo/beta', 'project:local:/repo/alpha', 'sess-1'],
          ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
        };
      }
      return undefined;
    });

    installDeviceLink({
      invoke,
      onRemotePush: (
        cb: (
          event: {
            deviceId: string;
            channel: string;
            payload: unknown;
            ownerStamp?: unknown;
          },
          localOwnerStamp?: unknown,
        ) => void,
      ) => {
        pushListeners.add(cb);
        return () => pushListeners.delete(cb);
      },
    });

    const { result } = renderHook(() =>
      useRemoteHostPinnedOrders(MACHINE_ALL, ['dev-a', 'dev-old']),
    );

    await waitFor(() => {
      expect(result.current.orders.get('dev-a')?.pinnedOrder).toEqual([
        'project:local:/repo/alpha',
        'sess-1',
      ]);
      expect(result.current.orders.get('dev-old')?.available).toBe(false);
    });

    const applied = await act(async () =>
      result.current.apply('dev-a', { kind: 'promote', entryId: 'project:local:/repo/beta' }),
    );
    expect(applied.kind).toBe('ok');
    expect(result.current.orders.get('dev-a')?.pinnedOrder).toEqual([
      'project:local:/repo/beta',
      'project:local:/repo/alpha',
      'sess-1',
    ]);

    act(() => {
      for (const listener of pushListeners) {
        listener(
          {
            deviceId: 'dev-a',
            channel: SIDEBAR_PINNED_ORDER_CHANGED_CHANNEL,
            payload: {
              authoritative: true,
              available: true,
              pinnedOrder: ['sess-1', 'project:local:/repo/beta'],
              ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
            },
            ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
          },
          { dataOwnerId: 'owner-a', ownerGeneration: 1 },
        );
      }
    });

    expect(result.current.orders.get('dev-a')?.pinnedOrder).toEqual([
      'sess-1',
      'project:local:/repo/beta',
    ]);
  });
});
