import { PeerRecoveryScheduler } from './peerRecoveryScheduler';
import {
  createSupersededProviderReadError, fetchDeviceProviders, getDeviceProvidersGen, hasDeviceProvidersConsumers,
  invalidateDeviceProvidersForRefresh, markDeviceFetchEpoch, markDeviceProvidersStale, type DeviceProvidersPayload,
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
type CatalogFlags = Record<CatalogChange, boolean> & { reconnectGroups: boolean };
type CatalogWork = CatalogFlags & { touchedCapabilities: boolean; running?: CatalogFlags };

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
  const hasConsumersForWork = (id: string, work: CatalogFlags) => {
    const readGroups = (work.groups || work.reconnectGroups) && hasHostModelGroupsConsumers(id);
    const providers = work.catalog || ((work.groups || work.observed) && hasDeviceProvidersConsumers(id));
    const hasAgents = work.catalog || (work.observed && catalogAgents.some(agent => hasAgentCapabilitiesConsumers(id, agent)));
    return providers || readGroups || hasAgents;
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
      if (!work.catalog && !work.running) devices.delete(id);
      return { retry: false };
    }
    // Keep the invalidation pending without putting requests on an unreadable
    // link. Reuse the scheduler's backoff and cancellation, including dispose.
    if (options.canRead?.(id) === false) return { retry: true };
    work.catalog = work.observed = work.groups = work.reconnectGroups = false;
    work.running = { catalog, observed, groups, reconnectGroups };
    const epoch = options.connectionEpoch(id);
    const providerGeneration = getDeviceProvidersGen(id);
    const generation = getAgentCapabilitiesGeneration(id);
    const current = () => !disposed && devices.get(id) === work && options.canRead?.(id) !== false;
    const read = <T,>(wanted: boolean, fetcher: () => Promise<T>): Promise<T> => {
      if (!wanted || !current() || getAgentCapabilitiesGeneration(id) !== generation) {
        return Promise.reject(createSupersededProviderReadError('Catalog refresh superseded'));
      }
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
    if (devices.get(id) === work) work.running = undefined;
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
      for (const id of deviceId ? [deviceId] : [...devices.keys()]) {
        const work = devices.get(id);
        if (!work) continue;
        const idle = scheduler.getSnapshot(id).phase === 'idle';
        if (!hasConsumersForWork(id, work)) {
          if (idle && !work.running) devices.delete(id);
          continue;
        }
        if (options.canRead?.(id) !== false && !queued.has(id)
          && (work.catalog || work.observed || work.groups || work.reconnectGroups
            || !idle)) scheduler.request(id);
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
      clearTimeout(queued.get(id));
      queued.delete(id);
      scheduler.cancel(id);
      const prev = devices.get(id);
      const hasProviderConsumers = hasDeviceProvidersConsumers(id);
      const hasCapConsumers = catalogAgents.some(agent => hasAgentCapabilitiesConsumers(id, agent));
      const hasGroupConsumers = hasHostModelGroupsConsumers(id);
      const hadCatalog = !!(prev && (prev.catalog || prev.running?.catalog));
      const hadObserved = !!(prev && (prev.observed || prev.running?.observed));
      const hadGroups = !!(prev && (prev.groups || prev.running?.groups));
      const resumeCatalog = hadCatalog && (hasProviderConsumers || hasCapConsumers);
      const resumeObserved = hadObserved && (hasProviderConsumers || hasCapConsumers);
      const resumeGroups = (hadGroups && (hasProviderConsumers || hasGroupConsumers)) || hasGroupConsumers;
      const resumeReconnectGroups = hasGroupConsumers;
      if (prev) {
        devices.delete(id);
        markDeviceProvidersStale(id);
        if (prev.touchedCapabilities) markAgentCapabilitiesStaleForDevice(id);
      }
      markHostModelGroupsStale(id);
      if (resumeCatalog || resumeObserved || resumeGroups || resumeReconnectGroups) {
        devices.set(id, {
          // Resumed work after disconnect must re-check active consumers at wake/run
          // time instead of forcing unconditional catalog reads after leaving the screen.
          catalog: false,
          observed: resumeCatalog || resumeObserved,
          groups: resumeGroups,
          reconnectGroups: resumeReconnectGroups,
          touchedCapabilities: !!prev?.touchedCapabilities,
        });
      }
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
