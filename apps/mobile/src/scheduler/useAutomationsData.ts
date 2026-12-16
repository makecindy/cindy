import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { withTransientRemoteRetry } from '@cindy/maker-shared/device-link-contract';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import {
  DELETE_PREVIEW_RUN_LIMIT,
  buildScheduleDeletePreview,
  buildScheduleDeleteTarget,
  isProjectAutomationSchedule,
  type ScheduleDeletePreview,
  type ScheduleDeleteTarget,
} from '@cindy/maker-shared/schedule-delete';
import {
  buildSchedulePauseConfirmation,
  normalizeScheduleInflightCount,
  normalizeScheduleList,
  normalizeScheduleRuns,
  type SchedulePauseConfirmation,
} from '@cindy/maker-shared/schedule-model';
import type {
  RemoteSchedule,
  RemoteScheduleRun,
  RemoteScheduleWriteInput,
} from '@cindy/maker-shared/schedule-types';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { formatRemoteError } from '@/device-link/remoteStatus';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useDeviceManagement } from '@/device-link/useDeviceManagement';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { automationsPresentationLocalizer } from './automationsLocalizer';
import {
  applyTimingPatchToSchedule,
  automationItemKey,
  type AutomationHostTarget,
  type HostedAutomationItem,
} from './automationsModel';
import {
  activateAutomationsCacheScope,
  clearAutomationsCacheAccount,
  clearAutomationsMemoryCache,
  clearPersistedAutomationsCache,
  deleteDetailRunsCacheKey,
  flushAutomationsCache,
  getAutomationsCacheVersion,
  installAutomationsCacheStorage,
  readAutomationsMemoryCache,
  readDetailRunsCache,
  subscribeAutomationsCache,
  syncAutomationsMemoryCache,
  writeDetailRunsCache,
  type AutomationDetailState,
  type AutomationRunsState,
  type AutomationsCacheStoragePort,
  type AutomationsDetailAndRunsCache,
  type AutomationsMemoryCache,
  type DeviceAutomationsState,
} from './automationsCacheStore';
import { remoteScheduleEventStore, type RemoteScheduleTimingPatch } from './remoteScheduleEvents';

export {
  activateAutomationsCacheScope,
  clearAutomationsCacheAccount,
  clearAutomationsMemoryCache,
  clearPersistedAutomationsCache,
  deleteDetailRunsCacheKey,
  flushAutomationsCache,
  installAutomationsCacheStorage,
  type AutomationDetailState,
  type AutomationRunsState,
  type AutomationsCacheStoragePort,
  type DeviceAutomationsState,
};

export const INITIAL_RUNS_LIMIT = 15;
export const RUNS_PAGE_STEP = 25;
export const MAX_RUNS_LIMIT = 100;

const MAX_CACHED_DETAILS = 24;
const MAX_CACHED_RUN_HISTORIES = 16;

const EVENT_LIST_REFRESH_DEBOUNCE_MS = 1_200;

export const REFRESH_SPINNER_MAX_MS = 2_000;

export interface AutomationDeletePreviewResult {
  target: ScheduleDeleteTarget;
  preview: ScheduleDeletePreview;
}

export type PauseToggleResult =
  | { status: 'done' }
  | { status: 'confirm'; confirmation: SchedulePauseConfirmation };

interface CachedDeviceItemsEntry {
  deviceName: string;
  online: boolean;
  schedules: RemoteSchedule[];
  timings: ReadonlyMap<string, RemoteScheduleTimingPatch>;
  items: HostedAutomationItem[];
}

function snapshotByDeviceForCache(
  byDevice: Record<string, DeviceAutomationsState>,
): Record<string, DeviceAutomationsState> {
  const snapshot: Record<string, DeviceAutomationsState> = {};
  for (const [deviceId, entry] of Object.entries(byDevice)) {
    if (!entry.loadedOnce) continue;
    snapshot[deviceId] = {
      schedules: entry.schedules,
      loading: false,
      loadedOnce: true,
      error: null,
    };
  }
  return snapshot;
}

const timingsMapIds = new WeakMap<ReadonlyMap<string, RemoteScheduleTimingPatch>, number>();
let nextTimingsMapId = 1;

function getTimingsMapId(map: ReadonlyMap<string, RemoteScheduleTimingPatch>): number {
  let id = timingsMapIds.get(map);
  if (id === undefined) {
    id = nextTimingsMapId++;
    timingsMapIds.set(map, id);
  }
  return id;
}

function subscribeScheduleStore(listener: () => void): () => void {
  return remoteScheduleEventStore.subscribe(listener);
}

function upsertBoundedRecord<T>(
  prev: Record<string, T>,
  key: string,
  value: T,
  maxEntries: number,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const existingKey of Object.keys(prev)) {
    if (existingKey !== key) next[existingKey] = prev[existingKey]!;
  }
  next[key] = value;
  const keys = Object.keys(next);
  if (keys.length > maxEntries) {
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i += 1) {
      delete next[keys[i]!];
    }
  }
  return next;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

const EMPTY_TARGETS: AutomationHostTarget[] = [];
const EMPTY_BY_DEVICE: Record<string, DeviceAutomationsState> = {};
const EMPTY_DETAILS: Record<string, AutomationDetailState> = {};
const EMPTY_RUNS_MAP: Record<string, AutomationRunsState> = {};
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

