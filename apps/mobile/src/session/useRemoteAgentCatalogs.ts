import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  type ProviderPickerModel,
} from '@cindy/device-link';

import { withTransientRemoteRetry } from '@cindy/maker-shared/device-link-contract';
import { useAuth } from '@/auth/AuthContext';
import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useDeviceLinkAgentCatalogState } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  fetchDeviceProviders,
  fetchDeviceProvidersFresh,
  getCachedDeviceProviders,
  subscribeDeviceProviders,
  subscribeDeviceProvidersError,
  subscribeDeviceProvidersGen,
  taskProviderCatalog,
  type DeviceProvidersPayload,
  type RetainedProviderCatalog,
} from '@/device-link/deviceProvidersCache';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { useRetainedProviderModel } from '@/device-link/useDeviceProviders';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  clearAllProviderShareCatalogs,
  getCachedProviderShareCatalogs,
  evictProviderShareCatalogsForVersion,
  isProviderShareCatalogComplete,
  refreshProviderShareCatalogs,
  subscribeProviderShareCatalogs,
  type ProviderShareCatalogEntry,
} from '@/device-link/providerShareCatalogCache';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { unresponsiveDevicesStore, useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';

import {
  isProviderShareAgentDeviceId,
  providerShareRemoteCatalogs,
  remoteAgentProviders,
  selectRemoteAgentDevices,
  type RemoteAgentCatalog,
} from './remoteAgentCatalogs';

type CatalogState = { status: RemoteAgentCatalog['status']; payload?: DeviceProvidersPayload };
type DeviceModelRoute = { deviceId: string; route: ProviderPickerModel };
type ShareState = {
  accountGeneration: number;
  controlledDeviceId: string;
  shares: readonly ProviderShareCatalogEntry[];
  loaded: boolean;
};

const NO_CATALOGS: RemoteAgentCatalog[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const CONTROLLED_MODEL_CATALOG_CHANNEL = 'maker:model-catalog:read';
const CONTROLLED_MODEL_CATALOG_RETRY_SHARE = 'retry-share-directory';
const SHARE_CHANGE_DISPLAY_HOLD_MS = 12_000;
export const REMOTE_CATALOG_REFRESH_TTL_MS = 30_000;
export const REMOTE_CATALOG_FETCH_CONCURRENCY = 4;
export const SHARE_CATALOG_RETRY_COOLDOWN_MS = 10_000;

const MAX_REFRESH_TIMESTAMPS = 128;
const lastRemoteRefreshAt = new Map<string, number>();
const lastShareCatalogRetryAt = new Map<string, number>();
const shareCatalogRetryInflight = new Map<string, Promise<void>>();

function clearShareCatalogRetryState(): void {
  lastShareCatalogRetryAt.clear();
  shareCatalogRetryInflight.clear();
}

subscribeMobileAuthOwner(() => {
  clearAllProviderShareCatalogs();
  clearShareCatalogRetryState();
});
subscribeSelfHostedRelayRoute(() => {
  clearAllProviderShareCatalogs();
  clearShareCatalogRetryState();
});

function remoteRefreshKey(accountGeneration: number, connectionEpoch: number, deviceId: string): string {
  return `${accountGeneration}\0${connectionEpoch}\0${deviceId}`;
}

function shareRetryKey(
  accountGeneration: number,
  connectionEpoch: number,
  controlledDeviceId: string,
  agentDeviceId: string,
): string {
  return `${accountGeneration}\0${connectionEpoch}\0${controlledDeviceId}\0${agentDeviceId}`;
}

function recordBoundedTimestamp(store: Map<string, number>, key: string, now: number): void {
  if (store.size >= MAX_REFRESH_TIMESTAMPS && !store.has(key)) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, now);
}

function recordRemoteRefresh(key: string, now: number): void {
  recordBoundedTimestamp(lastRemoteRefreshAt, key, now);
}

export function clearRemoteAgentCatalogRefreshCooldowns(): void {
  lastRemoteRefreshAt.clear();
  clearShareCatalogRetryState();
}

function cachedShareState(accountGeneration: number, controlledDeviceId: string): ShareState {
  const cached = controlledDeviceId ? getCachedProviderShareCatalogs(controlledDeviceId) : undefined;
  return {
    accountGeneration,
    controlledDeviceId,
    shares: cached ?? [],
    loaded: !!cached && isProviderShareCatalogComplete(controlledDeviceId) !== false,
  };
}

export function useRemoteAgentCatalogs(input: RemoteAgentCatalogsInput): RemoteAgentCatalog[] {
  return useRemoteAgentCatalogsWithStatus(input).catalogs;
}

export interface RemoteAgentCatalogsInput {
  enabled: boolean;
  controlledDeviceId: string;
  keepDeviceIds: readonly string[];
  keepOnly?: boolean;
  retainedModel?: DeviceModelRoute;
  pendingModel?: DeviceModelRoute;
}

export function useRemoteAgentCatalogsWithStatus(input: RemoteAgentCatalogsInput): {
  catalogs: RemoteAgentCatalog[];
  settled: boolean;
  retainedCatalog?: RetainedProviderCatalog;
  pendingCatalog?: RetainedProviderCatalog;
} {
  const { readDeviceList, invoke, openLink, getPresenceAvailability } = useDeviceLinkActions();
  const { connectionEpoch, status, availabilityVersion, rosterVersion, shareCatalogVersion } =
    useDeviceLinkAgentCatalogState(input.controlledDeviceId);
  const { accountGeneration } = useAuth();
  const { t } = useTranslation();
  const revoked = useRevokedDevices();
  const unresponsive = useUnresponsiveDevices();
  const [devices, setDevices] = useState<{ deviceId: string; name: string; canOpen: boolean }[]>([]);
  const [catalogs, setCatalogs] = useState<ReadonlyMap<string, CatalogState>>(new Map());
  const [devicesLoadedFor, setDevicesLoadedFor] = useState<{
    accountGeneration: number;
    controlledDeviceId: string;
  } | null>(null);
  const [shareState, setShareState] = useState<ShareState>(() =>
    cachedShareState(accountGeneration, input.controlledDeviceId),
  );
  const [shareRefreshing, setShareRefreshing] = useState(false);
  const [retryingShareIds, setRetryingShareIds] = useState<ReadonlySet<string>>(EMPTY_STRING_SET);
  const [unresponsiveRecoveryTick, setUnresponsiveRecoveryTick] = useState(0);
  const mountedRef = useRef(true);
  const enabledRef = useRef(input.enabled);
  enabledRef.current = input.enabled;
  const ownerRef = useRef({ accountGeneration, controlledDeviceId: input.controlledDeviceId });
  const connectionEpochRef = useRef(connectionEpoch);
  connectionEpochRef.current = connectionEpoch;
  const skippedUnresponsiveRef = useRef<Set<string>>(new Set());
  const shareCatalogVersionRef = useRef({ deviceId: input.controlledDeviceId, version: shareCatalogVersion });
  const prevKeepOnlyRef = useRef<{ scope: string; value: boolean }>({ scope: '', value: input.keepOnly === true });
  const prevShareKeepOnlyRef = useRef<{ scope: string; value: boolean }>({ scope: '', value: input.keepOnly === true });
  const keepKey = input.keepDeviceIds.join('\n');
  const keepOnly = input.keepOnly === true;
  const readShares = !keepOnly || input.keepDeviceIds.some(isProviderShareAgentDeviceId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (skippedUnresponsiveRef.current.size === 0) return;
    let recovered = false;
    for (const deviceId of [...skippedUnresponsiveRef.current]) {
      if (!unresponsive.has(deviceId)) {
        skippedUnresponsiveRef.current.delete(deviceId);
        recovered = true;
      }
    }
    if (recovered) setUnresponsiveRecoveryTick((tick) => tick + 1);
  }, [unresponsive]);

  useEffect(() => {
    const owner = ownerRef.current;
    if (owner.accountGeneration === accountGeneration
      && owner.controlledDeviceId === input.controlledDeviceId) return;
    ownerRef.current = { accountGeneration, controlledDeviceId: input.controlledDeviceId };
    shareCatalogVersionRef.current = { deviceId: input.controlledDeviceId, version: shareCatalogVersion };
    skippedUnresponsiveRef.current.clear();
    setDevices([]);
    setDevicesLoadedFor(null);
    setCatalogs(new Map());
    setShareRefreshing(false);
    setRetryingShareIds(EMPTY_STRING_SET);
    setShareState(cachedShareState(accountGeneration, input.controlledDeviceId));
  }, [accountGeneration, input.controlledDeviceId, shareCatalogVersion]);

  useEffect(() => {
    setRetryingShareIds(EMPTY_STRING_SET);
  }, [connectionEpoch]);

  useEffect(() => {
    if (!input.enabled) {
      skippedUnresponsiveRef.current.clear();
      return;
    }
    skippedUnresponsiveRef.current.clear();
    setDevices([]);
    setDevicesLoadedFor(null);
    setCatalogs(new Map());
  }, [input.enabled, rosterVersion]);

  useEffect(() => {
    const controlledDeviceId = input.controlledDeviceId;
    if (!input.enabled || !controlledDeviceId || status !== 'online' || !readShares) {
      setShareRefreshing(false);
      return;
    }
    const scope = `${accountGeneration}\0${controlledDeviceId}\0${connectionEpoch}`;
    const narrowedKeepOnly =
      prevShareKeepOnlyRef.current.scope === scope
      && prevShareKeepOnlyRef.current.value === false
      && keepOnly === true;
    prevShareKeepOnlyRef.current = { scope, value: keepOnly };
    let cancelled = false;
    let retired = false;
    const previousVersion = shareCatalogVersionRef.current;
    if (previousVersion.deviceId !== controlledDeviceId) {
      shareCatalogVersionRef.current = { deviceId: controlledDeviceId, version: shareCatalogVersion };
    } else if (previousVersion.version !== shareCatalogVersion) {
      evictProviderShareCatalogsForVersion(controlledDeviceId, shareCatalogVersion);
      retired = true;
      shareCatalogVersionRef.current = { deviceId: controlledDeviceId, version: shareCatalogVersion };
    }
    let hold: ReturnType<typeof setTimeout> | undefined;
    const cachedSnapshot = cachedShareState(accountGeneration, controlledDeviceId);
    const showCache = () => {
      if (hold) clearTimeout(hold);
      hold = undefined;
      if (!cancelled) setShareState(cachedShareState(accountGeneration, controlledDeviceId));
    };
    if (retired) hold = setTimeout(showCache, SHARE_CHANGE_DISPLAY_HOLD_MS);
    else showCache();
    const unsubscribe = subscribeProviderShareCatalogs(controlledDeviceId, (shares) => {
      if (hold) clearTimeout(hold);
      hold = undefined;
      if (!cancelled) setShareState({
        accountGeneration,
        controlledDeviceId,
        shares,
        loaded: isProviderShareCatalogComplete(controlledDeviceId) === true,
      });
    });
    if (!narrowedKeepOnly || retired || !cachedSnapshot.loaded) {
      setShareRefreshing(true);
      void refreshProviderShareCatalogs(controlledDeviceId, () => invoke(
        controlledDeviceId,
        PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
        [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }],
      ))
        .catch(() => {
          if (hold) showCache();
        })
        .finally(() => {
          if (!cancelled) setShareRefreshing(false);
        });
    } else {
      setShareRefreshing(false);
    }
    return () => {
      cancelled = true;
      if (hold) clearTimeout(hold);
      setShareRefreshing(false);
      unsubscribe();
    };
  }, [accountGeneration, connectionEpoch, input.controlledDeviceId, input.enabled, invoke, keepOnly,
    readShares, shareCatalogVersion, status]);

  const retryShareCatalog = useCallback((agentDeviceId: string) => {
    const controlledDeviceId = input.controlledDeviceId;
    if (!input.enabled || !controlledDeviceId || status !== 'online' || !readShares) return;
    if (!isProviderShareAgentDeviceId(agentDeviceId)) return;
    const key = shareRetryKey(accountGeneration, connectionEpoch, controlledDeviceId, agentDeviceId);
    const markRetrying = () => {
      if (!mountedRef.current) return;
      setRetryingShareIds((current) => {
        if (current.has(agentDeviceId)) return current;
        const next = new Set(current);
        next.add(agentDeviceId);
        return next;
      });
    };
    const clearRetrying = () => {
      if (!mountedRef.current) return;
      setRetryingShareIds((current) => {
        if (!current.has(agentDeviceId)) return current;
        const next = new Set(current);
        next.delete(agentDeviceId);
        return next;
      });
    };
    const existing = shareCatalogRetryInflight.get(key);
    if (existing) {
      markRetrying();
      void existing.finally(clearRetrying);
      return;
    }
    const lastAt = lastShareCatalogRetryAt.get(key);
    const now = Date.now();
    if (lastAt !== undefined && now - lastAt < SHARE_CATALOG_RETRY_COOLDOWN_MS) return;
    recordBoundedTimestamp(lastShareCatalogRetryAt, key, now);
    markRetrying();
    const ownerAtStart = { accountGeneration, connectionEpoch, controlledDeviceId };
    const run = (async () => {
      try {
        await invoke(controlledDeviceId, CONTROLLED_MODEL_CATALOG_CHANNEL, [{
          op: CONTROLLED_MODEL_CATALOG_RETRY_SHARE,
          agentDeviceId,
        }]);
      } catch {
      }
      if (!mountedRef.current
        || !enabledRef.current
        || ownerRef.current.accountGeneration !== ownerAtStart.accountGeneration
        || ownerRef.current.controlledDeviceId !== ownerAtStart.controlledDeviceId
        || connectionEpochRef.current !== ownerAtStart.connectionEpoch) {
        return;
      }
      try {
        await refreshProviderShareCatalogs(
          controlledDeviceId,
          () => invoke(
            controlledDeviceId,
            PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
            [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }],
          ),
          { force: true },
        );
      } catch {
      }
    })().finally(() => {
      if (shareCatalogRetryInflight.get(key) === run) shareCatalogRetryInflight.delete(key);
      clearRetrying();
    });
    shareCatalogRetryInflight.set(key, run);
  }, [accountGeneration, connectionEpoch, input.controlledDeviceId, input.enabled, invoke, readShares, status]);

  useEffect(() => {
    if (!input.enabled || !input.controlledDeviceId || status !== 'online') return;
    const scope = `${accountGeneration}\0${input.controlledDeviceId}\0${connectionEpoch}`;
    const narrowedKeepOnly =
      prevKeepOnlyRef.current.scope === scope
      && prevKeepOnlyRef.current.value === false
      && keepOnly === true;
    prevKeepOnlyRef.current = { scope, value: keepOnly };
    let cancelled = false;
    const cleanups: (() => void)[] = [];
    const patch = (deviceId: string, next: CatalogState) => {
      if (cancelled) return;
      setCatalogs((current) => {
        const prev = current.get(deviceId);
        if (prev && prev.status === next.status && prev.payload === next.payload) return current;
        const map = new Map(current);
        map.set(deviceId, next);
        return map;
      });
    };
    void withTransientRemoteRetry(() => cancelled ? Promise.resolve({ devices: [] }) : readDeviceList(), {
      maxAttempts: 3,
      shouldRetry: () => !cancelled,
    })
      .then((response) => {
        if (cancelled) return;
        const keepDeviceIds = keepKey ? keepKey.split('\n') : [];
        const keepSet = new Set(keepDeviceIds);
        const selected = selectRemoteAgentDevices({
          devices: response.devices,
          controlledDeviceId: input.controlledDeviceId,
          keepDeviceIds,
          revokedDeviceIds: revoked,
        }).filter((device) => !keepOnly || keepSet.has(device.deviceId));
        setDevices(selected);
        setDevicesLoadedFor({ accountGeneration, controlledDeviceId: input.controlledDeviceId });

        skippedUnresponsiveRef.current.clear();
        const initialStates = new Map<string, CatalogState>();
        const toFetch: { device: (typeof selected)[number]; cached: DeviceProvidersPayload | undefined }[] = [];
        const now = Date.now();
        for (const device of selected) {
          const cached = getCachedDeviceProviders(device.deviceId);
          const deviceUnresponsive = unresponsiveDevicesStore.has(device.deviceId);
          if (device.canOpen && deviceUnresponsive) {
            skippedUnresponsiveRef.current.add(device.deviceId);
          }
          initialStates.set(
            device.deviceId,
            cached
              ? { status: 'ready', payload: cached }
              : { status: device.canOpen && !deviceUnresponsive ? 'loading' : 'error' },
          );
          cleanups.push(subscribeDeviceProviders(device.deviceId, (payload) => {
            patch(device.deviceId, { status: 'ready', payload });
          }));
          cleanups.push(subscribeDeviceProvidersError(device.deviceId, () => {
            const fallback = getCachedDeviceProviders(device.deviceId);
            patch(device.deviceId, fallback ? { status: 'ready', payload: fallback } : { status: 'error' });
          }));
          cleanups.push(subscribeDeviceProvidersGen(device.deviceId, reason => {
            patch(device.deviceId, { status: reason === 'fresh-invalidate' ? 'loading' : 'error' });
          }));
          if (!device.canOpen || deviceUnresponsive) continue;
          if (cached) {
            if (narrowedKeepOnly) continue;
            const refreshKey = remoteRefreshKey(accountGeneration, connectionEpoch, device.deviceId);
            const lastAt = lastRemoteRefreshAt.get(refreshKey);
            if (lastAt !== undefined && now - lastAt < REMOTE_CATALOG_REFRESH_TTL_MS) continue;
          }
          toFetch.push({ device, cached });
        }
        if (initialStates.size > 0) {
          setCatalogs((current) => {
            let changed = false;
            for (const [deviceId, next] of initialStates) {
              const prev = current.get(deviceId);
              if (!prev || prev.status !== next.status || prev.payload !== next.payload) {
                changed = true;
                break;
              }
            }
            if (!changed) return current;
            const map = new Map(current);
            for (const [deviceId, next] of initialStates) map.set(deviceId, next);
            return map;
          });
        }
        if (toFetch.length === 0) return;

        const fetchPriority = (entry: (typeof toFetch)[number]): number => {
          if (keepSet.has(entry.device.deviceId)) return 0;
          const presence = getPresenceAvailability(entry.device.deviceId);
          const hasKnownCatalog = Boolean(
            entry.cached || getCachedDeviceProviders(entry.device.deviceId, { allowRetainedDisplay: true }),
          );
          if (presence === true && hasKnownCatalog) return 1;
          if (presence === true) return 2;
          if (hasKnownCatalog) return 3;
          if (presence === false) return 5;
          return 4;
        };
        toFetch.sort((a, b) => fetchPriority(a) - fetchPriority(b));
        let cursor = 0;
        const worker = async () => {
          while (!cancelled) {
            const index = cursor++;
            if (index >= toFetch.length) return;
            const { device, cached } = toFetch[index]!;
            if (unresponsiveDevicesStore.has(device.deviceId)) {
              skippedUnresponsiveRef.current.add(device.deviceId);
              if (!getCachedDeviceProviders(device.deviceId)) {
                patch(device.deviceId, { status: 'error' });
              }
              continue;
            }
            const transport = createMobileMakerTransport({
              deviceId: device.deviceId,
              invoke,
              isCurrent: () => !cancelled,
            });
            const read = () => transport.listProviders();
            try {
              await withTransientRemoteRetry(async () => {
                if (cancelled) return;
                if (openLink) await openLink(device.deviceId);
                if (cancelled) return;
                await (cached
                  ? fetchDeviceProvidersFresh(device.deviceId, read)
                  : fetchDeviceProviders(device.deviceId, read));
              }, {
                maxAttempts: 3,
                shouldRetry: () => !cancelled && !unresponsiveDevicesStore.has(device.deviceId),
              });
              if (cancelled) return;
              recordRemoteRefresh(
                remoteRefreshKey(accountGeneration, connectionEpoch, device.deviceId),
                Date.now(),
              );
            } catch {
              if (!cancelled && !getCachedDeviceProviders(device.deviceId)) {
                patch(device.deviceId, { status: 'error' });
              }
            }
          }
        };
        const workerCount = Math.min(REMOTE_CATALOG_FETCH_CONCURRENCY, toFetch.length);
        for (let i = 0; i < workerCount; i++) void worker();
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [
    accountGeneration,
    connectionEpoch,
    getPresenceAvailability,
    input.controlledDeviceId,
    input.enabled,
    invoke,
    keepKey,
    keepOnly,
    openLink,
    readDeviceList,
    revoked,
    status,
    unresponsiveRecoveryTick,
  ]);

  const shareCatalogs = useMemo(() => {
    if (!input.enabled || !readShares
      || shareState.accountGeneration !== accountGeneration
      || shareState.controlledDeviceId !== input.controlledDeviceId) {
      return NO_CATALOGS;
    }
    const names = new Map<string, string>();
    const seen = new Map<string, number>();
    for (const share of shareState.shares) {
      const base = t('providerShare.picker.shareName', { owner: share.ownerName });
      const key = `${share.ownerName}\n${share.providerLabel}`;
      const index = (seen.get(key) ?? 0) + 1;
      seen.set(key, index);
      names.set(share.agentDeviceId, index > 1 ? t('providerShare.picker.numbered', { name: base, index }) : base);
    }
    return providerShareRemoteCatalogs({
      shares: shareState.shares,
      loaded: shareState.loaded,
      keepDeviceIds: keepKey ? keepKey.split('\n') : [],
      keepOnly,
      retryingDeviceIds: retryingShareIds,
      refreshingEmptyShares: shareRefreshing,
      onRetryShare: retryShareCatalog,
      deviceName: (share) => names.get(share.agentDeviceId) ?? t('providerShare.picker.shareName', { owner: share.ownerName }),
      offlineName: (name) => t('providerShare.picker.offline', { name }),
      unavailableName: t('providerShare.picker.unavailable'),
    });
  }, [accountGeneration, input.controlledDeviceId, input.enabled, keepKey, keepOnly, readShares,
    retryShareCatalog, retryingShareIds, shareRefreshing, shareState, t]);

  const retained = useRemoteRetainedModel(input.retainedModel, catalogs, input.enabled, !keepOnly);
  const pending = useRemoteRetainedModel(input.pendingModel, catalogs, input.enabled, !keepOnly);
  const retainedDevice = input.retainedModel?.deviceId;
  const pendingDevice = input.pendingModel?.deviceId;
  const result = useMemo(() => {
    if (devices.length === 0 && shareCatalogs.length === 0) return NO_CATALOGS;
    void availabilityVersion;
    const deviceCatalogs = devices.map((device): RemoteAgentCatalog => {
      const state = catalogs.get(device.deviceId);
      const retainedHere = device.deviceId === retainedDevice ? retained : undefined;
      const pendingHere = device.deviceId === pendingDevice ? pending : undefined;
      const payload = state?.payload && taskProviderCatalog(state.payload, retainedHere?.catalog, pendingHere?.catalog);
      const presence = getPresenceAvailability(device.deviceId);
      const offline = presence === false || (presence !== true && !device.canOpen);
      return {
        deviceId: device.deviceId,
        name: device.name,
        status: retainedHere?.error || pendingHere?.error ? 'error'
          : retainedHere?.loading || pendingHere?.loading ? 'loading'
          : state?.status ?? (device.canOpen ? 'loading' : 'error'),
        ...(offline ? { offline: true as const } : {}),
        providers: payload ? remoteAgentProviders(payload.providers) : [],
        ...(payload?.modelVisibilityOverrides !== undefined
          ? { modelVisibilityOverrides: payload.modelVisibilityOverrides }
          : {}),
      };
    });
    return shareCatalogs.length === 0 ? deviceCatalogs : [...deviceCatalogs, ...shareCatalogs];
  }, [catalogs, devices, shareCatalogs, availabilityVersion, getPresenceAvailability, retainedDevice, retained.catalog, retained.loading, retained.error,
    pendingDevice, pending.catalog, pending.loading, pending.error]);
  const devicesLoaded = !!input.controlledDeviceId
    && devicesLoadedFor?.accountGeneration === accountGeneration
    && devicesLoadedFor.controlledDeviceId === input.controlledDeviceId;
  const settled = input.enabled && devicesLoaded
    && (!readShares || (
      shareState.accountGeneration === accountGeneration
      && shareState.controlledDeviceId === input.controlledDeviceId
      && shareState.loaded
    ));
  return { catalogs: result, settled, retainedCatalog: retained.catalog, pendingCatalog: pending.catalog };
}

function useRemoteRetainedModel(
  target: DeviceModelRoute | undefined,
  catalogs: ReadonlyMap<string, CatalogState>,
  enabled: boolean,
  pickerOpen: boolean,
) {
  const device = target?.deviceId;
  const base = device && enabled ? catalogs.get(device) : undefined;
  const maker = useMobileMakerTransport(device ?? '');
  return useRetainedProviderModel(device, maker, base?.status === 'ready' ? base.payload : undefined, target?.route, pickerOpen, remoteAgentProviders);
}
