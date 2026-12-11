import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  REMOTE_CATALOG_FRESH_MS,
  isProviderAccessDeniedError,
  isSharedTaskPeer,
  readProviderMetadataContinuity,
} from '@cindy/device-link';
import { withTransientRemoteRetry } from '@cindy/maker-shared/device-link-contract';
import {
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  CONTROLLED_MODEL_CATALOG_CHANGED,
  modelCatalogKey,
  parseModelCatalogKey,
  readControlledFavoriteSource,
  readReceivedCatalogChangeSequence,
  type ControlledModelLocation,
} from '../../shared/controlledModelCatalog';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import {
  evictDeviceProviders,
  getCachedControlledDeviceProviderTargets,
  getRoutedProviderGeneration,
  subscribeRoutedProviderInvalidation,
} from './useDeviceProviders';
import {
  evictDeviceCapabilities,
  getCachedControlledDeviceCapabilityTargets,
} from './useAgentCapabilities';
import {
  DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  evictControlledPluginEngines,
  evictRemotePluginEngines,
  hasActiveControlledPluginEnginePicker,
  isPluginEngineWindowVisible,
  notifyRemotePluginEnginesChanged,
  refreshControlledPluginEngines,
  subscribePluginEnginePickerDemand,
} from './usePluginEngines';
import { refreshControlledAvailableAgents } from './useAvailableAgents';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import {
  invalidateControlledCatalogRoutes,
  refreshDiscoveredCatalogRoutes,
  refreshRemoteCatalogSnapshot,
} from '@/lib/remoteCatalogSnapshot';

const EMPTY_LOCATIONS: ControlledModelLocation[] = [];
const DETACH_GRACE_MS = 5_000;

type DeviceLinkApi = NonNullable<NonNullable<typeof window.electronAPI>['deviceLink']>;

function sameLocations(
  a: readonly ControlledModelLocation[] | undefined,
  b: readonly ControlledModelLocation[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left.agentDeviceId !== right.agentDeviceId || left.name !== right.name) return false;
    const lf = left.favoriteSource;
    const rf = right.favoriteSource;
    if (lf === rf) continue;
    if (
      !lf
      || !rf
      || lf.shareId !== rf.shareId
      || lf.memberId !== rf.memberId
      || lf.providerId !== rf.providerId
      || lf.owner.region !== rf.owner.region
    ) {
      return false;
    }
  }
  return true;
}

function isTerminalLocationsError(error: unknown): boolean {
  return isProviderAccessDeniedError(error) || extractIpcError(error)?.code === 'PRECONDITION_FAILED';
}

function evictRouteKey(route: string): void {
  evictDeviceProviders(route);
  evictDeviceCapabilities(route);
  evictRemotePluginEngines(route);
}

interface RefreshRequest {
  destructive: boolean;
  refreshCachedRoutes: 'none' | 'self-only' | 'all';
}

function mergeRefreshRequest(existing: RefreshRequest | null, next: RefreshRequest): RefreshRequest {
  if (!existing) return next;
  const destructive = existing.destructive || next.destructive;
  const rank = (mode: RefreshRequest['refreshCachedRoutes']): number =>
    mode === 'all' ? 2 : mode === 'self-only' ? 1 : 0;
  const refreshCachedRoutes = rank(existing.refreshCachedRoutes) >= rank(next.refreshCachedRoutes)
    ? existing.refreshCachedRoutes
    : next.refreshCachedRoutes;
  return { destructive, refreshCachedRoutes };
}

interface ControlledLocationsEntry {
  readonly deviceId: string;
  readonly owner: DataOwnerGeneration;
  readonly link: DeviceLinkApi;
  routedGen: number;
  hasSubscribers(): boolean;
  subscribe(listener: () => void): () => void;
  addSelfDeviceId(selfDeviceId: string | null | undefined): () => void;
  snapshot(): ControlledModelLocation[] | undefined;
  dispose(): void;
}

