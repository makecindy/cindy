import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  type ProviderPickerModel,
} from '@cindy/device-link';

import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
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
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import {
  coldStartRelayKey,
  getColdStartRevision,
  subscribeColdStart,
} from './mobileColdStartCache';

import {
  isProviderShareAgentDeviceId,
  providerShareRemoteCatalogs,
  remoteAgentProviders,
  selectRemoteAgentDevices,
  type RemoteAgentCatalog,
} from './remoteAgentCatalogs';

type CatalogState = { status: RemoteAgentCatalog['status']; payload?: DeviceProvidersPayload };
type DeviceModelRoute = { deviceId: string; route: ProviderPickerModel };
type RosterDevice = Parameters<typeof selectRemoteAgentDevices>[0]['devices'][number];
type SelectedRemoteDevice = { deviceId: string; name: string; canOpen: boolean };
type ShareState = {
  accountGeneration: number;
  controlledDeviceId: string;
  shares: readonly ProviderShareCatalogEntry[];
  loaded: boolean;
};

const NO_CATALOGS: RemoteAgentCatalog[] = [];
const MAX_REFRESH_TIMESTAMPS = 128;
const lastRemoteRefreshAt = new Map<string, number>();
let cachedDeviceRoster: { key: string; devices: readonly RosterDevice[] } | null = null;

function rosterCacheKey(accountGeneration: number): string {
  const owner = getMobileAuthOwner();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  return `${owner.accountKey}\0${owner.generation}\0${relayKey}\0${relayGeneration}\0${accountGeneration}`;
}

function clearCachedDeviceRoster(): void {
  cachedDeviceRoster = null;
}

subscribeMobileAuthOwner(() => {
  clearAllProviderShareCatalogs();
  clearCachedDeviceRoster();
});
subscribeSelfHostedRelayRoute(() => {
  clearAllProviderShareCatalogs();
  clearCachedDeviceRoster();
});
const SHARE_CHANGE_DISPLAY_HOLD_MS = 12_000;
export const REMOTE_CATALOG_REFRESH_TTL_MS = 30_000;
export const REMOTE_CATALOG_FETCH_CONCURRENCY = 4;

function remoteRefreshKey(accountGeneration: number, connectionEpoch: number, deviceId: string): string {
  const owner = getMobileAuthOwner();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  return `${owner.accountKey}\0${owner.generation}\0${relayKey}\0${accountGeneration}\0${connectionEpoch}\0${deviceId}`;
}

function recordRemoteRefresh(key: string, now: number): void {
  if (lastRemoteRefreshAt.size >= MAX_REFRESH_TIMESTAMPS && !lastRemoteRefreshAt.has(key)) {
    const oldest = lastRemoteRefreshAt.keys().next().value;
    if (oldest !== undefined) lastRemoteRefreshAt.delete(oldest);
  }
  lastRemoteRefreshAt.set(key, now);
}

export function clearRemoteAgentCatalogRefreshCooldowns(): void {
  lastRemoteRefreshAt.clear();
  clearCachedDeviceRoster();
}

