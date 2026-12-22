import { isProviderAccessDeniedError, MetadataSnapshotExpiry, readProviderMetadataContinuity } from '@cindy/device-link';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import {
  coldStartRelayKey,
  getColdStartScope,
  getColdStartValue,
  metadataDiskDeadline,
  putColdStartValue,
  subscribeColdStart,
} from './mobileColdStartCache';
import type { MobileAgentCapabilities } from '@/session/agentCapabilities';

type CapabilityListener = (value: MobileAgentCapabilities | null) => void;

const cache = new Map<string, MobileAgentCapabilities>();
const freshKeys = new Set<string>();
const accessRevisions = new Map<string, number>();
const expiry = new MetadataSnapshotExpiry({ boundUnstampedRetention: true });
const requestTimes = new WeakMap<object, { wall: number; mono: number }>();
const deviceGen = new Map<string, number>();
const listeners = new Map<string, Set<CapabilityListener>>();
const retiring = new Set<string>();
const inflight = new Map<string, { generation: number; promise: Promise<unknown> }>();

function canUseColdStartCapabilities(): boolean {
  const scope = getColdStartScope();
  if (!scope) return false;
  const owner = getMobileAuthOwner();
  if (owner.switching) return false;
  if (!owner.accountKey || scope.accountKey !== owner.accountKey) return false;
  return scope.relayKey === coldStartRelayKey(getActiveSelfHostedRelay());
}

export function isAgentCapabilitiesSupersededError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message === 'Capabilities read superseded' || message === 'Catalog refresh superseded';
}

function fetchAgentCapabilitiesInternal(
  deviceId: string,
  agentKind: string,
  fetcher: () => Promise<unknown>,
  retriedSuperseded: boolean,
): Promise<unknown> {
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const generation = getAgentCapabilitiesGeneration(deviceId);
  const owner = getMobileAuthOwner();
  const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
  deviceGen.set(deviceId, generation);
  const pending = inflight.get(key);
  if (pending) {
    if (pending.generation === generation) {
      if (retriedSuperseded) return pending.promise;
      return pending.promise.catch((error: unknown) => {
        if (isAgentCapabilitiesSupersededError(error) && isAgentCapabilitiesGenerationCurrent(deviceId, generation)) {
          return fetchAgentCapabilitiesInternal(deviceId, agentKind, fetcher, true);
        }
        throw error;
      });
    }
    return pending.promise.catch(() => undefined).then(() => {
      if (
        !isAgentCapabilitiesGenerationCurrent(deviceId, generation)
        || !isMobileAuthOwnerCurrent(owner)
        || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
      ) throw new Error('Capabilities read superseded');
      return fetchAgentCapabilitiesInternal(deviceId, agentKind, fetcher, retriedSuperseded);
    });
  }
  expiry.retain(key);
  const requestedAt = { wall: Date.now(), mono: performance.now() };
  const promise = Promise.resolve().then(fetcher).then((raw) => {
    if (inflight.get(key)?.promise === promise) inflight.delete(key);
    if (raw && typeof raw === 'object') requestTimes.set(raw, requestedAt);
    return raw;
  }, (error: unknown) => {
    if (inflight.get(key)?.promise === promise) inflight.delete(key);
    if (
      isAgentCapabilitiesGenerationCurrent(deviceId, generation)
      && isMobileAuthOwnerCurrent(owner)
      && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
      && isProviderAccessDeniedError(error)
    ) {
      accessRevisions.set(key, (accessRevisions.get(key) ?? 0) + 1);
      if (canUseColdStartCapabilities()) putColdStartValue('capabilities', key, null);
      retireSnapshot(key);
    }
    throw error;
  });
  inflight.set(key, { generation, promise });
  void promise.finally(() => {
    if (inflight.get(key)?.promise === promise) inflight.delete(key);
  }).catch(() => undefined);
  return promise;
}

export function fetchAgentCapabilities(
  deviceId: string,
  agentKind: string,
  fetcher: () => Promise<unknown>,
): Promise<unknown> {
  return fetchAgentCapabilitiesInternal(deviceId, agentKind, fetcher, false);
}

export function buildAgentCapabilitiesCacheKey(deviceId: string, agentKind: string): string {
  return `${deviceId} ${agentKind}`;
}

export function getCachedAgentCapabilities(key: string): MobileAgentCapabilities | null {
  if (!expiry.valid(key)) return null;
  const live = cache.get(key);
  if (live) return live;
  return canUseColdStartCapabilities() ? getColdStartValue('capabilities', key) : null;
}

