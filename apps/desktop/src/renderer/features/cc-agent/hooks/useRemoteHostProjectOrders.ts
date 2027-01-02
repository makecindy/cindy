import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  createProjectOrderFetchFence,
  hostLocalProjectKeysOnly,
  isHostProjectOrderChannelMissing,
  localHostSeedOwnerKey,
  parseSyncedProjectOrderSnapshot,
  remapControllerOrderToHost,
  remapHostOrderToController,
  resolveEffectiveProjectOrderScope,
  resolveProjectOrderWriteScope,
  shouldSeedLocalHostProjectOrder,
  SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
  SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL,
  UNAVAILABLE_PROJECT_ORDER_SNAPSHOT,
  type ProjectOrderWriteScope,
  type SyncedProjectOrderMode,
  type SyncedProjectOrderSnapshot,
} from '@cindy/maker-shared/project-order-sync';
import i18n from 'i18next';
import { toast } from '@/lib/toast';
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

const seededLocalHostOwners = new Set<string>();
const REMOTE_PROJECT_ORDER_REUSE_MS = 30_000;

type RemoteOrderFetchResult =
  | { kind: 'ok'; snapshot: SyncedProjectOrderSnapshot }
  | { kind: 'unavailable' }
  | { kind: 'transient' };

interface CachedRemoteOrder {
  snapshot: SyncedProjectOrderSnapshot;
  fetchedAt: number | null;
}

const remoteOrderCacheByLink = new WeakMap<object, Map<string, CachedRemoteOrder>>();
const remoteOrderInFlightByLink = new WeakMap<object, Map<string, Promise<RemoteOrderFetchResult>>>();
const remoteOrderEpochByLink = new WeakMap<object, Map<string, number>>();
const remoteOrderSubscribersByLink = new WeakMap<object, Map<string, { count: number }>>();
const remoteOrderGlobalEpochByLink = new WeakMap<object, number>();

function remoteOrderCacheKey(deviceId: string): string {
  const owner = getDataOwnerGeneration();
  return `${owner.dataOwnerId ?? ''}\u0000${owner.generation}\u0000${deviceId}`;
}

function getRemoteOrderCache(): Map<string, CachedRemoteOrder> | null {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return null;
  let cache = remoteOrderCacheByLink.get(link);
  if (!cache) {
    cache = new Map();
    remoteOrderCacheByLink.set(link, cache);
  }
  return cache;
}

function getRemoteOrderInFlight(): Map<string, Promise<RemoteOrderFetchResult>> | null {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return null;
  let pending = remoteOrderInFlightByLink.get(link);
  if (!pending) {
    pending = new Map();
    remoteOrderInFlightByLink.set(link, pending);
  }
  return pending;
}

function readCachedRemoteOrders(ids: readonly string[]): Map<string, SyncedProjectOrderSnapshot> {
  const cache = getRemoteOrderCache();
  const initial = new Map<string, SyncedProjectOrderSnapshot>();
  if (!cache) return initial;
  for (const deviceId of ids) {
    const entry = cache.get(remoteOrderCacheKey(deviceId));
    if (entry) initial.set(deviceId, entry.snapshot);
  }
  return initial;
}

function writeCachedRemoteOrder(deviceId: string, snapshot: SyncedProjectOrderSnapshot): void {
  const cache = getRemoteOrderCache();
  if (!cache) return;
  cache.set(remoteOrderCacheKey(deviceId), { snapshot, fetchedAt: Date.now() });
}

function recordLiveRemoteOrder(deviceId: string, snapshot: SyncedProjectOrderSnapshot): void {
  const key = remoteOrderCacheKey(deviceId);
  const inFlight = getRemoteOrderInFlight();
  const epochs = getRemoteOrderEpochs();
  inFlight?.delete(key);
  if (epochs) epochs.set(key, (epochs.get(key) ?? 0) + 1);
  writeCachedRemoteOrder(deviceId, snapshot);
}

function getRemoteOrderEpochs(): Map<string, number> | null {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return null;
  let epochs = remoteOrderEpochByLink.get(link);
  if (!epochs) {
    epochs = new Map();
    remoteOrderEpochByLink.set(link, epochs);
  }
  return epochs;
}

