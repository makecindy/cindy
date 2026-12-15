import { isProviderAccessDeniedError, MetadataSnapshotExpiry } from '@cindy/device-link';
import { getColdStartValue, metadataDiskDeadline, putColdStartValue, subscribeColdStart } from './mobileColdStartCache';
import { hasTaskHostPickerCapabilityEvidence, type MobileAgentCapabilities } from '@/session/agentCapabilities';

type CapabilityListener = (value: MobileAgentCapabilities | null) => void;

const cache = new Map<string, MobileAgentCapabilities>();
const freshKeys = new Set<string>();
const taskHostPickerKeys = new Set<string>();
const expiry = new MetadataSnapshotExpiry({ boundUnstampedRetention: true });
const requestTimes = new WeakMap<object, { wall: number; mono: number }>();
const deviceGen = new Map<string, number>();
const listeners = new Map<string, Set<CapabilityListener>>();
type CapabilityFlights = Map<string, { generation: number; promise: Promise<unknown> }>;
const catalogFlights: CapabilityFlights = new Map();
const transportFlights: CapabilityFlights = new Map();

export function fetchAgentCapabilities(
  deviceId: string,
  agentKind: string,
  fetcher: () => Promise<unknown>,
): Promise<unknown> {
  return readAgentCapabilities(catalogFlights, deviceId, agentKind, fetcher);
}

export function fetchTransportAgentCapabilities(
  deviceId: string,
  agentKind: string,
  invoke: () => Promise<unknown>,
): Promise<unknown> {
  return readAgentCapabilities(transportFlights, deviceId, agentKind, invoke);
}

function readAgentCapabilities(
  inflight: CapabilityFlights,
  deviceId: string,
  agentKind: string,
  fetcher: () => Promise<unknown>,
): Promise<unknown> {
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const generation = getAgentCapabilitiesGeneration(deviceId);
  deviceGen.set(deviceId, generation);
  const pending = inflight.get(key);
  if (pending) {
    if (pending.generation === generation) return pending.promise;
    return pending.promise.catch(() => undefined).then(() => {
      if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)) throw new Error('Capabilities read superseded');
      return readAgentCapabilities(inflight, deviceId, agentKind, fetcher);
    });
  }
  expiry.retain(key);
  const requestedAt = { wall: Date.now(), mono: performance.now() };
  const promise = Promise.resolve().then(fetcher).then((raw) => {
    if (raw && typeof raw === 'object') {
      const earlier = requestTimes.get(raw);
      requestTimes.set(raw, earlier ? {
        wall: Math.min(earlier.wall, requestedAt.wall),
        mono: Math.min(earlier.mono, requestedAt.mono),
      } : requestedAt);
    }
    return raw;
  }, (error: unknown) => {
    if (isAgentCapabilitiesGenerationCurrent(deviceId, generation) && isProviderAccessDeniedError(error)) {
      putColdStartValue('capabilities', key, null);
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

export function buildAgentCapabilitiesCacheKey(deviceId: string, agentKind: string): string {
  return `${deviceId} ${agentKind}`;
}

export function getCachedAgentCapabilities(key: string): MobileAgentCapabilities | null {
  return expiry.valid(key) ? cache.get(key) ?? getColdStartValue('capabilities', key) : null;
}

export function isAgentCapabilitiesFresh(key: string): boolean {
  return freshKeys.has(key) && expiry.valid(key) && cache.has(key);
}

export function getFreshTaskHostPickerCapabilities(key: string): MobileAgentCapabilities | null {
  return taskHostPickerKeys.has(key) && isAgentCapabilitiesFresh(key) ? cache.get(key) ?? null : null;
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
  const stopDisk = subscribeColdStart(() => { if (!cache.has(key)) listener(getColdStartValue('capabilities', key)); });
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

export function commitAgentCapabilities(
  deviceId: string,
  agentKind: string,
  generation: number,
  value: MobileAgentCapabilities,
  raw?: unknown,
): boolean {
  if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)) return false;
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const requestedAt = (raw && typeof raw === 'object' ? requestTimes.get(raw) : undefined)
    ?? { wall: Date.now(), mono: performance.now() };
  if (!expiry.remember(key, raw, requestedAt, () => retireSnapshot(key))) {
    putColdStartValue('capabilities', key, null);
    retireSnapshot(key);
    return false;
  }
  putColdStartValue('capabilities', key, value, metadataDiskDeadline(raw, requestedAt));
  cache.set(key, value);
  freshKeys.add(key);
  if (hasTaskHostPickerCapabilityEvidence(raw)) taskHostPickerKeys.add(key);
  else taskHostPickerKeys.delete(key);
  for (const listener of listeners.get(key) ?? []) listener(value);
  return true;
}

function retireSnapshot(key: string): void {
  expiry.forget(key);
  freshKeys.delete(key);
  taskHostPickerKeys.delete(key);
  if (!cache.delete(key)) return;
  queueMicrotask(() => {
    if (cache.has(key)) return;
    for (const listener of listeners.get(key) ?? []) listener(null);
  });
}

export function markAgentCapabilitiesStaleForDevice(deviceId: string): void {
  deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
  const prefix = `${deviceId} `;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      freshKeys.delete(key);
      expiry.retain(key);
    }
  }
}

export function evictAgentCapabilitiesForDevice(deviceId: string): void {
  for (const agent of ['claude-code', 'codex', 'pi']) putColdStartValue('capabilities', buildAgentCapabilitiesCacheKey(deviceId, agent), null);
  const prefix = `${deviceId} `;
  deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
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
  freshKeys.clear();
  for (const key of cache.keys()) retireSnapshot(key);
}
