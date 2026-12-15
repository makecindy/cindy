import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { readProviderMetadataContinuity } from '@cindy/device-link';
import {
  evictAllRemoteCapabilities,
  evictControlledDeviceCapabilities,
  evictDeviceCapabilities,
  getDeviceCapabilitiesGeneration,
  getInterestedDeviceCapabilityTargets,
  getMountedControlledDeviceCapabilityTargets,
  getRoutedCapabilityGeneration,
  prefetchDeviceCapabilities,
} from '@/hooks/useAgentCapabilities';
import {
  evictAllDeviceProviders,
  evictControlledDeviceProviders,
  evictDeviceProviders,
  getDeviceProvidersGeneration,
  getInterestedDeviceProviderTargets,
  getMountedControlledDeviceProviderTargets,
  getRoutedProviderGeneration,
  isDeviceProvidersGenerationCurrent,
  prefetchDeviceProviders,
} from '@/hooks/useDeviceProviders';
import {
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  CONTROLLED_MODEL_CATALOG_RETRY_SHARE,
  parseModelCatalogKey,
  readReceivedCatalogChangeSequence,
} from '../../shared/controlledModelCatalog';
import { extractIpcError } from '../../shared/ipcError';

const refreshes = new Map<
  string,
  {
    schedule: ReturnType<typeof createCoalescedRefresh<void>>;
    generation: number;
    capabilitiesGeneration: number;
    needsRead: boolean;
    endpointsAreCurrent: () => boolean;
  }
>();

const shareCatalogRetries = new Map<string, Promise<void>>();
const shareCatalogRecoverySequences = new Map<string, number>();

export function wasShareCatalogRecovered(deviceId: string, receivedChangeSequence: number): boolean {
  return shareCatalogRecoverySequences.get(deviceId) === receivedChangeSequence;
}

export function retryProviderShareCatalog(deviceId: string): Promise<void> {
  const pending = shareCatalogRetries.get(deviceId);
  if (pending) return pending;
  const owner = getDataOwnerGeneration();
  const generation = getDeviceProvidersGeneration(deviceId);
  const route = parseModelCatalogKey(deviceId);
  const endpointsAreCurrent = captureRouteEndpoints(deviceId);
  const retry = (async () => {
    let result: { receivedChangeSequence?: number } | undefined;
    if (route) {
      try {
        const receipt = await window.electronAPI?.deviceLink?.invoke(route.taskDeviceId, CONTROLLED_MODEL_CATALOG_CHANNEL, [{
          op: CONTROLLED_MODEL_CATALOG_RETRY_SHARE, agentDeviceId: route.agentDeviceId,
        }]);
        result = { receivedChangeSequence: readReceivedCatalogChangeSequence(receipt) };
      } catch (error) {
        const failure = extractIpcError(error);
        if (failure?.code !== 'INVALID_PARAMS' || failure.message !== 'Invalid model catalog read') throw error;
      }
    } else {
      result = await window.electronAPI?.providerShare?.command({ action: 'retry-model-catalog', agentDeviceId: deviceId });
    }
    if (isDataOwnerGenerationCurrent(owner) && endpointsAreCurrent()
      && isDeviceProvidersGenerationCurrent(deviceId, generation)) {
      const refresh = refreshRemoteCatalogSnapshot(deviceId);
      if (result?.receivedChangeSequence !== undefined) {
        shareCatalogRecoverySequences.set(deviceId, result.receivedChangeSequence);
      }
      await refresh;
    }
  })().finally(() => {
    if (shareCatalogRetries.get(deviceId) === retry) shareCatalogRetries.delete(deviceId);
  });
  shareCatalogRetries.set(deviceId, retry);
  return retry;
}

function captureRouteEndpoints(deviceId: string): () => boolean {
  const route = parseModelCatalogKey(deviceId);
  const endpoints = route ? [route.taskDeviceId, route.agentDeviceId].map(key => ({
    key,
    providers: getRoutedProviderGeneration(key),
    capabilities: getRoutedCapabilityGeneration(key),
  })) : [];
  return () => endpoints.every(({ key, providers, capabilities }) =>
    getRoutedProviderGeneration(key) === providers
    && getRoutedCapabilityGeneration(key) === capabilities);
}

function getCurrentRefresh(deviceId: string) {
  const refresh = refreshes.get(deviceId);
  return refresh && isDeviceProvidersGenerationCurrent(deviceId, refresh.generation)
    && getDeviceCapabilitiesGeneration(deviceId) === refresh.capabilitiesGeneration
    && refresh.endpointsAreCurrent() ? refresh : undefined;
}

async function scheduleRefresh(
  deviceId: string,
  generation: number,
  capabilitiesGeneration: number,
  schedule: ReturnType<typeof createCoalescedRefresh<void>>,
  read: () => Promise<unknown>,
): Promise<void> {
  const endpointsAreCurrent = captureRouteEndpoints(deviceId);
  const refresh = { schedule, generation, capabilitiesGeneration, needsRead: false, endpointsAreCurrent };
  refreshes.set(deviceId, refresh);
  try {
    await schedule(async () => {
      if (!isDeviceProvidersGenerationCurrent(deviceId, generation)
        || getDeviceCapabilitiesGeneration(deviceId) !== capabilitiesGeneration
        || !endpointsAreCurrent() || refreshes.get(deviceId)?.schedule !== schedule) return;
      await read();
    });
  } finally {
    if (refreshes.get(deviceId) === refresh) refreshes.delete(deviceId);
  }
}

