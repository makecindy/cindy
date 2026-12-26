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
  getRoutedAgentCapabilityGeneration,
  getRoutedCapabilityGeneration,
  hasDeviceCapabilitiesCachedOrInflight,
  prefetchDeviceCapabilities,
} from '@/hooks/useAgentCapabilities';
import {
  evictAllDeviceProviders,
  evictControlledDeviceProviders,
  evictDeviceProviders,
  getDeviceProvidersGeneration,
  getInterestedDeviceProviderTargets,
  getMountedControlledDeviceProviderTargets,
  getRoutedAgentProviderGeneration,
  getRoutedProviderGeneration,
  hasDeviceProvidersCachedOrInflight,
  isDeviceProvidersGenerationCurrent,
  prefetchDeviceProviders,
} from '@/hooks/useDeviceProviders';
import {
  isModelCatalogTargetRevoked,
  MODEL_CATALOG_TARGET_ACCESS_REVOKED,
} from '@/lib/invokeModelCatalog';
import {
  clearRoutedCatalogNegativeCache,
  clearRoutedCatalogNegativeCacheForAgentDevice,
  clearRoutedCatalogNegativeCacheForTaskDevice,
  isRoutedCatalogBackgroundRefreshSuppressed,
  resetRoutedCatalogAvailability,
  routedCatalogSuppressionError,
} from '@/lib/routedCatalogAvailability';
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
const shareCatalogRetryGenerations = new Map<string, number>();
const shareCatalogRecoverySequences = new Map<string, number>();

export function wasShareCatalogRecovered(deviceId: string, receivedChangeSequence: number): boolean {
  return shareCatalogRecoverySequences.get(deviceId) === receivedChangeSequence;
}

export function retryProviderShareCatalog(deviceId: string): Promise<void> {
  const pending = shareCatalogRetries.get(deviceId);
  if (pending) return pending;
  const owner = getDataOwnerGeneration();
  const route = parseModelCatalogKey(deviceId);
  const endpointsAreCurrent = captureRouteEndpoints(deviceId);
  shareCatalogRetryGenerations.set(deviceId, getDeviceProvidersGeneration(deviceId));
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
      && isDeviceProvidersGenerationCurrent(deviceId, shareCatalogRetryGenerations.get(deviceId) ?? Number.NaN)) {
      if (route) clearRoutedCatalogNegativeCache(deviceId);
      else clearRoutedCatalogNegativeCacheForAgentDevice(deviceId);
      const refresh = refreshRemoteCatalogSnapshot(deviceId, undefined, { ignoreRouteSuppression: true });
      if (result?.receivedChangeSequence !== undefined) {
        shareCatalogRecoverySequences.set(deviceId, result.receivedChangeSequence);
      }
      await refresh;
    }
  })().finally(() => {
    if (shareCatalogRetries.get(deviceId) === retry) {
      shareCatalogRetries.delete(deviceId);
      shareCatalogRetryGenerations.delete(deviceId);
    }
  });
  shareCatalogRetries.set(deviceId, retry);
  return retry;
}

function readProviders(deviceId: string, background: boolean) {
  return background && parseModelCatalogKey(deviceId)
    ? prefetchDeviceProviders(deviceId, { background }) : prefetchDeviceProviders(deviceId);
}

function readCapabilities(deviceId: string, background: boolean): Promise<void> {
  return background && parseModelCatalogKey(deviceId)
    ? prefetchDeviceCapabilities(deviceId, undefined, { background }) : prefetchDeviceCapabilities(deviceId);
}

function captureRouteEndpoints(deviceId: string): () => boolean {
  const route = parseModelCatalogKey(deviceId);
  if (!route) return () => true;
  const taskProviders = getRoutedProviderGeneration(route.taskDeviceId);
  const taskCapabilities = getRoutedCapabilityGeneration(route.taskDeviceId);
  const agentProviders = getRoutedAgentProviderGeneration(route.agentDeviceId);
  const agentCapabilities = getRoutedAgentCapabilityGeneration(route.agentDeviceId);
  return () =>
    getRoutedProviderGeneration(route.taskDeviceId) === taskProviders
    && getRoutedCapabilityGeneration(route.taskDeviceId) === taskCapabilities
    && getRoutedAgentProviderGeneration(route.agentDeviceId) === agentProviders
    && getRoutedAgentCapabilityGeneration(route.agentDeviceId) === agentCapabilities;
}

function getCurrentRefresh(deviceId: string) {
  const refresh = refreshes.get(deviceId);
  return refresh && isDeviceProvidersGenerationCurrent(deviceId, refresh.generation)
    && getDeviceCapabilitiesGeneration(deviceId) === refresh.capabilitiesGeneration
    && refresh.endpointsAreCurrent() ? refresh : undefined;
}

