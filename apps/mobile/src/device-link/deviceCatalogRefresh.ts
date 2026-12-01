import { PeerRecoveryScheduler } from './peerRecoveryScheduler';
import {
  fetchDeviceProviders, getDeviceProvidersGen, hasDeviceProvidersConsumers, invalidateDeviceProvidersForRefresh,
  markDeviceFetchEpoch, type DeviceProvidersPayload,
} from './deviceProvidersCache';
import {
  commitAgentCapabilities, evictAgentCapabilitiesForDevice, fetchAgentCapabilities,
  getAgentCapabilitiesGeneration, hasAgentCapabilitiesConsumers, markAgentCapabilitiesStaleForDevice,
} from '@/session/agentCapabilitiesCache';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  evictHostModelGroups, hasHostModelGroupsConsumers, markHostModelGroupsStale, refreshObservedHostModelGroups,
} from '@/session/hostModelGroups';

const catalogAgents = ['claude-code', 'codex', 'pi'] as const;
type CatalogChange = 'catalog' | 'observed' | 'groups';
type CatalogWork = Record<CatalogChange, boolean> & { touchedCapabilities: boolean };

/** Provider pushes are invalidations, not an instruction to start four more
 * parallel RPCs. Reuse peer recovery's serialized rerun and cancellation rules. */
export function createDeviceCatalogRefresh(options: {
  readProviders(deviceId: string): Promise<DeviceProvidersPayload>;
  readCapabilities(deviceId: string, agent: 'claude-code' | 'codex' | 'pi'): Promise<unknown>;
  connectionEpoch(deviceId: string): number;
  canRead?(deviceId: string): boolean;
}) {
  let disposed = false;
  const queued = new Map<string, ReturnType<typeof setTimeout>>();
  const devices = new Map<string, CatalogWork>();
  const forget = (id: string) => {
    const work = devices.get(id);
    if (work) {
      devices.delete(id);
      invalidateDeviceProvidersForRefresh(id);
      if (work.touchedCapabilities) evictAgentCapabilitiesForDevice(id);
    }
    evictHostModelGroups(id);
  };
  const scheduler = new PeerRecoveryScheduler(async (id) => {
    const work = devices.get(id);
    if (disposed || !work) return { retry: false };
    const { catalog, observed, groups } = work;
    const readGroups = groups && hasHostModelGroupsConsumers(id);
    const providers = catalog || ((groups || observed) && hasDeviceProvidersConsumers(id));
    const agents = catalog ? catalogAgents : observed ? catalogAgents.filter(agent => hasAgentCapabilitiesConsumers(id, agent)) : [];
    if (!providers && !readGroups && !agents.length) {
      work.observed = work.groups = false;
      return { retry: false };
    }
    // Keep the invalidation pending without putting requests on an unreadable
    // link. Reuse the scheduler's backoff and cancellation, including dispose.
    if (options.canRead?.(id) === false) return { retry: true };
    work.catalog = work.observed = work.groups = false;
    const epoch = options.connectionEpoch(id);
    const providerGeneration = getDeviceProvidersGen(id);
    const generation = getAgentCapabilitiesGeneration(id);
    const current = () => !disposed && devices.get(id) === work && options.canRead?.(id) !== false;
    const read = <T,>(wanted: boolean, fetcher: () => Promise<T>): Promise<T> => {
      if (!wanted || !current() || getAgentCapabilitiesGeneration(id) !== generation) return Promise.reject(new Error('Catalog refresh superseded'));
      return fetcher();
    };
    await Promise.allSettled([
      readGroups && refreshObservedHostModelGroups(id, current),
      providers && fetchDeviceProviders(id, () => read(catalog || hasDeviceProvidersConsumers(id), () => options.readProviders(id))).then(() => {
        if (!disposed && getDeviceProvidersGen(id) === providerGeneration) markDeviceFetchEpoch(id, epoch);
      }),
      ...agents.map(async (agent) => {
        const raw = await fetchAgentCapabilities(id, agent, () => read(catalog || hasAgentCapabilitiesConsumers(id, agent), () => options.readCapabilities(id, agent)));
        const normalized = normalizeMobileAgentCapabilities(raw);
        if (!disposed && normalized) commitAgentCapabilities(id, agent, generation, normalized, raw);
      }),
    ]);
    // A gate may close while a cache read waits for an older in-flight read.
    // Retain that invalidation too; ordinary read errors keep existing policy.
    const retry = !disposed && devices.get(id) === work && options.canRead?.(id) === false;
    if (retry) {
      work.catalog ||= catalog;
      work.observed ||= observed;
      work.groups ||= groups;
    }
    return { retry };
  });
  return {
    deviceIds(): readonly string[] { return [...devices.keys()]; },
    wake(deviceId?: string) {
      if (disposed) return;
      for (const id of deviceId ? [deviceId] : devices.keys()) {
        // Resume only accepted work. Do not invalidate a healthy cache or
        // resurrect cancellation. Include running attempts so a recovery
        // racing their settlement cannot leave a newly installed retry asleep.
        if (devices.has(id) && options.canRead?.(id) !== false
          && scheduler.getSnapshot(id).phase !== 'idle') scheduler.request(id);
      }
    },
    notify(id: string, kind: CatalogChange = 'catalog') {
      if (disposed) return;
      invalidateDeviceProvidersForRefresh(id);
      if (kind === 'groups') {
        markHostModelGroupsStale(id);
        if (!hasDeviceProvidersConsumers(id) && !hasHostModelGroupsConsumers(id)) return;
      } else {
        markAgentCapabilitiesStaleForDevice(id);
        if (kind === 'observed' && !hasDeviceProvidersConsumers(id) && !catalogAgents.some(agent => hasAgentCapabilitiesConsumers(id, agent))) return;
      }
      const work = devices.get(id) ?? { catalog: false, observed: false, groups: false, touchedCapabilities: false };
      work[kind] = true;
      if (kind !== 'groups') work.touchedCapabilities = true;
      devices.set(id, work);
      if (queued.has(id)) return;
      // Separate socket callbacks from the same burst need a bounded batching
      // window, not just a microtask. Further notifications never extend it.
      queued.set(id, setTimeout(() => {
        queued.delete(id);
        if (disposed) return;
        scheduler.request(id);
      }, 50));
    },
    cancel(id: string) {
      clearTimeout(queued.get(id));
      queued.delete(id);
      scheduler.cancel(id);
      forget(id);
    },
    clear() {
      for (const timer of queued.values()) clearTimeout(timer);
      queued.clear();
      scheduler.clear();
      for (const id of devices.keys()) forget(id);
    },
    dispose() {
      disposed = true;
      for (const timer of queued.values()) clearTimeout(timer);
      queued.clear();
      scheduler.clear();
      for (const id of devices.keys()) forget(id);
    },
  };
}