function getRemoteOrderGlobalEpoch(): number {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return 0;
  return remoteOrderGlobalEpochByLink.get(link) ?? 0;
}

function bumpRemoteOrderGlobalEpoch(): void {
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!link) return;
  remoteOrderGlobalEpochByLink.set(link, (remoteOrderGlobalEpochByLink.get(link) ?? 0) + 1);
}

function invalidateCachedRemoteOrders(deviceId: string | null): void {
  const cache = getRemoteOrderCache();
  const inFlight = getRemoteOrderInFlight();
  const epochs = getRemoteOrderEpochs();
  if (deviceId === null) {
    cache?.clear();
    inFlight?.clear();
    bumpRemoteOrderGlobalEpoch();
    return;
  }
  const key = remoteOrderCacheKey(deviceId);
  cache?.delete(key);
  inFlight?.delete(key);
  if (epochs) epochs.set(key, (epochs.get(key) ?? 0) + 1);
}

function retainRemoteOrders(ids: readonly string[]): () => void {
  const link = window.electronAPI.deviceLink;
  const subscriptions = remoteOrderSubscribersByLink.get(link) ?? new Map<string, { count: number }>();
  remoteOrderSubscribersByLink.set(link, subscriptions);
  const keys = ids.map(remoteOrderCacheKey);
  for (const key of keys) {
    const subscription = subscriptions.get(key);
    if (subscription) subscription.count += 1;
    else subscriptions.set(key, { count: 1 });
  }
  return () => {
    for (const key of keys) {
      const subscription = subscriptions.get(key);
      if (!subscription) continue;
      subscription.count -= 1;
      if (subscription.count > 0) continue;
      subscriptions.delete(key);
      const cached = remoteOrderCacheByLink.get(link)?.get(key);
      if (cached) cached.fetchedAt = null;
      remoteOrderInFlightByLink.get(link)?.delete(key);
      const epochs = remoteOrderEpochByLink.get(link);
      if (epochs) epochs.set(key, (epochs.get(key) ?? 0) + 1);
    }
  };
}