interface AutomationsScope {
  key: string;
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

function normalizeSingleSchedule(raw: unknown): RemoteSchedule | null {
  const normalized = normalizeScheduleList(raw ? [raw] : [])[0];
  if (!normalized) return null;
  if (!normalized.summaryOnly) return normalized;
  const full = { ...normalized };
  delete full.summaryOnly;
  return full;
}

export function useAutomationsData(focused: boolean) {
  const auth = useAuth();
  const {
    invoke,
    openLink,
    subscribe,
    unsubscribe,
    getPresenceAvailability,
    presenceVersion,
    connectionEpoch,
  } = useDeviceLink();
  const cacheVersion = useSyncExternalStore(
    subscribeAutomationsCache,
    getAutomationsCacheVersion,
    getAutomationsCacheVersion,
  );
  const devicesState = useDeviceManagement(auth.apiFetch, focused);
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const scopedOwner = useMemo(
    () => getMobileAuthOwner(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [auth.accountGeneration],
  );
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const scopeKey = `${scopedOwner.accountKey}\0${scopedOwner.generation}\0${scopedOwner.switching ? '1' : '0'}\0${auth.accountGeneration}\0${relayKey}\0${relayGeneration}`;
  const currentScope = useMemo<AutomationsScope>(
    () => ({
      key: scopeKey,
      owner: scopedOwner,
      relayKey,
      relayGeneration,
    }),
    [relayGeneration, relayKey, scopeKey, scopedOwner],
  );
  const initialCacheRef = useRef<AutomationsMemoryCache | null | undefined>(undefined);
  if (initialCacheRef.current === undefined) {
    initialCacheRef.current = readAutomationsMemoryCache(currentScope.owner, relayKey, relayGeneration);
  }
  const initialDetailRunsRef = useRef<AutomationsDetailAndRunsCache | null | undefined>(undefined);
  if (initialDetailRunsRef.current === undefined) {
    initialDetailRunsRef.current = readDetailRunsCache(currentScope.owner, relayKey, relayGeneration);
  }
  const cachedTargetsRef = useRef<{ scopeKey: string; targets: AutomationHostTarget[] }>({
    scopeKey,
    targets: initialCacheRef.current?.targets ?? [],
  });

  const targets = useMemo<AutomationHostTarget[]>(() => {
    if (currentScope.owner.switching || !isMobileAuthOwnerCurrent(currentScope.owner)) {
      cachedTargetsRef.current = { scopeKey, targets: EMPTY_TARGETS };
      return EMPTY_TARGETS;
    }
    if (cachedTargetsRef.current.scopeKey !== scopeKey || cachedTargetsRef.current.targets.length === 0) {
      const hydrated = readAutomationsMemoryCache(
        currentScope.owner,
        currentScope.relayKey,
        currentScope.relayGeneration,
      );
      if (cachedTargetsRef.current.scopeKey !== scopeKey || (hydrated && hydrated.targets.length > 0)) {
        cachedTargetsRef.current = {
          scopeKey,
          targets: hydrated?.targets ?? [],
        };
      }
    }
    const directoryPendingOrFailed = devicesState.loading || Boolean(devicesState.error);
    const useCachedTargets =
      directoryPendingOrFailed &&
      devicesState.devices.length === 0 &&
      cachedTargetsRef.current.targets.length > 0;
    if (useCachedTargets) {
      return cachedTargetsRef.current.targets.map((target) => {
        const presence = getPresenceAvailability(target.deviceId);
        const online = presence === null ? target.online : presence;
        return online === target.online ? target : { ...target, online };
      });
    }
    const next = devicesState.devices
      .filter((device) => device.remoteControlEnabled && !device.isSelf && !isMobilePlatform(device.platform))
      .map((device) => {
        const presence = getPresenceAvailability(device.deviceId);
        const online = presence === null ? Boolean(device.online) : presence;
        return {
          deviceId: device.deviceId,
          deviceName: device.name,
          online,
        };
      });
    if (!directoryPendingOrFailed || next.length > 0) {
      cachedTargetsRef.current = { scopeKey, targets: next };
    }
    return next;
  }, [
    cacheVersion,
    currentScope,
    devicesState.devices,
    devicesState.error,
    devicesState.loading,
    getPresenceAvailability,
    presenceVersion,
    scopeKey,
  ]);

  const targetSignature = useMemo(
    () => targets.map((t) => `${t.deviceId}:${t.online ? '1' : '0'}`).join('|'),
    [targets],
  );

  const listEventKey = useSyncExternalStore(
    subscribeScheduleStore,
    () => targets
      .map((t) => {
        const snap = remoteScheduleEventStore.getSnapshot(t.deviceId);
        return `${t.deviceId}:${snap.scheduleListVersion}:${getTimingsMapId(snap.scheduleTimings)}`;
      })
      .join('|'),
    () => '',
  );

  const [byDeviceState, setByDeviceState] = useState<{
    scopeKey: string;
    value: Record<string, DeviceAutomationsState>;
  }>(() => ({
    scopeKey,
    value: initialCacheRef.current ? snapshotByDeviceForCache(initialCacheRef.current.byDevice) : EMPTY_BY_DEVICE,
  }));
  const [detailState, setDetailState] = useState<{
    scopeKey: string;
    value: Record<string, AutomationDetailState>;
  }>(() => ({
    scopeKey,
    value: initialDetailRunsRef.current ? { ...initialDetailRunsRef.current.details } : EMPTY_DETAILS,
  }));
  const [refreshingState, setRefreshingState] = useState<{ scopeKey: string; value: boolean }>(() => ({
    scopeKey,
    value: false,
  }));
  const [busyState, setBusyState] = useState<{ scopeKey: string; value: ReadonlySet<string> }>(() => ({
    scopeKey,
    value: EMPTY_STRING_SET,
  }));
  const [runsState, setRunsState] = useState<{
    scopeKey: string;
    value: Record<string, AutomationRunsState>;
  }>(() => ({
    scopeKey,
    value: initialDetailRunsRef.current ? { ...initialDetailRunsRef.current.runs } : EMPTY_RUNS_MAP,
  }));

  const byDevice = byDeviceState.scopeKey === scopeKey ? byDeviceState.value : EMPTY_BY_DEVICE;
  const detailByKey = detailState.scopeKey === scopeKey ? detailState.value : EMPTY_DETAILS;
  const refreshing = refreshingState.scopeKey === scopeKey ? refreshingState.value : false;
  const busyKeys = busyState.scopeKey === scopeKey ? busyState.value : EMPTY_STRING_SET;
  const runsByKey = runsState.scopeKey === scopeKey ? runsState.value : EMPTY_RUNS_MAP;

  const updateByDevice = useCallback(
    (
      scope: AutomationsScope,
      updater: (prev: Record<string, DeviceAutomationsState>) => Record<string, DeviceAutomationsState>,
    ) => {
      setByDeviceState((prev) => {
        const current = prev.scopeKey === scope.key ? prev.value : EMPTY_BY_DEVICE;
        const next = updater(current);
        if (prev.scopeKey === scope.key && next === current) return prev;
        return { scopeKey: scope.key, value: next };
      });
    },
    [],
  );

  const updateDetailByKey = useCallback(
    (
      scope: AutomationsScope,
      updater: (prev: Record<string, AutomationDetailState>) => Record<string, AutomationDetailState>,
    ) => {
      setDetailState((prev) => {
        const current = prev.scopeKey === scope.key ? prev.value : EMPTY_DETAILS;
        const next = updater(current);
        if (prev.scopeKey === scope.key && next === current) return prev;
        return { scopeKey: scope.key, value: next };
      });
    },
    [],
  );

  const updateRunsByKey = useCallback(
    (
      scope: AutomationsScope,
      updater: (prev: Record<string, AutomationRunsState>) => Record<string, AutomationRunsState>,
    ) => {
      setRunsState((prev) => {
        const current = prev.scopeKey === scope.key ? prev.value : EMPTY_RUNS_MAP;
        const next = updater(current);
        if (prev.scopeKey === scope.key && next === current) return prev;
        return { scopeKey: scope.key, value: next };
      });
    },
    [],
  );

  const setRefreshing = useCallback((scope: AutomationsScope, value: boolean) => {
    setRefreshingState((prev) => (prev.scopeKey === scope.key && prev.value === value ? prev : { scopeKey: scope.key, value }));
  }, []);

  const scopeRef = useRef<AutomationsScope>(currentScope);
  scopeRef.current = currentScope;
  const mountedRef = useRef(true);
  const nextOpIdRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const deviceLoadGenRef = useRef(new Map<string, number>());
  const inFlightDeviceLoadsRef = useRef(new Set<string>());
  const pendingSilentReloadRef = useRef(new Set<string>());
  const eventDebounceTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const lastListEventVersionRef = useRef(new Map<string, number>());
  const detailLoadGenRef = useRef(new Map<string, number>());
  const inFlightDetailRef = useRef(new Map<string, Promise<RemoteSchedule | null>>());
  const runsLimitByKeyRef = useRef(new Map<string, number>());
  const runsLoadGenRef = useRef(new Map<string, number>());
  const inFlightLoadMoreKeysRef = useRef(new Map<string, number>());
  const deviceItemsCacheRef = useRef(new Map<string, CachedDeviceItemsEntry>());
  const fetchedEpochByDeviceRef = useRef(new Map<string, number>());
  const topicSubscriptionsRef = useRef(new Map<string, () => void>());
  const prevRunningKeysRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  const prevLifecycleScopeKeyRef = useRef(scopeKey);

  const isScopeStillCurrent = useCallback(
    (scope: AutomationsScope) =>
      mountedRef.current
      && !scope.owner.switching
      && scopeRef.current.key === scope.key
      && isMobileAuthOwnerCurrent(scope.owner)
      && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
      && getSelfHostedRelayRouteGeneration() === scope.relayGeneration,
    [],
  );

  useEffect(() => {
    const subs = topicSubscriptionsRef.current;
    return () => {
      for (const stop of subs.values()) {
        stop();
      }
      subs.clear();
    };
  }, [scopeKey, subscribe, unsubscribe]);

  useEffect(() => {
    const scopeChanged = prevLifecycleScopeKeyRef.current !== currentScope.key;
    prevLifecycleScopeKeyRef.current = currentScope.key;
    scopeRef.current = currentScope;
    mountedRef.current = true;
    if (scopeChanged) {
      const hydrated = readAutomationsMemoryCache(
        currentScope.owner,
        currentScope.relayKey,
        currentScope.relayGeneration,
      );
      const hydratedDetails = readDetailRunsCache(
        currentScope.owner,
        currentScope.relayKey,
        currentScope.relayGeneration,
      );
      cachedTargetsRef.current = {
        scopeKey: currentScope.key,
        targets: hydrated?.targets ?? [],
      };
      setByDeviceState({
        scopeKey: currentScope.key,
        value: hydrated ? snapshotByDeviceForCache(hydrated.byDevice) : EMPTY_BY_DEVICE,
      });
      setDetailState({
        scopeKey: currentScope.key,
        value: hydratedDetails ? { ...hydratedDetails.details } : EMPTY_DETAILS,
      });
      setRunsState({
        scopeKey: currentScope.key,
        value: hydratedDetails ? { ...hydratedDetails.runs } : EMPTY_RUNS_MAP,
      });
      setBusyState({ scopeKey: currentScope.key, value: EMPTY_STRING_SET });
      setRefreshingState({ scopeKey: currentScope.key, value: false });
      prevRunningKeysRef.current = EMPTY_STRING_SET;
    }
    const debounceTimers = eventDebounceTimersRef.current;
    const inFlightDeviceLoads = inFlightDeviceLoadsRef.current;
    const pendingSilentReloads = pendingSilentReloadRef.current;
    const inFlightDetails = inFlightDetailRef.current;
    const inFlightLoadMoreKeys = inFlightLoadMoreKeysRef.current;
    const fetchedEpochs = fetchedEpochByDeviceRef.current;
    const lastListEventVersions = lastListEventVersionRef.current;
    const runsLimits = runsLimitByKeyRef.current;
    const deviceItemsCache = deviceItemsCacheRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of debounceTimers.values()) {
        clearTimeout(timer);
      }
      debounceTimers.clear();
      inFlightDeviceLoads.clear();
      pendingSilentReloads.clear();
      inFlightDetails.clear();
      inFlightLoadMoreKeys.clear();
      fetchedEpochs.clear();
      lastListEventVersions.clear();
      runsLimits.clear();
      deviceItemsCache.clear();
    };
  }, [currentScope]);

