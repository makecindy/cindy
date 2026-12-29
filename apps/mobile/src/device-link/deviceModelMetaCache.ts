import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  coldStartRelayKey,
  getColdStartScope,
  getColdStartValue,
  putColdStartValue,
} from '@/session/mobileColdStartCache';

import type { DeviceApiKeyStatus, MobileModelPricingMap } from '@/session/coldStartProjectionTypes';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from './selfHostedRelayRouting';
export type { DeviceApiKeyStatus } from '@/session/coldStartProjectionTypes';
export type DeviceModelMetaChangeReason = 'update' | 'evict' | 'clear';

function canUseColdStartModelMeta(): boolean {
  const scope = getColdStartScope();
  if (!scope) return false;
  const owner = getMobileAuthOwner();
  if (owner.switching) return false;
  if (!owner.accountKey || scope.accountKey !== owner.accountKey) return false;
  return scope.relayKey === coldStartRelayKey(getActiveSelfHostedRelay());
}

interface DeviceCache<T> {
  hasLive(deviceId: string): boolean;
  get(deviceId: string): T | undefined;
  getGen(deviceId: string): number;
  subscribe(deviceId: string, listener: (reason: DeviceModelMetaChangeReason) => void): () => void;
  fetch(deviceId: string, fetcher: () => Promise<T>): Promise<T | undefined>;
  evict(deviceId: string, retainDisplay?: boolean): void;
  clearAll(): void;
}

function createDeviceCache<T>(onWrite: (deviceId: string, value: T) => void): DeviceCache<T> {
  const cache = new Map<string, T>();
  const stale = new Set<string>();
  const inflight = new Map<string, Promise<T | undefined>>();
  const deviceGen = new Map<string, number>();
  const listeners = new Map<string, Set<(reason: DeviceModelMetaChangeReason) => void>>();

  const notify = (deviceId: string, reason: DeviceModelMetaChangeReason): void => {
    for (const listener of [...(listeners.get(deviceId) ?? [])]) listener(reason);
  };

  return {
    hasLive: (deviceId) => cache.has(deviceId) && !stale.has(deviceId),
    get: (deviceId) => cache.get(deviceId),
    getGen: (deviceId) => deviceGen.get(deviceId) ?? 0,
    subscribe(deviceId, listener) {
      const bucket = listeners.get(deviceId) ?? new Set<(reason: DeviceModelMetaChangeReason) => void>();
      bucket.add(listener);
      listeners.set(deviceId, bucket);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) listeners.delete(deviceId);
      };
    },
    fetch(deviceId, fetcher) {
      const cached = cache.get(deviceId);
      if (cached !== undefined && !stale.has(deviceId)) return Promise.resolve(cached);
      const ip = inflight.get(deviceId);
      if (ip) return ip;

      const startGen = deviceGen.get(deviceId) ?? 0;
      const owner = getMobileAuthOwner();
      const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
      const isCurrent = (): boolean =>
        (deviceGen.get(deviceId) ?? 0) === startGen
        && isMobileAuthOwnerCurrent(owner)
        && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;

      const p = fetcher()
        .then((res) => {
          if (!isCurrent()) return undefined;
          stale.delete(deviceId);
          cache.set(deviceId, res);
          inflight.delete(deviceId);
          onWrite(deviceId, res);
          notify(deviceId, 'update');
          return res;
        })
        .catch(() => {
          if (isCurrent()) inflight.delete(deviceId);
          return undefined;
        });
      inflight.set(deviceId, p);
      return p;
    },
    evict(deviceId, retainDisplay = false) {
      if (retainDisplay && cache.has(deviceId)) {
        stale.add(deviceId);
      } else {
        stale.delete(deviceId);
        cache.delete(deviceId);
      }
      inflight.delete(deviceId);
      deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
      notify(deviceId, 'evict');
    },
    clearAll() {
      const ids = new Set<string>([...cache.keys(), ...inflight.keys(), ...deviceGen.keys(), ...listeners.keys()]);
      cache.clear();
      stale.clear();
      inflight.clear();
      for (const id of ids) {
        deviceGen.set(id, (deviceGen.get(id) ?? 0) + 1);
      }
      for (const id of ids) {
        notify(id, 'clear');
      }
    },
  };
}

