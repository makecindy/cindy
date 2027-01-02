import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  createPinnedOrderFetchFence,
  isHostPinnedOrderChannelMissing,
  parseSyncedPinnedOrderSnapshot,
  remapHostPinnedOrderToController,
  SIDEBAR_APPLY_PINNED_ORDER_CHANNEL,
  SIDEBAR_GET_PINNED_ORDER_CHANNEL,
  SIDEBAR_PINNED_ORDER_CHANGED_CHANNEL,
  UNAVAILABLE_PINNED_ORDER_SNAPSHOT,
  type SyncedPinnedOrderMutation,
  type SyncedPinnedOrderSnapshot,
} from '@cindy/maker-shared/pinned-order-sync';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';

const REMOTE_PINNED_ORDER_REUSE_MS = 30_000;

type RemotePinnedOrderFetchResult =
  | { kind: 'ok'; snapshot: SyncedPinnedOrderSnapshot }
  | { kind: 'unavailable' }
  | { kind: 'transient' };

interface CachedRemotePinnedOrder {
  snapshot: SyncedPinnedOrderSnapshot;
  fetchedAt: number;
}

const remotePinnedCacheByLink = new WeakMap<object, Map<string, CachedRemotePinnedOrder>>();
const remotePinnedInFlightByLink = new WeakMap<object, Map<string, Promise<RemotePinnedOrderFetchResult>>>();
const remotePinnedEpochByLink = new WeakMap<object, Map<string, number>>();
const remotePinnedGlobalEpochByLink = new WeakMap<object, number>();

function remotePinnedCacheKey(deviceId: string): string {
  const owner = getDataOwnerGeneration();
  return `${owner.dataOwnerId ?? ''}\u0000${owner.generation}\u0000${deviceId}`;
}

function getRemotePinnedCache(): Map<string, CachedRemotePinnedOrder> | null {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return null;
  let cache = remotePinnedCacheByLink.get(link);
  if (!cache) {
    cache = new Map();
    remotePinnedCacheByLink.set(link, cache);
  }
  return cache;
}

function getRemotePinnedInFlight(): Map<string, Promise<RemotePinnedOrderFetchResult>> | null {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return null;
  let pending = remotePinnedInFlightByLink.get(link);
  if (!pending) {
    pending = new Map();
    remotePinnedInFlightByLink.set(link, pending);
  }
  return pending;
}

function getRemotePinnedEpochs(): Map<string, number> | null {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return null;
  let epochs = remotePinnedEpochByLink.get(link);
  if (!epochs) {
    epochs = new Map();
    remotePinnedEpochByLink.set(link, epochs);
  }
  return epochs;
}

function getRemotePinnedGlobalEpoch(): number {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return 0;
  return remotePinnedGlobalEpochByLink.get(link) ?? 0;
}

function bumpRemotePinnedGlobalEpoch(): void {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return;
  remotePinnedGlobalEpochByLink.set(link, (remotePinnedGlobalEpochByLink.get(link) ?? 0) + 1);
}

function readCachedRemotePinnedOrders(ids: readonly string[]): Map<string, SyncedPinnedOrderSnapshot> {
  const cache = getRemotePinnedCache();
  const initial = new Map<string, SyncedPinnedOrderSnapshot>();
  if (!cache) return initial;
  for (const deviceId of ids) {
    const entry = cache.get(remotePinnedCacheKey(deviceId));
    if (entry) initial.set(deviceId, entry.snapshot);
  }
  return initial;
}

function writeCachedRemotePinnedOrder(deviceId: string, snapshot: SyncedPinnedOrderSnapshot): void {
  const cache = getRemotePinnedCache();
  if (!cache) return;
  cache.set(remotePinnedCacheKey(deviceId), { snapshot, fetchedAt: Date.now() });
}

function recordLiveRemotePinnedOrder(deviceId: string, snapshot: SyncedPinnedOrderSnapshot): void {
  const key = remotePinnedCacheKey(deviceId);
  const inFlight = getRemotePinnedInFlight();
  const epochs = getRemotePinnedEpochs();
  inFlight?.delete(key);
  if (epochs) epochs.set(key, (epochs.get(key) ?? 0) + 1);
  writeCachedRemotePinnedOrder(deviceId, snapshot);
}