export function invalidateControlledCatalogRoutes(
  taskDeviceId: string, catalogChanged: boolean, receivedChangeSequence?: number,
): ReadonlySet<string> {
  const recovered = new Set<string>();
  for (const [key, sequence] of shareCatalogRecoverySequences) {
    if (parseModelCatalogKey(key)?.taskDeviceId !== taskDeviceId) continue;
    if (catalogChanged && sequence === receivedChangeSequence) recovered.add(key);
    else shareCatalogRecoverySequences.delete(key);
  }
  const affected = [...refreshes.keys()]
    .filter(key => parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId && !recovered.has(key))
    .map(key => ({ key, refresh: getCurrentRefresh(key) }));
  evictControlledDeviceProviders(taskDeviceId, recovered);
  evictControlledDeviceCapabilities(taskDeviceId, recovered);
  for (const { key, refresh } of affected) {
    if (!catalogChanged) {
      refreshes.delete(key);
      continue;
    }
    if (!refresh || refreshes.get(key) !== refresh) continue;
    refresh.generation = getDeviceProvidersGeneration(key);
    refresh.capabilitiesGeneration = getDeviceCapabilitiesGeneration(key);
    refresh.needsRead = true;
  }
  return recovered;
}

export function refreshDiscoveredCatalogRoutes(taskDeviceId: string, recovered?: ReadonlySet<string>): void {
  const providers = new Set(getMountedControlledDeviceProviderTargets(taskDeviceId));
  const capabilities = new Set(getMountedControlledDeviceCapabilityTargets(taskDeviceId));
  for (const key of new Set([...providers, ...capabilities])) {
    if (recovered?.has(key)) continue;
    const current = getCurrentRefresh(key);
    if (current && !current.needsRead) continue;
    void scheduleRefresh(
      key, getDeviceProvidersGeneration(key), getDeviceCapabilitiesGeneration(key),
      current?.schedule ?? createCoalescedRefresh<void>(),
      () => Promise.all([
        providers.has(key) && prefetchDeviceProviders(key),
        capabilities.has(key) && prefetchDeviceCapabilities(key),
      ]),
    );
  }
}

export function invalidateRemoteCatalogSnapshots(): void {
  evictAllDeviceProviders({ keepIdle: true });
  evictAllRemoteCapabilities({ keepIdle: true });
  refreshes.clear();
  shareCatalogRetries.clear();
  shareCatalogRecoverySequences.clear();
}

export async function refreshRemoteCatalogSnapshot(deviceId: string, notification?: unknown,
  options?: { retireOnly?: boolean }): Promise<void> {
  const retainDisplaySnapshot = !options?.retireOnly
    && readProviderMetadataContinuity(notification)?.remainingMs !== 0;
  const retireOnly = options?.retireOnly === true;
  shareCatalogRecoverySequences.delete(deviceId);
  const routedTargets = retireOnly ? [] : [...new Set([
    ...getInterestedDeviceProviderTargets(deviceId),
    ...getInterestedDeviceCapabilityTargets(deviceId),
  ])].filter(key => key !== deviceId).map(key => ({ key, previous: getCurrentRefresh(key) }));
  const previous = getCurrentRefresh(deviceId);
  const evictOptions = retireOnly ? { retainDisplaySnapshot, keepIdle: true } : { retainDisplaySnapshot };
  const generation = evictDeviceProviders(deviceId, evictOptions);
  evictDeviceCapabilities(deviceId, evictOptions);
  if (retireOnly) {
    refreshes.delete(deviceId);
    return;
  }
  const idleRoutes: Array<() => Promise<void>> = [];
  const activeRoutes: Promise<void>[] = [];
  for (const target of routedTargets) {
    const { key } = target;
    const providers = getDeviceProvidersGeneration(key);
    const capabilities = getDeviceCapabilitiesGeneration(key);
    const endpointsAreCurrent = captureRouteEndpoints(key);
    const read = () => Promise.all([prefetchDeviceProviders(key), prefetchDeviceCapabilities(key)]);
    if (target.previous) {
      activeRoutes.push(scheduleRefresh(key, providers, capabilities, target.previous.schedule, read));
    } else {
      idleRoutes.push(async () => {
        if (!isDeviceProvidersGenerationCurrent(key, providers)
          || getDeviceCapabilitiesGeneration(key) !== capabilities || !endpointsAreCurrent()) return;
        await scheduleRefresh(key, providers, capabilities, createCoalescedRefresh<void>(), read);
      });
    }
  }
  const direct = scheduleRefresh(
    deviceId, generation, getDeviceCapabilitiesGeneration(deviceId),
    previous?.schedule ?? createCoalescedRefresh<void>(),
    () => Promise.all([
      prefetchDeviceProviders(deviceId), prefetchDeviceCapabilities(deviceId),
      ...idleRoutes.map(read => read()),
    ]),
  );
  await Promise.all([direct, ...activeRoutes]);
}
