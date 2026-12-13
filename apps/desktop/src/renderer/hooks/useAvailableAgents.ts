import { useEffect, useState } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { invokeModelCatalog } from '@/lib/invokeModelCatalog';
import { CONTROLLED_MODEL_CATALOG_CHANGED, parseModelCatalogKey } from '../../shared/controlledModelCatalog';

import type { MakerVendor } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import {
  evictDeviceCapabilities,
  prefetchDeviceCapabilities,
  refreshLocalCapabilities,
} from './useAgentCapabilities';

const log = createLogger('useAvailableAgents');

let localCapabilitiesRefreshInFlight: Promise<void> | null = null;
const remoteCapabilitiesRefreshInFlight = new Map<string, Promise<void>>();

function refreshLocalCapabilitiesOnce(): void {
  if (localCapabilitiesRefreshInFlight) return;
  const pending = refreshLocalCapabilities().finally(() => {
    if (localCapabilitiesRefreshInFlight === pending) localCapabilitiesRefreshInFlight = null;
  });
  localCapabilitiesRefreshInFlight = pending;
}

function refreshRemoteCapabilitiesOnce(deviceId: string): void {
  if (remoteCapabilitiesRefreshInFlight.has(deviceId)) return;
  evictDeviceCapabilities(deviceId, { retainDisplaySnapshot: true });
  const pending = prefetchDeviceCapabilities(deviceId).finally(() => {
    if (remoteCapabilitiesRefreshInFlight.get(deviceId) === pending) {
      remoteCapabilitiesRefreshInFlight.delete(deviceId);
    }
  });
  remoteCapabilitiesRefreshInFlight.set(deviceId, pending);
}

type RuntimeAgentKind = 'claude-code' | 'codex' | 'pi';

function toVendor(agent: RuntimeAgentKind): MakerVendor {
  return agent === 'claude-code' ? 'cc' : agent;
}