  useEffect(() => {
    if (!isScopeStillCurrent(currentScope)) return;
    const hydrated = readAutomationsMemoryCache(
      currentScope.owner,
      currentScope.relayKey,
      currentScope.relayGeneration,
    );
    if (!hydrated) return;
    if (
      cachedTargetsRef.current.scopeKey !== currentScope.key
      || (cachedTargetsRef.current.targets.length === 0 && hydrated.targets.length > 0)
    ) {
      cachedTargetsRef.current = { scopeKey: currentScope.key, targets: hydrated.targets };
    }
    updateByDevice(currentScope, (prev) => {
      if (Object.keys(prev).length > 0) return prev;
      const snap = snapshotByDeviceForCache(hydrated.byDevice);
      return Object.keys(snap).length > 0 ? snap : prev;
    });
  }, [cacheVersion, currentScope, isScopeStillCurrent, updateByDevice]);

  useEffect(() => {
    if (!isScopeStillCurrent(currentScope)) return;
    if (byDeviceState.scopeKey !== currentScope.key) return;
    if ((devicesState.loading || Boolean(devicesState.error)) && targets.length === 0) return;
    const cachedByDevice = snapshotByDeviceForCache(byDeviceState.value);
    syncAutomationsMemoryCache(
      currentScope.owner,
      currentScope.relayKey,
      currentScope.relayGeneration,
      targets,
      cachedByDevice,
    );
  }, [byDeviceState, currentScope, devicesState.error, devicesState.loading, isScopeStillCurrent, targets]);