export function isAgentCapabilitiesFresh(key: string): boolean {
  return freshKeys.has(key) && expiry.valid(key) && cache.has(key);
}

export function getAgentCapabilitiesAccessRevision(key: string): number {
  return accessRevisions.get(key) ?? 0;
}

export function getAgentCapabilitiesGeneration(deviceId: string): number {
  return deviceGen.get(deviceId) ?? 0;
}

export function isAgentCapabilitiesGenerationCurrent(
  deviceId: string,
  generation: number,
): boolean {
  return getAgentCapabilitiesGeneration(deviceId) === generation;
}

export function subscribeAgentCapabilities(
  deviceId: string,
  agentKind: string,
  listener: CapabilityListener,
): () => void {
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const bucket = listeners.get(key) ?? new Set<CapabilityListener>();
  const stopDisk = subscribeColdStart(() => {
    if (!cache.has(key)) {
      listener(canUseColdStartCapabilities() ? getColdStartValue('capabilities', key) : null);
    }
  });
  bucket.add(listener);
  listeners.set(key, bucket);
  return () => {
    stopDisk();
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(key);
  };
}

export function hasAgentCapabilitiesConsumers(deviceId: string, agentKind: string): boolean {
  return listeners.has(buildAgentCapabilitiesCacheKey(deviceId, agentKind));
}

export function agentCapabilitiesRequestedAt(raw: unknown) {
  return (raw && typeof raw === 'object' ? requestTimes.get(raw) : undefined)
    ?? { wall: Date.now(), mono: performance.now() };
}

export function commitAgentCapabilities(
  deviceId: string,
  agentKind: string,
  generation: number,
  value: MobileAgentCapabilities,
  raw?: unknown,
): boolean {
  if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)) return false;
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const requestedAt = agentCapabilitiesRequestedAt(raw);
  if (!expiry.remember(key, raw, requestedAt, () => retireSnapshot(key))) {
    if (canUseColdStartCapabilities()) putColdStartValue('capabilities', key, null);
    retireSnapshot(key);
    return false;
  }
  if (canUseColdStartCapabilities()) {
    putColdStartValue('capabilities', key, value, metadataDiskDeadline(raw, requestedAt));
  }
  cache.set(key, value);
  if (readProviderMetadataContinuity(raw)?.stale) freshKeys.delete(key);
  else freshKeys.add(key);
  for (const listener of listeners.get(key) ?? []) listener(value);
  return true;
}

function retireSnapshot(key: string): void {
  expiry.forget(key);
  freshKeys.delete(key);
  if (!cache.delete(key)) return;
  queueMicrotask(() => {
    if (cache.has(key)) return;
    for (const listener of listeners.get(key) ?? []) listener(null);
  });
}

export function markAgentCapabilitiesStaleForDevice(deviceId: string, source?: 'provider-push'): void {
  deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
  const prefix = `${deviceId} `;
  if (source === 'provider-push') {
    for (const [key, read] of inflight) {
      if (!key.startsWith(prefix) || retiring.has(key)) continue;
      retiring.add(key);
      inflight.delete(key);
      const release = () => retiring.delete(key);
      void read.promise.then(release, release);
    }
  }
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      freshKeys.delete(key);
      expiry.retain(key);
    }
  }
}

export function evictAgentCapabilitiesForDevice(deviceId: string): void {
  if (canUseColdStartCapabilities()) {
    for (const agent of ['claude-code', 'codex', 'pi']) putColdStartValue('capabilities', buildAgentCapabilitiesCacheKey(deviceId, agent), null);
  }
  const prefix = `${deviceId} `;
  deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
  for (const key of accessRevisions.keys()) {
    if (key.startsWith(prefix)) accessRevisions.delete(key);
  }
  for (const key of freshKeys) {
    if (key.startsWith(prefix)) freshKeys.delete(key);
  }
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) retireSnapshot(key);
  }
}

export function resetAgentCapabilitiesCache(): void {
  const deviceIds = new Set(deviceGen.keys());
  for (const key of [...cache.keys(), ...listeners.keys()]) {
    const separator = key.lastIndexOf(' ');
    if (separator > 0) deviceIds.add(key.slice(0, separator));
  }
  for (const deviceId of deviceIds) {
    deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
  }
  accessRevisions.clear();
  freshKeys.clear();
  for (const key of cache.keys()) retireSnapshot(key);
}

subscribeMobileAuthOwner(() => resetAgentCapabilitiesCache());
subscribeSelfHostedRelayRoute(() => resetAgentCapabilitiesCache());
