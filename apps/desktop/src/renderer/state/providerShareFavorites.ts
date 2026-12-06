import { useMemo, useRef, useSyncExternalStore } from 'react';
import type { ControlledModelFavoriteSource } from '../../shared/controlledModelCatalog';
import {
  parseProviderShareFavoriteSource,
  providerShareFavoriteSource,
  providerShareFavoriteWireKey,
  providerSharePickerState,
  type ProviderShareReceived,
} from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
} from '@/contexts/dataOwnerGeneration';
import type { ProviderShareReceivedSnapshot } from '../../shared/providerShare';
import {
  accessHostModelFavorites,
  type ModelFavoriteConfig,
  type ModelFavoriteItem,
} from './modelFavorites';
import type { FavoriteStore } from './useRemoteModelFavorites';

export { parseProviderShareFavoriteSource, providerShareFavoriteSource };

type Source = { shareId: string; memberId: string; providerId: string; region: ProviderShareReceived['owner']['region'] };

let snapshot: { membership: ProviderShareReceivedSnapshot | null; cleanupFailed: boolean } = {
  membership: null, cleanupFailed: false,
};
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const getSnapshot = () => snapshot;

export function providerShareFavoriteRegionsOf(items: readonly Pick<ModelFavoriteItem, 'providerId'>[]): Source['region'][] {
  return [...new Set(items.flatMap((item) => {
    const source = parseProviderShareFavoriteSource(item.providerId);
    return source ? [source.region] : [];
  }))];
}

/** 原收藏就是未完成清理的持久线索，不依赖另写一份可能同样失败的清理队列。 */
export function getProviderShareFavoriteRegions(ownerId: string | null): Source['region'][] {
  return providerShareFavoriteRegionsOf(accessHostModelFavorites(ownerId));
}

/** 可用来源立即发布；删除收藏需要退出回执或 Main 对成员终止的确认。 */
export function reconcileProviderShareFavorites(next: ProviderShareReceivedSnapshot): boolean {
  if (!next || !isDataOwnerPushStampCurrent(next.ownerStamp)) return false;
  let cleanupFailed = false;
  try {
    const items = accessHostModelFavorites(next.ownerStamp.dataOwnerId);
    const received = new Map(next.received.map(share => [share.shareId, share]));
    const left = new Set(next.leftMemberIds);
    for (const item of items) {
      const source = parseProviderShareFavoriteSource(item.providerId);
      if (!source) continue;
      const current = received.get(source.shareId);
      const confirmationRegion = (next.shareBudgetRegions && Object.hasOwn(next.shareBudgetRegions, source.shareId)
        ? next.shareBudgetRegions[source.shareId] : undefined) ?? source.region;
      const replaced = next.confirmedRegions.includes(confirmationRegion) && current?.owner.region === source.region
        && current.memberId !== source.memberId;
      // List omission suspends the projection; the favorite cannot grant access.
      if (!left.has(source.memberId) && !replaced) continue;
      accessHostModelFavorites(next.ownerStamp.dataOwnerId, { kind: 'remove', expected: item });
    }
  } catch {
    cleanupFailed = true;
  }
  snapshot = { membership: next, cleanupFailed };
  for (const listener of listeners) listener();
  return !cleanupFailed;
}

export function useProviderShareFavoriteCleanupFailed(): boolean {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return !!state.membership && isDataOwnerPushStampCurrent(state.membership.ownerStamp) && state.cleanupFailed;
}

/**
 * 聚合收藏只解析当前账号仍可用的原授权；同名供应商或重新申请的分享不能接管旧副本。
 * 分享者电脑暂时离线时仍解析(与选择器同一条 providerSharePickerState 规则)：收藏随目录置灰，
 * 不因在线状态来回变化而消失；只有在线但版本过旧(hostCapable=false)的分享不解析。
 */
export function useProviderShareFavoriteSources(routed?: ReadonlyMap<string, ControlledModelFavoriteSource>): ReadonlyMap<string, string> {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const current = state.membership && isDataOwnerPushStampCurrent(state.membership.ownerStamp)
    ? state.membership : null;
  return useMemo(() => routed ? new Map([...routed].map(([deviceId, share]) => [providerShareFavoriteSource(share), deviceId])) : new Map(
    (current?.received ?? [])
      .filter((share) => providerSharePickerState(share) !== 'paused' && !(share.hostOnline && !share.hostCapable)
        && !current?.unavailableShareIds?.includes(share.shareId) && !current?.leftMemberIds?.includes(share.memberId))
      .map((share) => [providerShareFavoriteSource(share), `share:${share.shareId}`]),
  ), [current, routed]);
}

/**
 * 按 `share:<shareId>` 反查写入收藏时应使用的来源键（与 useProviderShareFavorites 同一套有效成员判定）。
 * `wireLimit = true` 时（远控写入被控电脑）遵守收藏通道的 512 字节上限，超长的不提供星标。
 */