function seedFromCachedRoster(input: {
  accountGeneration: number;
  controlledDeviceId: string;
  keepDeviceIds: readonly string[];
  keepOnly: boolean;
  revoked: ReadonlySet<string>;
}): { devices: SelectedRemoteDevice[]; catalogs: ReadonlyMap<string, CatalogState> } {
  if (!input.controlledDeviceId) return { devices: [], catalogs: new Map() };
  const key = rosterCacheKey(input.accountGeneration);
  if (!cachedDeviceRoster || cachedDeviceRoster.key !== key) {
    return { devices: [], catalogs: new Map() };
  }
  const keepSet = new Set(input.keepDeviceIds);
  const selected = selectRemoteAgentDevices({
    devices: cachedDeviceRoster.devices,
    controlledDeviceId: input.controlledDeviceId,
    keepDeviceIds: input.keepDeviceIds,
    revokedDeviceIds: input.revoked,
  }).filter((device) => !input.keepOnly || keepSet.has(device.deviceId));
  const catalogs = new Map<string, CatalogState>();
  for (const device of selected) {
    const cachedDisplay = getCachedDeviceProviders(device.deviceId, { allowRetainedDisplay: true });
    if (cachedDisplay) {
      catalogs.set(device.deviceId, { status: 'ready', payload: cachedDisplay });
    }
  }
  return { devices: selected, catalogs };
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
  const coldStartRevision = useSyncExternalStore(
    subscribeColdStart,
    getColdStartRevision,
    getColdStartRevision,
  );
  const keepKey = input.keepDeviceIds.join('\n');
  const keepOnly = input.keepOnly === true;
  const initialSeed = useRef<{ devices: SelectedRemoteDevice[]; catalogs: ReadonlyMap<string, CatalogState> } | null>(null);
  if (initialSeed.current === null) {
    initialSeed.current = seedFromCachedRoster({
      accountGeneration,
      controlledDeviceId: input.controlledDeviceId,
      keepDeviceIds: input.keepDeviceIds,
      keepOnly,
      revoked,
    });
  }
  const [devices, setDevices] = useState<SelectedRemoteDevice[]>(initialSeed.current.devices);
  const [catalogs, setCatalogs] = useState<ReadonlyMap<string, CatalogState>>(initialSeed.current.catalogs);
  const [devicesLoadedFor, setDevicesLoadedFor] = useState<{
    accountGeneration: number;
    controlledDeviceId: string;
  } | null>(null);
  const [shareState, setShareState] = useState<ShareState>(() =>
    cachedShareState(accountGeneration, input.controlledDeviceId),
  );
  const ownerRef = useRef({ accountGeneration, controlledDeviceId: input.controlledDeviceId });
  const shareCatalogVersionRef = useRef({ deviceId: input.controlledDeviceId, version: shareCatalogVersion });
  const prevKeepOnlyRef = useRef<{ scope: string; value: boolean }>({ scope: '', value: keepOnly });
  const prevShareKeepOnlyRef = useRef<{ scope: string; value: boolean }>({ scope: '', value: keepOnly });
  const readShares = !keepOnly || input.keepDeviceIds.some(isProviderShareAgentDeviceId);

  useEffect(() => {
    const owner = ownerRef.current;
    if (owner.accountGeneration === accountGeneration
      && owner.controlledDeviceId === input.controlledDeviceId) return;
    ownerRef.current = { accountGeneration, controlledDeviceId: input.controlledDeviceId };
    shareCatalogVersionRef.current = { deviceId: input.controlledDeviceId, version: shareCatalogVersion };
    const seeded = seedFromCachedRoster({
      accountGeneration,
      controlledDeviceId: input.controlledDeviceId,
      keepDeviceIds: keepKey ? keepKey.split('\n') : [],
      keepOnly,
      revoked,
    });
    setDevices(seeded.devices);
    setDevicesLoadedFor(null);
    setCatalogs(seeded.catalogs);
    setShareState(cachedShareState(accountGeneration, input.controlledDeviceId));
  }, [accountGeneration, input.controlledDeviceId, keepKey, keepOnly, revoked, shareCatalogVersion]);

  useEffect(() => {
    const controlledDeviceId = input.controlledDeviceId;
    if (!input.enabled || !controlledDeviceId || status !== 'online' || !readShares) return;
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
      void refreshProviderShareCatalogs(controlledDeviceId, () => invoke(
        controlledDeviceId,
        PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
        [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }],
      )).catch(() => {
        if (hold) showCache();
      });
    }
    return () => {
      cancelled = true;
      if (hold) clearTimeout(hold);
      unsubscribe();
    };
  }, [accountGeneration, connectionEpoch, input.controlledDeviceId, input.enabled, invoke, keepOnly,
    readShares, shareCatalogVersion, status]);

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
    const capturedOwner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    const capturedRosterKey = rosterCacheKey(accountGeneration);
    void readDeviceList()
      .then((response) => {
        if (
          cancelled
          || !isMobileAuthOwnerCurrent(capturedOwner)
          || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
        ) return;
        cachedDeviceRoster = { key: capturedRosterKey, devices: response.devices };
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

        const initialStates = new Map<string, CatalogState>();
        const toFetch: { device: (typeof selected)[number]; cached: DeviceProvidersPayload | undefined }[] = [];
        const now = Date.now();
        for (const device of selected) {
          const cachedLive = getCachedDeviceProviders(device.deviceId);
          const cachedDisplay = cachedLive ?? getCachedDeviceProviders(device.deviceId, { allowRetainedDisplay: true });
          initialStates.set(
            device.deviceId,
            cachedDisplay
              ? { status: 'ready', payload: cachedDisplay }
              : { status: device.canOpen ? 'loading' : 'error' },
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
          if (!device.canOpen) continue;
          if (cachedLive) {
            if (narrowedKeepOnly) continue;
            const refreshKey = remoteRefreshKey(accountGeneration, connectionEpoch, device.deviceId);
            const lastAt = lastRemoteRefreshAt.get(refreshKey);
            if (lastAt !== undefined && now - lastAt < REMOTE_CATALOG_REFRESH_TTL_MS) continue;
          }
          toFetch.push({ device, cached: cachedLive });
        }
        setCatalogs((current) => {
          let changed = current.size !== initialStates.size;
          if (!changed) {
            for (const [deviceId, next] of initialStates) {
              const prev = current.get(deviceId);
              if (!prev || prev.status !== next.status || prev.payload !== next.payload) {
                changed = true;
                break;
              }
            }
          }
          return changed ? initialStates : current;
        });
        if (toFetch.length === 0) return;

        toFetch.sort((a, b) => Number(keepSet.has(b.device.deviceId)) - Number(keepSet.has(a.device.deviceId)));
        let cursor = 0;
        const worker = async () => {
          while (!cancelled) {
            const index = cursor++;
            if (index >= toFetch.length) return;
            const { device, cached } = toFetch[index]!;
            const transport = createMobileMakerTransport({
              deviceId: device.deviceId,
              invoke,
              isCurrent: () => !cancelled,
            });
            const read = () => transport.listProviders();
            try {
              await openLink(device.deviceId);
              if (cancelled) return;
              await (cached
                ? fetchDeviceProvidersFresh(device.deviceId, read)
                : fetchDeviceProviders(device.deviceId, read));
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
    input.controlledDeviceId,
    input.enabled,
    invoke,
    keepKey,
    keepOnly,
    openLink,
    readDeviceList,
    revoked,
    rosterVersion,
    status,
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
      deviceName: (share) => names.get(share.agentDeviceId) ?? t('providerShare.picker.shareName', { owner: share.ownerName }),
      offlineName: (name) => t('providerShare.picker.offline', { name }),
      unavailableName: t('providerShare.picker.unavailable'),
    });
  }, [accountGeneration, input.controlledDeviceId, input.enabled, keepKey, keepOnly, readShares, shareState, t]);

  const retained = useRemoteRetainedModel(input.retainedModel, catalogs, input.enabled, !keepOnly);
  const pending = useRemoteRetainedModel(input.pendingModel, catalogs, input.enabled, !keepOnly);
  const retainedDevice = input.retainedModel?.deviceId;
  const pendingDevice = input.pendingModel?.deviceId;
  const result = useMemo(() => {
    void coldStartRevision;
    if (devices.length === 0 && shareCatalogs.length === 0) return NO_CATALOGS;
    void availabilityVersion;
    const deviceCatalogs = devices.map((device): RemoteAgentCatalog => {
      const state = catalogs.get(device.deviceId);
      const displayPayload = state?.payload ?? getCachedDeviceProviders(device.deviceId, { allowRetainedDisplay: true });
      const retainedHere = device.deviceId === retainedDevice ? retained : undefined;
      const pendingHere = device.deviceId === pendingDevice ? pending : undefined;
      const payload = displayPayload && taskProviderCatalog(displayPayload, retainedHere?.catalog, pendingHere?.catalog);
      const presence = getPresenceAvailability(device.deviceId);
      const offline = presence === false || (presence !== true && !device.canOpen);
      return {
        deviceId: device.deviceId,
        name: device.name,
        status: retainedHere?.error || pendingHere?.error ? 'error'
          : retainedHere?.loading || pendingHere?.loading ? 'loading'
          : state?.status ?? (displayPayload ? 'ready' : device.canOpen ? 'loading' : 'error'),
        ...(offline ? { offline: true as const } : {}),
        providers: payload ? remoteAgentProviders(payload.providers) : [],
        ...(payload?.modelVisibilityOverrides !== undefined
          ? { modelVisibilityOverrides: payload.modelVisibilityOverrides }
          : {}),
      };
    });
    return shareCatalogs.length === 0 ? deviceCatalogs : [...deviceCatalogs, ...shareCatalogs];
  }, [catalogs, coldStartRevision, devices, shareCatalogs, availabilityVersion, getPresenceAvailability, retainedDevice, retained.catalog, retained.loading, retained.error,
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