let entriesByOwner = new WeakMap<DataOwnerGeneration, Map<string, ControlledLocationsEntry>>();
let globalCatalogPushWatchers = 0;

export function registerControlledCatalogPushWatcher(): () => void {
  globalCatalogPushWatchers += 1;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    globalCatalogPushWatchers = Math.max(0, globalCatalogPushWatchers - 1);
  };
}

export function invalidateDetachedControlledModelLocations(
  deviceId: string,
  receivedChangeSequence?: number,
): void {
  const owner = getDataOwnerGeneration();
  const byDevice = entriesByOwner.get(owner);
  const existing = byDevice?.get(deviceId);
  if (existing?.hasSubscribers()) return;
  invalidateControlledCatalogRoutes(deviceId, true, receivedChangeSequence);
  evictControlledPluginEngines(deviceId);
  refreshControlledAvailableAgents(deviceId);
  if (existing) {
    existing.dispose();
    byDevice?.delete(deviceId);
  }
}

function createEntry(
  owner: DataOwnerGeneration,
  deviceId: string,
  link: DeviceLinkApi,
): ControlledLocationsEntry {
  let revision = 0;
  let activeRequest: number | null = null;
  let queuedRequest: RefreshRequest | null = null;
  let available = true;
  let supported = false;
  let hasResolved = false;
  let detached = false;
  let detachTimer: ReturnType<typeof setTimeout> | null = null;
  let lastConfirmedAt = 0;
  let completeLocations: ControlledModelLocation[] = [];
  let sourceIds = new Set<string>();
  const pendingPluginSources = new Map<string, number>();
  let pendingPluginSourceGen = 0;
  let pendingPluginFullGen = 0;
  let lastResolvedPluginFullGen = 0;
  let pendingPluginFullCoveredSources = new Set<string>();
  let pendingPluginRevalidateTimer: ReturnType<typeof setTimeout> | null = null;
  const hasPendingPluginRevalidate = (): boolean =>
    pendingPluginFullGen > lastResolvedPluginFullGen || pendingPluginSources.size > 0;
  const presenceStates = new Map<string, string>();
  let recoveredCatalogs: ReadonlySet<string> | undefined;
  let current: ControlledModelLocation[] | undefined = EMPTY_LOCATIONS;
  const subscribers = new Set<() => void>();
  const selfDeviceIds = new Map<string, number>();
  let detachListeners: (() => void) | null = null;

  const notify = (): void => {
    for (const listener of subscribers) listener();
  };

  const setCurrent = (next: ControlledModelLocation[] | undefined): void => {
    if (sameLocations(current, next)) return;
    current = next;
    notify();
  };

  const clearDetachTimer = (): void => {
    if (detachTimer !== null) {
      clearTimeout(detachTimer);
      detachTimer = null;
    }
  };

  const performDetach = (): void => {
    clearDetachTimer();
    revision += 1;
    queuedRequest = null;
    detached = true;
    detachListeners?.();
  };

  const resetLocalState = (): void => {
    clearDetachTimer();
    revision += 1;
    activeRequest = null;
    queuedRequest = null;
    available = true;
    supported = false;
    hasResolved = false;
    detached = false;
    lastConfirmedAt = 0;
    completeLocations = [];
    sourceIds = new Set();
    pendingPluginSources.clear();
    pendingPluginSourceGen = 0;
    pendingPluginFullGen = 0;
    lastResolvedPluginFullGen = 0;
    pendingPluginFullCoveredSources = new Set();
    if (pendingPluginRevalidateTimer !== null) {
      clearTimeout(pendingPluginRevalidateTimer);
      pendingPluginRevalidateTimer = null;
    }
    presenceStates.clear();
    recoveredCatalogs = undefined;
    current = EMPTY_LOCATIONS;
  };

  const invalidate = (catalogChanged: boolean, receivedChangeSequence?: number): void => {
    revision += 1;
    recoveredCatalogs = invalidateControlledCatalogRoutes(deviceId, catalogChanged, receivedChangeSequence);
    evictControlledPluginEngines(deviceId);
    refreshControlledAvailableAgents(deviceId);
    if (current !== undefined) setCurrent(EMPTY_LOCATIONS);
  };

  const refresh = async (mode: RefreshRequest): Promise<void> => {
    const { destructive, refreshCachedRoutes } = mode;
    if (subscribers.size === 0 || activeRequest !== null || !available || !isDataOwnerGenerationCurrent(owner)) return;
    const request = ++revision;
    activeRequest = request;
    const pendingFullGenAtStart = pendingPluginFullGen;
    const pendingFullCoveredAtStart = new Set(pendingPluginFullCoveredSources);
    const pendingSourceGenAtStart = pendingPluginSourceGen;
    const pendingSourcesAtStart = new Map(pendingPluginSources);
    const isCurrent = (): boolean =>
      subscribers.size > 0 && request === revision && isDataOwnerGenerationCurrent(owner);
    try {
      const raw = await withTransientRemoteRetry(
        () => (isCurrent() && available
          ? link.invoke(deviceId, CONTROLLED_MODEL_CATALOG_CHANNEL, [{ op: 'locations' }])
          : Promise.resolve(undefined)),
        { maxAttempts: 3 },
      );
      if (!isCurrent()) return;
      const value = raw as { status?: unknown; locations?: unknown } | null;
      if (!value || !Array.isArray(value.locations)) throw new Error('Invalid model locations');
      let locations = value.locations
        .filter((entry): entry is ControlledModelLocation =>
          !!entry
          && typeof entry === 'object'
          && typeof entry.agentDeviceId === 'string'
          && entry.agentDeviceId.length > 0
          && typeof entry.name === 'string')
        .map((entry) => {
          const favoriteSource = readControlledFavoriteSource(entry.favoriteSource, entry.agentDeviceId);
          return {
            agentDeviceId: entry.agentDeviceId,
            name: entry.name,
            ...(favoriteSource ? { favoriteSource } : {}),
          };
        });
      const degraded = value.status === 'degraded';
      if (degraded) {
        locations = [
          ...completeLocations.filter(
            (location) =>
              !isProviderShareAgentDeviceId(location.agentDeviceId)
              && !locations.some((item) => item.agentDeviceId === location.agentDeviceId),
          ),
          ...locations,
        ];
      } else {
        completeLocations = locations;
      }
      const nextSourceIds = new Set(locations.map((location) => location.agentDeviceId));
      if (!destructive && hasResolved) {
        for (const previousId of sourceIds) {
          if (nextSourceIds.has(previousId)) continue;
          if (degraded && !isProviderShareAgentDeviceId(previousId)) continue;
          const route = modelCatalogKey(previousId, deviceId);
          if (route) evictRouteKey(route);
        }
      }
      supported = true;
      hasResolved = true;
      lastConfirmedAt = Date.now();
      entry.routedGen = getRoutedProviderGeneration(deviceId);
      sourceIds = nextSourceIds;
      setCurrent(locations);
      if (destructive || recoveredCatalogs !== undefined) {
        refreshDiscoveredCatalogRoutes(deviceId, recoveredCatalogs);
        recoveredCatalogs = undefined;
      } else if (refreshCachedRoutes !== 'none') {
        const cachedRoutes = new Set([
          ...getCachedControlledDeviceProviderTargets(deviceId),
          ...getCachedControlledDeviceCapabilityTargets(deviceId),
        ]);
        for (const route of cachedRoutes) {
          const parsed = parseModelCatalogKey(route);
          if (!parsed || !nextSourceIds.has(parsed.agentDeviceId)) continue;
          if (refreshCachedRoutes === 'self-only' && !selfDeviceIds.has(parsed.agentDeviceId)) continue;
          void refreshRemoteCatalogSnapshot(route);
        }
      }
      refreshControlledPluginEngines(deviceId, sourceIds);
      const resolvedFull = pendingFullGenAtStart > lastResolvedPluginFullGen;
      if (resolvedFull) {
        lastResolvedPluginFullGen = pendingFullGenAtStart;
        if (pendingPluginFullGen === pendingFullGenAtStart) {
          pendingPluginFullCoveredSources.clear();
        }
        for (const sourceId of sourceIds) {
          if (pendingFullCoveredAtStart.has(sourceId)) continue;
          const route = modelCatalogKey(sourceId, deviceId);
          if (route) notifyRemotePluginEnginesChanged(route);
        }
      }
      if (pendingSourcesAtStart.size > 0) {
        for (const [sourceId, gen] of pendingSourcesAtStart) {
          if (pendingPluginSources.get(sourceId) === gen) pendingPluginSources.delete(sourceId);
          if (!resolvedFull && sourceIds.has(sourceId)) {
            const route = modelCatalogKey(sourceId, deviceId);
            if (route) notifyRemotePluginEnginesChanged(route);
          }
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      const code = extractIpcError(error)?.code;
      if (
        !supported
        && (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
          || code === 'NOT_FOUND'
          || code === 'UNSUPPORTED_CAPABILITY')
      ) {
        hasResolved = true;
        setCurrent(undefined);
      } else if (supported && (destructive || isTerminalLocationsError(error))) {
        if (!destructive) invalidate(false);
        else setCurrent(EMPTY_LOCATIONS);
      }
    } finally {
      if (activeRequest === request) {
        activeRequest = null;
        if (subscribers.size === 0 && detachTimer !== null) {
          performDetach();
        } else if (queuedRequest !== null && subscribers.size > 0) {
          const next = queuedRequest;
          queuedRequest = null;
          void refresh(next);
        } else if (
          hasPendingPluginRevalidate()
          && (pendingPluginFullGen > pendingFullGenAtStart || pendingPluginSourceGen > pendingSourceGenAtStart)
        ) {
          schedulePendingPluginRevalidate();
        }
      }
    }
  };

  const clearPendingPluginRevalidateTimer = (): void => {
    if (pendingPluginRevalidateTimer !== null) {
      clearTimeout(pendingPluginRevalidateTimer);
      pendingPluginRevalidateTimer = null;
    }
  };

  const schedulePendingPluginRevalidate = (): void => {
    if (
      !hasPendingPluginRevalidate()
      || !available
      || subscribers.size === 0
      || !isDataOwnerGenerationCurrent(owner)
      || !isPluginEngineWindowVisible()
      || !hasActiveControlledPluginEnginePicker(deviceId)
    ) {
      return;
    }
    if (pendingPluginRevalidateTimer !== null) return;
    pendingPluginRevalidateTimer = setTimeout(() => {
      pendingPluginRevalidateTimer = null;
      if (
        !hasPendingPluginRevalidate()
        || !available
        || subscribers.size === 0
        || !isDataOwnerGenerationCurrent(owner)
        || !isPluginEngineWindowVisible()
        || !hasActiveControlledPluginEnginePicker(deviceId)
      ) {
        return;
      }
      if (activeRequest !== null) return;
      revalidate();
    }, DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
  };

  const revalidate = (refreshCachedRoutes: RefreshRequest['refreshCachedRoutes'] = 'none'): void => {
    if (subscribers.size === 0) {
      performDetach();
      return;
    }
    const next: RefreshRequest = { destructive: false, refreshCachedRoutes };
    if (activeRequest !== null) {
      queuedRequest = mergeRefreshRequest(queuedRequest, next);
      return;
    }
    void refresh(next);
  };

  const reload = (catalogChanged = false, receivedChangeSequence?: number): void => {
    invalidate(catalogChanged, receivedChangeSequence);
    if (subscribers.size === 0) {
      hasResolved = false;
      performDetach();
      return;
    }
    const next: RefreshRequest = { destructive: true, refreshCachedRoutes: 'none' };
    if (activeRequest !== null) {
      queuedRequest = mergeRefreshRequest(queuedRequest, next);
      return;
    }
    void refresh(next);
  };

  const attachListeners = (): void => {
    if (detachListeners) return;
    const offStatus = link.onStatusChanged?.(({ status, directDataDeviceIds }) => {
      const nextAvailable = status === 'online' || directDataDeviceIds?.includes(deviceId) === true;
      if (available === nextAvailable) return;
      available = nextAvailable;
      reload();
    });
    const offPresence = link.onPresenceChanged?.((presence) => {
      const signature = `${presence.online}:${presence.remoteControlEnabled}`;
      if (presenceStates.get(presence.deviceId) === signature) return;
      presenceStates.set(presence.deviceId, signature);
      if (presence.deviceId === deviceId) {
        available = presence.online && presence.remoteControlEnabled;
        reload();
        return;
      }
      if (!available) return;
      if (sourceIds.has(presence.deviceId)) {
        if (!presence.online || !presence.remoteControlEnabled) {
          const route = modelCatalogKey(presence.deviceId, deviceId);
          if (route) evictRouteKey(route);
        }
        revalidate();
      } else if (presence.online && presence.remoteControlEnabled) {
        revalidate();
      }
    });
    const offReset = link.onPeerLinkReset?.((event) => {
      if (event.deviceId === deviceId) {
        reload();
      } else if (sourceIds.has(event.deviceId)) {
        const route = modelCatalogKey(event.deviceId, deviceId);
        if (route) evictRouteKey(route);
        revalidate();
      }
    });
    const offControl = link.onControlTargetChanged?.((event) => {
      if (event.deviceId === deviceId) {
        available = event.enabled;
        reload();
      }
    });
    const offPush = link.onRemotePush?.((event) => {
      if (readProviderMetadataContinuity(event.payload)?.remainingMs === 0) {
        if (event.deviceId === deviceId) {
          evictDeviceProviders(deviceId, { directOnly: true });
          evictDeviceCapabilities(deviceId, { directOnly: true });
        } else if (parseModelCatalogKey(event.deviceId)?.taskDeviceId === deviceId) {
          evictRouteKey(event.deviceId);
        } else if (sourceIds.has(event.deviceId)) {
          const route = modelCatalogKey(event.deviceId, deviceId);
          if (route) evictRouteKey(route);
        }
        return;
      }
      if (event.deviceId === deviceId && event.channel === CONTROLLED_MODEL_CATALOG_CHANGED) {
        reload(true, readReceivedCatalogChangeSequence(event.payload));
      } else if (
        (event.channel === 'maker:provider:changed' || event.channel === 'maker:agents:changed')
        && (event.deviceId === deviceId || sourceIds.has(event.deviceId))
      ) {
        reload(true);
      } else if (
        event.channel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL
        && event.deviceId === deviceId
      ) {
        const sourceDeviceId = event.payload && typeof event.payload === 'object'
          && typeof (event.payload as { sourceDeviceId?: unknown }).sourceDeviceId === 'string'
          ? (event.payload as { sourceDeviceId: string }).sourceDeviceId
          : null;
        if (sourceDeviceId) {
          if (sourceIds.has(sourceDeviceId)) {
            const route = modelCatalogKey(sourceDeviceId, deviceId);
            if (route) notifyRemotePluginEnginesChanged(route);
          } else if (sourceDeviceId !== deviceId) {
            pendingPluginSources.set(sourceDeviceId, ++pendingPluginSourceGen);
            schedulePendingPluginRevalidate();
          }
        } else {
          for (const sourceId of sourceIds) {
            const route = modelCatalogKey(sourceId, deviceId);
            if (route) notifyRemotePluginEnginesChanged(route);
          }
          pendingPluginFullCoveredSources = new Set(sourceIds);
          pendingPluginFullGen += 1;
          schedulePendingPluginRevalidate();
        }
      } else if (
        event.channel === PLUGIN_ENGINES_CHANGED_CHANNEL
        && sourceIds.has(event.deviceId)
      ) {
        const route = modelCatalogKey(event.deviceId, deviceId);
        if (route) notifyRemotePluginEnginesChanged(route);
      }
    });
    const offRoutedInvalidation = subscribeRoutedProviderInvalidation((invalidatedDeviceId, options) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (invalidatedDeviceId === null) {
        entry.routedGen = getRoutedProviderGeneration(deviceId);
        resetLocalState();
        notify();
        return;
      }
      if (invalidatedDeviceId !== deviceId) return;
      entry.routedGen = getRoutedProviderGeneration(deviceId);
      if (options?.retainDisplaySnapshot) {
        if (activeRequest === null) revalidate();
        return;
      }
      revision += 1;
      queuedRequest = null;
      hasResolved = false;
      lastConfirmedAt = 0;
      completeLocations = [];
      sourceIds = new Set();
      setCurrent(EMPTY_LOCATIONS);
    });
    const reloadLocalSource = (): void => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (subscribers.size === 0) {
        reload(true);
        return;
      }
      if (selfDeviceIds.size === 0) return;
      if (!supported || [...selfDeviceIds.keys()].some((id) => sourceIds.has(id))) reload(true);
    };
    const projectLocalRemoteEngines = (list: readonly unknown[]): string => JSON.stringify(
      list.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const { reportedModelDetails: _localOnly, ...remoteVisible } = item as Record<string, unknown>;
        return remoteVisible;
      }),
    );
    let lastLocalRemoteProjection: string | undefined;
    void window.electronAPI?.maker?.listPluginEngines?.()
      .then((list) => {
        if (lastLocalRemoteProjection === undefined && Array.isArray(list)) {
          lastLocalRemoteProjection = projectLocalRemoteEngines(list);
        }
      })
      .catch(() => undefined);
    const reloadLocalPluginEngines = (list?: readonly unknown[]): void => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (subscribers.size === 0) {
        performDetach();
        return;
      }
      if (selfDeviceIds.size === 0) return;
      if (Array.isArray(list)) {
        const nextProjection = projectLocalRemoteEngines(list);
        if (lastLocalRemoteProjection !== undefined && nextProjection === lastLocalRemoteProjection) return;
        lastLocalRemoteProjection = nextProjection;
      }
      for (const selfId of selfDeviceIds.keys()) {
        if (!sourceIds.has(selfId)) continue;
        const route = modelCatalogKey(selfId, deviceId);
        if (route) notifyRemotePluginEnginesChanged(route);
      }
    };
    const offProviders = window.electronAPI?.maker?.onProvidersChanged?.(reloadLocalSource);
    const offAgents = window.electronAPI?.maker?.onAgentsChanged?.(reloadLocalSource);
    const offPluginEngines = window.electronAPI?.maker?.onPluginEnginesChanged?.(reloadLocalPluginEngines);
    const offPickerDemand = subscribePluginEnginePickerDemand(() => {
      if (hasPendingPluginRevalidate()) schedulePendingPluginRevalidate();
    });
    const revalidateOnFocus = (): void => {
      if (!available || !isDataOwnerGenerationCurrent(owner)) return;
      if (hasPendingPluginRevalidate()) schedulePendingPluginRevalidate();
      if (hasResolved && lastConfirmedAt > 0 && Date.now() - lastConfirmedAt < REMOTE_CATALOG_FRESH_MS) return;
      revalidate();
    };
    window.addEventListener('focus', revalidateOnFocus);
    detachListeners = () => {
      clearPendingPluginRevalidateTimer();
      offStatus?.();
      offPresence?.();
      offReset?.();
      offControl?.();
      offPush?.();
      offRoutedInvalidation();
      offProviders?.();
      offAgents?.();
      offPluginEngines?.();
      offPickerDemand();
      window.removeEventListener('focus', revalidateOnFocus);
      detachListeners = null;
    };
  };

  const entry: ControlledLocationsEntry = {
    deviceId,
    owner,
    link,
    routedGen: getRoutedProviderGeneration(deviceId),
    hasSubscribers() {
      return subscribers.size > 0;
    },
    subscribe(listener) {
      const wasEmpty = subscribers.size === 0;
      subscribers.add(listener);
      if (wasEmpty) {
        clearDetachTimer();
        const currentRoutedGen = getRoutedProviderGeneration(deviceId);
        if (entry.routedGen !== currentRoutedGen) {
          resetLocalState();
          entry.routedGen = currentRoutedGen;
        }
        attachListeners();
        const returningAfterDetach = detached && hasResolved;
        detached = false;
        if (!hasResolved) {
          revalidate();
        } else if (returningAfterDetach) {
          revalidate(globalCatalogPushWatchers > 0 ? 'self-only' : 'all');
        }
      }
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0) {
          if (hasResolved && globalCatalogPushWatchers > 0) {
            clearDetachTimer();
            detachTimer = setTimeout(() => {
              detachTimer = null;
              if (subscribers.size === 0) performDetach();
            }, DETACH_GRACE_MS);
          } else {
            performDetach();
          }
        }
      };
    },
    addSelfDeviceId(selfDeviceId) {
      if (!selfDeviceId) return () => {};
      selfDeviceIds.set(selfDeviceId, (selfDeviceIds.get(selfDeviceId) ?? 0) + 1);
      return () => {
        const remaining = (selfDeviceIds.get(selfDeviceId) ?? 1) - 1;
        if (remaining <= 0) selfDeviceIds.delete(selfDeviceId);
        else selfDeviceIds.set(selfDeviceId, remaining);
      };
    },
    snapshot() {
      if (!isDataOwnerGenerationCurrent(owner)) return EMPTY_LOCATIONS;
      return current;
    },
    dispose() {
      subscribers.clear();
      selfDeviceIds.clear();
      detachListeners?.();
      resetLocalState();
    },
  };
  return entry;
}