function persistDeviceModelMeta(deviceId: string): void {
  if (!canUseColdStartModelMeta()) return;
  const existing = getColdStartValue('modelMeta', deviceId);
  const pricing = pricingCache.hasLive(deviceId) ? pricingCache.get(deviceId) : existing?.pricing;
  const apiKeyStatus = keyStatusCache.hasLive(deviceId) ? keyStatusCache.get(deviceId) : existing?.apiKeyStatus;
  if (pricing === undefined && apiKeyStatus === undefined) return;
  putColdStartValue('modelMeta', deviceId, {
    ...(pricing !== undefined ? { pricing } : {}),
    ...(apiKeyStatus !== undefined ? { apiKeyStatus } : {}),
  });
}

const pricingCache = createDeviceCache<MobileModelPricingMap | null>((deviceId) => {
  persistDeviceModelMeta(deviceId);
});
const keyStatusCache = createDeviceCache<DeviceApiKeyStatus>((deviceId) => {
  persistDeviceModelMeta(deviceId);
});

export function hasLiveDeviceModelPricing(deviceId: string): boolean {
  return pricingCache.hasLive(deviceId);
}

export function getCachedDeviceModelPricing(
  deviceId: string,
): MobileModelPricingMap | null | undefined {
  const cached = pricingCache.get(deviceId);
  if (cached !== undefined) return cached;
  if (!canUseColdStartModelMeta()) return undefined;
  const disk = getColdStartValue('modelMeta', deviceId);
  return disk && 'pricing' in disk ? disk.pricing : undefined;
}

export function getDeviceModelPricingGen(deviceId: string): number {
  return pricingCache.getGen(deviceId);
}

export function subscribeDeviceModelPricing(
  deviceId: string,
  listener: (reason: DeviceModelMetaChangeReason) => void,
): () => void {
  return pricingCache.subscribe(deviceId, listener);
}

export function fetchDeviceModelPricing(
  deviceId: string,
  fetcher: () => Promise<MobileModelPricingMap | null>,
): Promise<MobileModelPricingMap | null | undefined> {
  return pricingCache.fetch(deviceId, async () => {
    const res = await fetcher();
    if (!res || typeof res !== 'object' || Array.isArray(res) || Object.keys(res).length === 0) {
      return null;
    }
    return res;
  });
}

export function hasLiveDeviceApiKeyStatus(deviceId: string): boolean {
  return keyStatusCache.hasLive(deviceId);
}

export function getCachedDeviceApiKeyStatus(deviceId: string): DeviceApiKeyStatus | undefined {
  if (keyStatusCache.hasLive(deviceId)) return keyStatusCache.get(deviceId);
  if (!canUseColdStartModelMeta()) return undefined;
  return getColdStartValue('modelMeta', deviceId)?.apiKeyStatus;
}

export function getDeviceApiKeyStatusGen(deviceId: string): number {
  return keyStatusCache.getGen(deviceId);
}

export function subscribeDeviceApiKeyStatus(
  deviceId: string,
  listener: (reason: DeviceModelMetaChangeReason) => void,
): () => void {
  return keyStatusCache.subscribe(deviceId, listener);
}

export function fetchDeviceApiKeyStatus(
  deviceId: string,
  fetcher: () => Promise<{ present: boolean }>,
): Promise<DeviceApiKeyStatus | undefined> {
  return keyStatusCache.fetch(deviceId, async () => {
    const res = await fetcher();
    return res?.present === true ? 'present' : 'absent';
  });
}

export function evictDeviceModelMeta(deviceId: string, options?: { retainPricing?: boolean }): void {
  if (canUseColdStartModelMeta()) {
    const pricing = options?.retainPricing ? getCachedDeviceModelPricing(deviceId) : undefined;
    putColdStartValue('modelMeta', deviceId, pricing ? { pricing } : null);
  }
  pricingCache.evict(deviceId, options?.retainPricing);
  keyStatusCache.evict(deviceId);
}

export function clearAllDeviceModelMeta(): void {
  pricingCache.clearAll();
  keyStatusCache.clearAll();
}

subscribeMobileAuthOwner(() => clearAllDeviceModelMeta());
subscribeSelfHostedRelayRoute(() => clearAllDeviceModelMeta());