function settleSuppressedRoutedCatalog(routeKey: string, force = false): void {
  const hadScheduledRefresh = refreshes.delete(routeKey);
  const settle = force || hadScheduledRefresh;
  const error = routedCatalogSuppressionError(routeKey);
  if (settle || hasDeviceProvidersCachedOrInflight(routeKey)) {
    evictDeviceProviders(routeKey, { keepIdle: true, error });
  }
  if (settle || hasDeviceCapabilitiesCachedOrInflight(routeKey)) {
    evictDeviceCapabilities(routeKey, { keepIdle: true, error });
  }
  if (shareCatalogRetryGenerations.has(routeKey)) {
    shareCatalogRetryGenerations.set(routeKey, getDeviceProvidersGeneration(routeKey));
  }
}

async function scheduleRefresh(
  deviceId: string,
  generation: number,
  capabilitiesGeneration: number,
  schedule: ReturnType<typeof createCoalescedRefresh<void>>,
  read: () => Promise<unknown>,
  options?: { ignoreRouteSuppression?: boolean },
): Promise<void> {
  const endpointsAreCurrent = captureRouteEndpoints(deviceId);
  const refresh = { schedule, generation, capabilitiesGeneration, needsRead: false, endpointsAreCurrent };
  refreshes.set(deviceId, refresh);
  try {
    await schedule(async () => {
      if (!isDeviceProvidersGenerationCurrent(deviceId, generation)
        || getDeviceCapabilitiesGeneration(deviceId) !== capabilitiesGeneration
        || !endpointsAreCurrent() || refreshes.get(deviceId)?.schedule !== schedule) return;
      if (!options?.ignoreRouteSuppression && isRoutedCatalogBackgroundRefreshSuppressed(deviceId)) {
        settleSuppressedRoutedCatalog(deviceId, true);
        return;
      }
      await read();
    });
  } finally {
    if (refreshes.get(deviceId) === refresh) refreshes.delete(deviceId);
  }
}