function fetchRemoteOrderShared(deviceId: string, allowReuse: boolean): Promise<RemoteOrderFetchResult> {
  const key = remoteOrderCacheKey(deviceId);
  const cache = getRemoteOrderCache();
  if (allowReuse && cache) {
    const cached = cache.get(key);
    if (cached && cached.fetchedAt !== null && Date.now() - cached.fetchedAt < REMOTE_PROJECT_ORDER_REUSE_MS) {
      return Promise.resolve({ kind: 'ok', snapshot: cached.snapshot });
    }
  }
  const inFlight = getRemoteOrderInFlight();
  const existing = inFlight?.get(key);
  if (existing) return existing;
  const owner = getDataOwnerGeneration();
  const epochs = getRemoteOrderEpochs();
  const epochAtStart = epochs?.get(key) ?? 0;
  const globalEpochAtStart = getRemoteOrderGlobalEpoch();
  const isCurrentRead = () =>
    isDataOwnerGenerationCurrent(owner)
    && (epochs?.get(key) ?? 0) === epochAtStart
    && getRemoteOrderGlobalEpoch() === globalEpochAtStart;
  const promise: Promise<RemoteOrderFetchResult> = window.electronAPI.deviceLink
    .invoke(deviceId, SIDEBAR_GET_PROJECT_ORDER_CHANNEL, [])
    .then((raw) => {
      const snapshot = parseSyncedProjectOrderSnapshot(raw);
      if (isCurrentRead()) writeCachedRemoteOrder(deviceId, snapshot);
      return { kind: 'ok' as const, snapshot };
    })
    .catch((error) => {
      if (isHostProjectOrderChannelMissing(error)) {
        if (isCurrentRead()) {
          writeCachedRemoteOrder(deviceId, UNAVAILABLE_PROJECT_ORDER_SNAPSHOT);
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

const PENDING_LOCAL_SNAPSHOT: SyncedProjectOrderSnapshot = {
  authoritative: false,
  available: true,
  manualProjectOrder: [],
  projectOrder: 'activity',
};

function selectedRemoteIds(
  selection: MachineSelection,
  allRemoteDeviceIds?: readonly string[],
): string[] {
  if (selection === MACHINE_ALL) {
    if (!allRemoteDeviceIds || allRemoteDeviceIds.length === 0) return [];
    return [...new Set(allRemoteDeviceIds.filter((id) => id && id !== MACHINE_LOCAL))].sort();
  }
  return selection.filter((id) => id !== MACHINE_LOCAL);
}

export function projectOrderWriteScopeForSelection(
  selection: MachineSelection,
  remoteDeviceIds?: readonly string[],
  hasUnrepresentableLocalKeys = false,
): ProjectOrderWriteScope {
  if (remoteDeviceIds !== undefined) {
    return resolveEffectiveProjectOrderScope(
      selection,
      MACHINE_LOCAL,
      remoteDeviceIds,
      hasUnrepresentableLocalKeys,
    );
  }
  return resolveProjectOrderWriteScope(selection, MACHINE_LOCAL);
}

export function useLocalHostProjectOrder(seed?: {
  custom: boolean;
  keys: readonly string[];
}): {
  apply(request: {
    manualProjectOrder: readonly string[];
    projectOrder: SyncedProjectOrderMode;
  }): Promise<{ kind: 'ok'; snapshot: SyncedProjectOrderSnapshot } | { kind: 'unavailable' } | { kind: 'transient' }>;
  snapshot: SyncedProjectOrderSnapshot;
} {
  const [snapshot, setSnapshot] = useState<SyncedProjectOrderSnapshot>(() =>
    typeof window.electronAPI?.sidebarSettings?.getProjectOrder === 'function'
    && typeof window.electronAPI?.sidebarSettings?.onProjectOrderChanged === 'function'
      ? PENDING_LOCAL_SNAPSHOT
      : UNAVAILABLE_PROJECT_ORDER_SNAPSHOT,
  );
  const seedRef = useRef(seed);
  const snapshotRef = useRef(snapshot);
  const fetchFenceRef = useRef(createProjectOrderFetchFence());
  seedRef.current = seed;
  snapshotRef.current = snapshot;

  useEffect(() => {
    const api = window.electronAPI?.sidebarSettings;
    if (!api?.getProjectOrder || !api.onProjectOrderChanged) return undefined;
    let cancelled = false;
    let seedAttempts = 0;
    let fetchAttempts = 0;
    let seedRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let fetchRetryTimer: ReturnType<typeof setTimeout> | undefined;
    const fence = createProjectOrderFetchFence();
    fetchFenceRef.current = fence;
    const seedIfNeeded = (next: SyncedProjectOrderSnapshot) => {
      const seedValue = seedRef.current;
      if (!shouldSeedLocalHostProjectOrder(next, seedValue, seededLocalHostOwners)) return;
      if (!next.ownerStamp || seedAttempts >= 3) return;
      seedAttempts += 1;
      const localKeys = hostLocalProjectKeysOnly(seedValue!.keys);
      void api.applyProjectOrder({
        manualProjectOrder: localKeys,
        ownerStamp: next.ownerStamp,
        projectOrder: 'custom',
      }).then((applied) => {
        seededLocalHostOwners.add(localHostSeedOwnerKey(applied.ownerStamp ?? next.ownerStamp!));
        fence.noteLiveUpdate('local');
        if (!cancelled) setSnapshot(applied);
      }).catch(() => {
        if (cancelled || seedAttempts >= 3) return;
        seedRetryTimer = setTimeout(() => {
          fetchAttempts = 0;
          fetchOnce();
        }, 1500);
      });
    };
    const fetchOnce = () => {
      if (cancelled || fetchAttempts >= 3) return;
      fetchAttempts += 1;
      const fetchToken = fence.begin('local');
      void api.getProjectOrder().then((next) => {
        if (cancelled || !fence.shouldApplyFetch('local', fetchToken)) return;
        setSnapshot(next);
        seedIfNeeded(next);
      }).catch(() => {
        if (cancelled || fetchAttempts >= 3) return;
        fetchRetryTimer = setTimeout(fetchOnce, 1500);
      });
    };
    fetchOnce();
    const unsubscribe = api.onProjectOrderChanged((next, ownerStamp) => {
      const current = snapshotRef.current.ownerStamp;
      if (
        current
        && (current.dataOwnerId !== ownerStamp.dataOwnerId
          || current.ownerGeneration !== ownerStamp.ownerGeneration)
      ) {
        return;
      }
      fence.noteLiveUpdate('local');
      setSnapshot(next);
      seedIfNeeded(next);
    });
    return () => {
      cancelled = true;
      if (seedRetryTimer) clearTimeout(seedRetryTimer);
      if (fetchRetryTimer) clearTimeout(fetchRetryTimer);
      unsubscribe();
    };
  }, []);

  const apply = useCallback(async (request: {
    manualProjectOrder: readonly string[];
    projectOrder: SyncedProjectOrderMode;
  }): Promise<{ kind: 'ok'; snapshot: SyncedProjectOrderSnapshot } | { kind: 'unavailable' } | { kind: 'transient' }> => {
    const api = window.electronAPI?.sidebarSettings;
    if (typeof api?.applyProjectOrder !== 'function') return { kind: 'unavailable' };
    const ownerStamp = snapshotRef.current.ownerStamp;
    if (!ownerStamp) return { kind: 'transient' };
    try {
      const next = await api.applyProjectOrder({
        manualProjectOrder: hostLocalProjectKeysOnly(request.manualProjectOrder),
        ownerStamp,
        projectOrder: request.projectOrder,
      });
      fetchFenceRef.current.noteLiveUpdate('local');
      setSnapshot(next);
      return { kind: 'ok', snapshot: next };
    } catch {
      toast.error(i18n.t('projectSettings.failed'));
      const fetchToken = fetchFenceRef.current.begin('local');
      await api.getProjectOrder().then((saved) => {
        if (fetchFenceRef.current.shouldApplyFetch('local', fetchToken)) setSnapshot(saved);
      }, () => {});
      return { kind: 'transient' };
    }
  }, []);

  return { apply, snapshot };
}

type RemoteProjectOrderRequest =
  | { projectOrder: 'activity' }
  | { projectOrder: 'custom'; initialManualProjectOrder: readonly string[] }
  | { projectOrder: 'custom'; manualProjectOrder: readonly string[] };

export function useRemoteHostProjectOrders(
  selectedMachineId: MachineSelection,
  allRemoteDeviceIds?: readonly string[],
): {
  apply(
    deviceId: string,
    request: RemoteProjectOrderRequest,
  ): Promise<{ kind: 'ok'; snapshot: SyncedProjectOrderSnapshot } | { kind: 'unavailable' } | { kind: 'transient' }>;
  orders: ReadonlyMap<string, SyncedProjectOrderSnapshot>;
} {
  const allRemoteKey = allRemoteDeviceIds?.join('\0') ?? '';
  const remoteIds = useMemo(
    () => selectedRemoteIds(selectedMachineId, allRemoteKey ? allRemoteKey.split('\0') : undefined).join('\0'),
    [selectedMachineId, allRemoteKey],
  );
  const [orders, setOrders] = useState<ReadonlyMap<string, SyncedProjectOrderSnapshot>>(() =>
    readCachedRemoteOrders(remoteIds ? remoteIds.split('\0') : []),
  );
  const fetchFenceRef = useRef(createProjectOrderFetchFence());

  useEffect(() => {
    const ids = remoteIds ? remoteIds.split('\0') : [];
    if (ids.length === 0) {
      setOrders(new Map());
      return undefined;
    }
    const releaseOrders = retainRemoteOrders(ids);
    const seeded = readCachedRemoteOrders(ids);
    if (seeded.size > 0) {
      setOrders((current) => {
        const copy = new Map(current);
        for (const [deviceId, snapshot] of seeded) copy.set(deviceId, snapshot);
        return copy;
      });
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const fence = createProjectOrderFetchFence();
    fetchFenceRef.current = fence;
    const load = async (attempt: number) => {
      const tokens = new Map(ids.map((deviceId) => [deviceId, fence.begin(deviceId)]));
      const entries = await Promise.all(
        ids.map(async (deviceId) => [deviceId, await fetchRemoteOrderShared(deviceId, attempt === 1)] as const),
      );
      if (cancelled) return;
      setOrders((current) => {
        const copy = new Map(current);
        for (const [deviceId, result] of entries) {
          if (!fence.shouldApplyFetch(deviceId, tokens.get(deviceId) ?? 0)) continue;
          if (result.kind === 'ok') copy.set(deviceId, result.snapshot);
          else if (result.kind === 'unavailable') copy.set(deviceId, UNAVAILABLE_PROJECT_ORDER_SNAPSHOT);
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
      if (cancelled || push.channel !== SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL) return;
      if (!ids.includes(push.deviceId)) return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      const next = parseSyncedProjectOrderSnapshot(push.payload);
      recordLiveRemoteOrder(push.deviceId, next);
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
      invalidateCachedRemoteOrders(event.deviceId);
      void load(1);
    });
    const offReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.((event) => {
      if (cancelled || !ids.includes(event.deviceId)) return;
      fence.noteLiveUpdate(event.deviceId);
      invalidateCachedRemoteOrders(event.deviceId);
      void load(1);
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged?.(({ status }) => {
      if (cancelled) return;
      invalidateCachedRemoteOrders(null);
      if (status === 'online') {
        for (const deviceId of ids) fence.noteLiveUpdate(deviceId);
        void load(1);
      }
    });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      releaseOrders();
      offPush();
      offReset?.();
      offReopened?.();
      offStatus?.();
    };
  }, [remoteIds]);

  const apply = useCallback(async (
    deviceId: string,
    request: RemoteProjectOrderRequest,
  ): Promise<{ kind: 'ok'; snapshot: SyncedProjectOrderSnapshot } | { kind: 'unavailable' } | { kind: 'transient' }> => {
    const owner = getDataOwnerGeneration();
    const link = window.electronAPI.deviceLink;
    const subscriptions = remoteOrderSubscribersByLink.get(link);
    const key = remoteOrderCacheKey(deviceId);
    const subscription = subscriptions?.get(key);
    const isCurrent = () => isDataOwnerGenerationCurrent(owner)
      && window.electronAPI.deviceLink === link
      && subscription !== undefined
      && subscriptions?.get(key) === subscription;
    try {
      const snapshot = orders.get(deviceId);
      if (!snapshot?.ownerStamp) return { kind: 'transient' };
      let manualProjectOrder = snapshot.authoritative ? snapshot.manualProjectOrder : [];
      if ('manualProjectOrder' in request) {
        manualProjectOrder = remapControllerOrderToHost(deviceId, request.manualProjectOrder, snapshot.manualProjectOrder);
      } else if (request.projectOrder === 'custom' && manualProjectOrder.length === 0) {
        manualProjectOrder = remapControllerOrderToHost(deviceId, request.initialManualProjectOrder);
      }
      const raw = await link.invoke(
        deviceId,
        SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL,
        [{
          ...snapshot.ownerStamp,
          manualProjectOrder,
          projectOrder: request.projectOrder,
        }],
      );
      if (!isCurrent()) return { kind: 'transient' };
      const next = parseSyncedProjectOrderSnapshot(raw);
      recordLiveRemoteOrder(deviceId, next);
      fetchFenceRef.current.noteLiveUpdate(deviceId);
      setOrders((current) => {
        const copy = new Map(current);
        copy.set(deviceId, next);
        return copy;
      });
      return { kind: 'ok', snapshot: next };
    } catch (error) {
      if (!isCurrent()) return { kind: 'transient' };
      if (isHostProjectOrderChannelMissing(error)) {
        recordLiveRemoteOrder(deviceId, UNAVAILABLE_PROJECT_ORDER_SNAPSHOT);
        setOrders((current) => {
          const copy = new Map(current);
          copy.set(deviceId, UNAVAILABLE_PROJECT_ORDER_SNAPSHOT);
          return copy;
        });
        return { kind: 'unavailable' };
      }
      return { kind: 'transient' };
    }
  }, [orders]);

  return { apply, orders };
}

export function controllerManualOrderForDevice(
  deviceId: string,
  snapshot: SyncedProjectOrderSnapshot | undefined,
): string[] | null {
  if (!snapshot?.authoritative || snapshot.projectOrder !== 'custom') return null;
  return remapHostOrderToController(deviceId, snapshot.manualProjectOrder);
}
