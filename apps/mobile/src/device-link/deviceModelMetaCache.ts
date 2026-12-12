import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

import type { MobileModelPricingMap } from './mobileMakerTransport';
import { subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';

export type DeviceApiKeyStatus = 'present' | 'absent' | 'unknown';
export type DeviceModelMetaChangeReason = 'update' | 'evict' | 'clear';

interface DeviceCache<T> {
  get(deviceId: string): T | undefined;
  getGen(deviceId: string): number;
  subscribe(deviceId: string, listener: (reason: DeviceModelMetaChangeReason) => void): () => void;
  fetch(deviceId: string, fetcher: () => Promise<T>): Promise<T | undefined>;
  evict(deviceId: string): void;
  clearAll(): void;
}

function createDeviceCache<T>(): DeviceCache<T> {
  const cache = new Map<string, T>();
  const inflight = new Map<string, Promise<T | undefined>>();
  const deviceGen = new Map<string, number>();
  const listeners = new Map<string, Set<(reason: DeviceModelMetaChangeReason) => void>>();

  const notify = (deviceId: string, reason: DeviceModelMetaChangeReason): void => {
    for (const listener of [...(listeners.get(deviceId) ?? [])]) listener(reason);
  };

  return {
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
      if (cached !== undefined) return Promise.resolve(cached);
      const ip = inflight.get(deviceId);
      if (ip) return ip;

      const startGen = deviceGen.get(deviceId) ?? 0;
      const isCurrent = (): boolean => (deviceGen.get(deviceId) ?? 0) === startGen;

      const p = fetcher()
        .then((res) => {
          if (!isCurrent()) return undefined;
          cache.set(deviceId, res);
          inflight.delete(deviceId);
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
    evict(deviceId) {
      cache.delete(deviceId);
      inflight.delete(deviceId);
      deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
      notify(deviceId, 'evict');
    },
    clearAll() {
      const ids = new Set<string>([...cache.keys(), ...inflight.keys(), ...deviceGen.keys(), ...listeners.keys()]);
      cache.clear();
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

const pricingCache = createDeviceCache<MobileModelPricingMap | null>();
const keyStatusCache = createDeviceCache<DeviceApiKeyStatus>();

export function getCachedDeviceModelPricing(
  deviceId: string,
): MobileModelPricingMap | null | undefined {
  return pricingCache.get(deviceId);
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

export function getCachedDeviceApiKeyStatus(deviceId: string): DeviceApiKeyStatus | undefined {
  return keyStatusCache.get(deviceId);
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

export function evictDeviceModelMeta(deviceId: string): void {
  pricingCache.evict(deviceId);
  keyStatusCache.evict(deviceId);
}

export function clearAllDeviceModelMeta(): void {
  pricingCache.clearAll();
  keyStatusCache.clearAll();
}

subscribeMobileAuthOwner(() => clearAllDeviceModelMeta());
subscribeSelfHostedRelayRoute(() => clearAllDeviceModelMeta());