export function invalidateControlledCatalogRoutes(
  taskDeviceId: string,
  catalogChanged: boolean,
  receivedChangeSequence?: number,
  evictOptions?: { keepIdle?: boolean; error?: string },
): ReadonlySet<string> {
  clearRoutedCatalogNegativeCacheForTaskDevice(taskDeviceId);
  const recovered = new Set<string>();
  for (const [key, sequence] of shareCatalogRecoverySequences) {
    if (parseModelCatalogKey(key)?.taskDeviceId !== taskDeviceId) continue;
    if (catalogChanged && sequence === receivedChangeSequence) recovered.add(key);
    else shareCatalogRecoverySequences.delete(key);
  }
  const affected = [...refreshes.keys()]
    .filter(key => parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId && !recovered.has(key))
    .map(key => ({ key, refresh: getCurrentRefresh(key) }));
  evictControlledDeviceProviders(taskDeviceId, recovered, evictOptions);
  evictControlledDeviceCapabilities(taskDeviceId, recovered, evictOptions);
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

export function refreshDiscoveredCatalogRoutes(
  taskDeviceId: string,
  recovered?: ReadonlySet<string>,
  availableSourceIds?: ReadonlySet<string>,
  onlyRoutes?: ReadonlySet<string>,
): void {
  const providers = new Set(getMountedControlledDeviceProviderTargets(taskDeviceId));
  const capabilities = new Set(getMountedControlledDeviceCapabilityTargets(taskDeviceId));
  for (const key of new Set([...providers, ...capabilities])) {
    if (onlyRoutes && !onlyRoutes.has(key)) continue;
    if (recovered?.has(key)) continue;
    const parsed = parseModelCatalogKey(key);
    if (
      (availableSourceIds !== undefined && parsed && !availableSourceIds.has(parsed.agentDeviceId))
      || isRoutedCatalogBackgroundRefreshSuppressed(key)
    ) {
      settleSuppressedRoutedCatalog(key, true);
      continue;
    }
    const current = getCurrentRefresh(key);
    if (current && !current.needsRead) continue;
    void scheduleRefresh(
      key, getDeviceProvidersGeneration(key), getDeviceCapabilitiesGeneration(key),
      current?.schedule ?? createCoalescedRefresh<void>(),
      () => Promise.all([
        providers.has(key) && readProviders(key, true),
        capabilities.has(key) && readCapabilities(key, true),
      ]),
    );
  }
}

export function invalidateRemoteCatalogSnapshots(): void {
  resetRoutedCatalogAvailability();
  evictAllDeviceProviders({ keepIdle: true });
  evictAllRemoteCapabilities({ keepIdle: true });
  refreshes.clear();
  shareCatalogRetries.clear();
  shareCatalogRetryGenerations.clear();
  shareCatalogRecoverySequences.clear();
}

export async function refreshRemoteCatalogSnapshot(deviceId: string, notification?: unknown,
  options?: { retireOnly?: boolean; ignoreRouteSuppression?: boolean; keepCached?: boolean; confirmedSince?: number; skipRoutedKeys?: ReadonlySet<string> }): Promise<void> {
  const ignoreRouteSuppression = options?.ignoreRouteSuppression === true;
  let retireOnly = options?.retireOnly === true;
  shareCatalogRecoverySequences.delete(deviceId);
  if (!retireOnly && isModelCatalogTargetRevoked(deviceId)) {
    const revokedEvict = {
      keepIdle: true as const,
      error: MODEL_CATALOG_TARGET_ACCESS_REVOKED,
      routedScope: 'task' as const,
    };
    evictDeviceProviders(deviceId, revokedEvict);
    evictDeviceCapabilities(deviceId, revokedEvict);
    refreshes.delete(deviceId);
    return;
  }
  if (!retireOnly && !ignoreRouteSuppression && parseModelCatalogKey(deviceId)
    && isRoutedCatalogBackgroundRefreshSuppressed(deviceId)) {
    settleSuppressedRoutedCatalog(deviceId);
    return;
  }
  const suppressedRoutedKeys = new Set<string>();
  const routedTargets: Array<{ key: string; previous: ReturnType<typeof getCurrentRefresh> }> = [];
  if (!retireOnly) {
    const allInterested = [
      ...getInterestedDeviceProviderTargets(deviceId),
      ...getInterestedDeviceCapabilityTargets(deviceId),
    ];
    const hasDirectInterest = allInterested.includes(deviceId);
    const interested = [...new Set(allInterested)].filter(key => key !== deviceId);
    for (const key of interested) {
      if (!ignoreRouteSuppression && isRoutedCatalogBackgroundRefreshSuppressed(key)) {
        suppressedRoutedKeys.add(key);
      } else {
        routedTargets.push({ key, previous: getCurrentRefresh(key) });
      }
    }
    if (!ignoreRouteSuppression && !hasDirectInterest
      && routedTargets.length === 0 && suppressedRoutedKeys.size > 0) {
      retireOnly = true;
    }
  }
  const retainDisplaySnapshot = !retireOnly
    && readProviderMetadataContinuity(notification)?.remainingMs !== 0;
  const keepCached = !retireOnly && options?.keepCached === true;
  const background = !ignoreRouteSuppression;
  const recheck = (key: string) => Promise.all([
    prefetchDeviceProviders(key, { revalidate: true, ...(background && parseModelCatalogKey(key) ? { background } : {}) }), readCapabilities(key, background),
  ]);
  const skipRoutedKeys = new Set<string>([
    ...(options?.skipRoutedKeys ?? []),
    ...suppressedRoutedKeys,
  ]);
  const previous = getCurrentRefresh(deviceId);
  const evictOptions = {
    retainDisplaySnapshot,
    ...(keepCached ? { keepCached: new Set([deviceId, ...routedTargets.map(({ key }) => key)]),
      confirmedSince: options?.confirmedSince } : {}),
    ...(retireOnly ? { keepIdle: true as const } : {}),
    ...(skipRoutedKeys.size > 0 ? { skipRoutedKeys } : {}),
  };
  const generation = evictDeviceProviders(deviceId, evictOptions);
  evictDeviceCapabilities(deviceId, evictOptions);
  for (const key of suppressedRoutedKeys) {
    settleSuppressedRoutedCatalog(key);
  }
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
    const read = () => keepCached ? recheck(key)
      : Promise.all([readProviders(key, background), readCapabilities(key, background)]);
    if (target.previous) {
      activeRoutes.push(scheduleRefresh(
        key, providers, capabilities, target.previous.schedule, read, { ignoreRouteSuppression },
      ));
    } else {
      idleRoutes.push(async () => {
        if (!isDeviceProvidersGenerationCurrent(key, providers)
          || getDeviceCapabilitiesGeneration(key) !== capabilities || !endpointsAreCurrent()) return;
        await scheduleRefresh(
          key, providers, capabilities, createCoalescedRefresh<void>(), read, { ignoreRouteSuppression },
        );
      });
    }
  }
  const direct = scheduleRefresh(
    deviceId, generation, getDeviceCapabilitiesGeneration(deviceId),
    previous?.schedule ?? createCoalescedRefresh<void>(),
    () => keepCached ? Promise.all([recheck(deviceId), ...idleRoutes.map(read => read())]) : Promise.all([
      readProviders(deviceId, background), readCapabilities(deviceId, background),
      ...idleRoutes.map(read => read()),
    ]),
    { ignoreRouteSuppression },
  );
  await Promise.all([direct, ...activeRoutes]);
}