interface MakerApiShape {
  listAvailableAgents: () => Promise<RuntimeAgentKind[]>;
  onAgentsChanged: (cb: () => void) => () => void;
}
interface DeviceLinkShape {
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  onPresenceChanged?: (cb: (snapshot: { deviceId: string; online: boolean }) => void) => () => void;
  onStatusChanged?: (cb: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => () => void;
  onRemotePush?: (
    cb: (payload: { deviceId: string; channel: string; payload: unknown }) => void,
  ) => () => void;
}

function getMakerApi(): MakerApiShape | null {
  return (window as unknown as { electronAPI?: { maker?: MakerApiShape } }).electronAPI?.maker ?? null;
}
function getDeviceLink(): DeviceLinkShape | null {
  return (window as unknown as { electronAPI?: { deviceLink?: DeviceLinkShape } }).electronAPI?.deviceLink ?? null;
}

async function fetchAvailableAgents(deviceId?: string | null): Promise<RuntimeAgentKind[]> {
  if (deviceId) {
    const dl = getDeviceLink();
    if (!dl) throw new Error('device-link IPC not available');
    const raw = await invokeModelCatalog(dl, deviceId, 'maker:list-available-agents', []);
    return Array.isArray(raw) ? (raw.filter((v): v is RuntimeAgentKind =>
      v === 'claude-code' || v === 'codex' || v === 'pi') as RuntimeAgentKind[]) : [];
  }
  const api = getMakerApi();
  if (!api) throw new Error('maker IPC not available');
  return api.listAvailableAgents();
}

const REFETCH_MIN_INTERVAL_MS = 15_000;
interface AgentsCacheEntry {
  vendors: ReadonlySet<MakerVendor>;
  fetchedAt: number;
}
const agentsCache = new Map<string, AgentsCacheEntry>();
const inFlight = new Map<string, Promise<ReadonlySet<MakerVendor>>>();
const agentsCacheGeneration = new Map<string, number>();
const agentsCacheInvalidationScheduled = new Set<string>();
const rosterListeners = new Map<string, Set<() => void>>();
let localRosterSourceInstalled = false;
let remoteRosterSourceInstalled = false;
let ownerSubscriptionInstalled = false;
let relayStatus: 'stopped' | 'connecting' | 'online' | null = null;
const deviceOnline = new Map<string, boolean>();

function resetAgentsCacheOnOwnerChange(): void {
  const keys = new Set([
    ...agentsCache.keys(),
    ...inFlight.keys(),
    ...agentsCacheGeneration.keys(),
    ...rosterListeners.keys(),
  ]);
  for (const key of keys) {
    agentsCacheGeneration.set(key, currentAgentsCacheGeneration(key) + 1);
  }
  agentsCache.clear();
  inFlight.clear();
  agentsCacheInvalidationScheduled.clear();
  deviceOnline.clear();
  for (const key of keys) {
    for (const listener of rosterListeners.get(key) ?? []) listener();
  }
}

function ensureOwnerSubscription(): void {
  if (ownerSubscriptionInstalled) return;
  ownerSubscriptionInstalled = true;
  subscribeDataOwnerGeneration(resetAgentsCacheOnOwnerChange);
}

function currentAgentsCacheGeneration(key: string): number {
  return agentsCacheGeneration.get(key) ?? 0;
}

function invalidateAgentsCache(key: string): boolean {
  if (agentsCacheInvalidationScheduled.has(key)) return false;
  agentsCacheInvalidationScheduled.add(key);
  queueMicrotask(() => agentsCacheInvalidationScheduled.delete(key));
  const generation = currentAgentsCacheGeneration(key) + 1;
  agentsCacheGeneration.set(key, generation);
  agentsCache.delete(key);
  inFlight.delete(key);
  return true;
}

function remoteRosterKeys(): Set<string> {
  const keys = new Set([
    ...agentsCache.keys(),
    ...inFlight.keys(),
    ...rosterListeners.keys(),
  ]);
  keys.delete('');
  return keys;
}

function notifyRosterChanged(deviceId?: string): void {
  if (deviceId && !parseModelCatalogKey(deviceId)) {
    for (const key of remoteRosterKeys()) {
      const route = parseModelCatalogKey(key);
      if (route && (route.taskDeviceId === deviceId || route.agentDeviceId === deviceId)) notifyRosterChanged(key);
    }
  }
  if (deviceId && !remoteRosterKeys().has(deviceId)) return;
  const key = cacheKeyOf(deviceId);
  if (!invalidateAgentsCache(key)) return;
  if (deviceId) refreshRemoteCapabilitiesOnce(deviceId);
  else refreshLocalCapabilitiesOnce();
  for (const listener of rosterListeners.get(key) ?? []) listener();
}

export function refreshControlledAvailableAgents(taskDeviceId: string): void {
  for (const key of remoteRosterKeys()) {
    if (parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId) notifyRosterChanged(key);
  }
}

function ensureRosterSource(key: string): void {
  if (key === '') {
    if (localRosterSourceInstalled) return;
    const api = getMakerApi();
    if (!api?.onAgentsChanged) return;
    localRosterSourceInstalled = true;
    api.onAgentsChanged(() => notifyRosterChanged());
    return;
  }
  if (remoteRosterSourceInstalled) return;
  const dl = getDeviceLink();
  if (!dl) return;
  remoteRosterSourceInstalled = true;
  dl.onRemotePush?.((push) => {
    if (push.channel === 'maker:agents:changed' || push.channel === CONTROLLED_MODEL_CATALOG_CHANGED) notifyRosterChanged(push.deviceId);
  });
  dl.onPresenceChanged?.((snapshot) => {
    const wasOnline = deviceOnline.get(snapshot.deviceId);
    deviceOnline.set(snapshot.deviceId, snapshot.online);
    if (snapshot.online && wasOnline !== true) notifyRosterChanged(snapshot.deviceId);
  });
  dl.onStatusChanged?.(({ status }) => {
    const wasOnline = relayStatus;
    relayStatus = status;
    if (status === 'online' && wasOnline !== 'online') {
      for (const deviceId of remoteRosterKeys()) notifyRosterChanged(deviceId);
    }
  });
}

function subscribeRosterChanges(key: string, listener: () => void): () => void {
  ensureOwnerSubscription();
  const bucket = rosterListeners.get(key) ?? new Set<() => void>();
  bucket.add(listener);
  rosterListeners.set(key, bucket);
  ensureRosterSource(key);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) rosterListeners.delete(key);
  };
}

function cacheKeyOf(deviceId?: string | null): string {
  return deviceId ?? '';
}

function loadAvailableAgents(deviceId?: string | null): Promise<ReadonlySet<MakerVendor>> {
  ensureOwnerSubscription();
  const key = cacheKeyOf(deviceId);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const owner = getDataOwnerGeneration();
  const requestGeneration = currentAgentsCacheGeneration(key);
  const promise = fetchAvailableAgents(deviceId)
    .then((agents) => {
      const vendors: ReadonlySet<MakerVendor> = new Set(agents.map(toVendor));
      if (isDataOwnerGenerationCurrent(owner) && currentAgentsCacheGeneration(key) === requestGeneration) {
        agentsCache.set(key, { vendors, fetchedAt: Date.now() });
      }
      return vendors;
    })
    .finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
  inFlight.set(key, promise);
  return promise;
}