function invalidateCachedRemotePinnedOrders(deviceId: string | null): void {
  const cache = getRemotePinnedCache();
  const inFlight = getRemotePinnedInFlight();
  const epochs = getRemotePinnedEpochs();
  if (deviceId === null) {
    cache?.clear();
    inFlight?.clear();
    bumpRemotePinnedGlobalEpoch();
    return;
  }
  const key = remotePinnedCacheKey(deviceId);
  cache?.delete(key);
  inFlight?.delete(key);
  if (epochs) epochs.set(key, (epochs.get(key) ?? 0) + 1);
}

function fetchRemotePinnedOrderShared(
  deviceId: string,
  allowReuse: boolean,
): Promise<RemotePinnedOrderFetchResult> {
  const key = remotePinnedCacheKey(deviceId);
  const cache = getRemotePinnedCache();
  if (allowReuse && cache) {
    const cached = cache.get(key);
    if (cached && Date.now() - cached.fetchedAt < REMOTE_PINNED_ORDER_REUSE_MS) {
      return Promise.resolve({ kind: 'ok', snapshot: cached.snapshot });
    }
  }
  const inFlight = getRemotePinnedInFlight();
  const existing = inFlight?.get(key);
  if (existing) return existing;
  const owner = getDataOwnerGeneration();
  const epochs = getRemotePinnedEpochs();
  const epochAtStart = epochs?.get(key) ?? 0;
  const globalEpochAtStart = getRemotePinnedGlobalEpoch();
  const isCurrentRead = () =>
    isDataOwnerGenerationCurrent(owner) &&
    (epochs?.get(key) ?? 0) === epochAtStart &&
    getRemotePinnedGlobalEpoch() === globalEpochAtStart;
  const promise: Promise<RemotePinnedOrderFetchResult> = window.electronAPI.deviceLink
    .invoke(deviceId, SIDEBAR_GET_PINNED_ORDER_CHANNEL, [])
    .then((raw) => {
      const snapshot = parseSyncedPinnedOrderSnapshot(raw);
      if (isCurrentRead()) writeCachedRemotePinnedOrder(deviceId, snapshot);
      return { kind: 'ok' as const, snapshot };
    })
    .catch((error) => {
      if (isHostPinnedOrderChannelMissing(error)) {
        if (isCurrentRead()) {
          writeCachedRemotePinnedOrder(deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
        }
        return { kind: 'unavailable' as const };
      }
      return { kind: 'transient' as const };
    })
    .finally(() => {
      if (inFlight?.get(key) === promise) inFlight.delete(key);
    });
  inFlight?.set(key, promise);
  return promise;
}

function selectedRemoteIdsForPinned(
  selection: MachineSelection,
  allRemoteDeviceIds?: readonly string[],
): string[] {
  if (selection === MACHINE_ALL) {
    if (!allRemoteDeviceIds || allRemoteDeviceIds.length === 0) return [];
    return [...new Set(allRemoteDeviceIds.filter((id) => id && id !== MACHINE_LOCAL))].sort();
  }
  return selection.filter((id) => id !== MACHINE_LOCAL);
}

export function controllerPinnedOrderForDevice(
  deviceId: string,
  snapshot: SyncedPinnedOrderSnapshot | undefined,
): string[] | null {
  if (!snapshot || !snapshot.available) return null;
  return remapHostPinnedOrderToController(deviceId, snapshot.pinnedOrder);
}

export function useRemoteHostPinnedOrders(
  selectedMachineId: MachineSelection,
  allRemoteDeviceIds?: readonly string[],
): {
  apply(
    deviceId: string,
    mutation: SyncedPinnedOrderMutation,
  ): Promise<RemotePinnedOrderFetchResult>;
  orders: ReadonlyMap<string, SyncedPinnedOrderSnapshot>;
} {
  const allRemoteKey = allRemoteDeviceIds?.join('\0') ?? '';
  const remoteIds = useMemo(
    () =>
      selectedRemoteIdsForPinned(
        selectedMachineId,
        allRemoteKey ? allRemoteKey.split('\0') : undefined,
      ).join('\0'),
    [selectedMachineId, allRemoteKey],
  );
  const [orders, setOrders] = useState<ReadonlyMap<string, SyncedPinnedOrderSnapshot>>(() =>
    readCachedRemotePinnedOrders(remoteIds ? remoteIds.split('\0') : []),
  );
  const ordersRef = useRef(orders);
  ordersRef.current = orders;
  const fetchFenceRef = useRef(createPinnedOrderFetchFence());

  useEffect(() => {
    const ids = remoteIds ? remoteIds.split('\0') : [];
    if (ids.length === 0) {
      setOrders(new Map());
      return undefined;
    }
    const seeded = readCachedRemotePinnedOrders(ids);
    if (seeded.size > 0) {
      setOrders((current) => {
        const copy = new Map(current);
        for (const [deviceId, snapshot] of seeded) copy.set(deviceId, snapshot);
        return copy;
      });
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const fence = createPinnedOrderFetchFence();
    fetchFenceRef.current = fence;
    const load = async (attempt: number) => {
      const tokens = new Map(ids.map((deviceId) => [deviceId, fence.begin(deviceId)]));
      const entries = await Promise.all(
        ids.map(
          async (deviceId) =>
            [deviceId, await fetchRemotePinnedOrderShared(deviceId, attempt === 1)] as const,
        ),
      );
      if (cancelled) return;
      setOrders((current) => {
        const copy = new Map(current);
        for (const [deviceId, result] of entries) {
          if (!fence.shouldApplyFetch(deviceId, tokens.get(deviceId) ?? 0)) continue;
          if (result.kind === 'ok') copy.set(deviceId, result.snapshot);
          else if (result.kind === 'unavailable') copy.set(deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
        }
        return copy;
      });
      if (attempt < 3 && entries.some(([, result]) => result.kind === 'transient')) {
        retryTimer = setTimeout(() => {
          void load(attempt + 1);
        }, 2000);
      }
    };
    void load(1);
    const offPush = window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
      if (cancelled || push.channel !== SIDEBAR_PINNED_ORDER_CHANGED_CHANNEL) return;
      if (!ids.includes(push.deviceId)) return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      const next = parseSyncedPinnedOrderSnapshot(push.payload);
      recordLiveRemotePinnedOrder(push.deviceId, next);
      fence.noteLiveUpdate(push.deviceId);
      setOrders((current) => {
        const copy = new Map(current);
        copy.set(push.deviceId, next);
        return copy;
      });
    });
    const offReset = window.electronAPI.deviceLink.onPeerLinkReset?.((event) => {
      if (cancelled || !ids.includes(event.deviceId)) return;
      fence.noteLiveUpdate(event.deviceId);
      invalidateCachedRemotePinnedOrders(event.deviceId);
      void load(1);
    });
    const offReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.((event) => {
      if (cancelled || !ids.includes(event.deviceId)) return;
      fence.noteLiveUpdate(event.deviceId);
      invalidateCachedRemotePinnedOrders(event.deviceId);
      void load(1);
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged?.(({ status }) => {
      if (cancelled) return;
      invalidateCachedRemotePinnedOrders(null);
      if (status === 'online') {
        for (const deviceId of ids) fence.noteLiveUpdate(deviceId);
        void load(1);
      }
    });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      offPush();
      offReset?.();
      offReopened?.();
      offStatus?.();
    };
  }, [remoteIds]);

  const apply = useCallback(
    async (
      deviceId: string,
      mutation: SyncedPinnedOrderMutation,
    ): Promise<RemotePinnedOrderFetchResult> => {
      const existing = ordersRef.current.get(deviceId);
      const ownerStamp = existing?.ownerStamp;
      if (!ownerStamp) return { kind: 'transient' };
      try {
        const raw = await window.electronAPI.deviceLink.invoke(
          deviceId,
          SIDEBAR_APPLY_PINNED_ORDER_CHANNEL,
          [
            {
              ...ownerStamp,
              mutation,
            },
          ],
        );
        const snapshot = parseSyncedPinnedOrderSnapshot(raw);
        recordLiveRemotePinnedOrder(deviceId, snapshot);
        fetchFenceRef.current.noteLiveUpdate(deviceId);
        setOrders((current) => {
          const copy = new Map(current);
          copy.set(deviceId, snapshot);
          return copy;
        });
        return { kind: 'ok', snapshot };
      } catch (error) {
        if (isHostPinnedOrderChannelMissing(error)) {
          recordLiveRemotePinnedOrder(deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
          fetchFenceRef.current.noteLiveUpdate(deviceId);
          setOrders((current) => {
            const copy = new Map(current);
            copy.set(deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
            return copy;
          });
          return { kind: 'unavailable' };
        }
        return { kind: 'transient' };
      }
    },
    [],
  );

  return { apply, orders };
}
