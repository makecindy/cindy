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
type CatalogWork = Record<CatalogChange, boolean> & { reconnectGroups: boolean; touchedCapabilities: boolean };

const emptyCatalogWork = (): CatalogWork => ({ catalog: false, observed: false, groups: false, reconnectGroups: false, touchedCapabilities: false });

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
  const discardWork = (id: string) => {
    const work = devices.get(id);
    if (work) {
      devices.delete(id);
      invalidateDeviceProvidersForRefresh(id);
      if (work.touchedCapabilities) evictAgentCapabilitiesForDevice(id);
    }
  };
  const cancelWork = (id: string) => {
    clearTimeout(queued.get(id));
    queued.delete(id);
    scheduler.cancel(id);
    discardWork(id);
  };
  const evict = (id: string) => {
    discardWork(id);
    evictHostModelGroups(id);
  };
  const scheduler = new PeerRecoveryScheduler(async (id) => {
    const work = devices.get(id);
    if (disposed || !work) return { retry: false };
    const { catalog, observed, groups, reconnectGroups } = work;
    const readGroups = (groups || reconnectGroups) && hasHostModelGroupsConsumers(id);
    const providers = catalog || ((groups || observed) && hasDeviceProvidersConsumers(id));
    const agents = catalog ? catalogAgents : observed ? catalogAgents.filter(agent => hasAgentCapabilitiesConsumers(id, agent)) : [];
    if (!providers && !readGroups && !agents.length) {
      work.observed = work.groups = work.reconnectGroups = false;
      return { retry: false };
    }
    // Keep the invalidation pending without putting requests on an unreadable
    // link. Reuse the scheduler's backoff and cancellation, including dispose.
    if (options.canRead?.(id) === false) return { retry: true };
    work.catalog = work.observed = work.groups = work.reconnectGroups = false;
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
      work.reconnectGroups ||= reconnectGroups;
    }
    return { retry };
  });
  return {
    deviceIds(): readonly string[] { return [...devices.keys()]; },
    wake(deviceId?: string) {
      if (disposed) return;
      for (const id of deviceId ? [deviceId] : devices.keys()) {
        const work = devices.get(id);
        if (work && options.canRead?.(id) !== false && !queued.has(id)
          && (work.reconnectGroups || scheduler.getSnapshot(id).phase !== 'idle')) scheduler.request(id);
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
      const work = devices.get(id) ?? emptyCatalogWork();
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
    suspend(id: string) {
      cancelWork(id);
      markHostModelGroupsStale(id);
      if (hasHostModelGroupsConsumers(id)) devices.set(id, { ...emptyCatalogWork(), reconnectGroups: true });
    },
    cancel(id: string) {
      cancelWork(id);
      evictHostModelGroups(id);
    },
    clear() {
      for (const timer of queued.values()) clearTimeout(timer);
      queued.clear();
      scheduler.clear();
      for (const id of devices.keys()) evict(id);
    },
    dispose() {
      disposed = true;
      for (const timer of queued.values()) clearTimeout(timer);
      queued.clear();
      scheduler.clear();
      for (const id of devices.keys()) evict(id);
    },
  };
}