const EMPTY_VENDORS: ReadonlySet<MakerVendor> = new Set();

export interface UseAvailableAgentsResult {
  availableVendors: ReadonlySet<MakerVendor>;
  loaded: boolean;
  loading: boolean;
}

export function useAvailableAgents(deviceId?: string | null, enabled = true): UseAvailableAgentsResult {
  const key = cacheKeyOf(deviceId);
  const cached = enabled ? agentsCache.get(key) : undefined;
  const [ownerKey, setOwnerKey] = useState<string | null>(() => (enabled ? key : null));
  const [availableVendors, setAvailableVendors] = useState<ReadonlySet<MakerVendor>>(
    () => cached?.vendors ?? EMPTY_VENDORS,
  );
  const [loaded, setLoaded] = useState(() => cached !== undefined);
  const [loading, setLoading] = useState(() => enabled && cached === undefined);

  useEffect(() => {
    if (!enabled) {
      setOwnerKey(null);
      return;
    }
    let cancelled = false;
    const targetKey = cacheKeyOf(deviceId);
    const hit = agentsCache.get(targetKey);
    setOwnerKey(targetKey);
    setAvailableVendors(hit?.vendors ?? EMPTY_VENDORS);
    setLoaded(hit !== undefined);
    if (hit !== undefined) {
      setLoading(false);
    }
    const run = (): void => {
      const owner = getDataOwnerGeneration();
      const requestGeneration = currentAgentsCacheGeneration(targetKey);
      setLoading(true);
      loadAvailableAgents(deviceId)
        .then((vendors) => {
          if (
            cancelled ||
            !isDataOwnerGenerationCurrent(owner) ||
            currentAgentsCacheGeneration(targetKey) !== requestGeneration
          ) {
            return;
          }
          setAvailableVendors(vendors);
          setLoaded(true);
        })
        .catch((err: unknown) => {
          if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
          log.warn('listAvailableAgents failed; not gating agent entries this cycle', {
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (
            cancelled ||
            !isDataOwnerGenerationCurrent(owner) ||
            currentAgentsCacheGeneration(targetKey) !== requestGeneration
          ) {
            return;
          }
          setLoading(false);
        });
    };
    if (hit === undefined) {
      run();
    }
    const offRosterChanged = subscribeRosterChanges(targetKey, () => {
      setAvailableVendors(EMPTY_VENDORS);
      setLoaded(false);
      run();
    });
    const onFocus = (): void => {
      const fresh = agentsCache.get(cacheKeyOf(deviceId));
      if (fresh && Date.now() - fresh.fetchedAt < REFETCH_MIN_INTERVAL_MS) return;
      run();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      offRosterChanged();
    };
  }, [deviceId, enabled]);

  if (!enabled) {
    return { availableVendors: EMPTY_VENDORS, loaded: false, loading: false };
  }
  const ownsSelection = ownerKey === key;
  const syncHit = ownsSelection ? undefined : agentsCache.get(key);
  return {
    availableVendors: ownsSelection ? availableVendors : (syncHit?.vendors ?? EMPTY_VENDORS),
    loaded: ownsSelection ? loaded : syncHit !== undefined,
    loading: ownsSelection ? loading : syncHit === undefined,
  };
}

export function __resetAvailableAgentsCacheForTest(): void {
  for (const key of new Set([
    ...agentsCache.keys(),
    ...inFlight.keys(),
    ...agentsCacheGeneration.keys(),
  ])) {
    invalidateAgentsCache(key);
  }
  agentsCache.clear();
  inFlight.clear();
  agentsCacheInvalidationScheduled.clear();
}

export function useModelPickerAgents(current: RuntimeAgentKind, deviceId?: string | null, enabled = true): readonly RuntimeAgentKind[] | undefined {
  const { availableVendors, loaded } = useAvailableAgents(deviceId, enabled);
  if (!loaded) return undefined;
  return (['claude-code', 'codex', 'pi'] as const).filter(
    (agent) => agent === current || availableVendors.has(toVendor(agent)),
  );
}

export function getCachedAvailableVendors(): ReadonlySet<MakerVendor> | null {
  return agentsCache.get('')?.vendors ?? null;
}