  useEffect(() => {
    if (!isScopeStillCurrent(currentScope)) return;
    if (detailState.scopeKey !== currentScope.key && runsState.scopeKey !== currentScope.key) return;
    const currentDetails = detailState.scopeKey === currentScope.key ? detailState.value : EMPTY_DETAILS;
    const currentRuns = runsState.scopeKey === currentScope.key ? runsState.value : EMPTY_RUNS_MAP;
    if (Object.keys(currentDetails).length === 0 && Object.keys(currentRuns).length === 0) return;
    writeDetailRunsCache(currentScope.owner, currentScope.relayKey, currentScope.relayGeneration, {
      details: currentDetails,
      runs: currentRuns,
    });
  }, [currentScope, detailState, isScopeStillCurrent, runsState]);

  const makeTransport = useCallback(
    (deviceId: string, scope: AutomationsScope) =>
      createMobileMakerTransport({
        deviceId,
        invoke,
        isCurrent: () => isScopeStillCurrent(scope),
      }),
    [invoke, isScopeStillCurrent],
  );

  const setKeyBusy = useCallback((scope: AutomationsScope, key: string, busy: boolean) => {
    setBusyState((prev) => {
      const current = prev.scopeKey === scope.key ? prev.value : EMPTY_STRING_SET;
      const next = new Set(current);
      if (busy) next.add(key);
      else next.delete(key);
      return { scopeKey: scope.key, value: next };
    });
  }, []);

  const loadDeviceSchedules = useCallback(
    async (
      deviceId: string,
      opts: { silent?: boolean; coalesce?: boolean; showSyncing?: boolean } = {},
    ) => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      const pendingTimer = eventDebounceTimersRef.current.get(deviceId);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        eventDebounceTimersRef.current.delete(deviceId);
      }

      if (opts.coalesce && inFlightDeviceLoadsRef.current.has(deviceId)) {
        pendingSilentReloadRef.current.add(deviceId);
        return;
      }

      const nextGen = ++nextOpIdRef.current;
      deviceLoadGenRef.current.set(deviceId, nextGen);
      inFlightDeviceLoadsRef.current.add(deviceId);

      const exposeLoading = !opts.silent || Boolean(opts.showSyncing);
      if (exposeLoading) {
        updateByDevice(scope, (prev) => ({
          ...prev,
          [deviceId]: {
            schedules: prev[deviceId]?.schedules ?? [],
            loading: true,
            loadedOnce: prev[deviceId]?.loadedOnce ?? false,
            error: null,
          },
        }));
      }