function getOrCreateEntry(
  owner: DataOwnerGeneration,
  deviceId: string,
  link: DeviceLinkApi,
): ControlledLocationsEntry {
  let byDevice = entriesByOwner.get(owner);
  if (!byDevice) {
    byDevice = new Map();
    entriesByOwner.set(owner, byDevice);
  }
  const existing = byDevice.get(deviceId);
  const routedGen = getRoutedProviderGeneration(deviceId);
  if (existing && existing.link === link && existing.routedGen === routedGen) {
    return existing;
  }
  existing?.dispose();
  const next = createEntry(owner, deviceId, link);
  byDevice.set(deviceId, next);
  return next;
}

function subscribeDisabled(): () => void {
  return () => {};
}

function unavailableSnapshot(): undefined {
  return undefined;
}

export function resetControlledModelLocationsForTests(): void {
  const currentOwner = getDataOwnerGeneration();
  const map = entriesByOwner.get(currentOwner);
  if (map) {
    for (const entry of map.values()) entry.dispose();
  }
  entriesByOwner = new WeakMap();
  globalCatalogPushWatchers = 0;
}

export function useControlledModelLocations(
  deviceId: string | null | undefined,
  selfDeviceId?: string | null,
): ControlledModelLocation[] | undefined {
  const owner = getDataOwnerGeneration();
  const link = window.electronAPI?.deviceLink;
  const enabled = !!deviceId && !isSharedTaskPeer(deviceId) && !!link;
  const entry = useMemo(
    () => (enabled ? getOrCreateEntry(owner, deviceId, link) : null),
    [enabled, owner, deviceId, link],
  );
  useEffect(() => {
    if (!entry || !selfDeviceId) return undefined;
    return entry.addSelfDeviceId(selfDeviceId);
  }, [entry, selfDeviceId]);
  return useSyncExternalStore(
    entry?.subscribe ?? subscribeDisabled,
    entry?.snapshot ?? unavailableSnapshot,
    unavailableSnapshot,
  );
}