export function useProviderShareFavoriteKeysByDevice(
  routed?: ReadonlyMap<string, ControlledModelFavoriteSource>,
  wireLimit = false,
): ReadonlyMap<string, { providerId: string; sourceKey: string }> {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const current = state.membership && isDataOwnerPushStampCurrent(state.membership.ownerStamp)
    ? state.membership : null;
  return useMemo(() => {
    const map = new Map<string, { providerId: string; sourceKey: string }>();
    const encode = (share: { shareId: string; memberId: string; providerId: string; owner: { region: 'cn' | 'global' } }): string | null => {
      if (wireLimit) return providerShareFavoriteWireKey(share);
      try {
        return providerShareFavoriteSource(share);
      } catch {
        return null;
      }
    };
    if (routed) {
      for (const [deviceId, share] of routed) {
        const sourceKey = encode(share);
        if (sourceKey) map.set(deviceId, { providerId: share.providerId, sourceKey });
      }
      return map;
    }
    for (const share of current?.received ?? []) {
      if (share.status !== 'active'
        || current?.unavailableShareIds?.includes(share.shareId)
        || current?.leftMemberIds?.includes(share.memberId)) continue;
      const sourceKey = encode(share);
      if (sourceKey) map.set(`share:${share.shareId}`, { providerId: share.providerId, sourceKey });
    }
    return map;
  }, [current, routed, wireLimit]);
}

export function useProviderShareFavorites(
  deviceId: string | undefined,
  localItems: readonly ModelFavoriteItem[],
  home?: { items: readonly ModelFavoriteItem[]; store: FavoriteStore },
  routed?: ReadonlyMap<string, ControlledModelFavoriteSource>,
): { items: readonly ModelFavoriteItem[]; store: FavoriteStore } {
  const stored = home?.items ?? localItems;
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const owner = getDataOwnerGeneration();
  const membership = state.membership && isDataOwnerPushStampCurrent(state.membership.ownerStamp)
    ? state.membership : null;
  const routedRef = useRef(routed);
  routedRef.current = routed;
  const share = routed ? routed.get(deviceId ?? '') : membership?.received.find((item) =>
    `share:${item.shareId}` === deviceId && item.status === 'active'
    && !membership.unavailableShareIds?.includes(item.shareId) && !membership.leftMemberIds?.includes(item.memberId));
  const source = share ? providerShareFavoriteSource(share) : null;
  const project = (item: ModelFavoriteItem): ModelFavoriteItem => ({ ...item, providerId: share!.providerId });
  const assertCurrent = () => {
    if (routed) {
      const current = routedRef.current?.get(deviceId ?? '');
      if (!home || !source || !current || !isDataOwnerGenerationCurrent(owner)
        || providerShareFavoriteSource(current) !== source) throw new Error('Shared favorite source unavailable');
      return;
    }
    const current = snapshot.membership;
    if (!source || !share || !current || !isDataOwnerGenerationCurrent(owner) || !isDataOwnerPushStampCurrent(current.ownerStamp) ||
        current.ownerStamp.dataOwnerId !== owner.dataOwnerId ||
        current.unavailableShareIds?.includes(share.shareId) || current.leftMemberIds?.includes(share.memberId) ||
        !current.received.some((item) => item.status === 'active' && providerShareFavoriteSource(item) === source))
      throw new Error('Shared favorite source unavailable');
  };
  const expected = (uid: string) => {
    assertCurrent();
    const item = home
      ? home.store.get(uid)
      : accessHostModelFavorites(owner.dataOwnerId).find((item) => item.uid === uid);
    if (!item || item.providerId !== source) throw new Error('Shared favorite unavailable');
    return item;
  };
  const store: FavoriteStore = {
    get: (uid) => {
      const item = stored.find((item) => item.uid === uid && item.providerId === source);
      return item ? project(item) : undefined;
    },
    add: (config: ModelFavoriteConfig) => {
      assertCurrent();
      if (config.providerId !== share!.providerId) throw new Error('Shared provider changed');
      if (home) return home.store.add({ ...config, providerId: source! });
      accessHostModelFavorites(owner.dataOwnerId, { kind: 'add', item: { ...config, providerId: source! } });
    },
    update: (uid, patch) => {
      const before = expected(uid);
      if (home) return home.store.update(uid, patch);
      const item = { ...before, ...patch };
      accessHostModelFavorites(owner.dataOwnerId, {
        kind: 'update', expected: before,
        // 速度是三态。收成 true 后，星标对不上 ultrafast，再点会再加一条。
        item: {
          ...item,
          effort: item.effort ?? undefined,
          fast: item.fast === 'ultrafast' ? 'ultrafast' : item.fast ? true : undefined,
        },
      });
    },
    remove: (uid) => {
      const before = expected(uid);
      if (home) return home.store.remove(uid);
      accessHostModelFavorites(owner.dataOwnerId, { kind: 'remove', expected: before });
    },
  };
  const items = useMemo(() => source && share
    ? stored.filter((item) => item.providerId === source).map((item) => ({ ...item, providerId: share.providerId }))
    : [], [stored, source, share?.providerId]);
  return { items, store };
}