      try {
        const raw = await withTransientRemoteRetry(async () => {
          if (!isScopeStillCurrent(scope) || deviceLoadGenRef.current.get(deviceId) !== nextGen) {
            throw new Error('Automations request superseded');
          }
          await openLink(deviceId);
          if (!isScopeStillCurrent(scope) || deviceLoadGenRef.current.get(deviceId) !== nextGen) {
            throw new Error('Automations request superseded');
          }
          const maker = makeTransport(deviceId, scope);
          return maker.schedule.list(undefined, { summaryOnly: true });
        }, {
          maxAttempts: 3,
          shouldRetry: () => isScopeStillCurrent(scope) && deviceLoadGenRef.current.get(deviceId) === nextGen,
        });
        if (!isScopeStillCurrent(scope) || deviceLoadGenRef.current.get(deviceId) !== nextGen) return;
        const schedules = normalizeScheduleList(raw);
        updateByDevice(scope, (prev) => ({
          ...prev,
          [deviceId]: {
            schedules,
            loading: false,
            loadedOnce: true,
            error: null,
          },
        }));
      } catch (err) {
        if (!isScopeStillCurrent(scope) || deviceLoadGenRef.current.get(deviceId) !== nextGen) return;
        fetchedEpochByDeviceRef.current.delete(deviceId);
        updateByDevice(scope, (prev) => ({
          ...prev,
          [deviceId]: {
            schedules: prev[deviceId]?.schedules ?? [],
            loading: false,
            loadedOnce: prev[deviceId]?.loadedOnce ?? false,
            error: formatRemoteError(err),
          },
        }));
      } finally {
        if (isScopeStillCurrent(scope) && deviceLoadGenRef.current.get(deviceId) === nextGen) {
          inFlightDeviceLoadsRef.current.delete(deviceId);
          if (pendingSilentReloadRef.current.delete(deviceId)) {
            void loadDeviceSchedules(deviceId, { silent: true, coalesce: true });
          }
        }
      }
    },
    [isScopeStillCurrent, makeTransport, openLink, updateByDevice],
  );

  const scheduleDebouncedDeviceReload = useCallback(
    (deviceId: string) => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      if (inFlightDeviceLoadsRef.current.has(deviceId)) {
        pendingSilentReloadRef.current.add(deviceId);
        return;
      }
      if (eventDebounceTimersRef.current.has(deviceId)) return;
      const timer = setTimeout(() => {
        if (eventDebounceTimersRef.current.get(deviceId) === timer) {
          eventDebounceTimersRef.current.delete(deviceId);
        }
        if (!isScopeStillCurrent(scope)) return;
        void loadDeviceSchedules(deviceId, { silent: true, coalesce: true });
      }, EVENT_LIST_REFRESH_DEBOUNCE_MS);
      eventDebounceTimersRef.current.set(deviceId, timer);
    },
    [isScopeStillCurrent, loadDeviceSchedules],
  );

  useEffect(() => {
    const subs = topicSubscriptionsRef.current;
    if (!focused || currentScope.owner.switching) {
      for (const stop of subs.values()) {
        stop();
      }
      subs.clear();
      for (const timer of eventDebounceTimersRef.current.values()) {
        clearTimeout(timer);
      }
      eventDebounceTimersRef.current.clear();
      return;
    }
    const onlineIds = new Set<string>();
    for (const target of targets) {
      if (target.online) onlineIds.add(target.deviceId);
    }
    for (const [deviceId, stop] of subs.entries()) {
      if (!onlineIds.has(deviceId)) {
        stop();
        subs.delete(deviceId);
      }
    }
    for (const deviceId of onlineIds) {
      if (subs.has(deviceId)) continue;
      subs.set(
        deviceId,
        startFocusedTopicSubscription({
          deviceId,
          owner: `automations:${deviceId}`,
          topic: 'sessions',
          subscribe,
          unsubscribe,
        }),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, scopeKey, targetSignature, subscribe, unsubscribe]);

  useEffect(() => {
    if (!focused || currentScope.owner.switching) {
      fetchedEpochByDeviceRef.current.clear();
      return;
    }
    const onlineIds = new Set<string>();
    const validIds = new Set<string>();
    for (const target of targets) {
      validIds.add(target.deviceId);
      if (target.online) onlineIds.add(target.deviceId);
    }
    for (const trackedId of fetchedEpochByDeviceRef.current.keys()) {
      if (!onlineIds.has(trackedId)) fetchedEpochByDeviceRef.current.delete(trackedId);
    }
    for (const deviceId of inFlightDeviceLoadsRef.current) {
      if (!validIds.has(deviceId)) {
        deviceLoadGenRef.current.set(deviceId, ++nextOpIdRef.current);
        inFlightDeviceLoadsRef.current.delete(deviceId);
        pendingSilentReloadRef.current.delete(deviceId);
      }
    }
    for (const deviceId of pendingSilentReloadRef.current) {
      if (!validIds.has(deviceId)) pendingSilentReloadRef.current.delete(deviceId);
    }
    updateByDevice(currentScope, (prev) => {
      const next: Record<string, DeviceAutomationsState> = {};
      let pruned = false;
      for (const [id, value] of Object.entries(prev)) {
        if (validIds.has(id)) next[id] = value;
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    for (const target of targets) {
      if (!target.online) continue;
      if (fetchedEpochByDeviceRef.current.get(target.deviceId) === connectionEpoch) {
        continue;
      }
      fetchedEpochByDeviceRef.current.set(target.deviceId, connectionEpoch);
      const existing = byDevice[target.deviceId];
      void loadDeviceSchedules(target.deviceId, {
        silent: Boolean(existing?.loadedOnce),
        coalesce: true,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, scopeKey, targetSignature, connectionEpoch]);

  useEffect(() => {
    if (!focused) return;
    for (const target of targets) {
      if (!target.online) continue;
      const snap = remoteScheduleEventStore.getSnapshot(target.deviceId);
      const prevVersion = lastListEventVersionRef.current.get(target.deviceId);
      if (prevVersion === undefined) {
        lastListEventVersionRef.current.set(target.deviceId, snap.scheduleListVersion);
        continue;
      }
      if (snap.scheduleListVersion !== prevVersion) {
        lastListEventVersionRef.current.set(target.deviceId, snap.scheduleListVersion);
        scheduleDebouncedDeviceReload(target.deviceId);
      }
    }
  }, [focused, listEventKey, scheduleDebouncedDeviceReload, scopeKey, targets]);

  const refresh = useCallback(
    async (targetDeviceId?: string) => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      const seq = ++refreshSeqRef.current;
      setRefreshing(scope, true);
      devicesState.refresh();
      const onlineTargets = targets.filter(
        (t) => t.online && (!targetDeviceId || t.deviceId === targetDeviceId),
      );
      let capTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        if (onlineTargets.length === 0) return;
        const loads = onlineTargets.map((t) =>
          loadDeviceSchedules(t.deviceId, { silent: true, showSyncing: true }),
        );
        await Promise.race([
          Promise.allSettled(loads),
          new Promise<void>((resolve) => {
            capTimer = setTimeout(resolve, REFRESH_SPINNER_MAX_MS);
          }),
        ]);
      } finally {
        if (capTimer) clearTimeout(capTimer);
        if (isScopeStillCurrent(scope) && refreshSeqRef.current === seq) {
          setRefreshing(scope, false);
        }
      }
    },
    [devicesState, isScopeStillCurrent, loadDeviceSchedules, setRefreshing, targets],
  );

  const retryFailedDevices = useCallback(
    (scopeDeviceId?: string) => {
      const failedTargets = targets.filter(
        (t) =>
          t.online &&
          (!scopeDeviceId || t.deviceId === scopeDeviceId) &&
          Boolean(byDevice[t.deviceId]?.error),
      );
      for (const target of failedTargets) {
        void loadDeviceSchedules(target.deviceId, { silent: true, showSyncing: true });
      }
    },
    [byDevice, loadDeviceSchedules, targets],
  );

  const loadScheduleDetail = useCallback(
    async (
      deviceId: string,
      scheduleId: string,
      opts: { force?: boolean; silent?: boolean } = {},
    ): Promise<RemoteSchedule | null> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return null;
      const key = automationItemKey(deviceId, scheduleId);
      const existingPromise = inFlightDetailRef.current.get(key);
      if (existingPromise && !opts.force) {
        return existingPromise;
      }

      const nextGen = ++nextOpIdRef.current;
      detailLoadGenRef.current.set(key, nextGen);

      if (!opts.silent) {
        updateDetailByKey(scope, (prev) =>
          upsertBoundedRecord(
            prev,
            key,
            {
              schedule: prev[key]?.schedule ?? null,
              loading: true,
              error: null,
            },
            MAX_CACHED_DETAILS,
          ),
        );
      }

      const task = (async (): Promise<RemoteSchedule | null> => {
        try {
          await openLink(deviceId);
          if (!isScopeStillCurrent(scope) || detailLoadGenRef.current.get(key) !== nextGen) return null;
          const maker = makeTransport(deviceId, scope);
          const raw = await maker.schedule.get(scheduleId);
          if (!isScopeStillCurrent(scope) || detailLoadGenRef.current.get(key) !== nextGen) return null;
          const schedule = normalizeSingleSchedule(raw);
          updateDetailByKey(scope, (prev) =>
            upsertBoundedRecord(
              prev,
              key,
              {
                schedule,
                loading: false,
                error: null,
              },
              MAX_CACHED_DETAILS,
            ),
          );
          return schedule;
        } catch (err) {
          if (!isScopeStillCurrent(scope) || detailLoadGenRef.current.get(key) !== nextGen) return null;
          updateDetailByKey(scope, (prev) =>
            upsertBoundedRecord(
              prev,
              key,
              {
                schedule: prev[key]?.schedule ?? null,
                loading: false,
                error: formatRemoteError(err),
              },
              MAX_CACHED_DETAILS,
            ),
          );
          return null;
        } finally {
          if (isScopeStillCurrent(scope) && detailLoadGenRef.current.get(key) === nextGen) {
            inFlightDetailRef.current.delete(key);
          }
        }
      })();

      inFlightDetailRef.current.set(key, task);
      return task;
    },
    [isScopeStillCurrent, makeTransport, openLink, updateDetailByKey],
  );

  const cacheFullSchedule = useCallback(
    (scope: AutomationsScope, deviceId: string, raw: unknown) => {
      if (!isScopeStillCurrent(scope)) return;
      const normalized = normalizeSingleSchedule(raw);
      if (!normalized) return;
      const key = automationItemKey(deviceId, normalized.id);
      updateDetailByKey(scope, (prev) =>
        upsertBoundedRecord(
          prev,
          key,
          {
            schedule: normalized,
            loading: false,
            error: null,
          },
          MAX_CACHED_DETAILS,
        ),
      );
    },
    [isScopeStillCurrent, updateDetailByKey],
  );

  const items = useMemo<HostedAutomationItem[]>(() => {
    const cache = deviceItemsCacheRef.current;
    const activeIds = new Set<string>();
    const out: HostedAutomationItem[] = [];

    for (const target of targets) {
      activeIds.add(target.deviceId);
      const deviceState = byDevice[target.deviceId];
      if (!deviceState || deviceState.schedules.length === 0) {
        cache.delete(target.deviceId);
        continue;
      }
      const timings = remoteScheduleEventStore.getSnapshot(target.deviceId).scheduleTimings;
      const cached = cache.get(target.deviceId);
      let projected: HostedAutomationItem[];
      if (
        cached &&
        cached.deviceName === target.deviceName &&
        cached.online === target.online &&
        cached.schedules === deviceState.schedules &&
        cached.timings === timings
      ) {
        projected = cached.items;
      } else {
        projected = deviceState.schedules.map((schedule) => ({
          key: automationItemKey(target.deviceId, schedule.id),
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          online: target.online,
          schedule: applyTimingPatchToSchedule(schedule, timings.get(schedule.id)),
        }));
        cache.set(target.deviceId, {
          deviceName: target.deviceName,
          online: target.online,
          schedules: deviceState.schedules,
          timings,
          items: projected,
        });
      }
      for (const item of projected) {
        out.push(item);
      }
    }

    for (const cachedId of cache.keys()) {
      if (!activeIds.has(cachedId)) cache.delete(cachedId);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [byDevice, listEventKey, targets]);

  const loadRuns = useCallback(
    async (
      deviceId: string,
      scheduleId: string,
      opts: { silent?: boolean; limit?: number; append?: boolean } = {},
    ) => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      const key = automationItemKey(deviceId, scheduleId);
      const resolvedLimit = Math.min(
        MAX_RUNS_LIMIT,
        opts.limit ?? runsLimitByKeyRef.current.get(key) ?? INITIAL_RUNS_LIMIT,
      );
      runsLimitByKeyRef.current.set(key, resolvedLimit);

      const nextGen = ++nextOpIdRef.current;
      runsLoadGenRef.current.set(key, nextGen);

      if (opts.append) {
        updateRunsByKey(scope, (prev) =>
          upsertBoundedRecord(
            prev,
            key,
            {
              runs: prev[key]?.runs ?? [],
              loading: false,
              loadingMore: true,
              error: null,
              limit: resolvedLimit,
              hasMore: prev[key]?.hasMore ?? false,
            },
            MAX_CACHED_RUN_HISTORIES,
          ),
        );
      } else if (!opts.silent) {
        updateRunsByKey(scope, (prev) =>
          upsertBoundedRecord(
            prev,
            key,
            {
              runs: prev[key]?.runs ?? [],
              loading: true,
              loadingMore: false,
              error: null,
              limit: resolvedLimit,
              hasMore: prev[key]?.hasMore ?? false,
            },
            MAX_CACHED_RUN_HISTORIES,
          ),
        );
      }

      try {
        await openLink(deviceId);
        if (!isScopeStillCurrent(scope) || runsLoadGenRef.current.get(key) !== nextGen) return;
        const maker = makeTransport(deviceId, scope);
        const raw = await maker.schedule.listRuns(scheduleId, resolvedLimit);
        if (!isScopeStillCurrent(scope) || runsLoadGenRef.current.get(key) !== nextGen) return;
        const runs = normalizeScheduleRuns(raw);
        const hasMore = runs.length >= resolvedLimit && resolvedLimit < MAX_RUNS_LIMIT;
        updateRunsByKey(scope, (prev) =>
          upsertBoundedRecord(
            prev,
            key,
            {
              runs,
              loading: false,
              loadingMore: false,
              error: null,
              limit: resolvedLimit,
              hasMore,
            },
            MAX_CACHED_RUN_HISTORIES,
          ),
        );
      } catch (err) {
        if (!isScopeStillCurrent(scope) || runsLoadGenRef.current.get(key) !== nextGen) return;
        updateRunsByKey(scope, (prev) =>
          upsertBoundedRecord(
            prev,
            key,
            {
              runs: prev[key]?.runs ?? [],
              loading: false,
              loadingMore: false,
              error: formatRemoteError(err),
              limit: resolvedLimit,
              hasMore: prev[key]?.hasMore ?? false,
            },
            MAX_CACHED_RUN_HISTORIES,
          ),
        );
      }
    },
    [isScopeStillCurrent, makeTransport, openLink, updateRunsByKey],
  );

  const loadMoreRuns = useCallback(
    async (deviceId: string, scheduleId: string) => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      const key = automationItemKey(deviceId, scheduleId);
      if (inFlightLoadMoreKeysRef.current.has(key)) return;
      const currentLimit = runsLimitByKeyRef.current.get(key) ?? INITIAL_RUNS_LIMIT;
      if (currentLimit >= MAX_RUNS_LIMIT) return;
      const opToken = ++nextOpIdRef.current;
      inFlightLoadMoreKeysRef.current.set(key, opToken);
      const nextLimit = Math.min(MAX_RUNS_LIMIT, currentLimit + RUNS_PAGE_STEP);
      try {
        await loadRuns(deviceId, scheduleId, { limit: nextLimit, append: true });
      } finally {
        if (isScopeStillCurrent(scope) && inFlightLoadMoreKeysRef.current.get(key) === opToken) {
          inFlightLoadMoreKeysRef.current.delete(key);
        }
      }
    },
    [isScopeStillCurrent, loadRuns],
  );

  const toggleStatus = useCallback(
    async (
      item: HostedAutomationItem,
      nextActive: boolean,
      opts: { confirmed?: boolean } = {},
    ): Promise<PauseToggleResult> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return { status: 'done' };
      const { deviceId, schedule } = item;
      const key = item.key;
      setKeyBusy(scope, key, true);
      try {
        await openLink(deviceId);
        if (!isScopeStillCurrent(scope)) return { status: 'done' };
        const maker = makeTransport(deviceId, scope);
        if (!nextActive && !opts.confirmed) {
          const inflightRaw = await maker.schedule.getInflightCount(schedule.id).catch(() => 0);
          if (!isScopeStillCurrent(scope)) return { status: 'done' };
          const inflightCount = normalizeScheduleInflightCount(inflightRaw);
          const confirmation = buildSchedulePauseConfirmation(
            schedule,
            inflightCount,
            automationsPresentationLocalizer,
          );
          if (confirmation) {
            return { status: 'confirm', confirmation };
          }
        }
        const updated = nextActive
          ? await maker.schedule.resume(schedule.id)
          : await maker.schedule.pause(schedule.id);
        if (isScopeStillCurrent(scope)) {
          cacheFullSchedule(scope, deviceId, updated);
          await loadDeviceSchedules(deviceId, { silent: true });
        }
        return { status: 'done' };
      } finally {
        if (isScopeStillCurrent(scope)) setKeyBusy(scope, key, false);
      }
    },
    [cacheFullSchedule, isScopeStillCurrent, loadDeviceSchedules, makeTransport, openLink, setKeyBusy],
  );

  const runNow = useCallback(
    async (item: HostedAutomationItem): Promise<void> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      const { deviceId, schedule } = item;
      const key = item.key;
      setKeyBusy(scope, key, true);
      try {
        await openLink(deviceId);
        if (!isScopeStillCurrent(scope)) return;
        const maker = makeTransport(deviceId, scope);
        await maker.schedule.runNow(schedule.id);
        if (isScopeStillCurrent(scope)) {
          await Promise.all([
            loadDeviceSchedules(deviceId, { silent: true }),
            loadRuns(deviceId, schedule.id, { silent: true }),
          ]);
        }
      } finally {
        if (isScopeStillCurrent(scope)) setKeyBusy(scope, key, false);
      }
    },
    [isScopeStillCurrent, loadDeviceSchedules, loadRuns, makeTransport, openLink, setKeyBusy],
  );

  const previewDelete = useCallback(
    async (item: HostedAutomationItem): Promise<AutomationDeletePreviewResult | null> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return null;
      const target = buildScheduleDeleteTarget(item.schedule);
      await openLink(item.deviceId);
      if (!isScopeStillCurrent(scope)) return null;
      const maker = makeTransport(item.deviceId, scope);
      const [runsRaw, inflightRaw] = await Promise.all([
        maker.schedule.listRuns(item.schedule.id, DELETE_PREVIEW_RUN_LIMIT).catch(() => []),
        maker.schedule.getInflightCount(item.schedule.id).catch(() => 0),
      ]);
      if (!isScopeStillCurrent(scope)) return null;
      const runs = normalizeScheduleRuns(runsRaw);
      const inflightCount = normalizeScheduleInflightCount(inflightRaw);
      const preview = buildScheduleDeletePreview(
        runs,
        inflightCount,
        [],
        item.schedule.targetSessionId,
      );
      return { target, preview };
    },
    [isScopeStillCurrent, makeTransport, openLink],
  );

  const deleteAutomation = useCallback(
    async (item: HostedAutomationItem): Promise<void> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      const target = buildScheduleDeleteTarget(item.schedule);
      const key = item.key;
      setKeyBusy(scope, key, true);
      try {
        await openLink(item.deviceId);
        if (!isScopeStillCurrent(scope)) return;
        const maker = makeTransport(item.deviceId, scope);
        if (isProjectAutomationSchedule(target) && target.workingDir && target.projectConfigId) {
          await maker.projectAutomation.removeSchedule({
            workingDir: target.workingDir,
            id: target.projectConfigId,
          });
        } else {
          await maker.schedule.delete(target.id);
        }
        if (isScopeStillCurrent(scope)) {
          runsLimitByKeyRef.current.delete(key);
          deleteDetailRunsCacheKey(key, scope);
          updateDetailByKey(scope, (prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          updateRunsByKey(scope, (prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          await loadDeviceSchedules(item.deviceId, { silent: true });
        }
      } finally {
        if (isScopeStillCurrent(scope)) setKeyBusy(scope, key, false);
      }
    },
    [isScopeStillCurrent, loadDeviceSchedules, makeTransport, openLink, setKeyBusy, updateDetailByKey, updateRunsByKey],
  );

  const createAutomation = useCallback(
    async (deviceId: string, payload: RemoteScheduleWriteInput): Promise<void> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      await openLink(deviceId);
      if (!isScopeStillCurrent(scope)) return;
      const maker = makeTransport(deviceId, scope);
      const created = await maker.schedule.create(payload);
      if (isScopeStillCurrent(scope)) {
        cacheFullSchedule(scope, deviceId, created);
        await loadDeviceSchedules(deviceId, { silent: true });
      }
    },
    [cacheFullSchedule, isScopeStillCurrent, loadDeviceSchedules, makeTransport, openLink],
  );

  const updateAutomation = useCallback(
    async (deviceId: string, scheduleId: string, payload: RemoteScheduleWriteInput): Promise<void> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      await openLink(deviceId);
      if (!isScopeStillCurrent(scope)) return;
      const maker = makeTransport(deviceId, scope);
      const updated = await maker.schedule.update(scheduleId, payload);
      if (isScopeStillCurrent(scope)) {
        cacheFullSchedule(scope, deviceId, updated);
        await loadDeviceSchedules(deviceId, { silent: true });
      }
    },
    [cacheFullSchedule, isScopeStillCurrent, loadDeviceSchedules, makeTransport, openLink],
  );

  const markRunRead = useCallback(
    async (deviceId: string, scheduleId: string, runId: string): Promise<void> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      try {
        await openLink(deviceId);
        if (!isScopeStillCurrent(scope)) return;
        const maker = makeTransport(deviceId, scope);
        await maker.schedule.markRunRead(runId);
        if (isScopeStillCurrent(scope)) {
          await loadRuns(deviceId, scheduleId, { silent: true });
        }
      } catch {
      }
    },
    [isScopeStillCurrent, loadRuns, makeTransport, openLink],
  );

  const markScheduleRunsRead = useCallback(
    async (deviceId: string, scheduleId: string): Promise<void> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      try {
        await openLink(deviceId);
        if (!isScopeStillCurrent(scope)) return;
        const maker = makeTransport(deviceId, scope);
        await maker.schedule.markScheduleRunsRead(scheduleId);
        if (isScopeStillCurrent(scope)) {
          await loadRuns(deviceId, scheduleId, { silent: true });
        }
      } catch {
      }
    },
    [isScopeStillCurrent, loadRuns, makeTransport, openLink],
  );

  const deleteRun = useCallback(
    async (deviceId: string, scheduleId: string, runId: string): Promise<void> => {
      const scope = scopeRef.current;
      if (!isScopeStillCurrent(scope)) return;
      await openLink(deviceId);
      if (!isScopeStillCurrent(scope)) return;
      const maker = makeTransport(deviceId, scope);
      await maker.schedule.deleteRun(runId);
      if (isScopeStillCurrent(scope)) {
        await loadRuns(deviceId, scheduleId, { silent: true });
      }
    },
    [isScopeStillCurrent, loadRuns, makeTransport, openLink],
  );

  const loadingDevices = useMemo(
    () =>
      targets
        .filter((t) => t.online && byDevice[t.deviceId]?.loading)
        .map((t) => ({ deviceId: t.deviceId, deviceName: t.deviceName })),
    [byDevice, targets],
  );

  const deviceErrors = useMemo(
    () =>
      targets
        .map((t) => {
          const err = byDevice[t.deviceId]?.error;
          return err ? { deviceId: t.deviceId, deviceName: t.deviceName, error: err } : null;
        })
        .filter((entry): entry is { deviceId: string; deviceName: string; error: string } => Boolean(entry)),
    [byDevice, targets],
  );

  const isScopeInitialLoading = useCallback(
    (scopeDeviceId: string): boolean => {
      if (devicesState.loading && targets.length === 0) return true;
      const scopedOnline = targets.filter(
        (t) => t.online && (!scopeDeviceId || t.deviceId === scopeDeviceId),
      );
      if (scopedOnline.length === 0) return false;
      const hasAnyScopedItem = scopedOnline.some(
        (t) => (byDevice[t.deviceId]?.schedules.length ?? 0) > 0,
      );
      if (hasAnyScopedItem) return false;
      return scopedOnline.some((t) => {
        const state = byDevice[t.deviceId];
        return Boolean(state?.loading) || (!state && focused);
      });
    },
    [byDevice, devicesState.loading, focused, targets],
  );

  const runningKeys = useMemo<ReadonlySet<string>>(() => {
    const next = new Set<string>();
    for (const [key, state] of Object.entries(runsByKey)) {
      if (state.runs.some((run) => run.status === 'running')) {
        next.add(key);
      }
    }
    if (setsEqual(prevRunningKeysRef.current, next)) {
      return prevRunningKeysRef.current;
    }
    prevRunningKeysRef.current = next;
    return next;
  }, [runsByKey]);

  const initialLoading = isScopeInitialLoading('');

  return {
    targets,
    items,
    byDevice,
    detailByKey,
    runsByKey,
    runningKeys,
    busyKeys,
    initialLoading,
    isScopeInitialLoading,
    loadingDevices,
    refreshing,
    devicesError: devicesState.error,
    deviceErrors,
    refresh,
    retryFailedDevices,
    loadScheduleDetail,
    loadRuns,
    loadMoreRuns,
    toggleStatus,
    runNow,
    previewDelete,
    deleteAutomation,
    createAutomation,
    updateAutomation,
    markRunRead,
    markScheduleRunsRead,
    deleteRun,
  };
}
